/**
 * test-health.js - in-memory project test/build health derived from tool events.
 *
 * Invariants:
 *  - Pure/in-memory: never throws on malformed events, clips strings, bounds seen/pending/project/run maps.
 *  - classifyTestTool recognises common test/build command shapes in a tool summary (or name) and returns
 *    { kind: 'test'|'build', command } with the command clipped to 120 chars, or null.
 *  - observe() dedupes by ev.key, starts pending runs only for classified calls carrying callId, and records
 *    a run only when a matching tool_result completes a pending call within 2 hours. Pending older than 2h is
 *    dropped. tool_error marks a pending call failed (a single run, never a double count) and is ignored when
 *    a result already landed.
 *  - redSince is the start timestamp of the first failing run after a green/empty state; a later passing run
 *    resolves it and accumulates the interval into redMs. snapshot() adds the current red interval up to `at`,
 *    clamped >= 0 so redMs never goes negative. Unknown outcomes (non-boolean ok) count in `unknown` only.
 *  - Snapshots contain only project names, clipped commands, harness names and numbers (no raw summaries,
 *    arguments or paths) and return fresh copies.
 */
const COMMAND_MAX = 120;
const PROJECT_MAX = 120;
const HARNESS_MAX = 60;
const KEY_MAX = 240;
const PENDING_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_SEEN = 20000;

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const capNum = (v, dflt, min = 0) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return dflt;
  const n = Math.floor(v);
  return n >= min ? n : dflt;
};

function cleanText(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
}

function tokenize(s) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function splitSegments(raw) {
  const out = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '&' || ch === '|' || ch === ';' || ch === '\n' || ch === '\r') {
      out.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  out.push(raw.slice(start));
  return out;
}

function baseName(tok) {
  let t = typeof tok === 'string' ? tok : '';
  const i = Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\'));
  if (i >= 0) t = t.slice(i + 1);
  return t.replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'ksh']);
const PREFIXES = new Set(['sudo', 'env', 'time', 'nice', 'command', 'exec', 'nohup', 'builtin', 'busybox']);

/** Tokenize one shell command segment, unwrapping common prefixes and `sh -c` wrappers. */
function prepareTokens(input, depth = 0) {
  if (depth > 4) return [];
  let s = typeof input === 'string' ? input.trim() : '';
  s = s.replace(/^[({]+/, '').replace(/[)}]+$/, '').trim();
  if (s.startsWith('!')) s = s.slice(1).trim();
  let toks = tokenize(s);
  for (let guard = 0; guard < 12 && toks.length; guard++) {
    while (toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0])) toks.shift();
    if (!toks.length) return [];
    const base = baseName(toks[0]);
    if (PREFIXES.has(base)) {
      toks.shift();
      while (toks.length && toks[0].startsWith('-')) {
        const f = toks.shift();
        if ((base === 'sudo' || base === 'nice') && /^-(u|g|n)$/.test(f) && toks.length) toks.shift();
        if (base === 'env' && /^-(u|S)$/.test(f) && toks.length) toks.shift();
      }
      continue;
    }
    if (base === 'timeout') {
      toks.shift();
      while (toks.length && toks[0].startsWith('-')) {
        const f = toks.shift();
        if (/^-(s|k)$/.test(f) && toks.length) toks.shift();
      }
      if (toks.length) toks.shift(); // duration
      continue;
    }
    if (SHELLS.has(base)) {
      let ci = -1;
      for (let i = 1; i < toks.length; i++) {
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(toks[i])) { ci = i; break; }
      }
      if (ci === -1 || ci + 1 >= toks.length) return [];
      return prepareTokens(toks.slice(ci + 1).join(' '), depth + 1);
    }
    break;
  }
  return toks;
}

const MANAGER_VALUE_FLAGS = new Set([
  '--prefix', '--cwd', '-c', '--dir', '--filter', '-f', '--package', '--registry', '--userconfig',
  '--cache', '--store-dir', '--config', '--loglevel', '--network-timeout', '--location', '--otp',
  '--tag', '--workspace', '--reporter', '--scope', '--shell',
]);

