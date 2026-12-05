/**
 * app.js - composition root. Wires adapters -> core -> server; the browser sits behind SSE.
 *
 * Invariants (for the AI maintainer):
 *  - READ-ONLY toward agent dirs: all transcript reads go through core/tailer (guarded by
 *    adapters/safe.assertReadable); sqlite is opened readOnly. The ONLY write is core/history.js
 *    (~/.config/kulis/history.json, atomic, 0600), never in demo mode.
 *  - EVERY outbound payload (snapshot, patch, stats, health, pricing, notify, limits, summary, session
 *    detail) passes through the redactor (`out()` below). Never hand raw store objects to the server.
 *  - Usage events feed three consumers with the same key (store tokens, stats buckets, limits ledger); all
 *    three are replace-by-key, so rescans never double count. Persisted history is merged by stats per
 *    (local day, harness), richer source wins (see core/stats.js), never added on top.
 *  - No notification may fire before the first full scan finished (notifier.markReady) and
 *    only finishes of sessions this process saw active (transition.from !== 'idle') may notify.
 *  - Cost is computed HERE (store holds tokens only): per usage key, replace semantics, so
 *    re-applied or streaming-duplicate events never double count.
 *  - Demo mode loads no adapters, touches no home dir, starts no watcher, loads/saves no history and serves
 *    synthetic limits (demo.limits()).
 *  - Token speed, errors, cache savings and context fill are DERIVED views (store.perfOf, stats.compare,
 *    the cache bookkeeping below); they ride the existing patch/stats/health frames as optional additive fields.
 *    ~/.config/kulis/context.json (context windows) is only READ, hand-edited by the user; never written.
 *  - No network, no telemetry. Only child process is osascript, owned by core/notifier.
 * Side effects: starts an HTTP server on 127.0.0.1, fs watchers + timers (all released by close()).
 */
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import adapters from './adapters/index.js';
import { assertReadable } from './adapters/safe.js';
import { createRegistry } from './core/registry.js';
import { createWatcher } from './core/watcher.js';
import { createTailer } from './core/tailer.js';
import { createStore, PSEUDO_SESSION } from './core/store.js';
import { pidAlive } from './core/liveness.js';
import { loadPricing, createPricer } from './core/pricing.js';
import { createNotifier } from './core/notifier.js';
import { createStats } from './core/stats.js';
import { loadContext, createContextTable } from './core/context.js';
import { cacheRatio, cacheSavingsUsd, contextFill } from './core/perf.js';
import { createRedactor } from './core/redact.js';
import { createLimits, loadLimitsConfig, createClaudeAccountReader, summarizeLimits } from './core/limits.js';
import { createHistory } from './core/history.js';
import { createDemo } from './demo.js';
import { createServer, API_VERSION } from './server.js';

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, '..');
export const VERSION = '0.1.0';

const HARNESS_META = {
  claude: { label: 'Claude Code', color: '#f08a5d' },
  omp: { label: 'oh-my-pi', color: '#7aa2ff' },
  codex: { label: 'Codex', color: '#4fe3b0' },
  vibe: { label: 'Mistral Vibe', color: '#ffd166' },
  agy: { label: 'Antigravity', color: '#c58bff' },
};

const num = (v) => (Number.isFinite(v) ? v : 0);

