/**
 * demo.js - deterministic synthetic scenario for `--demo`, screenshots and tests.
 *
 * Maintainer notes (invariants):
 *  - No fs, no os, no process.env, no home-directory access. Everything is fictional (/home/demo/...).
 *  - Deterministic: history() depends only on (seed, now() sampled ONCE at createDemo). Live ticks use a
 *    second PRNG stream (seed + 1) and the injected now() for timestamps only.
 *  - history(): ~30 days of finished sessions (claude trees with 3-6 sidechains, omp, an omp+NVIDIA NIM
 *    free agent, codex, vibe). Every history session ends >= 6 min before t0 so it reads as finished.
 *    Streak shape: always active for the last 9 days, quiet gaps further back.
 *  - start(): emits the live opening scene synchronously (claude orchestrator + 3-6 subagents, omp, NIM
 *    agent, codex, vibe), then ticks every intervalMs: activity, occasional 'waiting', finishes and
 *    replacement spawns. Timer is unref'd; stop() clears it. step() advances one tick by hand (tests).
 *  - Bounded live scene: at most DEMO_LIVE_CAP demo-driven live sessions (+3 attention-scene ones). Finished
 *    subagents and most roots emit an 'exit' marker so the store finishes them at once; at most LINGER_MAX ended
 *    roots linger as "waiting for you" and are exited ~2 min later. Without this the store's 5-minute
 *    waiting/idle window let ended sessions pile up into 100+ "live" ones.
 *  - A subagent spawn is preceded by the parent's own 'Task <short title>' tool call (the Stage's delegation cue).
 *    Live ticks use liveTool (richer tool mix: read, search, edit, shell, web, todo); history keeps em.tool so the
 *    30-day history stream is unchanged.
 *  - liveHints (optional Map-like): demo sets {pidAlive:true, registryStatus:'busy'|'waiting'} for live
 *    sessions and deletes the entry when a session ends, so the store's liveness sees them as alive.
 *  - Events are NormalizedEvents (see docs/ADAPTERS.md). Keys are deterministic per session + counter.
 *  - The opening scene also contains three "needs you" sessions (backdated, then quiet) so every attention
 *    kind is visible at once: an omp agent waiting for tool approval ('permission'), a codex agent quiet
 *    on a tool call ('tool-quiet') and a claude agent that went silent mid-turn ('stalled'). 'input' comes
 *    from the periodic registry 'waiting' toggles of live roots.
 *  - Token speed / errors / cache / context (all fictional, deterministic): usage events carry perf fields derived by
 *    hashing the event key (NO rng consumption, so the existing scene streams are unchanged). omp-style providers
 *    (anthropic, nvidia-nim, the fictional local server 'llama-local') get measured durationMs/ttftMs/speedBasis
 *    'measured'; claude/codex get speedBasis 'estimated' durations (lower bound, no ttft); vibe gets none. The
 *    fictional provider 'flaky-cloud' (model 'cirrus-2-large', not in the context table) fails ~30% of its calls
 *    with 429/530/503 zero-token usage events (stopReason 'error'); the 530 body is HTML and goes through
 *    perf.sanitizeError like real data. Four live "context" sessions (kinds ctx35/ctx82/ctx96/ctxunk) keep a fixed
 *    last-prompt size (35% / ~82% / 96% of their window, plus one unknown-window model) and are respawned as the
 *    same kind when they finish so the fills stay visible.
 *  - limits(at) returns a synthetic /api/limits payload (fictional plans and percentages that drift slowly
 *    with the clock) so the limits UI can be built and screenshotted without real accounts. Every window carries
 *    source ('live' | 'cached' | 'estimated'), ageMs and planning (core/planning.js planWindow, pure).
 *  - Insight data (all fictional, NO rng consumption so the existing scene streams stay byte-identical): every tool
 *    event carries tool.sig (8 hex) and, for edit-like tools, tool.files (absolute paths inside a per-session
 *    `.worktrees/<tag>/` dir so parallel lanes never collide by accident); session events carry `branch`. The opening
 *    scene adds three quiet sessions that stay in the store: a claude and an omp agent editing the SAME fictional file
 *    (one same-file conflict pair) and a codex agent repeating one command (one stuck loop). step() re-touches them
 *    every ~minute so the conflict (10 min window) and the loop never age out while the demo runs.
 *  - Pipeline progress (all fictional, NO rng consumption): plan events (NormalizedEvent.plan) give three sessions a
 *    progress bar: the opening orchestrator runs a saved workflow with named phases (its current phase advances every
 *    ~25 ticks and its subagents start/finish), the claude agent of the conflict pair keeps a task list (one step
 *    completes about every minute until all are done), and the stalled claude agent shows subagent counts only.
 *  - providerStatus(at) is a fictional status-page summary with one incident, openrouterPrices() prices ONE fictional
 *    model (cirrus-2-large) that has no bundled price, projectOf(cwd) is the project resolver stand-in (no fs).
 */

import { sanitizeError } from './core/perf.js';
import { planWindow } from './core/planning.js';

const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;

function makeRng(seed) {
  let a = seed >>> 0;
  const f = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    f,
    int: (lo, hi) => lo + Math.floor(f() * (hi - lo + 1)),
    pick: (arr) => arr[Math.floor(f() * arr.length)],
    chance: (p) => f() < p,
    id: () => Math.floor(f() * 36 ** 6).toString(36).padStart(6, '0'),
  };
}