function parseManagerArgs(args) {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--') { i++; break; }
    if (a.startsWith('-')) {
      i++;
      if (!a.includes('=') && MANAGER_VALUE_FLAGS.has(a.toLowerCase()) && i < args.length) i++;
      continue;
    }
    break;
  }
  const sub = i < args.length ? args[i] : null;
  let j = i + 1;
  while (j < args.length) {
    const a = args[j];
    if (a === '--') { j++; break; }
    if (a.startsWith('-')) {
      j++;
      if (!a.includes('=') && MANAGER_VALUE_FLAGS.has(a.toLowerCase()) && j < args.length) j++;
      continue;
    }
    break;
  }
  return { sub, pos: j < args.length ? args[j] : null };
}

function scriptKind(name) {
  if (typeof name !== 'string') return null;
  const n = name.toLowerCase();
  if (n === 'test' || n.startsWith('test:') || n.startsWith('test-') || n.startsWith('test_')) return 'test';
  if (n === 'build' || n.startsWith('build:') || n.startsWith('build-') || n.startsWith('build_')) return 'build';
  return null;
}

function firstPositional(args, valueFlags = new Set()) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) continue;
    if (a === '--') break;
    if (a.startsWith('-')) {
      if (!a.includes('=') && valueFlags.has(a) && i + 1 < args.length) i++;
      continue;
    }
    return a.toLowerCase();
  }
  return null;
}

function allPositionals(args, valueFlags = new Set()) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) continue;
    if (a === '--') continue;
    if (a.startsWith('-')) {
      if (!a.includes('=') && valueFlags.has(a) && i + 1 < args.length) i++;
      continue;
    }
    out.push(a.toLowerCase());
  }
  return out;
}

const GO_VALUE_FLAGS = new Set(['-C', '-modfile', '-tags', '-ldflags', '-overlay', '-p', '-asmflags', '-gcflags', '-buildvcs', '-o', '-mod']);
const CARGO_VALUE_FLAGS = new Set(['--manifest-path', '--target', '--profile', '-p', '--package', '--features', '-f', '--bin', '--example', '--test', '--jobs', '-j', '--color', '--config', '--target-dir', '--message-format']);
const SWIFT_VALUE_FLAGS = new Set(['--package-path', '-c', '--configuration', '--build-path', '--scratch-path', '-Xswiftc', '-Xcc']);
const DOTNET_VALUE_FLAGS = new Set(['-c', '--configuration', '-f', '--framework', '-r', '--runtime', '-o', '--output', '--project', '-p']);
const GRADLE_VALUE_FLAGS = new Set(['-p', '--project-dir', '-b', '--build-file', '-c', '--settings-file', '--gradle-user-home', '-g']);
const MAVEN_VALUE_FLAGS = new Set(['-f', '--file', '-P', '--projects', '-s', '--settings', '-gs', '--global-settings', '-pl', '--also-make', '-D']);
const MAKE_VALUE_FLAGS = new Set(['-C', '-f', '--directory', '--file', '-I', '--include-dir', '-o', '--old-file', '-W', '--what-if', '-l', '--load-average']);

function makeKind(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) continue;
    if (a.startsWith('-')) {
      if (!a.includes('=') && !/^-j\d+$/.test(a) && MAKE_VALUE_FLAGS.has(a) && i + 1 < args.length) i++;
      continue;
    }
    const k = scriptKind(a);
    if (k) return k;
  }
  return null;
}

