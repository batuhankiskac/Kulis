/**
 * app.js - composition root. Wires adapters -> core -> server; the browser sits behind SSE.
 *
 * Invariants (for the AI maintainer):
 *  - READ-ONLY toward agent dirs: all transcript reads go through core/tailer (guarded by
 *    adapters/safe.assertReadable); sqlite is opened readOnly. Kulis' own only write is core/history.js
 *    (~/.config/kulis/history.json, atomic, 0600), never in demo mode. The single agent-side write is the opt-out
 *    Claude login write-back of a renewed token (core/claude-auth.js -> core/credentials.js), see Network below.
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
 *  - Network (see README "Privacy"): the ONLY outbound calls are made by core/live-limits.js (plan-usage endpoints,
 *    with the user's own Claude/Codex login token or the OpenCode Go API key omp stores in ~/.omp/agent/agent.db,
 *    header only, never stored/logged), core/claude-auth.js (renews an
 *    EXPIRED Claude Code login with its stored refresh token at platform.claude.com and writes it back to the
 *    Keychain / ~/.claude/.credentials.json like the CLI does; Codex logins are never refreshed) and core/extras.js
 *    (anonymous: OpenRouter public prices once a day, status pages on provider error spikes). All of them go through
 *    core/net.js (https + host allowlist). Nothing is constructed in demo mode and each part has an off switch
 *    (limits.json live/network/network.claudeTokenRefresh, KULIS_LIVE_LIMITS=0, KULIS_CLAUDE_TOKEN_REFRESH=0,
 *    KULIS_NET=0). No telemetry. Child processes: native notification senders osascript / notify-send / powershell.exe (core/notifier, execFile only) and fixed /usr/bin/security calls
 *    (core/credentials: Keychain read of the Claude login, and `security -i` for the refresh write-back).
 *  - Insights (core/insights.js: same-file conflicts, stuck loops, 24 h replay ring) and the search index
 *    (core/search.js) are fed from ingest() for EVERY event right after store.apply, in memory only. Project/branch
 *    attribution (core/project.js) rides the same usage path into stats; absolute project roots stay in this
 *    closure and never reach a payload. Conflict / stuck / limit alerts go through notifier.alert (never before
 *    markReady) and the 'notify' bus.
 *  - /api/session drawer facts (drawerFacts below) shorten every edited-file path with redactor.path; the only paths
 *    kept with structure are vault-relative note paths, and only for notes present in the current vault index.
 *  - OpenRouter prices are a pricing FALLBACK only (pricer option); usage that was unpriced when it arrived is
 *    re-priced (replace-by-key) when a refresh later makes its model priceable.
 * Side effects: starts an HTTP server on 127.0.0.1, fs watchers + timers (all released by close()).
 */
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import defaultAdapters from './adapters/index.js';
import { assertReadable } from './adapters/safe.js';
import { createRegistry } from './core/registry.js';
import { createWatcher } from './core/watcher.js';
import { createTailer } from './core/tailer.js';
import { createStore, PSEUDO_SESSION } from './core/store.js';
import { mergeHints, pidAlive } from './core/liveness.js';
import { loadPricing, createPricer, matchModel } from './core/pricing.js';
import { createNotifier } from './core/notifier.js';
import { createStats } from './core/stats.js';
import { createWorkflowRuns, derivePhases, phaseEconomics } from './core/workflow-runs.js';
import { createToolHealth } from './core/tool-health.js';
import { createTestHealth } from './core/test-health.js';
import { createWasteTracker } from './core/waste.js';
import { buildTrends } from './core/trends.js';
import { createDayFeed } from './core/day-feed.js';
import { loadHiddenConfig, createHiddenFilter, filterArchivedStats, filterSessionArchive } from './core/hidden.js';
import { createRepoCommits } from './core/repo-commits.js';
import { createSessionUsage } from './core/session-usage.js';
import { createWaitTracker } from './core/waiting.js';
import { loadBudgetConfig, normalizeBudgetConfig, evaluateBudget, createBudgetAlerts } from './core/budget.js';
import { buildHotspots } from './core/hotspots.js';
import { createSessionArchive } from './core/session-archive.js';
import { createLimitHistory } from './core/limit-history.js';
import { createPriceWatch } from './core/price-watch.js';
import { loadContext, createContextTable } from './core/context.js';
import { cacheRatio, cacheSavingsUsd, contextFill } from './core/perf.js';
import { createRedactor } from './core/redact.js';
import { createLimits, loadLimitsConfig, createClaudeAccountReader, summarizeLimits, resolveNetworkSwitches, resolveClaudeTokenRefresh, limitsChangeKey } from './core/limits.js';
import { createHistory } from './core/history.js';
import { fetchJson as netFetchJson } from './core/net.js';
import { readCodexToken, readOpencodeGoKey, createClaudeCredentialStore } from './core/credentials.js';
import { createClaudeAuth } from './core/claude-auth.js';
import { createLiveLimits } from './core/live-limits.js';
import { createOpenRouterPrices, createProviderStatus } from './core/extras.js';
import { createUpdateCheck } from './core/update-check.js';
import pkg from '../package.json' with { type: 'json' };
import { readFileSync } from 'node:fs';
import { createProjectResolver } from './core/project.js';
import { createInsights } from './core/insights.js';
import { vaultRel, descendants, mergeFiles } from './core/session-facts.js';
import { createSearch } from './core/search.js';
import { createLimitAlerts, medianSessionUsd } from './core/planning.js';
import { readSetup, demoSetup } from './core/setup-status.js';
import { readVaultConfig } from './core/config.js';
import { createDemo } from './demo.js';
import { createVault } from './core/vault.js';
import { vaultRoutes } from './core/vault-routes.js';
import { createVaultWatcher } from './core/vault-watch.js';
import { demoVaultFs, DEMO_VAULT_ROOT } from './core/vault-demo.js';
import { createServer, API_VERSION } from './server.js';

const SEARCH_TEXT_MAX = 400; // = search.js CLIP
const DRAWER_FILES_MAX = 40; // edited files / vault notes listed per /api/session

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, '..');
export const VERSION = '0.1.0';

/** releasesApi from the release build's release.json, or '' (source checkouts have none). */
function bundledReleasesApi() {
  try {
    const v = JSON.parse(readFileSync(join(REPO, 'release.json'), 'utf8'))?.releasesApi;
    return typeof v === 'string' ? v.trim() : '';
  } catch { return ''; }
}
const PKG_VERSION = typeof pkg?.version === 'string' ? pkg.version : VERSION;

const HARNESS_META = {
  claude: { label: 'Claude Code', color: '#f08a5d' },
  omp: { label: 'oh-my-pi', color: '#7aa2ff' },
  codex: { label: 'Codex', color: '#4fe3b0' },
  vibe: { label: 'Mistral Vibe', color: '#ffd166' },
  agy: { label: 'Antigravity', color: '#c58bff' },
};