const PROJECTS = ['acme-api', 'moon-cafe', 'pixel-forge', 'orbit-notes', 'tidepool', 'paper-lantern', 'nimbus-dash'];
const TOPICS = [
  'Add pagination to orders endpoint', 'Fix flaky checkout test', 'Migrate auth to session tokens', 'Refactor menu card component',
  'Write onboarding docs', 'Optimise image pipeline', 'Add dark mode toggle', 'Investigate memory leak in worker',
  'Implement CSV export', 'Harden input validation', 'Upgrade build tooling', 'Draft release notes',
];
const FILES = ['src/routes/orders.ts', 'src/components/MenuCard.tsx', 'tests/checkout.spec.ts', 'lib/session.js', 'docs/ONBOARDING.md', 'src/worker/queue.ts', 'package.json'];
const CMDS = ['npm test', 'npm run build', 'git status', 'git diff --stat', 'npm run lint', 'node scripts/seed.js'];
const SNIPPETS = [
  'Tests pass, moving on to the next step.', 'I found the root cause in the queue handler.', 'Let me read the failing spec first.',
  'Applying the fix and re-running the suite.', 'The refactor keeps the public API unchanged.', 'Summarising findings for the orchestrator.',
];
const TOOLS = {
  claude: ['Read', 'Edit', 'Bash', 'Grep', 'Write', 'Glob'],
  omp: ['read', 'edit', 'bash', 'search'],
  codex: ['shell', 'apply_patch', 'read_file'],
  vibe: ['read_file', 'write_file', 'bash'],
};
// Live ticks only (history keeps TOOLS/em.tool so its event stream stays byte-identical): a richer tool mix with
// argument summaries shaped like each tool's real one, so the Stage's notes, cards and ticker have every category.
const LIVE_TOOLS = {
  claude: ['Read', 'Read', 'Edit', 'Edit', 'Bash', 'Grep', 'Write', 'Glob', 'WebFetch', 'WebSearch', 'TodoWrite'],
  omp: ['read', 'read', 'edit', 'bash', 'search', 'fetch'],
  codex: ['shell', 'shell', 'apply_patch', 'read_file', 'web_search'],
  vibe: ['read_file', 'write_file', 'bash', 'grep'],
};
const PATTERNS = ['parseOrder', 'TODO', 'refundPath', 'useMenuCard', 'retryCount', 'sessionToken'];
const GLOBS = ['src/**/*.ts', 'tests/**/*.spec.ts', 'docs/*.md'];
const URLS = ['https://docs.example.dev/api/pagination', 'https://developer.example.org/guides/session-tokens', 'https://docs.example.dev/testing/flaky'];
const QUERIES = ['cursor pagination best practice', 'vitest flaky retry', 'csv export streaming node'];
/** Summary for one live tool call (fictional; codex apply_patch carries a patch header like the real one). */
function liveSummary(rng, name) {
  const n = name.toLowerCase();
  if (n === 'bash' || n === 'shell') return rng.pick(CMDS);
  if (n === 'grep' || n === 'search') return rng.pick(PATTERNS);
  if (n === 'glob') return rng.pick(GLOBS);
  if (n === 'webfetch' || n === 'fetch') return rng.pick(URLS);
  if (n === 'websearch' || n === 'web_search') return rng.pick(QUERIES);
  if (n === 'todowrite') return '';
  if (n === 'apply_patch') return `*** Begin Patch *** Update File: ${rng.pick(FILES)} @@ -12,7 +12,9 @@`;
  return rng.pick(FILES);
}
/** Upper bound on demo-managed live sessions (roots + subagents; the 3 attention-scene sessions come on top). */
export const DEMO_LIVE_CAP = 12;
/** Ended roots allowed to linger as 'waiting for you' (no exit marker); every other finish exits at once. */
const LINGER_MAX = 1;

/** Per-harness token profiles: [min, max] for one call. */
const PROFILES = {
  claude: { in: [200, 6000], out: [300, 3500], cr: [15000, 160000], cw: [0, 9000] },
  omp: { in: [800, 9000], out: [200, 2500], cr: [0, 40000], cw: [0, 3000] },
  codex: { in: [1000, 12000], out: [300, 4000], cr: [5000, 90000], cw: [0, 0] },
  vibe: { in: [1000, 8000], out: [200, 2000], cr: [0, 0], cw: [0, 0] },
  local: { in: [4000, 70000], out: [150, 1500], cr: [0, 0], cw: [0, 0] },
  flaky: { in: [600, 7000], out: [200, 2000], cr: [0, 0], cw: [0, 0] },
};

/**
 * Per-model cap on one call's prompt size (in + cacheRead + cacheWrite), so the demo never exceeds a model's
 * context window and the history shows distinct peaks: opus ~96% of 200k, sonnet/haiku ~35% of 200k and the local
 * qwen4-35b-a3b ~82% of 131072. Models absent here (codex, kimi, mistral, cirrus) have no known window.
 */
const MAX_PROMPT = { 'claude-opus-4-5': 192000, 'claude-sonnet-4-5': 70000, 'claude-haiku-4-5': 70000, 'qwen4-35b-a3b': 107400 };

/** Fictional speed profiles keyed `omp:<provider>` or harness. measured = durationMs+ttftMs; estimated = gap only. */
const SPEED = {
  'omp:anthropic': { basis: 'measured', tps: [45, 85], ttft: [500, 2000] },
  'omp:nvidia-nim': { basis: 'measured', tps: [22, 60], ttft: [400, 3000] },
  'omp:llama-local': { basis: 'measured', tps: [14, 32], ttft: [1500, 7000] },
  'omp:flaky-cloud': { basis: 'measured', tps: [30, 70], ttft: [600, 2500], errRate: 0.3 },
  claude: { basis: 'estimated', tps: [40, 85] },
  codex: { basis: 'estimated', tps: [50, 110] },
};
const FLAKY_ERRORS = [
  { status: 429, body: 'Rate limit exceeded, retry after 20s' },
  { status: 530, body: '<!DOCTYPE html><html><head><title>Error 530</title></head><body><h1>Tunnel unreachable</h1></body></html>' },
  { status: 503, body: 'Service temporarily unavailable' },
  { status: 530, body: '<html><body>Error 1033 Argo Tunnel error</body></html>' },
];

/** Deterministic hash of a string to [0,1); used instead of the rng so scene streams stay untouched. */
function h01(str, salt = 0) {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519) >>> 0;
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}
const lerp = ([lo, hi], u) => lo + (hi - lo) * u;

