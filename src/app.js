/**
 * app.js - composition root. Wires adapters -> core -> server; the browser sits behind SSE.
 *
 * Invariants (for the AI maintainer):
 *  - READ-ONLY toward agent dirs: this file never writes anywhere. All transcript reads go
 *    through core/tailer (guarded by adapters/safe.assertReadable); sqlite is opened readOnly.
 *  - EVERY outbound payload (snapshot, patch, stats, health, pricing, notify) passes through
 *    the redactor (`out()` below). Never hand raw store objects to the server.
 *  - No notification may fire before the first full scan finished (notifier.markReady) and
 *    only finishes of sessions this process saw active (transition.from !== 'idle') may notify.
 *  - Cost is computed HERE (store holds tokens only): per usage key, replace semantics, so
 *    re-applied or streaming-duplicate events never double count.
 *  - Demo mode loads no adapters, touches no home dir and starts no watcher.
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
import { createRedactor } from './core/redact.js';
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
  const notifier = createNotifier({ notify: notify && !demo });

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

  // ---- views ---------------------------------------------------------------
  function sessionView(s) {
    return out({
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
      cost: costView(s.id),
    });
  }
  const harnessMeta = (id) => HARNESS_META[id] ?? { label: id, color: '#9aa3b2' };

  function totals() {
    const t = { sessions: 0, running: 0, waiting: 0, tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 }, apiEquivalentUsd: 0, billedUsd: 0 };
    for (const s of store.list()) {
      t.sessions += 1;
      if (s.status === 'running') t.running += 1;
      if (s.status === 'waiting') t.waiting += 1;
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
      uptimeMs: Date.now() - startedAt,
      showPaths,
      serverTime: Date.now(),
    });
  }

  const api = {
    snapshot: () => ({
      generatedAt: Date.now(),
      demo,
      ready,
      sessions: store.list().map(sessionView),
      totals: out(totals()),
      health: healthView(),
    }),
    stats: () => out({ ...stats.compute(Date.now()), generatedAt: Date.now() }),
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
      if (ev.type !== 'usage' || !ev.tokens) continue;
      const s = store.get(ev.sessionId);
      const model = ev.model ?? s?.model ?? null;
      const provider = ev.provider ?? s?.provider ?? null;
      const p = pricer.price({ key: ev.key, model, provider, tokens: ev.tokens, reportedCost: ev.reportedCost });
      applyCost(ev.key, ev.sessionId, p);
      stats.addUsage({
        key: ev.key, ts: ev.ts, harness: ev.harness, provider, model, project: s?.project ?? '',
        tokens: ev.tokens, apiEquivalentUsd: p.apiEquivalentUsd, billedUsd: p.billedUsd,
      });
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
      .filter((t) => t.to === 'finished' && t.from !== 'idle')
      .map((t) => ({ ...t, label: label(t.id) }));
    // While seeding (silent) every finish is fed to the notifier BEFORE markReady so its dedupe set remembers them.
    const seed = transitions.filter((t) => t.to === 'finished').map((t) => ({ ...t, label: label(t.id) }));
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
  demoRun?.start();
  // Clients that connected while indexing get the full session list as one patch.
  bus.emit('patch', { sessions: store.list().map(sessionView) });
  bus.emit('health', healthView());

  // ---- timers ------------------------------------------------------------------
  let lastStats = '';
  let lastHealth = '';
  timers.push(setInterval(() => { if (closed) return; tickOnce(false); if (!ready) bus.emit('health', healthView()); }, 1000));
  timers.push(setInterval(() => {
    if (closed) return;
    const s = JSON.stringify(stats.compute(Date.now()));
    if (s !== lastStats) { lastStats = s; bus.emit('stats', api.stats()); }
    const h = JSON.stringify({ ...healthView(), uptimeMs: 0, serverTime: 0 });
    if (h !== lastHealth) { lastHealth = h; bus.emit('health', healthView()); }
  }, 5000));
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
      await server.close();
    },
  };
}