const num = (v) => (Number.isFinite(v) ? v : 0);
const DAY_MS = 86_400_000;
const SPIKE_WINDOW_MS = 600_000;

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
    budgetOverridePath,
    hiddenOverridePath,
    history: historyEnabled = true,
    seed,
    adapters = defaultAdapters, // test seam: replace the adapter list (e.g. to feed events the built-in adapters would clip)
    onListening,
    // Test seams: network and credential access are injectable so tests never touch the real network or logins.
    fetchImpl,
    execFileImpl,
    pidAliveImpl = pidAlive, // test seam: liveness probe for pending starts
    spawnImpl, // `security -i` for the Claude token write-back (Keychain)
    claudeCredentialStore, // replaces the Keychain/file store of the Claude login ({read, write, fitsWrite?})
    credentialReaders,
    now: clock = Date.now,
    env: envVars = process.env,
    vaultPath,
    vaultConfigPath,
    vaultOptions, // tests only: extra createVault options (fs, maxDepth) for the real (non-demo) vault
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
  const store = createStore({ cfg, redact: (t) => redactor.str(t) });
  const stats = createStats({});
  const bus = new EventEmitter();
  bus.setMaxListeners(0);

  const table = loadPricing({
    bundledPath: join(REPO, 'pricing', 'pricing.json'),
    // Demo mode touches no home file: a real override would change demo costs.
    overridePath: demo ? null : pricingOverridePath ?? join(home, '.config', 'kulis', 'pricing.json'),
  });
  /** OpenRouter (or demo) fallback price lookup; assigned below once the switches are known. */
  let priceFallback = null;
  const pricer = createPricer(table, { fallback: (m, p) => (priceFallback ? priceFallback(m, p) : null) });
  const ctxTable = createContextTable(loadContext({
    bundledPath: join(REPO, 'pricing', 'context.json'),
    overridePath: demo ? null : contextOverridePath ?? join(home, '.config', 'kulis', 'context.json'),
  }));
  const notifier = createNotifier({ notify: notify && !demo });

  // Permanent hidden projects: manual read-only config (~/.config/kulis/hidden.json); demo reads no home file.
  // Hidden events are dropped before store/stats/search (fail closed); archived cells and records are scrubbed.
  const hiddenCfg = demo
    ? { config: { projects: [], paths: [] }, warnings: [], error: null }
    : loadHiddenConfig({ overridePath: hiddenOverridePath, home });
  const hidden = createHiddenFilter(hiddenCfg.config);
  const hiddenActive = hidden.hiddenCount > 0;
  // ---- persistent history + limits -------------------------------------------
  // Loaded BEFORE the first scan so the archive and the calibration state are in place when usage arrives.
  const history = !demo && historyEnabled ? createHistory({ home }) : null;
  const saved = history ? history.load() : { stats: null, limits: null, net: null, alerts: null, budget: null, prices: null, limitSamples: null, sessions: null };
  if (saved.stats) stats.loadArchive(hiddenActive ? filterArchivedStats(saved.stats, hidden) : saved.stats);
  // Optional persisted state: compact session archive, limit-window samples, price snapshot and budget alert tracker.
  // All additive top-level keys in history.json; absent in older files (saved.* null).
  const archive = createSessionArchive({ now: clock });
  if (saved.sessions) archive.loadState(hiddenActive ? filterSessionArchive(saved.sessions, hidden) : saved.sessions);
  const limitHistory = createLimitHistory({ state: saved.limitSamples });
  const priceWatch = createPriceWatch({ state: saved.prices });
  // Budget config is a read-only user file; demo uses a synthetic one and reads no home file.
  const budgetCfg = demo
    ? normalizeBudgetConfig({ dailyUsd: 25, weeklyUsd: 80, monthlyUsd: 200 })
    : loadBudgetConfig({ overridePath: budgetOverridePath, home });
  const workflowRuns = createWorkflowRuns({ now: clock });
  const toolHealth = createToolHealth({ now: clock });
  const testHealth = createTestHealth({ now: clock });
  const waste = createWasteTracker({ now: clock });
  const repoCommits = createRepoCommits({ now: clock });
  /** Demo-only deterministic tool/test diagnostics (the public demo must not depend on real transcripts or git). */
  function seedDemoDiagnostics(at) {
    const add = (sid, harness, project, name, summary, agoMs, durMs, ok) => {
      const ts = at - agoMs;
      const callId = sid;
      const toolEv = { type: 'tool', key: `demo:diag:${callId}:t`, harness, sessionId: sid, ts, callId, tool: { name, summary } };
      const resEv = { type: 'tool_result', key: `demo:diag:${callId}:r`, harness, sessionId: sid, ts: ts + durMs, callId, ok };
      toolHealth.observe(toolEv); toolHealth.observe(resEv);
      testHealth.observe(toolEv, { project, harness }); testHealth.observe(resEv, { project, harness });
    };
    const rows = [
      ['demo:diag:a', 'claude', 'acme-api', 'Read', 'src/routes/orders.ts', 420000, 180, true],
      ['demo:diag:a2', 'claude', 'acme-api', 'Edit', 'src/routes/orders.ts', 400000, 240, true],
      ['demo:diag:a3', 'claude', 'acme-api', 'Bash', 'npm test', 390000, 38000, true],
      ['demo:diag:a4', 'claude', 'acme-api', 'mcp__github__search_issues', 'rate limit', 350000, 940, true],
      ['demo:diag:a5', 'claude', 'acme-api', 'mcp__github__search_issues', 'rate limit', 348000, 1250, false],
      ['demo:diag:a6', 'claude', 'acme-api', 'Bash', 'npm test', 330000, 21000, true],
      ['demo:diag:a7', 'omp', 'pixel-forge', 'bash', 'cargo test', 320000, 28000, true],
      ['demo:diag:a8', 'omp', 'pixel-forge', 'bash', 'cargo test', 280000, 33000, false],
      ['demo:diag:a9', 'omp', 'pixel-forge', 'mcp__postgres__query', 'select orders', 270000, 640, true],
      ['demo:diag:b1', 'codex', 'moon-cafe', 'shell', 'npm run build', 260000, 12000, true],
      ['demo:diag:b2', 'codex', 'moon-cafe', 'apply_patch', 'menu card', 250000, 310, true],
      ['demo:diag:b3', 'codex', 'moon-cafe', 'shell', 'npm test', 240000, 21000, true],
      ['demo:diag:b4', 'claude', 'acme-api', 'Bash', 'npm test', 180000, 51000, false],
      ['demo:diag:b5', 'claude', 'acme-api', 'Bash', 'npm test', 3000000, 38000, true],
      ['demo:diag:b6', 'claude', 'acme-api', 'Bash', 'npm run build', 9000000, 18000, true],
      ['demo:diag:c1', 'omp', 'pixel-forge', 'bash', 'cargo build', 5400000, 12000, true],
      ['demo:diag:c2', 'omp', 'pixel-forge', 'bash', 'cargo test', 900000, 33000, false],
      ['demo:diag:c3', 'claude', 'acme-api', 'Edit', 'src/routes/orders.ts', 170000, 220, true],
      ['demo:diag:c4', 'claude', 'acme-api', 'Read', 'package.json', 160000, 140, true],
      ['demo:diag:c5', 'claude', 'acme-api', 'Write', 'docs/pagination.md', 150000, 300, true],
    ];
    for (const r of rows) add(...r);
  }
  const usageBySession = createSessionUsage();
  const waitTracker = createWaitTracker({ now: clock });
  const limitsCfg = loadLimitsConfig({
    bundledPath: join(REPO, 'pricing', 'limits.json'),
    overridePath: limitsOverridePath ?? join(home, '.config', 'kulis', 'limits.json'),
  });
  // Which network features are on. Demo forces everything off by construction: nothing below is even constructed.
  const swCfg = resolveNetworkSwitches({ config: limitsCfg, env: envVars, demo });
  // Under `node --test` (NODE_TEST_CONTEXT is set by node itself) the real network, the real Keychain and the user's
  // real logins must never be touched by a test that merely starts the app: network features then need an injected
  // fetchImpl (and, for live limits, injected credential readers or execFileImpl).
  const underTest = !!process.env.NODE_TEST_CONTEXT;
  const sw = underTest
    ? { live: swCfg.live && !!fetchImpl && !!(credentialReaders || execFileImpl || claudeCredentialStore), prices: swCfg.prices && !!fetchImpl, status: swCfg.status && !!fetchImpl }
    : swCfg;
  // Claude token refresh writes to the user's real login store, so under test it also needs injected write I/O:
  // an injected claudeCredentialStore, or execFileImpl + spawnImpl (Keychain read + `security -i` write).
  const tokenRefresh = sw.live && resolveClaudeTokenRefresh({ config: limitsCfg, env: envVars, demo })
    && (!underTest || !!claudeCredentialStore || (!!execFileImpl && !!spawnImpl));
  const netEnv = { home, platform };
  const fetchJson = (url, o = {}) => netFetchJson(url, { ...o, fetchImpl, now: clock });
  // Optional "new version available" notice: needs KULIS_RELEASES_URL (the owner is deliberately not in tracked files),
  // is off in demo / KULIS_NET=0 (sw.status), and under test needs an injected fetchImpl (sw already encodes that).
  // The release builds carry release.json {releasesApi} next to package.json, written by setup/package.sh from the CI's
  // repository name (never tracked: see .gitignore). The env var wins so a source checkout can opt in too.
  const releasesUrl = typeof envVars.KULIS_RELEASES_URL === 'string' && envVars.KULIS_RELEASES_URL.trim()
    ? envVars.KULIS_RELEASES_URL.trim()
    : (underTest ? '' : bundledReleasesApi());
  const updateCheck = !demo && sw.status && releasesUrl
    ? createUpdateCheck({ fetchJson, now: clock, url: releasesUrl, current: PKG_VERSION })
    : null;
  const limits = demo ? null : createLimits({
    config: limitsCfg,
    state: saved.limits,
    readClaudeAccount: createClaudeAccountReader({ home, env: { home, platform } }),
  });
  // Models seen without a bundled price (or priced only by the fallback): the only ones persisted in history `net`.
  const seenUnpriced = new Map();
  /** Models currently priced only by the OpenRouter/demo fallback (shown as stats.fallbackPriced, source 'openrouter'). */
  const fallbackPriced = new Map();
  /** Raw usage events that were unpriced on arrival; re-priced when a fallback refresh makes their model priceable. */
  const unpricedEvents = [];
  const UNPRICED_EVENTS_MAX = 2000;
  const openrouter = sw.prices ? createOpenRouterPrices({ fetchJson, now: clock, cached: saved.net?.openrouter ?? null }) : null;
  if (openrouter) priceFallback = (m, p) => openrouter.lookup(m, p);
  // status text is already clipped to 200 chars by extras.js; the redactor's 160 default would cut it again.
  const providerStatus = sw.status ? createProviderStatus({ fetchJson, now: clock, redact: (t) => redactor.str(t, 200) }) : null;

  // ---- insights, search, project attribution (in-memory, fed from ingest) --------------------------------
  const dayFeed = createDayFeed({ now: clock });
  // alert(): conflict / stuck / limit notices. notifier.alert is null before markReady and for repeated keys.
  function alertNote(key, title, body) {
    const n = notifier.alert?.(key, redactor.str(String(title)), redactor.str(String(body)));
    // The notify frame shape (id, level, native) is the one the toast UI expects for every kind.
    if (n) {
      try { dayFeed.addAlert({ kind: String(key).split(':')[0].replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || 'alert', level: 'warn', at: Date.now() }); } catch { /* day feed is best effort */ }
      try { bus.emit('notify', out({ id: n.key, level: 'warn', native: false, ...n })); } catch { /* listeners are best effort */ }
    }
    return n ?? null;
  }
  const insights = createInsights({ now: clock, alert: alertNote, shorten: (p) => redactor.path(p), label: (id) => label(id) });
  // search.js clips to 400 itself; the redactor's default 160-char snippet clip would silently drop everything after char 160 from the index.
  const search = createSearch({ redact: (t) => redactor.str(t, SEARCH_TEXT_MAX), now: clock });
  const limitAlerts = createLimitAlerts({ alert: alertNote, now: clock, state: saved.alerts });
  const budgetAlerts = createBudgetAlerts({ alert: alertNote, now: clock, state: saved.budget });
  const resolver = createProjectResolver({ env: netEnv, now: clock, fsAccess: !demo });
  /** Distinct model/provider pairs used on this machine with a known list price; feeds the price watcher. */
  function usedPriceRows() {
    const seen = new Map();
    for (const s of store.list()) {
      if (!s.model) continue;
      const key = `${s.provider ?? ''}\u0000${s.model}`;
      if (seen.has(key)) continue;
      const e = matchModel(table, s.model, s.provider);
      seen.set(key, e ? { model: s.model, provider: s.provider ?? null, inputPerM: e.inputPerM, outputPerM: e.outputPerM, cacheReadPerM: Number.isFinite(e.cacheReadPerM) ? e.cacheReadPerM : null } : null);
    }
    return [...seen.values()].filter(Boolean);
  }
  const fmtRate = (v) => (Number.isFinite(v) ? `$${Number(v).toFixed(2)}` : '—');
  function checkPrices(at = Date.now()) {
    try {
      const res = priceWatch.observe(usedPriceRows(), at);
      for (const ch of res.changes) {
        const body = `${ch.model}: input ${fmtRate(ch.from.inputPerM)} → ${fmtRate(ch.to.inputPerM)}, output ${fmtRate(ch.from.outputPerM)} → ${fmtRate(ch.to.outputPerM)} per million tokens.`;
        alertNote(`price:${ch.key}:${ch.to.inputPerM}:${ch.to.outputPerM}`, 'Model price changed', body);
      }
    } catch { /* price watch is best effort */ }
  }

  function saveHistory() {
    if (!history || !ready) return false;
    try {
      let net = null;
      if (openrouter) {
        const c = openrouter.exportCache([...seenUnpriced.values()]);
        if (c && Number.isFinite(c.fetchedAt) && Object.keys(c.prices ?? {}).length) net = { openrouter: c };
      }
      const rawArchive = stats.exportArchive(Date.now());
      const rawSessions = archive.exportState();
      return history.save({
        stats: hiddenActive ? filterArchivedStats(rawArchive, hidden) : rawArchive, limits: limits.exportState(), net, alerts: limitAlerts.exportState(),
        budget: budgetAlerts.exportState(), prices: priceWatch.exportState(), limitSamples: limitHistory.exportState(),
        sessions: hiddenActive && Array.isArray(rawSessions) ? filterSessionArchive(rawSessions, hidden) : rawSessions,
      });
    } catch { return false; }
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
  /** Optional insight fields: omitted when there is nothing to say. */
  function insightFields(id) {
    const f = {};
    try {
      const c = insights.bySession(id);
      if (c && c.length) f.conflicts = c;
      const st = insights.stuck(id);
      if (st) f.stuck = { reason: st.reason, since: st.since };
    } catch { /* insights are best effort */ }
    return f;
  }
  /**
   * Drawer summary fields for /api/session: edited files of the session and its subagents (shortened paths),
   * the newest stuck episode and the edited files that are notes of the current vault index (vault-relative paths).
   */
  const DRAWER_VAULT_WAIT_MS = 1500;
  let pvPending = null;
  async function drawerFacts(id) {
    const f = {};
    try {
      const kids = descendants(id, (x) => store.get(x));
      const merged = mergeFiles(insights.files(id), kids.map((k) => insights.files(k)));
      f.stuckLast = insights.lastStuck(id);
      f.vaultNotes = [];
      const root = demo ? DEMO_VAULT_ROOT : vaultRootPath;
      const inVault = root ? merged.files.map((x) => ({ x, rel: vaultRel(x.path, root) })).filter((v) => v.rel) : [];
      // A note that is not in the visible vault index (private and hidden, or filtered out) is not named at all.
      // The root is stored as its realpath, so a note edited through another spelling of the vault (a symlinked
      // folder) does not string-match: such a path is not named when its basename is that of a hidden note. No
      // filesystem I/O here, and the vault build is awaited for at most DRAWER_VAULT_WAIT_MS (a hung mount or a huge
      // vault must not stall /api/session); without a complete view every note path fails closed (counted, not named).
      const hiddenNotes = new Set();
      if (root && vault) {
        const NOTE = /\.(md|markdown)$/i;
        // One shared request while a build is pending: polls against a hung build must not pile up waiters.
        if (!pvPending) pvPending = vault.privacyView().catch(() => null).finally(() => { pvPending = null; });
        let timer;
        const pv = await Promise.race([pvPending, new Promise((res) => { timer = setTimeout(res, DRAWER_VAULT_WAIT_MS, null); timer.unref?.(); })]);
        clearTimeout(timer);
        // With hidePrivate off nothing is private, so an incomplete view hides nothing.
        const guard = vault.hidesPrivate !== false;
        const closed = guard && (!pv || pv.truncated);
        const placed = new Set(inVault.map((v) => v.x));
        for (const v of inVault) if (NOTE.test(v.rel) && (pv ? !pv.ids.has(v.rel) : guard)) hiddenNotes.add(v.x);
        for (const x of merged.files) {
          if (placed.has(x) || typeof x.path !== 'string' || !NOTE.test(x.path)) continue;
          if (closed || (pv && pv.hiddenNames.has(x.path.split(/[\\/]/).pop().normalize('NFC').toLowerCase()))) hiddenNotes.add(x);
        }
        if (pv) f.vaultNotes = inVault.filter((v) => pv.ids.has(v.rel) && redactor.str(v.rel) === v.rel).slice(0, DRAWER_FILES_MAX).map((v) => ({ path: v.rel, edits: v.x.edits }));
      }
      const shown = merged.files.filter((x) => !hiddenNotes.has(x));
      f.files = shown.slice(0, DRAWER_FILES_MAX).map((x) => ({ path: redactor.path(x.path), edits: x.edits, sub: x.sub, lastTs: x.lastTs }));
      f.filesMore = Math.max(0, merged.files.length - f.files.length) + merged.dropped;
    } catch { /* drawer facts are best effort */ }
    return f;
  }
  function sessionView(s) {
    return out({
      ...perfFields(s),
      ...insightFields(s.id),
      id: s.id,
      harness: s.harness,
      parentId: s.parentId ?? null,
      inferredParent: !!s.inferredParent,
      project: s.project ?? '',
      cwd: s.cwd ? redactor.path(s.cwd) : null,
      model: s.model ?? parentModel(s, s.harness) ?? null,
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
      ...(s.progress ? { progress: s.progress } : {}),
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
  const OFF_LIVE = { state: 'off', lastOkAt: null, failures: 0 };
  /** Live plan-usage polling (null when off / demo). Credentials are read only inside its due polls. */
  let liveLimits = null;
  /** Claude login provider for live polling, incl. the opt-out token refresh (null when off / demo / injected reader). */
  let claudeAuth = null;
  /** True once the OpenCode Go key reader returned a key (a boolean only; the key itself is never kept here). */
  let opencodeGoKeySeen = false;

  // Setup status is read asynchronously (files only); health serves the last result.
  const SETUP_STALE_MS = 15_000;
  let setupCache = demo ? demoSetup() : null;
  // Monotonic: a wall-clock step must not freeze the refresh. One read at a time.
  let setupAt = -Infinity, setupInFlight = null;
  function refreshSetup() {
    if (demo) return Promise.resolve(setupCache);
    if (setupInFlight) return setupInFlight;
    setupAt = performance.now();
    setupInFlight = (async () => {
      await null; // the assignment above happens before any statement below can run (and clear it)
      try {
        const vs = readVaultConfig({ home, overridePath: vaultConfigPath, flag: vaultPath });
        setupCache = await readSetup({ home, pathEnv: envVars.PATH ?? envVars.Path ?? '', pathExt: envVars.PATHEXT ?? '', nodeVersion: process.versions.node, vaultStatus: { connected: vs.connected === true } });
      } catch { /* setup status is best effort */ }
      setupInFlight = null;
      return setupCache;
    })();
    return setupInFlight;
  }
  /** Setup rows change when the user installs something while Kulis runs: re-read them when older than maxAgeMs. */
  function setupFresh(maxAgeMs) {
    if (demo || performance.now() - setupAt < maxAgeMs) return Promise.resolve(setupCache);
    return refreshSetup();
  }
  if (!demo) refreshSetup();

  // Read-only notes vault: demo uses the invented in-memory vault and ignores vaultPath/vaultConfigPath.
  let vault = null;
  let vaultReason = 'none';
  let vaultRootPath = null;
  if (demo) {
    vault = createVault({ root: DEMO_VAULT_ROOT, fs: demoVaultFs() });
  } else {
    const vc = readVaultConfig({ home, overridePath: vaultConfigPath, flag: vaultPath });
    if (vc.connected) { vaultRootPath = vc.root; vault = createVault({ ...vaultOptions, root: vc.root, hidePrivate: vc.hidePrivate }); }
    else vaultReason = vc.reason;
  }
  // "Which session wrote this note": insights' per-path edits (raw absolute paths, server-side only) joined to the
  // store; rows go out through out() like every other session field. Newest first, at most 10 sessions.
  const vaultWriters = (absPaths) => {
    const by = new Map();
    for (const p of absPaths) for (const e of insights.editsOf(p)) {
      const cur = by.get(e.sid);
      if (cur) { cur.n++; if (e.ts > cur.ts) cur.ts = e.ts; } else by.set(e.sid, { ts: e.ts, n: 1 });
    }
    const rows = [];
    for (const [sid, v] of by) {
      const s = store.get(sid);
      if (s) rows.push({ id: sid, harness: s.harness, title: s.title || null, project: s.project || null, ts: v.ts, n: v.n });
    }
    return out(rows.sort((x, y) => y.ts - x.ts).slice(0, 10));
  };
  const rawRoutes = vaultRoutes(vault, { reason: vaultReason, writers: vaultWriters });
  let vaultWatcher = null;

  function healthView() {
    setupFresh(SETUP_STALE_MS); // the pushed health shows the new rows once the read finishes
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
      hidden: { configured: hidden.hiddenCount, warnings: Array.isArray(hiddenCfg.warnings) ? hiddenCfg.warnings.slice(0, 10) : [] },
      history: history ? history.status() : { state: 'off' },
      live: liveLimits ? liveLimits.status() : { claude: { ...OFF_LIVE }, codex: { ...OFF_LIVE }, 'opencode-go': { ...OFF_LIVE } },
      network: { live: sw.live, prices: sw.prices, status: sw.status },
      update: updateCheck ? updateCheck.get() : { current: VERSION, latest: null, url: null, newer: false },
      // Claude login state (enums, timestamps, one fixed warning sentence; never a token).
      claudeAuth: claudeAuth ? claudeAuth.status() : { enabled: false, source: null, tokenState: null, lastRefreshAt: null },
      providerHealth: stats.providerHealth('d7', Date.now()),
      uptimeMs: Date.now() - startedAt,
      showPaths,
      serverTime: Date.now(),
      ...(setupCache ? { setup: setupCache } : {}),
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
    if (harness === 'opencode-go') return opencodeGoKeySeen; // not a harness: the plan exists when omp holds its key
    if (!registry) return false;
    try { return registry.health().some((h) => h.id === harness && h.state !== 'absent'); } catch { return false; }
  };
  /** Typical (median) API-equivalent cost of the last 20 priced sessions per limit provider; null = unknown, never 0. */
  let medianMemo = { at: -Infinity, value: { claude: null, codex: null } };
  function medianSessions() {
    const t = Date.now();
    if (t - medianMemo.at < 30_000) return medianMemo.value;
    const value = {};
    for (const hid of ['claude', 'codex']) {
      const costs = store.list()
        .filter((s) => s.harness === hid)
        .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
        .map((s) => costBySession.get(s.id))
        .filter((c) => c && c.n.billed + c.n.notional > 0 && Number.isFinite(c.api))
        .slice(0, 20)
        .map((c) => Math.max(0, c.api));
      value[hid] = medianSessionUsd(costs);
    }
    medianMemo = { at: t, value };
    return value;
  }
  /** Limits payload with recorded window samples attached (history feed for the Limits sparklines). */
  const limitsNow = () => {
    const raw = demo ? demoRun.limits(Date.now()) : limits.compute(Date.now(), { present, medianSessionUsd: medianSessions() });
    try { limitHistory.observe(raw, Date.now()); return limitHistory.attach(raw) ?? raw; } catch { return raw; }
  };
  /** Budget evaluation for the current spend windows and the 30-day project view (read-only). */
  const budgetNow = () => {
    const sv = statsNow();
    let rows = [];
    try { rows = stats.projects('30d', Date.now()) ?? []; } catch { rows = []; }
    return evaluateBudget({ config: budgetCfg.config, windows: sv.windows, projects: rows, now: Date.now() });
  };

  const api = {
    snapshot: () => ({
      generatedAt: Date.now(),
      demo,
      ready,
      sessions: store.list().map(sessionView),
      conflicts: out(insights.conflicts(clock())),
      totals: out(totals()),
      health: healthView(),
    }),
    stats: () => out({ ...statsNow(), fallbackPriced: [...fallbackPriced.values()], generatedAt: Date.now() }),
    limits: () => out(limitsNow()),
    summary: () => {
      const t = totals();
      const attention = store.list()
        .filter((s) => s.attention && s.attention.kind !== 'tool-quiet') // soft state: never "needs you"
        .sort((a, b) => a.attention.since - b.attention.since)
        .map((s) => ({ id: s.id, label: label(s.id), kind: s.attention.kind }));
      const active = store.list()
        .filter((s) => s.status === 'running')
        .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
        .slice(0, 12)
        .map((s) => ({ id: s.id, harness: s.harness, label: label(s.id), status: s.status, kind: s.attention?.kind ?? null }));
      const today = statsNow().windows.today;
      return out({
        running: t.running,
        waiting: t.waiting,
        attention,
        active,
        today: { apiEquivalentUsd: today.apiEquivalentUsd, billedUsd: today.billedUsd, tokens: today.tokens.total },
        limits: summarizeLimits(limitsNow()),
      });
    },
    /** Detail for one session, or null (server -> 404). */
    session: async (id) => {
      const d = typeof id === 'string' && id ? store.detail(id) : null;
      if (!d) return null;
      const p = store.perfOf(id);
      const facts = await drawerFacts(id);
      return out({ ...d, usage: usageBySession.list(id), errors: p ? p.errors : { count: 0, recent: [] }, ...facts });
    },
    /** Model comparison + provider health for '?window=today|7d|30d' (anything else: 7d). */
    models: (window) => {
      const w = window === 'today' ? 'today' : window === '30d' ? 'd30' : 'd7';
      const label = w === 'd30' ? '30d' : w === 'd7' ? '7d' : 'today';
      const at = Date.now();
      return out({ window: label, rows: stats.compare(w, at), providers: stats.providerHealth(w, at) });
    },
    /** Hour-of-day activity heat map feed for the last `days` local days (1..90, default 28). */
    activity: (days) => out(stats.activity(days, Date.now())),
    /** Tool/MCP health from observed tool calls and outcomes (in-memory). */
    tools: () => out(toolHealth.snapshot(Date.now())),
    /** Test/build health from observed test/build tool outcomes (in-memory). */
    tests: () => out(testHealth.snapshot(Date.now())),
    /** Waste report: failed/retry/stuck calls over today/7d/30d plus active stuck sessions. */
    waste: () => {
      const now = Date.now();
      const snap = waste.snapshot(now);
      try {
        const list = [];
        const reasons = { repeat: 0, error: 0, burn: 0 };
        for (const s of store.list()) {
          const st = insights.stuck?.(s.id, now) ?? null;
          if (!st) continue;
          if (reasons[st.reason] !== undefined) reasons[st.reason] += 1;
          list.push({ id: s.id, reason: st.reason, since: st.since, cost: costView(s.id).apiEquivalentUsd });
        }
        list.sort((a, b) => (b.since ?? 0) - (a.since ?? 0));
        snap.stuck = { active: list.length, reasons, sessions: list.slice(0, 50) };
      } catch { /* keep tracker snapshot */ }
      return out(snap);
    },
    /** Usage trends over 30 days with 7d/30d comparisons and model movers. */
    trends: () => {
      const at = Date.now();
      return out(buildTrends(stats.daily(60, at), { at, seriesDays: 30 }));
    },
    /** Today's event feed plus today's totals and top model/harness/project. */
    today: () => {
      const at = Date.now();
      try { dayFeed.observe(store.list(), at); } catch { /* day feed is best effort */ }
      const snap = dayFeed.snapshot(at);
      const sv = statsNow();
      const w = sv.windows?.today ?? {};
      const bw = sv.byWindow?.today ?? {};
      const topOf = (rows) => {
        if (!Array.isArray(rows)) return null;
        const hit = rows.find((r) => r && typeof r.name === 'string' && r.name && (r.tokens?.total ?? 0) > 0)
          ?? rows.find((r) => r && typeof r.name === 'string' && r.name);
        return hit ? hit.name : null;
      };
      const tok = w.tokens ?? {};
      return out({
        ...snap,
        totals: {
          sessions: num(w.sessions),
          tokens: { in: num(tok.in), out: num(tok.out), cacheRead: num(tok.cacheRead), cacheWrite: num(tok.cacheWrite), total: num(tok.total) },
          apiEquivalentUsd: w.apiEquivalentUsd ?? null,
          billedUsd: w.billedUsd ?? null,
          partial: w.partial === true,
        },
        top: { model: topOf(bw.model), harness: topOf(bw.harness), project: topOf(bw.project) },
      });
    },
    /** Repo/commit timeline from local .git reflogs (no git exec), time-matched to sessions. */
    commits: () => {
      const at = Date.now();
      const projMap = new Map();
      const projectActivity = new Map();
      const sessions = [];
      for (const s of store.list()) {
        const proj = projectOf(s.id, s);
        if (!proj || hidden.isHiddenProject(proj.name)) continue;
        sessions.push({ id: s.id, harness: s.harness, projectKey: proj.key, startedAt: s.startedAt, lastActivityAt: s.lastActivityAt, status: s.status });
        const ts = Math.max(Number.isFinite(s.lastActivityAt) ? s.lastActivityAt : 0, Number.isFinite(s.startedAt) ? s.startedAt : 0);
        if (ts > (projectActivity.get(proj.key) ?? -1)) projectActivity.set(proj.key, ts);
        const root = proj.root || (demo ? `/demo/${proj.name}` : null);
        if (!projMap.has(proj.key) && root && !hidden.isHiddenCwd(root)) {
          projMap.set(proj.key, { key: proj.key, name: proj.name, root, branch: branchOf(s.id, proj) ?? null });
        }
      }
      for (const [sid, ent] of projectBySid) {
        const proj = ent?.proj;
        if (!proj || !proj.root || projMap.has(proj.key)) continue;
        if (hidden.isHiddenProject(proj.name) || hidden.isHiddenCwd(proj.root)) continue;
        const s = store.get(sid);
        const ts = s ? Math.max(Number.isFinite(s.lastActivityAt) ? s.lastActivityAt : 0, Number.isFinite(s.startedAt) ? s.startedAt : 0) : 0;
        if (ts > (projectActivity.get(proj.key) ?? -1)) projectActivity.set(proj.key, ts);
        projMap.set(proj.key, { key: proj.key, name: proj.name, root: proj.root, branch: branchOf(null, proj) ?? null });
      }
      const projects = [...projMap.values()]
        .map((p) => ({ ...p, lastTs: projectActivity.get(p.key) ?? 0 }))
        .sort((a, b) => b.lastTs - a.lastTs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .slice(0, 20);
      const readReflog = demo
        ? (root) => (typeof demoRun?.reflog === 'function' ? demoRun.reflog(root) : null)
        : (root) => resolver.readReflog(root);
      return out(repoCommits.snapshot({ at, projects, sessions, readReflog }));
    },
    /** Budget guardrail evaluation: spend vs configured budgets plus today-vs-30d anomaly. Read-only. */
    budget: () => {
      const ev = budgetNow();
      return out({
        ...ev,
        configPath: demo ? null : '~/.config/kulis/budget.json',
        warnings: Array.isArray(budgetCfg.warnings) ? budgetCfg.warnings.slice(0, 20) : [],
      });
    },
    /** Current waiting room queue plus wait-time metrics observed while Kulis runs. */
    waiting: () => out(waitTracker.snapshot(store.list(), clock())),
    /** Workflow/team runs observed from plan events, joined with the current session snapshot. */
    runs: () => {
      const now = Date.now();
      const runs = [];
      for (const r of workflowRuns.list()) {
        const s = store.get(r.sessionId);
        if (!s) continue;
        const done = r.done || s.status === 'finished';
        const runState = { ...r, done };
        const phases = derivePhases(runState);
        const f = insightFields(r.sessionId);
        runs.push({
          phaseEconomics: phaseEconomics(runState, usageBySession.list(r.sessionId)),
          key: r.key, sessionId: r.sessionId, harness: s.harness, runId: r.runId,
          label: label(r.sessionId), title: s.title ?? null, project: s.project ?? null, model: s.model ?? null,
          sessionStatus: s.status, done, current: r.current, phases,
          agents: r.agents.map((a) => ({ label: a.label || a.id || 'agent', phase: a.phase, active: a.active, startedAt: a.startedAt, resultAt: a.resultAt })),
          agentsTotal: r.agents.length,
          startedAt: r.startedAt, lastTs: r.lastTs, endedAt: r.endedAt,
          durationMs: Math.max(0, (r.endedAt ?? (s.status === 'finished' ? s.lastActivityAt : now)) - r.startedAt),
          cost: costView(r.sessionId),
          stuck: f.stuck ?? null,
          conflictCount: Array.isArray(f.conflicts) ? f.conflicts.length : 0,
        });
      }
      return out({ generatedAt: now, runs });
    },
    /** Per-file edit hotspots for one project key (current scan window). */
    hotspots: (rawKey) => {
      if (typeof rawKey !== 'string' || !rawKey || rawKey.length > 300) return null;
      const sessions = [];
      for (const s of store.list()) {
        const proj = projectOf(s.id, s);
        if (proj && proj.key === rawKey) sessions.push({ id: s.id, harness: s.harness });
      }
      if (!sessions.length) return out({ key: rawKey, files: [], totalFiles: 0, truncated: false });
      const conflicts = typeof insights.rawConflicts === 'function' ? insights.rawConflicts(clock()) : [];
      const res = buildHotspots({ sessions, filesOf: (sid) => insights.files(sid), conflicts, shorten: (p) => redactor.path(p), maxFiles: 120 });
      return out({ key: rawKey, ...res });
    },
    /** Persistent compact session summaries kept beyond harness retention (no prompts, titles or paths). */
    archive: (days) => {
      const raw = days === null || days === undefined || (typeof days === 'string' && days.trim() === '') ? NaN : Number(days);
      const n = Number.isFinite(raw) ? Math.min(400, Math.max(1, Math.floor(raw))) : 30;
      return out({ days: n, sessions: archive.list({ days: n, at: clock(), limit: 200 }) });
    },
    context: () => out(ctxTable.describe()),
    health: async () => { await setupFresh(2000); return healthView(); },
    rawRoutes,
    setup: async () => out(await refreshSetup() ?? { rows: [] }),
    /** Per repo and branch API-equivalent cost for 'today' | '7d' | '30d' | 'all' (anything else: 7d). */
    projects: (range) => {
      const r = ['today', '7d', '30d', 'all'].includes(range) ? range : '7d';
      return out({ range: r, projects: stats.projects(r, Date.now()) });
    },
    /** Full-text search over indexed transcript text. Bad queries (length outside 2..200) -> {error:'bad_query'} (400). */
    search: (q, limit) => {
      const text = typeof q === 'string' ? q.trim() : '';
      if (text.length < 2 || text.length > 200) return { error: 'bad_query' };
      const lim = limit !== null && limit !== undefined && !(typeof limit === 'string' && limit.trim() === '') && Number.isFinite(Number(limit)) ? Math.min(50, Math.max(1, Math.floor(Number(limit)))) : 50;
      return out(search.query(text, { limit: lim, budgetMs: 150 }));
    },
    /** Reconstructed agent activity for [from,to] sampled every `step` ms; span <= 24 h, step >= 5 s, <= 720 frames. */
    replay: (from, to, step) => {
      const t = Date.now();
      const num = (v, d) => (v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || !Number.isFinite(Number(v)) ? d : Number(v));
      let b = num(to, t);
      b = Math.min(b, t);
      let a = num(from, b - DAY_MS);
      a = Math.max(a, b - DAY_MS);
      if (a > b) a = b;
      let st = Math.floor(num(step, 60_000));
      st = Math.max(5000, st, Math.ceil((b - a) / 720));
      return out({ from: a, to: b, step: st, frames: insights.replay(a, b, st) });
    },
    /** Status-page summaries ({anthropic?, openai?}); empty until a provider error spike triggered a fetch. */
    providerStatus: () => out(demo ? demoRun.providerStatus(Date.now()) : providerStatus ? providerStatus.get() : {}),
    pricing: () => out({
      updated: table.updated ?? null,
      providers: table.providers ?? {},
      models: table.models ?? [],
      unpriced: pricer.unpricedModels(),
      fallback: openrouter || demo ? { source: 'openrouter', ...(openrouter ? openrouter.status() : { state: 'demo', fetchedAt: null }) } : null,
      warnings: table.warnings ?? [],
      overridePath: demo ? null : '~/.config/kulis/pricing.json',
    }),
  };

  // ---- ingest ---------------------------------------------------------------
  /** Sessions whose cwd/project/parent is permanently hidden (hidden.json): their events never reach store/stats/search. */
  const hiddenSessions = new Set();
  const hiddenLiveProjects = new Set();
  const hiddenCwdMemo = new Map();
  function cwdIsHidden(cwd) {
    if (!hiddenActive || typeof cwd !== 'string' || !cwd) return false;
    if (hiddenCwdMemo.has(cwd)) return hiddenCwdMemo.get(cwd);
    let hit = false;
    try {
      if (hidden.isHiddenCwd(cwd)) hit = true;
      else {
        const proj = demo ? demoRun?.projectOf?.(cwd) : resolver.resolveProject(cwd);
        hit = !!(proj && hidden.isHiddenProject(proj.name));
      }
    } catch { hit = false; }
    if (hiddenCwdMemo.size >= 2000) hiddenCwdMemo.delete(hiddenCwdMemo.keys().next().value);
    hiddenCwdMemo.set(cwd, hit);
    return hit;
  }
  function filterHiddenEvents(events, newlyHidden) {
    if (!hiddenActive) return events;
    const queue = [];
    const mark = (sid) => {
      if (!sid || hiddenSessions.has(sid)) return;
      hiddenSessions.add(sid);
      if (Array.isArray(newlyHidden)) newlyHidden.push(sid);
      queue.push(sid);
    };
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      const sid = typeof ev.sessionId === 'string' ? ev.sessionId : null;
      if (!sid) continue;
      if (cwdIsHidden(ev.cwd)) mark(sid);
      else if (typeof ev.parentSessionId === 'string' && hiddenSessions.has(ev.parentSessionId)) mark(sid);
      else {
        const known = store.get(sid);
        if (known && (cwdIsHidden(known.cwd) || (known.parentId && hiddenSessions.has(known.parentId)))) mark(sid);
      }
    }
    for (let qi = 0; qi < queue.length && qi < 2000; qi++) {
      const sid = queue[qi];
      const known = store.get(sid);
      if (known && Array.isArray(known.children)) for (const cid of known.children) mark(cid);
      if (typeof store.parkedChildren === 'function') {
        try { for (const cid of store.parkedChildren(sid)) mark(cid); } catch { /* best effort */ }
      }
      for (const ev of events) {
        if (ev && typeof ev === 'object' && ev.parentSessionId === sid) mark(ev.sessionId);
      }
    }
    if (hiddenSessions.size > 50000) while (hiddenSessions.size > 40000) hiddenSessions.delete(hiddenSessions.values().next().value);
    return events.filter((ev) => !(ev && typeof ev === 'object' && typeof ev.sessionId === 'string' && hiddenSessions.has(ev.sessionId)));
  }
  /** Remove a session that was learned to belong to a hidden project after earlier events already reached memory. */
  function purgeHiddenSession(id) {
    try {
      const s = store.get(id);
      if (s && typeof s.project === 'string' && s.project) {
        if (s.project !== 'unknown') {
          hiddenLiveProjects.add(s.project);
          if (hiddenLiveProjects.size > 400) hiddenLiveProjects.delete(hiddenLiveProjects.values().next().value);
        }
        try { testHealth.forgetProject?.(s.project); } catch { /* best effort */ }
      }
      // Edit conflicts and replay frames still name the session's files (only a session the store knew has any).
      if (s) insights.forget(id);
      forgetSessionData(id);
      // A client that already shows the session drops it now, not at its next reconnect.
      if (ready) bus.emit('patch', { sessions: [], removed: [id] });
    } catch { /* hiding must never break ingest */ }
  }
  /** Drop every in-memory trace of one session (store, stats, search, archive, feeds, caches). Never throws. */
  function forgetSessionData(id) {
    try {
      try { store.forget?.(id); } catch { /* best effort */ }
      try { stats.forgetSession?.(id); } catch { /* best effort */ }
      // Drop the 2 s stats/summary caches so no hidden session survives in the next response.
      statsMemo = { at: -Infinity, value: null };
      medianMemo = { at: -Infinity, value: { claude: null, codex: null } };
      try { search.forgetSession?.(id); } catch { /* best effort */ }
      try { archive.forget?.(id); } catch { /* best effort */ }
      try { dayFeed.forgetSession?.(id); } catch { /* best effort */ }
      try { waste.forgetSession?.(id); } catch { /* best effort */ }
      branchHints.delete(id);
      projectBySid.delete(id);
      dirty.delete(id);
      costBySession.delete(id);
    } catch { /* forgetting must never break ingest */ }
  }
  const dirty = new Set();
  store.onChange?.((ids) => { try { for (const id of ids ?? []) dirty.add(id); } catch { /* ignore */ } });

  /** sid -> latest branch hint seen on any event (claude gitBranch, codex git.branch). Memory only. */
  const branchHints = new Map();
  /** sid -> {cwd, proj:{key,name,root}|null}; re-resolved when the session's cwd changes. */
  const projectBySid = new Map();
  function projectOf(sid, s) {
    const cwd = s?.cwd;
    if (!cwd) return null;
    const c = projectBySid.get(sid);
    if (c && c.cwd === cwd) return c.proj;
    let proj = null;
    try { proj = demo ? demoRun.projectOf(cwd) : resolver.resolveProject(cwd); } catch { proj = null; }
    projectBySid.set(sid, { cwd, proj });
    return proj;
  }
  function branchOf(sid, proj) {
    const hint = branchHints.get(sid) ?? null;
    if (demo || !proj?.root) return hint;
    try { return resolver.resolveBranch(proj.root, hint) ?? hint; } catch { return hint; }
  }

  /** Recent provider-error timestamps per provider id (10 min), for the status-page spike trigger. */
  const recentErrors = new Map();
  function noteError(provider, ts) {
    if (!provider || !Number.isFinite(ts)) return;
    let a = recentErrors.get(provider);
    if (!a) recentErrors.set(provider, (a = []));
    a.push(ts);
    const cut = Date.now() - SPIKE_WINDOW_MS;
    while (a.length && a[0] < cut) a.shift();
    if (a.length > 200) a.splice(0, a.length - 200);
  }
  const errorCount = (provider) => {
    const a = recentErrors.get(provider);
    if (!a) return 0;
    const cut = Date.now() - SPIKE_WINDOW_MS;
    return a.filter((t) => t >= cut).length;
  };

  /** usage key -> event of a model-less subagent whose parent's model is not known yet (see applyUsageEvent). */
  const orphanUsage = new Map();
  const ORPHAN_MAX = 2000;
  /** Model of the parent session when it runs on the same harness (a subagent of another tool is not inferred). */
  function parentModel(s, harness) {
    const par = s?.parentId ? store.get(s.parentId) : null;
    return par && par.harness === harness && typeof par.model === 'string' && par.model ? par.model : null;
  }
  function retryOrphans() {
    for (const ev of [...orphanUsage.values()]) {
      const s = store.get(ev.sessionId);
      if (s?.model || parentModel(s, ev.harness)) applyUsageEvent(ev);
    }
  }

  /** Price one usage event and feed cost, cache, stats (with project/branch) and the limits ledger. Replace-by-key. */
  function applyUsageEvent(ev) {
    // The store counts a message copied into several sessions (forks) once, for one owner: cost, cache and stats
    // follow that owner instead of whichever copy was read last.
    const owner = ev.key ? store.usageOwner?.(ev.key) : null;
    if (owner && owner !== ev.sessionId) return;
    // The store drops a stale replay (an older snapshot of the same message): so must cost, stats and limits.
    const keptTs = ev.key ? store.usageTs?.(ev.key) : null;
    // Compared as the store saw it: a far-future stamp is clamped there before its own stale check.
    if (Number.isFinite(keptTs) && Number.isFinite(ev.ts) && (store.clampTs?.(ev.ts, ev.sessionId) ?? ev.ts) < keptTs) return;
    const s = store.get(ev.sessionId);
    const inherited = ev.model || s?.model ? null : parentModel(s, ev.harness);
    const model = ev.model ?? s?.model ?? inherited;
    const provider = ev.provider ?? s?.provider ?? null;
    const p = pricer.price({ key: ev.key, model, provider, tokens: ev.tokens, reportedCost: ev.reportedCost });
    // A subagent whose harness never names its model (Vibe child-* sessions) is priced at its parent's model; until
    // the parent's model is known (files are read in any order) it waits in orphanUsage and is retried per batch.
    if (!model && s?.parentId && orphanUsage.size < ORPHAN_MAX) orphanUsage.set(ev.key, ev); else orphanUsage.delete(ev.key);
    if (model && (p.basis === 'unpriced' || p.source === 'openrouter') && seenUnpriced.size < 200) seenUnpriced.set(`${model}\u0000${provider ?? ''}`, { model, provider });
    if (model && p.source === 'openrouter' && fallbackPriced.size < 200) fallbackPriced.set(`${model}\u0000${provider ?? ''}`, { model, provider, source: 'openrouter' });
    if (p.basis === 'unpriced' && openrouter && unpricedEvents.length < UNPRICED_EVENTS_MAX) unpricedEvents.push(ev);
    applyCost(ev.key, ev.sessionId, p);
    const cacheSavedUsd = cacheSavingsUsd(ev.tokens, pricer.rates(model, provider));
    applyCache(ev.key, ev.sessionId, cacheSavedUsd);
    const proj = projectOf(ev.sessionId, s);
    try {
      usageBySession.record({
        key: ev.key, sid: ev.sessionId, ts: ev.ts, model, provider, tokens: ev.tokens,
        apiEquivalentUsd: p.apiEquivalentUsd, billedUsd: p.billedUsd, basis: p.basis,
        durationMs: ev.durationMs, ttftMs: ev.ttftMs,
      });
    } catch { /* session usage ring is best effort */ }
    const projectName = proj?.name ?? s?.project ?? '';
    stats.addUsage({
      key: ev.key, ts: ev.ts, harness: ev.harness, provider, model, project: projectName, sessionId: ev.sessionId ?? null,
      tokens: ev.tokens, apiEquivalentUsd: p.apiEquivalentUsd, billedUsd: p.billedUsd,
      durationMs: ev.durationMs, ttftMs: ev.ttftMs, speedBasis: ev.speedBasis, stopReason: ev.stopReason,
      errorStatus: ev.errorStatus, errorText: ev.errorText, cacheSavedUsd,
      ...(proj ? { projectKey: proj.key, projectName: proj.name, branch: branchOf(ev.sessionId, proj) ?? undefined } : {}),
    });
    limits?.addUsage({ key: ev.key, ts: ev.ts, harness: ev.harness, provider, apiEquivalentUsd: p.apiEquivalentUsd });
    try {
      const st = insights.stuck ? insights.stuck(ev.sessionId, Date.now()) : null;
      waste.observe({
        key: ev.key, sid: ev.sessionId, ts: ev.ts, harness: ev.harness, model, provider,
        project: projectName || null, tokens: ev.tokens, apiEquivalentUsd: p.apiEquivalentUsd,
        billedUsd: p.billedUsd, basis: p.basis, stopReason: ev.stopReason,
        errorStatus: ev.errorStatus, errorText: ev.errorText, stuck: st,
      });
    } catch { /* waste report is best effort */ }
    if (ev.errorStatus || ev.stopReason === 'error') noteError(provider, ev.ts);
    dirty.add(ev.sessionId);
  }

  /** insights + search + branch hints for one event; never throws. `touched` collects sessions whose flags may change. */
  function observeEvent(ev, touched) {
    try {
      if (typeof ev.branch === 'string' && ev.branch) {
        if (branchHints.size > 5000 && !branchHints.has(ev.sessionId)) branchHints.delete(branchHints.keys().next().value);
        branchHints.set(ev.sessionId, ev.branch);
      }
      const s = store.get(ev.sessionId);
      insights.observe(ev, s ? { harness: s.harness, parentId: s.parentId ?? null } : undefined);
      search.index(ev, { harness: ev.harness, project: s?.project ?? '' });
      workflowRuns.observe(ev);
      // Without a cwd we cannot prove the session is not hidden: keep global tool health free of it.
      if (!(hiddenActive && !s?.cwd)) toolHealth.observe(ev);
      testHealth.observe(ev, { project: s?.project ?? null, harness: s?.harness ?? ev.harness ?? null });
      if (ev.type === 'tool' || ev.type === 'tool_error' || ev.type === 'exit' || ev.type === 'end') {
        touched.add(ev.sessionId);
        if (ev.tool?.files?.length) for (const c of insights.bySession(ev.sessionId)) touched.add(c.peer);
      }
    } catch { /* insights and search are best effort */ }
  }

  function ingest(events) {
    if (!events || !events.length) return;
    const newlyHidden = [];
    events = filterHiddenEvents(events, newlyHidden);
    for (const id of newlyHidden) purgeHiddenSession(id);
    events = events.filter((ev) => !ev || ev.sessionId !== PSEUDO_SESSION);
    if (!events.length) return;
    const changed = store.apply(events);
    for (const id of changed) dirty.add(id);
    const touched = new Set();
    for (const ev of events) {
      if (ev && ev.type !== 'limits') observeEvent(ev, touched);
    }
    for (const id of touched) dirty.add(id);
    for (const ev of events) {
      if (!ev) continue;
      if (ev.type === 'limits') { limits?.observe(ev); continue; }
      if (ev.type !== 'usage' || !ev.tokens) continue;
      applyUsageEvent(ev);
    }
    if (orphanUsage.size) retryOrphans();
    for (const id of changed) {
      const s = store.get(id);
      if (!s) continue;
      stats.upsertSession({ id: s.id, harness: s.harness, parentId: s.parentId, startedAt: s.startedAt, lastActivityAt: s.lastActivityAt, project: s.project });
    }
    flushDirty();
  }

  /** Compact session summary for the persistent archive; numbers and folder names only, never prompts or paths. */
  function noteArchive(s) {
    if (!s || (hiddenActive && hiddenSessions.has(s.id)) || pendingLive.has(s.id)) return;
    const t = s.tokens ?? {};
    const c = costView(s.id);
    const proj = projectOf(s.id, s);
    archive.upsert({
      id: s.id, harness: s.harness, model: s.model ?? null, project: s.project ?? null,
      ...(proj?.key ? { projectKey: proj.key } : {}),
      startedAt: s.startedAt, lastActivityAt: s.lastActivityAt,
      tokens: { in: t.in, out: t.out, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite },
      apiEquivalentUsd: c.basis === 'none' || c.basis === 'unpriced' ? null : c.apiEquivalentUsd,
      billedUsd: c.billedUsd, basis: c.basis, partial: c.partial,
    });
  }

  function flushDirty() {
    if (!dirty.size) return;
    const sessions = [];
    for (const id of dirty) { const s = store.get(id); if (s) { sessions.push(sessionView(s)); try { noteArchive(s); } catch { /* archive is best effort */ } } }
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

  // ---- pending starts: agent processes that run but have written no transcript yet ----------------------------
  // omp writes a new session file only after the first model answer, so a run stuck on a slow or dead model was
  // invisible. registry.pendingStarts() lists such processes (omp: ~/.omp/debug/<pid>.ready with no paired session
  // file). Each live one is shown as a synthetic running session "<harness>:start:<pid>:<startedAt>" with no tokens; it
  // is never archived, and it is dropped everywhere (with a removal patch) once its transcript appears or the pid dies.
  const pendingLive = new Map(); // id -> pid
  const PENDING_TITLE = 'Started, no transcript yet (waiting for the first model answer)';
  function syncPendingStarts(hints) {
    if (!registry || typeof registry.pendingStarts !== 'function') return;
    let list = [];
    try { list = registry.pendingStarts() ?? []; } catch { list = []; }
    const seen = new Set();
    const events = [];
    for (const p of list) {
      if (!p || !pidAliveImpl(p.pid)) continue;
      const id = `${p.harness}:start:${p.pid}:${p.startedAt}`;
      seen.add(id);
      if (hiddenActive && hiddenSessions.has(id)) continue;
      hints.set(id, { pidAlive: true, registryStatus: 'busy' });
      if (!pendingLive.has(id)) {
        pendingLive.set(id, p.pid);
        events.push({ key: `${id}:session`, harness: p.harness, sessionId: id, ts: p.startedAt, type: 'session', title: PENDING_TITLE, ...(p.cwd ? { cwd: p.cwd } : {}) });
      }
    }
    for (const id of [...pendingLive.keys()]) {
      if (seen.has(id)) continue;
      pendingLive.delete(id);
      const known = !!store.get(id);
      forgetSessionData(id);
      if (known && ready) bus.emit('patch', { sessions: [], removed: [id] });
    }
    if (events.length) ingest(events);
  }

  function tickOnce(silent = false, offsetMs = 0) {
    let hints = demoHints;
    if (registry) {
      try {
        hints = mergeHints(registry.liveHints());
      } catch {
        hints = new Map(); /* hints are optional */
      }
      try { syncPendingStarts(hints); } catch { /* pending starts are best effort */ }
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
    // Observe waiting episodes only once the initial scan is complete: pre-ready attention states belong to
    // history, not to this run's wait metrics.
    if (ready) { try { waitTracker.observe(store.list(), Date.now()); } catch { /* waiting room is best effort */ } }
    flushDirty();
  }

  // ---- real vs demo source ---------------------------------------------------
  let demoRun = null;
  let scanChain = Promise.resolve();
  let closed = false;
  let closing = null; // the shutdown promise, shared by every close() caller
  const timers = [];

  let runScan = null;
  if (demo) {
    const d = createDemo({ seed: seed ?? 42, now: Date.now, emit: (evs) => ingest(evs), liveHints: demoHints });
    demoRun = d;
    const demoPrices = d.openrouterPrices();
    priceFallback = (m) => demoPrices[m] ?? null; // synthetic public-catalog price; demo never constructs a network client
    ingest(d.history());
    seedDemoDiagnostics(Date.now());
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
    // One scan at a time, and requests that arrive meanwhile merge into ONE follow-up (paths unioned, a full
    // rescan supersedes them): a scan slower than the hint interval must not pile up a queue of repeats.
    let pendingAll = false, running = false;
    const pendingPaths = new Set();
    let waiters = [];
    const pump = async () => {
      running = true;
      while (pendingAll || pendingPaths.size) {
        const all = pendingAll, ps = [...pendingPaths], ws = waiters;
        pendingAll = false; pendingPaths.clear(); waiters = [];
        if (!closed) { try { ingest(await registry.scan(all ? undefined : { paths: ps })); } catch { /* registry never throws; belt and braces */ } }
        for (const w of ws) w();
      }
      running = false;
    };
    runScan = (paths) => {
      const done = new Promise((res) => {
        if (paths) for (const p of paths) pendingPaths.add(p); else pendingAll = true;
        waiters.push(res);
      });
      if (!running) scanChain = pump();
      return done;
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

  if (vault && !demo) {
    try { vaultWatcher = createVaultWatcher({ root: vaultRootPath, vault, onRev: (p) => bus.emit('vault', p) }); } catch { /* live update is best effort */ }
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
  // Network features start only now (after the first full scan), never in demo. Each poll is throttled and
  // backed off inside live-limits / extras; the 60 s timer below only asks whether one is due.
  const reader = (kind) => {
    const injected = credentialReaders?.[kind];
    if (kind === 'opencode-go') {
      // Under test only an injected reader may run: the real ~/.omp/agent/agent.db is never opened by a test.
      const read = typeof injected === 'function' ? injected : underTest ? async () => null : () => readOpencodeGoKey({ env: netEnv, home });
      return async () => {
        const k = await read();
        if (k) opencodeGoKeySeen = true; // only the fact; the key goes straight back to live-limits
        return k;
      };
    }
    if (typeof injected === 'function') return injected;
    if (kind === 'codex') return () => readCodexToken({ env: netEnv, home, now: clock });
    // Claude: the login goes through claude-auth (renews an expired token when tokenRefresh is on). Under test
    // without an injected store or execFileImpl there is no reader at all, so the real Keychain is never asked.
    const store = claudeCredentialStore ?? (underTest && !execFileImpl ? null : createClaudeCredentialStore({ platform, execFileImpl, spawnImpl, env: netEnv, home }));
    if (!store) return async () => null;
    claudeAuth = createClaudeAuth({ now: clock, store, fetchJson, refresh: tokenRefresh });
    return claudeAuth.getToken;
  };
  if (!demo && sw.live) {
    liveLimits = createLiveLimits({
      now: clock,
      fetchJson,
      readClaudeToken: reader('claude'),
      readCodexToken: reader('codex'),
      readOpencodeGoKey: reader('opencode-go'),
      enabled: { claude: true, codex: true, 'opencode-go': true },
      onReading: (provider, reading, at) => {
        if (limits.ingestLive(provider, reading, at)) {
          try { bus.emit('limits', api.limits()); } catch { /* limits are best-effort */ }
        }
      },
    });
  }
  /** Re-price usage that arrived unpriced once a fallback refresh may have made its model priceable. */
  function repriceUnpriced() {
    if (!openrouter || !unpricedEvents.length) return;
    const list = unpricedEvents.splice(0);
    for (const ev of list) {
      const s = store.get(ev.sessionId);
      const m = ev.model ?? s?.model ?? null;
      const pr = ev.provider ?? s?.provider ?? null;
      if (m && openrouter.lookup(m, pr)) applyUsageEvent(ev); else unpricedEvents.push(ev);
    }
    statsMemo = { at: -Infinity, value: null };
    flushDirty();
  }
  async function extrasTick() {
    try {
      if (openrouter && (pricer.unpricedModels().length || unpricedEvents.length)) {
        const before = openrouter.status().fetchedAt;
        await openrouter.refresh();
        if (!closed && openrouter.status().fetchedAt !== before) repriceUnpriced();
      }
      if (providerStatus && !closed) {
        for (const prov of ['anthropic', 'openai']) await providerStatus.maybeFetch(prov, errorCount(prov));
      }
    } catch { /* extras are best effort */ }
    if (updateCheck && !closed) await updateCheck.maybeFetch(); // once per 24 h, silent
  }
  const networkTick = () => (closed ? Promise.resolve() : Promise.all([liveLimits ? liveLimits.pollAll() : null, extrasTick()]).then(() => {}, () => {}));
  const firstNetworkPoll = !demo ? networkTick() : Promise.resolve();
  if (demoRun) {
    demoRun.start();
    tickOnce(false); // the opening scene's attention states are visible at once, not after the first timer tick
  }
  // Clients that connected while indexing get the full session list as one patch.
  bus.emit('patch', { sessions: store.list().map(sessionView) });
  bus.emit('health', healthView());

  // ---- timers ------------------------------------------------------------------
  let lastStats = '';
  let lastStatsRef = null;
  let lastHealth = '';
  let lastLimits = '';
  let lastPriceCheck = Date.now();
  // First price snapshot after the initial scan: records current list prices without alerting, later changes notify.
  if (!demo) { try { checkPrices(); } catch { /* best effort */ } }
  // Seed the budget alert tracker separately from the periodic ticker so an already-crossed budget alerts once ready.
  if (!demo) { try { const l = api.limits(); limitAlerts.observe(l); budgetAlerts.observe(budgetNow(), Date.now()); } catch { /* best effort */ } }
  timers.push(setInterval(() => { if (closed) return; tickOnce(false); if (!ready) bus.emit('health', healthView()); }, 1000));
  timers.push(setInterval(() => {
    if (closed) return;
    const sv = stats.compute(Date.now());
    try {
      const feedAt = Date.now();
      dayFeed.observe(store.list(), feedAt);
      dayFeed.observeRecords(statsNow().records, feedAt);
    } catch { /* day feed is best effort */ }
    if (sv !== lastStatsRef) {
      lastStatsRef = sv; // memoized per (version, day): stringify only when it was recomputed
      const s = JSON.stringify(sv);
      if (s !== lastStats) { lastStats = s; bus.emit('stats', api.stats()); }
    }
    const h = JSON.stringify({ ...healthView(), uptimeMs: 0, serverTime: 0 });
    if (h !== lastHealth) { lastHealth = h; bus.emit('health', healthView()); }
    try {
      const l = api.limits();
      const k = limitsChangeKey(l);
      if (k !== lastLimits) { lastLimits = k; bus.emit('limits', l); }
      limitAlerts.observe(l);
    } catch { /* limits are best-effort */ }
    try { budgetAlerts.observe(budgetNow(), Date.now()); } catch { /* budget alerts are best effort */ }
    try { if (Date.now() - lastPriceCheck >= 300_000) { lastPriceCheck = Date.now(); checkPrices(Date.now()); } } catch { /* price watch is best effort */ }
    refreshInsightFlags();
  }, 5000));
  // Network: one unref'd 60 s timer asks live-limits / extras whether a poll is due (they enforce 5 min / 24 h themselves).
  if (!demo) timers.push(setInterval(() => { void networkTick(); }, 60_000));
  // Conflicts expire and loops clear without any event: re-emit the sessions whose insight flags changed.
  const flagMemo = new Map();
  function refreshInsightFlags() {
    try {
      for (const s of store.list()) {
        const f = insightFields(s.id);
        const sig = Object.keys(f).length ? JSON.stringify(f) : '';
        if ((flagMemo.get(s.id) ?? '') === sig) continue;
        if (sig) flagMemo.set(s.id, sig); else flagMemo.delete(s.id);
        dirty.add(s.id);
      }
      flushDirty();
    } catch { /* best effort */ }
  }
  // History: persisted every 10 minutes (skipped when unchanged) and once more on close.
  if (history) timers.push(setInterval(() => { if (!closed) saveHistory(); }, 600_000));
  for (const t of timers) t.unref?.();

  return {
    port: server.port,
    demo,
    /** Resolves when the first network poll round finished (tests; never rejects). */
    livePoll: firstNetworkPoll,
    /** Every caller waits for the one shutdown: the first to return ends the process, history save included. */
    close() {
      closing ??= (async () => {
        closed = true;
        for (const t of timers) clearInterval(t);
        demoRun?.stop();
        watcher?.stop();
        vaultWatcher?.close();
        await scanChain.catch(() => {});
        saveHistory();
        await server.close();
        await claudeAuth?.close(); // a running token refresh must reach the store
      })();
      return closing;
    },
  };
}