// ---- insight fields (sig / files / branch): pure hashing, never the rng ------------------------------
const EDIT_TOOL = /^(edit|multiedit|write|write_file|notebookedit|apply_patch|str_replace\w*)$/i;
const FEATURE_BRANCHES = ['feature/csv-export', 'fix/flaky-checkout', 'chore/build-tooling', 'feature/dark-mode'];
const sigOf = (name, summary) => Math.floor(h01(`${name}\u0000${summary}`, 99) * 0xffffffff).toString(16).padStart(8, '0');
/** Branch for a session; subagents hash their parent's id so a tree shares one branch. */
const branchFor = (spec) => spec.branch ?? (h01(spec.parentId ?? spec.id, 3) < 0.35 ? 'main' : FEATURE_BRANCHES[Math.floor(h01(spec.project, 5) * FEATURE_BRANCHES.length)]);
const patchTarget = (summary) => {
  const m = /(?:Update|Add|Delete) File:\s*(.+?)(?:\s+@@.*)?$/.exec(summary);
  return m ? m[1] : summary;
};
/** tool payload with sig always and files for edit-like tools; `files` overrides the derived path. */
function toolFields(spec, name, summary, files) {
  const t = { name, summary, sig: sigOf(name, summary) };
  if (files) t.files = files;
  else if (EDIT_TOOL.test(name)) {
    const f = patchTarget(String(summary));
    if (/^[\w./-]+\.[a-z]+$/i.test(f)) t.files = [`${spec.cwd}/.worktrees/${spec.id.slice(-4)}/${f}`];
  }
  return t;
}
const projectKeyOf = (cwd) => `${String(cwd).split('/').filter(Boolean).pop() || 'project'}#${Math.floor(h01(String(cwd), 7) * 0xffffff).toString(16).padStart(6, '0')}`;

/** Perf fields for one fictional call; {tokens?} override means the call failed (zero tokens). */
function perfFor(spec, key, tokens) {
  const prof = SPEED[spec.harness === 'omp' ? `omp:${spec.provider}` : spec.harness];
  if (!prof) return {};
  const u = (i) => h01(key, i);
  if (prof.errRate && !spec.fill && u(1) < prof.errRate) { // fixed-fill sessions never fail: their last prompt must stay put
    const e = FLAKY_ERRORS[Math.floor(u(2) * FLAKY_ERRORS.length)];
    return { failed: true, stopReason: 'error', errorStatus: e.status, errorText: sanitizeError(e.body, e.status), durationMs: Math.round(lerp([300, 4000], u(3))) };
  }
  const tps = lerp(prof.tps, u(4));
  if (prof.basis === 'measured') {
    const ttft = Math.round(lerp(prof.ttft, u(5)));
    return { durationMs: ttft + Math.round((tokens.out / tps) * 1000), ttftMs: ttft, speedBasis: 'measured', ...(spec.harness === 'omp' ? { reasoningTokens: Math.round(tokens.out * 0.2 * u(6)) } : {}) };
  }
  // ~20% of claude/codex calls follow parallel tool results in real data, where no estimate is derivable.
  if (u(7) < 0.2) return {};
  const dur = Math.round((tokens.out / tps) * 1000 + 800 + u(6) * 2500);
  return tokens.out >= 20 && dur < 9 * MIN ? { durationMs: dur, speedBasis: 'estimated' } : {};
}

function makeSpec(rng, kind, { project, parent } = {}) {
  const proj = project || rng.pick(PROJECTS);
  const base = { project: proj, cwd: `/home/demo/${proj}`, title: rng.pick(TOPICS), parentId: parent?.id ?? null };
  switch (kind) {
    case 'claude':
      return { ...base, harness: 'claude', id: `demo-claude-${rng.id()}`, model: 'claude-opus-4-5', provider: 'anthropic', scale: 1 };
    case 'claude-sub':
      return { ...base, harness: 'claude', id: `demo-claude-${rng.id()}`, model: rng.pick(['claude-sonnet-4-5', 'claude-haiku-4-5']), provider: 'anthropic', scale: 0.5, project: parent.project, cwd: parent.cwd };
    case 'omp':
      return { ...base, harness: 'omp', id: `demo-omp-${rng.id()}`, model: 'claude-sonnet-4-5', provider: 'anthropic', scale: 0.7 };
    case 'omp-nim':
      return { ...base, harness: 'omp', id: `demo-omp-${rng.id()}`, model: 'moonshotai/kimi-k2-instruct', provider: 'nvidia-nim', scale: 0.8 };
    case 'codex':
      return { ...base, harness: 'codex', id: `demo-codex-${rng.id()}`, model: 'gpt-5-codex', provider: 'openai', scale: 0.8 };
    case 'omp-local':
      return { ...base, harness: 'omp', id: `demo-omp-${rng.id()}`, model: 'qwen4-35b-a3b', provider: 'llama-local', scale: 0.8, profile: 'local' };
    case 'omp-flaky':
      return { ...base, harness: 'omp', id: `demo-omp-${rng.id()}`, model: 'cirrus-2-large', provider: 'flaky-cloud', scale: 0.8, profile: 'flaky' };
    // Fixed-fill sessions: the last prompt is always `fill` tokens (see makeTokens); `fillKind` makes them respawn as the same kind.
    case 'ctx35':
      return { ...base, harness: 'claude', id: `demo-claude-${rng.id()}`, model: 'claude-opus-4-5', provider: 'anthropic', scale: 1, fill: 70000, fillKind: kind };
    case 'ctx82':
      return { ...base, harness: 'omp', id: `demo-omp-${rng.id()}`, model: 'qwen4-35b-a3b', provider: 'llama-local', scale: 0.8, profile: 'local', fill: 107400, fillKind: kind };
    case 'ctx96':
      return { ...base, harness: 'claude', id: `demo-claude-${rng.id()}`, model: 'claude-opus-4-5', provider: 'anthropic', scale: 1, fill: 192000, fillKind: kind };
    case 'ctxunk':
      return { ...base, harness: 'omp', id: `demo-omp-${rng.id()}`, model: 'cirrus-2-large', provider: 'flaky-cloud', scale: 0.8, profile: 'flaky', fill: 84000, fillKind: kind };
    default:
      return { ...base, harness: 'vibe', id: `demo-vibe-${rng.id()}`, model: 'devstral-medium', provider: 'mistral', scale: 0.7 };
  }
}