function matchTokens(input, depth = 0) {
  if (depth > 5) return null;
  let toks = input;
  if (typeof input === 'string') toks = prepareTokens(input);
  if (!Array.isArray(toks) || !toks.length) return null;
  let cmd = baseName(toks[0]);
  let args = toks.slice(1);

  // Command prefixes: npx/pnpx/bunx <tool>, pnpm/yarn/npm exec|dlx <tool>, poetry/uv run <tool>.
  if (cmd === 'npx' || cmd === 'pnpx' || cmd === 'bunx') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
      const f = args[i++];
      if (/^-(p|--package)$/.test(f) && i < args.length) i++;
    }
    if (i >= args.length) return null;
    return matchTokens(args.slice(i), depth + 1);
  }
  if ((cmd === 'pnpm' || cmd === 'yarn' || cmd === 'npm') && args.length && (args[0] === 'exec' || args[0] === 'dlx')) {
    let i = 1;
    while (i < args.length && args[i].startsWith('-')) {
      const f = args[i++];
      if (/^-(p|--package|--filter|-F|-C)$/.test(f) && i < args.length) i++;
    }
    if (i >= args.length) return null;
    return matchTokens(args.slice(i), depth + 1);
  }
  if ((cmd === 'poetry' || cmd === 'uv' || cmd === 'pipenv' || cmd === 'pdm') && args.length && args[0] === 'run') {
    let i = 1;
    while (i < args.length && args[i].startsWith('-')) i++;
    if (i >= args.length) return null;
    return matchTokens(args.slice(i), depth + 1);
  }

  // Node package managers.
  if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun') {
    const { sub, pos } = parseManagerArgs(args);
    const s = sub ? sub.toLowerCase() : '';
    if (s === 'test' || (cmd === 'npm' && s === 't')) return 'test';
    if (s === 'run' || s === 'run-script') return pos ? scriptKind(pos) : null;
    if (s === 'build') return 'build';
    if (s) {
      const k = scriptKind(s);
      if (k && (cmd === 'yarn' || cmd === 'pnpm' || cmd === 'bun')) return k;
    }
    return null;
  }

  // JS test commands and build tools.
  if (cmd === 'vitest' || cmd === 'jest' || cmd === 'mocha' || cmd === 'ava' || cmd === 'tap') return 'test';
  if (cmd === 'tsc' || cmd === 'vue-tsc' || cmd === 'webpack' || cmd === 'rollup' || cmd === 'esbuild' || cmd === 'tsup' || cmd === 'parcel' || cmd === 'vite' || cmd === 'next' || cmd === 'nuxt' || cmd === 'astro' || cmd === 'angular' || cmd === 'ng' || cmd === 'nest' || cmd === 'turbo' || cmd === 'nx') {
    if (cmd === 'tsc' || cmd === 'vue-tsc' || cmd === 'webpack' || cmd === 'rollup' || cmd === 'esbuild' || cmd === 'tsup' || cmd === 'parcel') return 'build';
    const pos = allPositionals(args);
    if (pos.includes('test')) return 'test';
    if (pos.includes('build')) return 'build';
    return null;
  }
  if (cmd === 'node' && args.some((a) => a === '--test' || a.startsWith('--test-'))) return 'test';
  if (cmd === 'playwright' && args.length && args[0].toLowerCase() === 'test') return 'test';
  if (cmd === 'cypress' && args.length && args[0].toLowerCase() === 'run') return 'test';
  if (cmd === 'gradlew' || cmd === 'gradle') {
    for (const t of allPositionals(args, GRADLE_VALUE_FLAGS)) {
      if (t === 'test' || t.startsWith('test:') || t.startsWith('test-')) return 'test';
      if (t === 'build' || t.startsWith('assemble') || t === 'jar' || t === 'check') return 'build';
    }
    return null;
  }
  if (cmd === 'mvn' || cmd === 'mvnw') {
    for (const t of allPositionals(args, MAVEN_VALUE_FLAGS)) {
      if (t === 'test' || t === 'surefire:test' || t === 'failsafe:integration-test') return 'test';
      if (t === 'package' || t === 'install' || t === 'verify' || t === 'compile' || t === 'deploy') return 'build';
    }
    return null;
  }
  if (cmd === 'flutter' || cmd === 'dart') {
    const pos = allPositionals(args);
    if (pos[0] === 'test') return 'test';
    if (pos[0] === 'build' || pos[0] === 'compile') return 'build';
    return null;
  }
  if (cmd === 'pytest' || cmd === 'py.test' || cmd === 'tox' || cmd === 'nosetests' || cmd === 'nox') return 'test';
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(cmd) || cmd === 'py' || cmd === 'pypy' || cmd === 'pypy3') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-m' && i + 1 < args.length) {
        const mod = args[i + 1].toLowerCase();
        if (mod === 'pytest' || mod === 'unittest' || mod === 'nose2') return 'test';
        if (mod === 'build') return 'build';
        break;
      }
      if (!a.startsWith('-')) break;
    }
    if (args.length >= 2 && /(^|[\\/])manage\.py$/i.test(args[0]) && args[1].toLowerCase() === 'test') return 'test';
    return null;
  }
  if (cmd === 'go') {
    const action = firstPositional(args, GO_VALUE_FLAGS);
    if (action === 'test') return 'test';
    if (action === 'build') return 'build';
    return null;
  }
  if (cmd === 'cargo') {
    let i = 0;
    while (i < args.length && args[i].startsWith('+')) i++;
    const action = firstPositional(args.slice(i), CARGO_VALUE_FLAGS);
    if (action === 'test' || action === 'nextest') return 'test';
    if (action === 'build') return 'build';
    return null;
  }
  if (cmd === 'swift') {
    const action = firstPositional(args, SWIFT_VALUE_FLAGS);
    if (action === 'test') return 'test';
    if (action === 'build') return 'build';
    return null;
  }
  if (cmd === 'dotnet') {
    const action = firstPositional(args, DOTNET_VALUE_FLAGS);
    if (action === 'test') return 'test';
    if (action === 'build' || action === 'publish' || action === 'pack') return 'build';
    return null;
  }
  if (cmd === 'make' || cmd === 'gmake') return makeKind(args);
  if (cmd === 'cmake') return args.some((a) => a === '--build') ? 'build' : null;
  if (cmd === 'ninja') return 'build';
  if (cmd === 'bazel' || cmd === 'bazelisk' || cmd === 'buck2') {
    const action = firstPositional(args);
    if (action === 'test') return 'test';
    if (action === 'build') return 'build';
    return null;
  }
  if (cmd === 'deno') {
    const action = firstPositional(args);
    if (action === 'test') return 'test';
    if (action === 'compile' || action === 'bundle' || action === 'build') return 'build';
    return null;
  }
  if (cmd === 'zig') {
    const pos = allPositionals(args);
    if (pos[0] === 'build' || pos[0] === 'b') return pos.includes('test') ? 'test' : 'build';
    if (pos[0] === 'test') return 'test';
    return null;
  }
  if (cmd === 'mix') {
    const action = firstPositional(args);
    if (action === 'test') return 'test';
    if (action === 'compile' || action === 'build' || action === 'release') return 'build';
    return null;
  }
  if (cmd === 'docker' || cmd === 'podman' || cmd === 'nerdctl') {
    const pos = allPositionals(args);
    if (pos[0] === 'build') return 'build';
    if (pos[0] === 'buildx' && pos[1] === 'build') return 'build';
    if (pos[0] === 'compose' && pos.includes('build')) return 'build';
    if (pos[0] === 'image' && pos[1] === 'build') return 'build';
    return null;
  }
  if (cmd === 'xcodebuild') {
    const lower = args.map((a) => a.toLowerCase());
    if (lower.includes('test') || lower.includes('test-without-building')) return 'test';
    if (lower.some((a) => /^-(version|showsdks|list|showdestinations|showBuildSettings)$/i.test(a))) return null;
    return 'build';
  }
  return null;
}