export async function startApp(opts = {}) {
  const {
    home = os.homedir(),
    port = 4317,
    demo = false,
    notify = true,
    idleMs,
    finishMs,
    showPaths = false,
    pricingOverridePath,
    limitsOverridePath,
    contextOverridePath,
    history: historyEnabled = true,
    seed,
    onListening,
  } = opts;

  const startedAt = Date.now();
  const platform = process.platform;
  let username = '';
  try { username = os.userInfo().username; } catch { /* no passwd entry */ }
  const redactor = createRedactor({ home, username, showPaths });
  const out = (v) => redactor.deep(v);

  const cfg = {};
  if (Number.isFinite(idleMs)) cfg.idleMs = idleMs;
  if (Number.isFinite(finishMs)) cfg.finishMs = finishMs;
  const store = createStore({ cfg });
  const stats = createStats({});
  const bus = new EventEmitter();
  bus.setMaxListeners(0);

  const table = loadPricing({
    bundledPath: join(REPO, 'pricing', 'pricing.json'),
    overridePath: pricingOverridePath ?? join(home, '.config', 'kulis', 'pricing.json'),
  });
  const pricer = createPricer(table);
  const ctxTable = createContextTable(loadContext({
    bundledPath: join(REPO, 'pricing', 'context.json'),
    overridePath: contextOverridePath ?? join(home, '.config', 'kulis', 'context.json'),
  }));
  const notifier = createNotifier({ notify: notify && !demo });

  // ---- persistent history + limits -------------------------------------------
  // Loaded BEFORE the first scan so the archive and the calibration state are in place when usage arrives.
  const history = !demo && historyEnabled ? createHistory({ home }) : null;
  const saved = history ? history.load() : { stats: null, limits: null };
  if (saved.stats) stats.loadArchive(saved.stats);
  const limitsCfg = loadLimitsConfig({
    bundledPath: join(REPO, 'pricing', 'limits.json'),
    overridePath: limitsOverridePath ?? join(home, '.config', 'kulis', 'limits.json'),
  });
  const limits = demo ? null : createLimits({
    config: limitsCfg,
    state: saved.limits,
    readClaudeAccount: createClaudeAccountReader({ home, env: { home, platform } }),
  });
  function saveHistory() {
    if (!history || !ready) return false;
    try { return history.save({ stats: stats.exportArchive(Date.now()), limits: limits.exportState() }); } catch { return false; }
  }

  // ---- cost bookkeeping (replace-by-key so it is idempotent) ---------------
  /** key -> {sid, api, billed, basis} */
  const costByKey = new Map();
  /** sid -> {api, billed, billedSeen, basisCount:{billed,notional,unpriced}} */
  const costBySession = new Map();
  const sessCost = (sid) => {
    let c = costBySession.get(sid);
    if (!c) costBySession.set(sid, (c = { api: 0, billed: 0, billedSeen: 0, n: { billed: 0, notional: 0, unpriced: 0 } }));
    return c;
  };
  function applyCost(key, sid, p) {
    const old = costByKey.get(key);
    if (old) {
      const c = sessCost(old.sid);
      c.api -= old.api; c.billed -= old.billed; c.billedSeen -= old.billedSeen; c.n[old.basis] -= 1;
    }
    const rec = { sid, api: num(p.apiEquivalentUsd), billed: num(p.billedUsd), billedSeen: p.billedUsd == null ? 0 : 1, basis: p.basis ?? 'unpriced' };
    costByKey.set(key, rec);
    const c = sessCost(sid);
    c.api += rec.api; c.billed += rec.billed; c.billedSeen += rec.billedSeen; c.n[rec.basis] = (c.n[rec.basis] ?? 0) + 1;
  }
  function costView(sid) {
    const c = costBySession.get(sid);
    if (!c) return { apiEquivalentUsd: 0, billedUsd: null, basis: 'none', partial: false };
    const basis = c.n.billed > 0 ? 'billed' : c.n.notional > 0 ? 'notional' : c.n.unpriced > 0 ? 'unpriced' : 'none';
    return {
      apiEquivalentUsd: Math.max(0, c.api),
      billedUsd: c.billedSeen > 0 ? Math.max(0, c.billed) : null,
      basis,
      partial: c.n.unpriced > 0 && (c.n.billed > 0 || c.n.notional > 0),
    };
  }

  /** key -> {sid, saved:number|null} ; saved = notional USD the cache read saved vs the input price (null: unpriced). */
  const cacheByKey = new Map();
  /** sid -> {saved, priced} (priced = number of calls with a known price pair; 0 => savings unknown, not $0) */
  const cacheBySession = new Map();
  function applyCache(key, sid, saved) {
    const old = cacheByKey.get(key);
    if (old) {
      const o = cacheBySession.get(old.sid);
      if (o && old.saved !== null) { o.saved -= old.saved; o.priced -= 1; }
    }
    cacheByKey.set(key, { sid, saved });
    let c = cacheBySession.get(sid);
    if (!c) cacheBySession.set(sid, (c = { saved: 0, priced: 0 }));
    if (saved !== null) { c.saved += saved; c.priced += 1; }
  }

  /** Optional per-session perf/cache/context/error fields; each is omitted when there is nothing honest to show. */
  function perfFields(s) {
    const f = {};
    const p = store.perfOf?.(s.id);
    if (!p) return f;
    const last = p.ring[p.ring.length - 1];
    if (last) {
      f.speed = {
        tps: last.tps, basis: last.basis, ttftMs: last.ttftMs ?? null, prefillTps: last.prefillTps ?? null,
        spark: p.ring.map((e) => Math.round(e.tps * 10) / 10), ts: last.ts, live: !!p.liveTps,
      };
    }
    const ratio = cacheRatio(s.tokens);
    if (ratio !== null) {
      const c = cacheBySession.get(s.id);
      f.cache = { ratio, savedUsd: c && c.priced > 0 ? Math.max(0, Math.round(c.saved * 1e9) / 1e9) : null, basis: 'notional' }; // savings come from list prices (pricer.rates), never from billed amounts
    }
    if (p.lastPrompt) {
      let win = ctxTable.lookup(p.lastPrompt.model ?? s.model, p.lastPrompt.provider ?? s.provider);
      // A prompt larger than the matched window proves the table is wrong for this session (e.g. the 1M variant
      // is reported under the base model id): show tokens only, never a guessed window or a >100% bar.
      if (Number.isFinite(win) && p.lastPrompt.tokens > win) win = null;
      f.ctx = contextFill(p.lastPrompt.tokens, win);
    }
    if (p.errors.count > 0) f.errors = p.errors;
    return f;
  }

  // ---- views ---------------------------------------------------------------
  function sessionView(s) {
    return out({
      ...perfFields(s),
      id: s.id,
      harness: s.harness,
      parentId: s.parentId ?? null,
      inferredParent: !!s.inferredParent,
      project: s.project ?? '',
      cwd: s.cwd ? redactor.path(s.cwd) : null,
      model: s.model ?? null,
      provider: s.provider ?? null,
      title: s.title ?? null,
      startedAt: s.startedAt,
      lastActivityAt: s.lastActivityAt,
      status: s.status,
      activity: s.activity ?? [],
      tokens: s.tokens ?? { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
      children: s.children ?? [],
      attention: s.attention ?? null,
      cost: costView(s.id),
    });
  }
  const harnessMeta = (id) => HARNESS_META[id] ?? { label: id, color: '#9aa3b2' };

  function totals() {
    const t = { sessions: 0, running: 0, waiting: 0, tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 }, apiEquivalentUsd: 0, billedUsd: 0 };
    for (const s of store.list()) {
      t.sessions += 1;
      if (s.status === 'running') t.running += 1;
      if (s.attention && s.attention.kind !== 'tool-quiet') t.waiting += 1;
      for (const k of Object.keys(t.tokens)) t.tokens[k] += num(s.tokens?.[k]);
    }
    for (const c of costBySession.values()) { t.apiEquivalentUsd += Math.max(0, c.api); t.billedUsd += Math.max(0, c.billed); }
    return t;
  }

  let registry = null;
  let watcher = null;
  let ready = false;

  function healthView() {
    const counts = {};
    for (const s of store.list()) counts[s.harness] = (counts[s.harness] ?? 0) + 1;
    let adaptersH;
    if (registry) {
      adaptersH = registry.health().map((h) => ({ ...h, ...harnessMeta(h.id), label: h.label ?? harnessMeta(h.id).label, color: h.color ?? harnessMeta(h.id).color }));
    } else {
      adaptersH = Object.keys(HARNESS_META).map((id) => ({ id, ...harnessMeta(id), state: 'ok', reason: 'demo data', sessions: counts[id] ?? 0, badLines: 0, lastScanAt: Date.now() }));
    }
    return out({
      adapters: adaptersH,
      progress: registry ? registry.progress() : 1,
      ready,
      demo,
      version: VERSION,
      history: history ? history.status() : { state: 'off' },
      providerHealth: stats.providerHealth('d7', Date.now()),
      uptimeMs: Date.now() - startedAt,
      showPaths,
      serverTime: Date.now(),
    });
  }

  /** stats.compute is the heaviest view; summary polls (menu bar) reuse a result younger than 2 s. */
  let statsMemo = { at: -Infinity, value: null };
  const statsNow = () => {
    const t = Date.now();
    if (!statsMemo.value || t - statsMemo.at > 2000) statsMemo = { at: t, value: stats.compute(t) };
    return statsMemo.value;
  };
  const present = (harness) => {
    if (!registry) return false;
    try { return registry.health().some((h) => h.id === harness && h.state !== 'absent'); } catch { return false; }
  };
  const limitsNow = () => (demo ? demoRun.limits(Date.now()) : limits.compute(Date.now(), { present }));

  const api = {
    snapshot: () => ({
      generatedAt: Date.now(),
      demo,
      ready,
      sessions: store.list().map(sessionView),
      totals: out(totals()),
      health: healthView(),
    }),
    stats: () => out({ ...statsNow(), generatedAt: Date.now() }),
    limits: () => out(limitsNow()),
    summary: () => {
      const t = totals();
      const attention = store.list()
        .filter((s) => s.attention && s.attention.kind !== 'tool-quiet') // soft state: never "needs you"
        .sort((a, b) => a.attention.since - b.attention.since)
        .map((s) => ({ id: s.id, label: label(s.id), kind: s.attention.kind }));
      const today = statsNow().windows.today;
      return out({
        running: t.running,
        waiting: t.waiting,
        attention,
        today: { apiEquivalentUsd: today.apiEquivalentUsd, billedUsd: today.billedUsd, tokens: today.tokens.total },
        limits: summarizeLimits(limitsNow()),
      });
    },
    /** Detail for one session, or null (server -> 404). */
    session: (id) => {
      const d = typeof id === 'string' && id ? store.detail(id) : null;
      if (!d) return null;
      const p = store.perfOf(id);
      return out({ ...d, errors: p ? p.errors : { count: 0, recent: [] } });
    },
    /** Model comparison + provider health for '?window=today|7d|30d' (anything else: 7d). */
    models: (window) => {
      const w = window === 'today' ? 'today' : window === '30d' ? 'd30' : 'd7';
      const label = w === 'd30' ? '30d' : w === 'd7' ? '7d' : 'today';
      const at = Date.now();
      return out({ window: label, rows: stats.compare(w, at), providers: stats.providerHealth(w, at) });
    },
    context: () => out(ctxTable.describe()),
    health: () => healthView(),
    pricing: () => out({
      updated: table.updated ?? null,
      providers: table.providers ?? {},
      models: table.models ?? [],
      unpriced: pricer.unpricedModels(),
      warnings: table.warnings ?? [],
      overridePath: demo ? null : '~/.config/kulis/pricing.json',
    }),
  };

  // ---- ingest ---------------------------------------------------------------
  const dirty = new Set();
  store.onChange?.((ids) => { try { for (const id of ids ?? []) dirty.add(id); } catch { /* ignore */ } });

  function ingest(events) {
    if (!events || !events.length) return;
    events = events.filter((ev) => !ev || ev.sessionId !== PSEUDO_SESSION);
    if (!events.length) return;
    const changed = store.apply(events);
    for (const id of changed) dirty.add(id);
    for (const ev of events) {
      if (ev.type === 'limits') { limits?.observe(ev); continue; }
      if (ev.type !== 'usage' || !ev.tokens) continue;
      const s = store.get(ev.sessionId);
      const model = ev.model ?? s?.model ?? null;
      const provider = ev.provider ?? s?.provider ?? null;
      const p = pricer.price({ key: ev.key, model, provider, tokens: ev.tokens, reportedCost: ev.reportedCost });
      applyCost(ev.key, ev.sessionId, p);
      const cacheSavedUsd = cacheSavingsUsd(ev.tokens, pricer.rates(model, provider));
      applyCache(ev.key, ev.sessionId, cacheSavedUsd);
      stats.addUsage({
        key: ev.key, ts: ev.ts, harness: ev.harness, provider, model, project: s?.project ?? '',
        tokens: ev.tokens, apiEquivalentUsd: p.apiEquivalentUsd, billedUsd: p.billedUsd,
        durationMs: ev.durationMs, ttftMs: ev.ttftMs, speedBasis: ev.speedBasis, stopReason: ev.stopReason,
        errorStatus: ev.errorStatus, errorText: ev.errorText, cacheSavedUsd,
      });
      limits?.addUsage({ key: ev.key, ts: ev.ts, harness: ev.harness, provider, apiEquivalentUsd: p.apiEquivalentUsd });
      dirty.add(ev.sessionId);
    }
    for (const id of changed) {
      const s = store.get(id);
      if (!s) continue;
      stats.upsertSession({ id: s.id, harness: s.harness, parentId: s.parentId, startedAt: s.startedAt, lastActivityAt: s.lastActivityAt, project: s.project });
    }
    flushDirty();
  }

  function flushDirty() {
    if (!dirty.size) return;
    const sessions = [];
    for (const id of dirty) { const s = store.get(id); if (s) sessions.push(sessionView(s)); }
    dirty.clear();
    if (sessions.length && ready) bus.emit('patch', { sessions });
  }

  const label = (id) => {
    const s = store.get(id);
    // The label feeds the native (osascript) notification, an outbound string: redact it here.
    return s ? redactor.str(`${harnessMeta(s.harness).label} · ${s.title || s.project || 'session'}`).slice(0, 80) : redactor.str(String(id));
  };

  /** Demo mode shares this Map with createDemo, which maintains {pidAlive, registryStatus} per live session. */
  const demoHints = new Map();

  function tickOnce(silent = false, offsetMs = 0) {
    let hints = demoHints;
    if (registry) {
      hints = new Map();
      try {
        for (const h of registry.liveHints() ?? []) hints.set(h.sessionId, { pidAlive: pidAlive(h.pid), registryStatus: h.registryStatus });
      } catch { /* hints are optional */ }
    }
    const transitions = store.tick(Date.now() + offsetMs, hints) ?? [];
    for (const t of transitions) dirty.add(t.id);
    // store.tick reports only 'finished' transitions, with from='idle' for sessions this process never
    // saw active (e.g. already old at startup): those must never notify.
    const finished = transitions
      .filter((t) => (t.to === 'finished' && t.from !== 'idle') || t.to === 'attention')
      .map((t) => ({ ...t, label: label(t.id) }));
    // While seeding (silent) every finish is fed to the notifier BEFORE markReady so its dedupe set remembers them.
    const seed = transitions.filter((t) => t.to === 'finished' || t.to === 'attention').map((t) => ({ ...t, label: label(t.id) }));
    const notes = notifier.observe(silent ? seed : finished) ?? [];
    for (const n of notes) bus.emit('notify', out(n));
    flushDirty();
  }

  // ---- real vs demo source ---------------------------------------------------
  let demoRun = null;
  let scanChain = Promise.resolve();
  let closed = false;
  const timers = [];

  let runScan = null;
  if (demo) {
    const d = createDemo({ seed: seed ?? 42, now: Date.now, emit: (evs) => ingest(evs), liveHints: demoHints });
    demoRun = d;
    ingest(d.history());
  } else {
    // env.vars: only the path-related variables adapters honour (XDG_*, per-tool home overrides, APPDATA).
    const vars = {};
    for (const k of ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'APPDATA', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'QWEN_HOME', 'QWEN_RUNTIME_DIR', 'GEMINI_CLI_HOME', 'COPILOT_HOME', 'FACTORY_DIR', 'GOOSE_PATH_ROOT', 'CLINE_DIR', 'CLINE_DATA_DIR']) {
      if (typeof process.env[k] === 'string' && process.env[k]) vars[k] = process.env[k];
    }
    const env = { home, platform, vars, get now() { return Date.now(); } };
    const guard = (p) => {
      for (const a of adapters) { try { assertReadable(a.id, p, env); return; } catch { /* try next adapter */ } }
      const e = new Error('path not readable by any adapter'); e.code = 'KULIS_DENIED'; throw e;
    };
    const tailer = createTailer({ guard });
    registry = createRegistry(adapters, {
      env, tailer,
      openSqlite: (p) => { guard(p); return new DatabaseSync(p, { readOnly: true }); },
    });
    runScan = (paths) => {
      scanChain = scanChain.then(async () => {
        if (closed) return;
        try { ingest(await registry.scan(paths ? { paths } : undefined)); } catch { /* registry never throws; belt and braces */ }
      });
      return scanChain;
    };
    watcher = createWatcher({
      roots: registry.roots(),
      onHint: (paths) => { runScan(paths === 'rescan' ? undefined : [...paths]); },
    });
  }

  // The server listens BEFORE the initial scan so the UI can show indexing progress.
  const server = await createServer({ port, host: '127.0.0.1', webRoot: join(REPO, 'web'), api, bus });
  onListening?.(server.port, { API_VERSION });

  if (runScan) {
    const prog = setInterval(() => bus.emit('health', healthView()), 500);
    try { await runScan(undefined); } finally { clearInterval(prog); }
    watcher.start();
  }

  // Initial state is seeded silently, then notifications are armed.
  tickOnce(true);
  // store.tick only declares 'finished' after a grace window observed across ticks; sessions that were
  // already old at startup must not flash as 'idle' for that long, so seed with one tick past the grace.
  tickOnce(true, (cfg.graceMs ?? 20000) + 1);
  ready = true;
  notifier.markReady();
  limits?.markReady(); // calibration needs the full initial scan in the ledger
  saveHistory();
  if (demoRun) {
    demoRun.start();
    tickOnce(false); // the opening scene's attention states are visible at once, not after the first timer tick
  }
  // Clients that connected while indexing get the full session list as one patch.
  bus.emit('patch', { sessions: store.list().map(sessionView) });
  bus.emit('health', healthView());

  // ---- timers ------------------------------------------------------------------
  let lastStats = '';
  let lastHealth = '';
  let lastLimits = '';
  timers.push(setInterval(() => { if (closed) return; tickOnce(false); if (!ready) bus.emit('health', healthView()); }, 1000));
  timers.push(setInterval(() => {
    if (closed) return;
    const s = JSON.stringify(stats.compute(Date.now()));
    if (s !== lastStats) { lastStats = s; bus.emit('stats', api.stats()); }
    const h = JSON.stringify({ ...healthView(), uptimeMs: 0, serverTime: 0 });
    if (h !== lastHealth) { lastHealth = h; bus.emit('health', healthView()); }
    try {
      const l = api.limits();
      const k = JSON.stringify({ ...l, generatedAt: 0 });
      if (k !== lastLimits) { lastLimits = k; bus.emit('limits', l); }
    } catch { /* limits are best-effort */ }
  }, 5000));
  // History: persisted every 10 minutes (skipped when unchanged) and once more on close.
  if (history) timers.push(setInterval(() => { if (!closed) saveHistory(); }, 600_000));
  for (const t of timers) t.unref?.();

  return {
    port: server.port,
    demo,
    async close() {
      if (closed) return;
      closed = true;
      for (const t of timers) clearInterval(t);
      demoRun?.stop();
      watcher?.stop();
      await scanChain.catch(() => {});
      saveHistory();
      await server.close();
    },
  };
}