function makeTokens(rng, spec) {
  const p = PROFILES[spec.profile || spec.harness];
  const k = spec.scale * (rng.chance(0.02) ? 6 : 1);
  const r = ([lo, hi]) => Math.round(rng.int(lo, hi) * k);
  const t = { in: r(p.in), out: r(p.out), cacheRead: r(p.cr), cacheWrite: r(p.cw) };
  const cap = MAX_PROMPT[spec.model];
  if (cap) {
    let excess = t.in + t.cacheRead + t.cacheWrite - cap;
    if (excess > 0) {
      const cut = (k) => {
        const d = Math.min(t[k], excess);
        t[k] -= d;
        excess -= d;
      };
      cut('cacheRead');
      cut('cacheWrite');
      cut('in');
    }
  }
  if (spec.fill) {
    // Pin prompt size (in + cacheRead + cacheWrite) so the context bar is stable; cache-heavy like a long session.
    t.in = 300;
    t.cacheWrite = 1000;
    t.cacheRead = spec.fill - 1300;
    t.out = Math.min(t.out, 2500);
  }
  return t;
}

/** Rough omp-style recorded cost (paid providers only; NIM is always 0). */
function reportedCostFor(spec, t) {
  if (spec.harness !== 'omp') return undefined;
  if (spec.provider === 'nvidia-nim' || spec.provider === 'llama-local') return 0; // free / self-hosted
  return (t.in * 3 + t.out * 15 + t.cacheRead * 0.3 + t.cacheWrite * 3.75) / 1e6;
}

/** Stateful event factory for one session (keeps deterministic per-session counters). */
function sessionEmitter(spec) {
  let n = 0;
  const key = (type) => `${spec.harness}:${spec.id}:${type}:${n++}`;
  const common = (type, ts) => ({
    key: key(type),
    harness: spec.harness,
    sessionId: spec.id,
    ...(spec.parentId ? { parentSessionId: spec.parentId } : {}),
    ts,
    type,
  });
  return {
    session: (ts) => ({ ...common('session', ts), cwd: spec.cwd, model: spec.model, provider: spec.provider, title: spec.title, branch: branchFor(spec) }),
    title: (ts) => ({ ...common('title', ts), title: spec.title }),
    usage: (ts, tokens) => {
      const e = { ...common('usage', ts), model: spec.model, provider: spec.provider, tokens };
      const { failed, ...pf } = perfFor(spec, e.key, tokens);
      if (failed) e.tokens = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 }; // failed calls bill nothing
      Object.assign(e, pf);
      const c = reportedCostFor(spec, e.tokens);
      if (c !== undefined) e.reportedCost = c;
      return e;
    },
    tool: (ts, rng) => {
      const name = rng.pick(TOOLS[spec.harness]);
      const summary = name.toLowerCase().includes('bash') || name === 'shell' ? rng.pick(CMDS) : rng.pick(FILES);
      return { ...common('tool', ts), tool: toolFields(spec, name, summary) };
    },
    message: (ts, rng) => ({ ...common('message', ts), text: rng.pick(SNIPPETS) }),
    say: (ts, text, role = 'assistant') => ({ ...common('message', ts), role, text }),
    call: (ts, name, summary, files) => ({ ...common('tool', ts), tool: toolFields(spec, name, summary, files) }),
    liveTool: (ts, rng) => {
      const name = rng.pick(LIVE_TOOLS[spec.harness]);
      return { ...common('tool', ts), tool: toolFields(spec, name, liveSummary(rng, name)) };
    },
    exit: (ts) => ({ ...common('exit', ts) }),
    // Own key namespace (does not advance the shared counter, so existing event keys stay as they were).
    plan: (ts, plan, k) => ({ key: `${spec.harness}:${spec.id}:plan:${k}`, harness: spec.harness, sessionId: spec.id, ...(spec.parentId ? { parentSessionId: spec.parentId } : {}), ts, type: 'plan', plan }),
    progress: (ts, started) => ({ ...common('progress', ts), ...(started ? { toolStarted: true } : {}) }),
    end: (ts) => ({ ...common('end', ts), stopReason: 'end_turn' }),
  };
}