/** Classify a tool call {name, summary} into a test/build command, or null. */
export function classifyTestTool(tool) {
  if (!isObj(tool)) return null;
  const candidates = [];
  const summary = typeof tool.summary === 'string' ? tool.summary : typeof tool.command === 'string' ? tool.command : '';
  const name = typeof tool.name === 'string' ? tool.name : '';
  if (summary.trim()) candidates.push(summary);
  if (name.trim()) candidates.push(name);
  for (const raw of candidates) {
    const shown = raw.trim();
    if (!shown) continue;
    for (const seg of splitSegments(shown)) {
      let kind = null;
      try {
        kind = matchTokens(seg);
      } catch {
        kind = null;
      }
      if (kind) return { kind, command: shown.slice(0, COMMAND_MAX) };
    }
  }
  return null;
}

function setBounded(map, key, value, limit) {
  if (limit <= 0) return;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
}

const RED_LOG_MAX = 2000;

/** Recompute red intervals in start-time order (results may arrive out of order). */
function recomputeRed(ps) {
  if (ps.redLog.length > 1) ps.redLog.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  if (ps.redLog.length > RED_LOG_MAX) {
    const excess = ps.redLog.length - RED_LOG_MAX;
    let open = null;
    let closed = ps.redBaseMs;
    let openIdx = -1;
    for (let i = 0; i < excess; i++) {
      const r = ps.redLog[i];
      if (!r.ok) {
        if (open === null) { open = r.ts; openIdx = i; }
      } else if (open !== null) {
        closed += Math.max(0, r.ts - open);
        open = null;
        openIdx = -1;
      }
    }
    ps.redBaseMs = closed;
    const drop = openIdx >= 0 ? openIdx : excess;
    if (drop > 0) ps.redLog.splice(0, drop);
  }
  let open = null;
  let closed = ps.redBaseMs;
  for (const r of ps.redLog) {
    if (!r.ok) {
      if (open === null) open = r.ts;
    } else if (open !== null) {
      closed += Math.max(0, r.ts - open);
      open = null;
    }
  }
  ps.redSince = open;
  ps.redAccumMs = closed;
}

export function createTestHealth({ now = Date.now, maxProjects = 80, maxRunsPerProject = 100, maxPending = 1000 } = {}) {
  const capProjects = capNum(maxProjects, 80);
  const capRuns = capNum(maxRunsPerProject, 100);
  const capPending = capNum(maxPending, 1000);

  /** @type {Map<string, {project:string, pass:number, fail:number, unknown:number, lastTest:object|null, lastBuild:object|null, timeline:object[], redSince:number|null, redAccumMs:number, latestTs:number|null}>} */
  const projects = new Map();
  /** @type {Map<string, {kind:string, command:string, startTs:number, project:string|null, harness:string|null, failedByError:boolean}>} */
  const pending = new Map();
  /** @type {Map<string, true>} */
  const seen = new Map();

  function remember(key) {
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.set(key, true);
    while (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value);
    return true;
  }

  function callKeyOf(ev) {
    if (typeof ev.callId !== 'string' || !ev.callId) return null;
    const sid = typeof ev.sessionId === 'string' ? ev.sessionId.slice(0, 200) : '';
    return `${sid}\u0000${ev.callId.slice(0, 200)}`;
  }

  const metaProject = (ev, meta) => cleanText(meta && meta.project, PROJECT_MAX) ?? cleanText(ev && ev.project, PROJECT_MAX);
  const metaHarness = (ev, meta) => cleanText(meta && meta.harness, HARNESS_MAX) ?? cleanText(ev && ev.harness, HARNESS_MAX);

  function prunePending(at) {
    if (at === null) return;
    for (const [k, p] of pending) {
      if (at - p.startTs > PENDING_TTL_MS) pending.delete(k);
    }
  }

  function ensureProject(name) {
    let ps = projects.get(name);
    if (ps) return ps;
    if (capProjects <= 0) return null;
    if (projects.size >= capProjects) {
      let victim = null;
      let victimTs = Infinity;
      for (const [k, st] of projects) {
        const ts = st.latestTs === null ? -Infinity : st.latestTs;
        if (ts < victimTs) { victim = k; victimTs = ts; }
      }
      if (victim !== null) projects.delete(victim);
    }
    ps = {
      project: name,
      pass: 0,
      fail: 0,
      unknown: 0,
      lastTest: null,
      lastBuild: null,
      timeline: [],
      redSince: null,
      redAccumMs: 0,
      redBaseMs: 0,
      redLog: [],
      redSeq: 0,
      latestTs: null,
    };
    projects.set(name, ps);
    return ps;
  }

  function recordRun(project, run) {
    const ps = ensureProject(project);
    if (!ps) return;
    if (ps.latestTs === null || run.ts > ps.latestTs) ps.latestTs = run.ts;
    if (run.ok === null) {
      ps.unknown += 1;
      return;
    }
    const known = {
      ts: run.ts,
      kind: run.kind,
      command: run.command,
      ok: run.ok,
      durationMs: run.durationMs,
      harness: run.harness,
    };
    if (run.ok) ps.pass += 1;
    else ps.fail += 1;

    // Red state follows completed runs ordered by start time, not result arrival order.
    ps.redLog.push({ ts: run.ts, seq: ++ps.redSeq, ok: run.ok });
    recomputeRed(ps);

    if (run.kind === 'test') {
      if (!ps.lastTest || run.ts >= ps.lastTest.ts) ps.lastTest = known;
    } else if (run.kind === 'build') {
      if (!ps.lastBuild || run.ts >= ps.lastBuild.ts) ps.lastBuild = known;
    }
    if (capRuns > 0) {
      ps.timeline.push({ ts: run.ts, kind: run.kind, ok: run.ok, command: run.command, durationMs: run.durationMs });
      while (ps.timeline.length > capRuns) ps.timeline.shift();
    }
  }

  function observe(ev, meta = {}) {
    try {
      if (!isObj(ev)) return;
      const type = ev.type;
      if (type !== 'tool' && type !== 'tool_result' && type !== 'tool_error') return;
      const key = typeof ev.key === 'string' && ev.key ? ev.key.slice(0, KEY_MAX) : null;
      if (key && !remember(key)) return;
      const m = isObj(meta) ? meta : {};
      const ts = finite(ev.ts);
      if (ts !== null) prunePending(ts);

      if (type === 'tool') {
        const cls = classifyTestTool(ev.tool);
        if (!cls) return;
        const ck = callKeyOf(ev);
        if (!ck || capPending <= 0) return;
        const startTs = ts !== null ? ts : finite(now()) ?? 0;
        setBounded(pending, ck, {
          kind: cls.kind,
          command: cls.command,
          startTs,
          project: metaProject(ev, m),
          harness: metaHarness(ev, m),
          failedByError: false,
        }, capPending);
        return;
      }

      if (type === 'tool_error') {
        const ck = callKeyOf(ev);
        if (!ck) return;
        const p = pending.get(ck);
        if (!p) return;
        if (ts !== null && ts - p.startTs > PENDING_TTL_MS) {
          pending.delete(ck);
          return;
        }
        p.failedByError = true;
        return;
      }

      // tool_result: a matching pending classified call completes one run (once).
      const ck = callKeyOf(ev);
      if (!ck) return;
      const p = pending.get(ck);
      if (!p) return;
      pending.delete(ck);
      const endTs = ts !== null ? ts : p.startTs;
      if (endTs - p.startTs > PENDING_TTL_MS) return;
      const project = metaProject(ev, m) ?? p.project;
      if (!project) return;
      const harness = metaHarness(ev, m) ?? p.harness;
      let ok = null;
      if (typeof ev.ok === 'boolean') ok = ev.ok;
      if (p.failedByError) ok = false;
      const durationMs = Math.max(0, endTs - p.startTs);
      recordRun(project, {
        ts: p.startTs,
        kind: p.kind,
        command: p.command,
        ok,
        durationMs,
        harness,
      });
    } catch {
      /* observation must never throw into ingest */
    }
  }

  function snapshot(at = now()) {
    try {
      const a = finite(at);
      const t = a !== null ? a : finite(now()) ?? 0;
      prunePending(t);
      const entries = [];
      let totalPass = 0;
      let totalFail = 0;
      let totalUnknown = 0;
      for (const ps of projects.values()) {
        const redMs = Math.max(0, ps.redAccumMs + (ps.redSince !== null ? Math.max(0, t - ps.redSince) : 0));
        const timeline = ps.timeline
          .map((r, idx) => ({ r, idx }))
          .sort((x, y) => x.r.ts - y.r.ts || x.idx - y.idx)
          .map(({ r }) => ({ ts: r.ts, kind: r.kind, ok: r.ok, command: r.command, durationMs: r.durationMs }));
        entries.push({
          latest: ps.latestTs,
          row: {
            project: ps.project,
            lastTest: ps.lastTest ? { ...ps.lastTest } : null,
            lastBuild: ps.lastBuild ? { ...ps.lastBuild } : null,
            pass: ps.pass,
            fail: ps.fail,
            unknown: ps.unknown,
            redSince: ps.redSince,
            redMs,
            timeline,
          },
        });
        totalPass += ps.pass;
        totalFail += ps.fail;
        totalUnknown += ps.unknown;
      }
      entries.sort((a, b) => {
        const x = a.latest;
        const y = b.latest;
        if (x !== y) {
          if (x === null) return 1;
          if (y === null) return -1;
          return y - x;
        }
        return cmpStr(a.row.project, b.row.project);
      });
      const rows = entries.slice(0, capProjects).map((e) => e.row);
      return {
        generatedAt: t,
        projects: rows,
        totals: {
          runs: totalPass + totalFail + totalUnknown,
          pass: totalPass,
          fail: totalFail,
          projects: rows.length,
        },
      };
    } catch {
      const a = finite(at);
      return {
        generatedAt: a !== null ? a : finite(now()) ?? 0,
        projects: [],
        totals: { runs: 0, pass: 0, fail: 0, projects: 0 },
      };
    }
  }

  /** Drop one project's observed runs (late hidden-project discovery). */
  function forgetProject(project) {
    try {
      if (typeof project !== 'string' || !project) return;
      projects.delete(project);
      for (const [key, p] of pending) if (p.project === project) pending.delete(key);
    } catch { /* cleanup is best effort */ }
  }

  return { observe, snapshot, forgetProject };
}