function genHistory(seed, t0) {
  const rng = makeRng(seed);
  const out = [];
  const push = (e) => out.push(e);
  const latestEnd = t0 - 6 * MIN;

  const lifecycle = (spec, start, end, calls) => {
    const em = sessionEmitter(spec);
    push(em.session(start));
    push(em.title(start + 2000));
    for (let i = 0; i < calls; i++) {
      const ts = start + 5000 + Math.floor(((end - start - 10000) * (i + rng.f() * 0.9)) / calls);
      push(em.usage(ts, makeTokens(rng, spec)));
      if (rng.chance(0.75)) push(em.tool(ts + 800, rng));
      if (rng.chance(0.2)) push(em.message(ts + 1500, rng));
    }
    push(em.end(end));
  };

  const hours = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23];
  for (let day = 29; day >= 0; day--) {
    // Calendar days, not 24 h steps: across a DST change a 24 h step skips or repeats a day (R43-03).
    const dayMid = new Date(t0);
    dayMid.setHours(0, 0, 0, 0);
    dayMid.setDate(dayMid.getDate() - day);
    const dow = dayMid.getDay();
    const weekend = dow === 0 || dow === 6;
    const gap = day === 17 || day === 18 || (day > 9 && weekend && rng.chance(0.5));
    if (gap) continue;
    const count = weekend ? rng.int(1, 3) : rng.int(3, 7);
    for (let s = 0; s < count; s++) {
      const hour = rng.chance(0.08) ? rng.int(0, 4) : rng.pick(hours);
      const start = dayMid.getTime() + hour * HOUR + rng.int(0, 59) * MIN;
      const roll = rng.f();
      const kind = roll < 0.4 ? 'claude' : roll < 0.52 ? 'omp' : roll < 0.6 ? 'omp-nim' : roll < 0.68 ? 'omp-local' : roll < 0.75 ? 'omp-flaky' : roll < 0.89 ? 'codex' : 'vibe';
      const marathon = rng.chance(0.07);
      const dur = (marathon ? rng.int(120, 300) : rng.int(6, 70)) * MIN;
      const spec = makeSpec(rng, kind);
      const calls = marathon ? rng.int(40, 70) : rng.int(5, 18);
      if (kind === 'claude' && rng.chance(0.5)) {
        const subs = rng.int(3, 6);
        let lastEnd = start + dur;
        const planned = [];
        for (let i = 0; i < subs; i++) {
          const sSpec = makeSpec(rng, 'claude-sub', { parent: spec });
          const sStart = start + rng.int(30, 180) * 1000 + i * rng.int(10, 90) * 1000;
          const sEnd = sStart + rng.int(2, 15) * MIN;
          planned.push([sSpec, sStart, sEnd]);
          lastEnd = Math.max(lastEnd, sEnd + 20000);
        }
        if (lastEnd > latestEnd) continue;
        lifecycle(spec, start, lastEnd, calls);
        for (const [sSpec, sStart, sEnd] of planned) lifecycle(sSpec, sStart, sEnd, rng.int(3, 9));
      } else {
        if (start + dur > latestEnd) continue;
        lifecycle(spec, start, start + dur, calls);
      }
    }
  }
  return out
    .map((e, i) => [e, i])
    .sort((a, b) => a[0].ts - b[0].ts || a[1] - b[1])
    .map(([e]) => e);
}

export function createDemo({ seed = 42, now = Date.now, emit = () => {}, liveHints, intervalMs = 1200 } = {}) {
  const t0 = now();
  let cachedHistory = null;
  let timer = null;

  function history() {
    if (!cachedHistory) cachedHistory = genHistory(seed, t0);
    return structuredClone(cachedHistory);
  }

  // ---- live scene -------------------------------------------------------
  const rng = makeRng(seed + 1);
  const live = new Map(); // id -> {spec, em, endTick, waitUntil, rate, tokensCalls}
  const pending = []; // [dueTick, kind]
  const lingering = new Map(); // root id -> {at: tick it ended without an exit marker, em} (shows as waiting, then idle)
  let tick = 0;
  let subTarget = 0;

  const setHint = (id, status) => {
    if (liveHints && typeof liveHints.set === 'function') liveHints.set(id, { pidAlive: true, registryStatus: status });
  };
  const clearHint = (id) => {
    if (liveHints && typeof liveHints.delete === 'function') liveHints.delete(id);
  };

  function spawn(kind, evs, parent) {
    const spec = makeSpec(rng, kind, { parent });
    const em = sessionEmitter(spec);
    const ts = now();
    // Roots live ~1.5-4 min, subagents ~30-90 s: long enough to read on the Stage, short enough to show churn.
    const life = parent ? rng.int(25, 75) : rng.int(70, 200);
    let endTick = tick + life;
    if (parent) endTick = Math.min(endTick, live.get(parent.id).endTick - 2);
    live.set(spec.id, { spec, em, endTick: Math.max(endTick, tick + 6), waitUntil: 0, rate: parent ? 0.55 : 0.65, isChild: !!parent });
    // The parent's delegation call comes first (Task <short description>), as in a real Claude Code transcript.
    if (parent) evs.push(live.get(parent.id).em.call(ts - 1, 'Task', spec.title));
    evs.push(em.session(ts), em.title(ts + 1));
    evs.push(em.usage(ts + 2, makeTokens(rng, spec)));
    setHint(spec.id, 'busy');
    return spec;
  }

  /** An orchestrator and its subagents (3-6 unless `subs` is given), never past DEMO_LIVE_CAP. */
  function spawnTree(evs, rootKind = 'claude', subs = null) {
    const root = spawn(rootKind, evs);
    subTarget = subs ?? rng.int(3, 6);
    for (let i = 0; i < subTarget && live.size < DEMO_LIVE_CAP; i++) spawn('claude-sub', evs, root);
  }

  function spawnKind(kind, evs) {
    if (kind === 'claude') spawnTree(evs);
    else spawn(kind, evs);
  }

  function step() {
    tick++;
    const evs = [];
    const ts = now();
    const childCount = new Map();
    for (const s of live.values()) if (s.spec.parentId) childCount.set(s.spec.parentId, (childCount.get(s.spec.parentId) || 0) + 1);

    // Lingering roots (ended a turn, never exited) are closed after ~2 min, like a user quitting the CLI.
    for (const [id, l] of lingering) if (tick - l.at > 100) { evs.push(l.em.exit(ts)); lingering.delete(id); }
    // finishes: children first; a root waits until its children are gone. Subagents and most roots write an exit
    // marker right after their last turn, so they read as finished at once instead of piling up as 'waiting'/'idle'
    // for the store's 5-minute finish window (that pile-up made the demo grow to 100+ "live" sessions).
    for (const [id, s] of [...live.entries()]) {
      if (tick < s.endTick || childCount.get(id)) continue;
      evs.push(s.em.message(ts, rng), s.em.end(ts + 1));
      const linger = !s.spec.parentId && lingering.size < LINGER_MAX && rng.chance(0.3);
      if (linger) lingering.set(id, { at: tick, em: s.em }); else evs.push(s.em.exit(ts + 2));
      live.delete(id);
      clearHint(id);
      if (s.spec.parentId) childCount.set(s.spec.parentId, (childCount.get(s.spec.parentId) || 1) - 1);
      else {
        const next = rng.pick(['claude', 'claude', 'omp', 'omp-nim', 'omp-local', 'omp-flaky', 'codex', 'vibe']);
        pending.push([tick + rng.int(2, 5), s.spec.fillKind || next]);
      }
    }
    // periodic extra subagents for living orchestrators (never past the live cap)
    for (const s of [...live.values()]) {
      if (live.size >= DEMO_LIVE_CAP) break;
      if (s.spec.harness === 'claude' && !s.isChild && (childCount.get(s.spec.id) || 0) < 6 && s.endTick - tick > 15 && rng.chance(0.05)) {
        spawn('claude-sub', evs, s.spec);
        childCount.set(s.spec.id, (childCount.get(s.spec.id) || 0) + 1);
      }
    }
    // due spawns; a root replacement waits while the stage is at the cap
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i][0] > tick) continue;
      if (live.size >= DEMO_LIVE_CAP - 1) { pending[i][0] = tick + 3; continue; }
      spawnKind(pending[i][1], evs);
      pending.splice(i, 1);
    }
    // activity and waiting toggles
    for (const [id, s] of live) {
      if (s.waitUntil > tick) continue;
      if (s.waitUntil && s.waitUntil <= tick) {
        s.waitUntil = 0;
        setHint(id, 'busy');
      }
      if (!s.isChild && rng.chance(0.03)) {
        s.waitUntil = tick + rng.int(3, 6);
        setHint(id, 'waiting');
        continue;
      }
      if (rng.chance(s.rate)) {
        evs.push(s.em.usage(ts, makeTokens(rng, s.spec)));
        if (rng.chance(0.8)) evs.push(s.em.liveTool(ts + 1, rng));
        if (rng.chance(0.12)) evs.push(s.em.message(ts + 2, rng));
      }
    }
    // Keep the insight scene alive without any rng: the pair re-edits the shared file about once a minute (inside the
    // conflict window), the looping agent repeats its command about every 30 s.
    if (insightRun) {
      if (tick % 50 === 0) evs.push(insightRun.a.call(ts, 'Edit', 'src/routes/orders.ts', [CONFLICT_FILE]), insightRun.b.call(ts + 1, 'edit', 'src/routes/orders.ts', [CONFLICT_FILE]));
      if (tick % 25 === 0) evs.push(insightRun.c.call(ts, 'shell', 'npm test'));
    }
    // Pipeline scenes: the workflow moves to its next phase every ~25 ticks (the previous phase's agents report back and
    // two new ones start); the task list completes one step about a minute.
    if (wf && live.has(wf.id) && tick % 25 === 0 && wf.phase < WF_PHASES.length - 1) {
      for (let i = 1; i <= 2; i++) evs.push(wfJournal(wf.em, ts + i, { type: 'result', agentId: `demo-a${wf.n - 2 + i}` }));
      wf.phase++;
      for (let i = 1; i <= 2; i++) evs.push(wfJournal(wf.em, ts + 2 + i, { type: 'started', phase: WF_PHASES[wf.phase], label: `worker-${wf.n + i}`, agentId: `demo-a${wf.n + i}` }));
      wf.n += 2;
    }
    if (tasks && tick % 50 === 0 && tasks.done < TASKS.length) {
      evs.push(planEv(tasks.em, ts, { source: 'tasks', op: 'advance' }));
      tasks.done++;
    }
    if (evs.length) emit(evs);
  }

  /** The three insight sessions (conflict pair + stuck loop); set by insightScene, re-touched by step(). */
  let insightRun = null;

  // Pipeline-progress scenes (see header). No rng: keys come from a counter, content is fixed.
  const WF_PHASES = ['Review', 'Verify', 'Fix', 'Final'];
  const WF_RUN = 'wf_demo-0001';
  const TASKS = ['Read the failing checkout spec', 'Reproduce the flaky retry', 'Patch the retry backoff', 'Add a regression test', 'Run the full suite', 'Write the changelog entry'];
  let pn = 0;
  let wf = null; // {em, tickAt, phase, agents:[]}
  let tasks = null; // {em, done}
  const planEv = (em, ts, plan) => em.plan(ts, plan, pn++);
  const wfJournal = (em, ts, journal) => planEv(em, ts, { source: 'workflow', op: 'phase', runId: WF_RUN, journal });
  const CONFLICT_FILE = '/home/demo/acme-api/src/routes/orders.ts';

  // The live scene is spawned once per demo instance. start() after stop() only resumes the timer,
  // so a restart never stacks a second scene on top of the sessions the first start() created.
  let spawned = false;

  /** Backdated sessions that sit in each attention state (see header). They stay quiet on purpose. */
  function attentionScene(evs) {
    const ts = now();
    const perm = makeSpec(rng, 'omp');
    const pe = sessionEmitter(perm);
    evs.push(pe.session(ts - 120_000), pe.title(ts - 119_000), pe.usage(ts - 100_000, makeTokens(rng, perm)));
    evs.push(pe.call(ts - 95_000, 'read', 'src/routes/orders.ts'), pe.progress(ts - 94_000, true), pe.progress(ts - 93_000, false));
    evs.push(pe.usage(ts - 62_000, makeTokens(rng, perm)), pe.call(ts - 61_000, 'bash', 'git push origin feature/csv-export'));
    setHint(perm.id, 'busy');

    const quiet = makeSpec(rng, 'codex');
    const qe = sessionEmitter(quiet);
    evs.push(qe.session(ts - 150_000), qe.title(ts - 149_000), qe.usage(ts - 80_000, makeTokens(rng, quiet)), qe.call(ts - 75_000, 'shell', 'npm run build'));
    setHint(quiet.id, 'busy');

    const stall = makeSpec(rng, 'claude');
    const se = sessionEmitter(stall);
    evs.push(se.session(ts - 16 * MIN), se.title(ts - 16 * MIN + 1000), se.usage(ts - 15 * MIN, makeTokens(rng, stall)));
    evs.push(se.say(ts - 12 * MIN, 'Also cover the refund path, please.', 'user'));
    // Subagent counts only (no task list, no workflow): three background agents, one already reported back.
    for (const c of ['demo-agent-1', 'demo-agent-2', 'demo-agent-3']) evs.push(planEv(se, ts - 11 * MIN, { source: 'agents', op: 'upsert', callId: c, bg: true }));
    evs.push(planEv(se, ts - 10 * MIN, { source: 'agents', op: 'finish', callId: 'demo-agent-1' }));
    setHint(stall.id, 'busy');
  }

  /**
   * One same-file conflict pair and one stuck loop, all fixed (no rng): claude + omp edit the same fictional file a
   * minute apart; a codex agent runs `npm test` six times in a row. Sessions stay in the store (hints = busy).
   */
  function insightScene(evs) {
    const ts = now();
    const tok = { in: 1200, out: 600, cacheRead: 30000, cacheWrite: 0 };
    const mk = (harness, id, project, model, provider, title, branch) => {
      const spec = { harness, id, project, cwd: `/home/demo/${project}`, title, parentId: null, model, provider, branch };
      return { spec, em: sessionEmitter(spec) };
    };
    const a = mk('claude', 'demo-claude-merge-a', 'acme-api', 'claude-sonnet-4-5', 'anthropic', 'Add pagination to orders endpoint', 'feature/csv-export');
    const b = mk('omp', 'demo-omp-merge-b', 'acme-api', 'claude-sonnet-4-5', 'anthropic', 'Fix flaky checkout test', 'feature/csv-export');
    const c = mk('codex', 'demo-codex-loop-c', 'lantern-sandbox', 'codex-preview-unlisted', 'openai', 'Investigate memory leak in worker', 'main'); // own project: only an unpriced model, so its usd is null
    evs.push(a.em.session(ts - 7 * MIN), a.em.title(ts - 7 * MIN + 1000), a.em.usage(ts - 6 * MIN, tok), a.em.call(ts - 90_000, 'Edit', 'src/routes/orders.ts', [CONFLICT_FILE]));
    evs.push(b.em.session(ts - 6 * MIN), b.em.title(ts - 6 * MIN + 1000), b.em.usage(ts - 5 * MIN, tok), b.em.call(ts - 40_000, 'edit', 'src/routes/orders.ts', [CONFLICT_FILE]));
    evs.push(c.em.session(ts - 6 * MIN), c.em.title(ts - 6 * MIN + 1000), c.em.usage(ts - 5 * MIN, tok));
    for (let i = 6; i >= 1; i--) evs.push(c.em.call(ts - i * 30_000, 'shell', 'npm test'));
    for (const x of [a, b, c]) setHint(x.spec.id, 'busy');
    insightRun = { a: a.em, b: b.em, c: c.em };
  }

  /** The opening orchestrator (first live root) runs a saved workflow: phases from its meta, subagents in the journal. */
  function pipelineWorkflow(evs) {
    const root = [...live.values()].find((l) => !l.isChild);
    if (!root) return;
    const ts = now();
    wf = { em: root.em, id: root.spec.id, phase: 0, n: 0 };
    evs.push(planEv(root.em, ts + 3, { source: 'workflow', op: 'phase', runId: WF_RUN, phases: WF_PHASES }));
    evs.push(wfJournal(root.em, ts + 4, { type: 'launched' }));
    for (const a of ['a1', 'a2']) evs.push(wfJournal(root.em, ts + 5, { type: 'started', phase: WF_PHASES[0], label: `reviewer-${a}`, agentId: `demo-${a}` }));
    wf.n = 2;
  }

  /** The claude agent of the conflict pair keeps a task list; steps complete over time (see step()). */
  function pipelineTasks(evs) {
    if (!insightRun) return;
    const ts = now();
    tasks = { em: insightRun.a, done: 2 };
    evs.push(planEv(tasks.em, ts - 80_000, { source: 'tasks', op: 'replace', steps: TASKS.map((text, i) => ({ text, status: i < 2 ? 'completed' : i === 2 ? 'in_progress' : 'pending' })) }));
  }

  function start() {
    if (timer) return;
    if (!spawned) {
      spawned = true;
      const evs = [];
      // An orchestrator (the 35%-context opus) with 3 subagents, then solo roots while there is room under
      // DEMO_LIVE_CAP (the plain omp and NIM agents arrive later as replacements when the stage is full).
      spawnTree(evs, 'ctx35', 3);
      pipelineWorkflow(evs);
      for (const k of ['omp-local', 'omp-flaky', 'ctx82', 'ctx96', 'ctxunk', 'codex', 'vibe', 'omp', 'omp-nim']) if (live.size < DEMO_LIVE_CAP) spawn(k, evs);
      attentionScene(evs);
      insightScene(evs);
      pipelineTasks(evs);
      emit(evs);
    }
    timer = setInterval(step, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  /** Synthetic /api/limits payload: fictional but plausible, deterministic in (t0, at). */
  function limits(at = now()) {
    const mins = Math.max(0, (at - t0) / MIN);
    const wave = (period, amp) => amp * Math.sin((mins / period) * 2 * Math.PI);
    const fiveStart = Math.floor(t0 / HOUR) * HOUR - 2 * HOUR;
    let fiveReset = fiveStart + 5 * HOUR;
    while (fiveReset <= at) fiveReset += 5 * HOUR;
    const fivePct = Math.round(Math.min(96, 31 + mins * 0.15) * 10) / 10;
    // Every window rolls forward like the 5-hour one: a reset never lies in the past (R43-02).
    const roll = (r, period) => { while (r <= at) r += period; return r; };
    const weekReset = roll(Math.floor(t0 / DAY) * DAY + 3 * DAY + 8 * HOUR, 7 * DAY);
    const codexFive = roll(t0 + 3 * HOUR, 5 * HOUR);
    const codexWeek = roll(t0 + 4 * DAY, 7 * DAY);
    const weekPct = Math.round(Math.min(99, 57.5 + mins * 0.02) * 10) / 10;
    const proj = (pct, perHour, reset) => {
      const fullAt = Math.round(at + ((100 - pct) / perHour) * HOUR);
      return { pctPerHour: perHour, fullAt: fullAt < reset ? fullAt : null };
    };
    // One source of each kind: claude 5-hour is a live reading (2 min old), claude weekly is estimated from the local
    // ledger, codex windows come from rollout readings (cached). planning mirrors core/limits.js (planWindow).
    const median = { claude: 1.8, codex: 0.6 };
    const win = (w, { source, ageMs, perHour, usdPerPct, medianUsd }) => ({
      ...w,
      source,
      ageMs,
      planning: planWindow(w, {
        samples: [{ ts: at - HOUR, usedPct: Math.max(0, w.usedPct - perHour) }, { ts: at, usedPct: w.usedPct }],
        usdPerPct,
        medianSessionUsd: medianUsd,
        now: at,
      }),
    });
    return {
      generatedAt: at,
      providers: [
        {
          id: 'claude', label: 'Claude', plan: { name: 'Max 5x', monthlyUsd: 100 }, source: 'estimate', asOf: at - 2 * MIN,
          note: 'Estimated from local Claude Code usage; last official reading 2 min ago',
          windows: [
            win({ id: 'five_hour', label: '5-hour', usedPct: fivePct, estimated: false, resetsAt: fiveReset, windowMs: 5 * HOUR, projection: proj(fivePct, 9, fiveReset), localUsd: Math.round((fivePct * 0.42) * 100) / 100 }, { source: 'live', ageMs: 2 * MIN, perHour: 9, usdPerPct: 0.42, medianUsd: median.claude }),
            win({ id: 'seven_day', label: 'Weekly', usedPct: weekPct, estimated: true, resetsAt: weekReset, windowMs: 7 * DAY, projection: proj(weekPct, 1.2, weekReset), localUsd: Math.round((weekPct * 3.9) * 100) / 100 }, { source: 'estimated', ageMs: 2 * DAY + 3 * HOUR, perHour: 1.2, usdPerPct: 3.9, medianUsd: median.claude }),
          ],
          rates: [], value: { apiEquivalentUsd30d: 1184.37, planUsd: 100 },
        },
        {
          id: 'codex', label: 'Codex', plan: { name: 'Plus', monthlyUsd: 20 }, source: 'transcript', asOf: at - 7 * MIN, note: null,
          windows: [
            win({ id: 'primary', label: '5-hour', usedPct: 22, estimated: false, resetsAt: codexFive, windowMs: 5 * HOUR, projection: { pctPerHour: 4.5, fullAt: null }, localUsd: 3.81 }, { source: 'cached', ageMs: 7 * MIN, perHour: 4.5, usdPerPct: null, medianUsd: median.codex }),
            win({ id: 'secondary', label: 'Weekly', usedPct: 41, estimated: false, resetsAt: codexWeek, windowMs: 7 * DAY, projection: null, localUsd: 27.4 }, { source: 'cached', ageMs: 7 * MIN, perHour: 0.3, usdPerPct: null, medianUsd: median.codex }),
          ],
          rates: [], value: { apiEquivalentUsd30d: 86.2, planUsd: 20 },
        },
        {
          id: 'nvidia-nim', label: 'NVIDIA NIM', plan: null, source: 'local', asOf: at, note: 'free tier: 40 requests per minute per API key',
          windows: [], rates: [{ id: 'rpm', label: 'Requests / min', used: Math.max(0, Math.round(14 + wave(3, 9))), cap: 40, windowMs: MIN }], value: null,
        },
        { id: 'agy', label: 'Antigravity', plan: null, source: 'none', asOf: null, note: 'no local limit data', windows: [], rates: [], value: null },
      ],
    };
  }

  /** Fictional status-page summaries (one incident on the Anthropic page), shaped like core/extras.js get(). */
  function providerStatus(at = now()) {
    return {
      anthropic: {
        indicator: 'minor',
        description: 'Minor Service Outage',
        incidents: [{ name: 'Elevated error rates on the messages API', status: 'monitoring', impact: 'minor', updatedAt: at - 12 * MIN }],
        fetchedAt: at - 2 * MIN,
      },
      openai: { indicator: 'none', description: 'All Systems Operational', incidents: [], fetchedAt: at - 2 * MIN },
    };
  }

  /** Public-catalog prices (USD per 1M tokens) for ONE fictional model that has no bundled price. */
  const openrouterPrices = () => ({ 'cirrus-2-large': { in: 0.9, out: 3.6 } });

  /** Stand-in for core/project.js resolveProject in demo mode (no fs): absolute roots never leave this module. */
  const projectOf = (cwd) => {
    const name = String(cwd ?? '').split('/').filter(Boolean).pop() || 'project';
    return { key: projectKeyOf(cwd), name, root: null };
  };

  /**
   * Synthetic git reflog text for the public demo (no filesystem access). Same line shape as .git/logs/HEAD so
   * the real parser and session matcher run in demo mode; identity is fictional and never surfaced.
   */
  function reflog(root) {
    const name = String(root ?? '').split('/').filter(Boolean).pop() || 'project';
    const pick = PROJECTS.includes(name) ? name : PROJECTS[0];
    const offset = (PROJECTS.indexOf(pick) + 1) * 7;
    const at = Math.floor(now() / 1000);
    const sha = (salt) => {
      let out = '';
      let n = (seed + offset * 131 + salt * 977) >>> 0;
      for (let i = 0; i < 40; i++) { n = (n * 1664525 + 1013904223) >>> 0; out += '0123456789abcdef'[n >>> 28]; }
      return out;
    };
    const lines = [
      [1, 26 * 60, 'commit: Add pagination to orders endpoint'],
      [2, 9 * 60, 'commit: Harden input validation'],
      [3, 2 * 60, 'merge: Feature branch into main'],
    ];
    return lines.map(([n, ago, msg]) => `${sha(n - 1)} ${sha(n)} Demo Builder <demo@example.test> ${at - ago} +0000\t${msg}`).join('\n');
  }

  /** Live sessions the demo currently drives (roots + subagents; not the backdated attention scene). */
  const liveCount = () => live.size;

  return { history, start, stop, limits, providerStatus, openrouterPrices, projectOf, reflog, step, liveCount };
}
