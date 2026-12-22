/**
 * adapters/safe.js - central read-safety policy for every kulis adapter and for the core reader.
 *
 * Maintainer notes (invariants):
 *  - kulis is READ-ONLY with respect to agent data dirs (~/.claude, ~/.omp, ~/.gemini, ~/.codex, ~/.vibe), with ONE
 *    user-approved exception: the Claude login write-back (assertClaudeCredentialsWritable, below).
 *    Nothing in this file writes, locks or opens anything; it only decides what MAY be read, plus the one
 *    place Kulis may write (assertKulisWritable: files directly inside ~/.config/kulis).
 *  - The core's tailer/reader must call assertReadable(adapterId, path, env) before every open().
 *    Adapters themselves never open transcript files (discover() only lists and stats).
 *  - Deny rules always win over allow rules: isAllowedPath() starts with isDeniedPath().
 *  - SQLite access goes only through guardTable()/safeSelect()/safeSelectSince()/safeColumns(): a
 *    table allowlist (global {model_usage, usage_history} plus a per-adapter extension map, see
 *    ADAPTER_TABLES), a regex refusal of auth/cred/token/key/secret tables, explicit column lists,
 *    never SELECT *. agent.db / opencode.db also hold auth/credential tables - they must stay unreachable.
 *  - Harnesses added after the first five (pi, qwen, gemini, copilot, droid, amp, opencode, kilo, goose,
 *    cline/roo/kilo-legacy) use the data-driven ADAPTER_ROOTS/ADAPTER_FILES tables below. env.vars (an
 *    optional {NAME: value} snapshot of process.env injected by the app) feeds XDG_* and per-tool
 *    overrides; without it everything resolves relative to env.home, so tests with a fake home are
 *    hermetic regardless of the developer's real environment.
 *  - Four ids are explicit exceptions to the secret denylist (EXACT_ID_ALLOWED / project-git below):
 *    'claude-credentials' (<home>/.claude/.credentials.json), 'codex-auth' (<home>/.codex/auth.json) and
 *    'omp-auth-db' (<home>/.omp/agent/agent.db, for the OpenCode Go API key that omp stores; user-approved) are
 *    exact-path allowances used ONLY by core/credentials.js to read an access token for the live limit poll;
 *    they never allow a symlink. assertClaudeCredentialsWritable() is the matching WRITE allowance for the Claude
 *    file alone (token refresh write-back on non-macOS, see core/claude-auth.js): the exact file plus its own
 *    temp sibling, no symlink anywhere on the path, never any other file in ~/.claude. 'project-git' allows only <dir>/.git, <dir>/.git/HEAD and
 *    <dir>/.git/worktrees/<name>/HEAD (size-capped) so core/project.js can find a repo root and branch.
 *    'project-reflog' allows only the regular-file reflog shapes <dir>/.git/logs/HEAD and
 *    <...>/.git/worktrees/<name>/logs/HEAD (512 KiB cap, symlink/FIFO refused) so core/project.js can read commit
 *    timelines without running git. Every other id still goes through isDeniedPath() first, so these files stay
 *    unreachable for adapters.
 *  - No network, no child processes, no timers here.
 *  - Also hosts two small filesystem helpers shared by adapters (walkFiles, clip) so adapters stay
 *    pure parsers with one consistent, bounded, symlink-free directory walk.
 * Side effects: walkFiles() performs readdir/stat calls only.
 */
import { scrubSecretText, cutText } from '../core/redact.js';
import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------- deny rules

/** Basename patterns that must never be read, anywhere. Lower-cased basename is tested. */
const DENIED_BASENAME = [
  /\.key$/, // claude sessions/<pid>.key etc.
  /^auth/, // auth.json, auth_credentials ...
  /credential/,
  /oauth/,
  /cache\.json$/, // whoami_cache.json, managed_config_cache.json
  /^whoami/,
  /^config.*\.(toml|json)$/, // config.toml, config.json, config.local.json
  /^\.env/, // .env, .env.local
  /\.(pem|p12|pfx)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)/,
];

/** Exact directory names that are never traversed into for reading. */
const DENIED_SEGMENT = new Set(['credentials', '.credentials', 'oauth', '.ssh', '.gnupg', '.aws']);

/**
 * True when the path points at something secret-bearing. Pure string check, no fs access.
 * @param {string} p
 * @returns {boolean}
 */
export function isDeniedPath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.includes('\0')) return true;
  const parts = p.split(/[\\/]+/).filter(Boolean);
  const base = (parts[parts.length - 1] || '').toLowerCase();
  if (DENIED_BASENAME.some((re) => re.test(base))) return true;
  for (let i = 0; i < parts.length - 1; i++) {
    if (DENIED_SEGMENT.has(parts[i].toLowerCase())) return true;
  }
  return false;
}

// ---------------------------------------------------------------- allowlist

/** Ids whose exact path is allowed even though isDeniedPath() would refuse it (credential files). */
const EXACT_ID_ALLOWED = new Set(['claude-credentials', 'codex-auth', 'omp-auth-db']);
/** Size caps for project-git reads: a `.git` pointer file / a HEAD file are tiny. */
const GIT_FILE_MAX = 4096;
/** Size cap for project-reflog reads (512 KiB): enough history, bounded so one huge file cannot hog memory. */
const REFLOG_FILE_MAX = 512 * 1024;
const WORKTREE_NAME = /^[A-Za-z0-9._+@,=-]{1,128}$/; // git keeps + @ , = in worktree names

/** True for <dir>/.git, <dir>/.git/HEAD and <dir>/.git/worktrees/<name>/HEAD (absolute, lexical). */
function isProjectGitPath(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) return false;
  const base = path.basename(p);
  if (base === '.git') return true;
  if (base !== 'HEAD') return false;
  const dir = path.dirname(p);
  if (path.basename(dir) === '.git') return true;
  const wt = path.dirname(dir);
  return path.basename(wt) === 'worktrees' && path.basename(path.dirname(wt)) === '.git' && WORKTREE_NAME.test(path.basename(dir));
}

/** project-git: shape check on the lexical path, the real target and a size cap; symlinked leaf refused. */
function isAllowedProjectGit(abs) {
  // Only the leaf shape matters here: a repo kept in a folder named 'oauth' or 'credentials' must still get its
  // identity. The read is a tiny .git pointer or HEAD ref (size-capped, symlinked leaf refused), never a secret.
  if (!isProjectGitPath(abs) || abs.includes('\0')) return false;
  let lst;
  try {
    lst = fs.lstatSync(abs);
  } catch {
    return true; // nonexistent: nothing to read
  }
  // Only a regular file or a directory: a FIFO, socket or device would block the synchronous read forever.
  if (lst.isSymbolicLink() || !(lst.isFile() || lst.isDirectory())) return false;
  if (lst.isFile() && lst.size > GIT_FILE_MAX) return false;
  try {
    const real = fs.realpathSync(abs); // parents may legitimately be links (/tmp, /var); the shape must survive
    return isProjectGitPath(real);
  } catch {
    return false;
  }
}

/** True for <dir>/.git/logs/HEAD and <...>/.git/worktrees/<name>/logs/HEAD (absolute, lexical). */
function isProjectReflogPath(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')) return false;
  if (path.basename(p) !== 'HEAD') return false;
  const logs = path.dirname(p);
  if (path.basename(logs) !== 'logs') return false;
  const gitdir = path.dirname(logs);
  if (path.basename(gitdir) === '.git') return true;
  const wt = path.dirname(gitdir);
  return path.basename(wt) === 'worktrees' && path.basename(path.dirname(wt)) === '.git' && WORKTREE_NAME.test(path.basename(gitdir));
}

/**
 * project-reflog: shape check on the lexical path, the real target and a 512 KiB cap. Only a regular file is
 * readable (unlike project-git's `.git` directory): a symlink leaf, FIFO, socket or directory is refused.
 */
function isAllowedProjectReflog(abs) {
  // Shape-only like project-git: a repo kept under a folder named 'oauth' or 'credentials' still has git metadata,
  // while the two reflog shapes can never name a credential/config file. A symlinked leaf is refused below.
  if (!isProjectReflogPath(abs)) return false;
  let lst;
  try {
    lst = fs.lstatSync(abs);
  } catch {
    return true; // nonexistent: nothing to read
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return false;
  if (lst.size > REFLOG_FILE_MAX) return false;
  try {
    const real = fs.realpathSync(abs); // parents (/tmp, /var) may be links; the reflog shape must survive
    return isProjectReflogPath(real);
  } catch {
    return false;
  }
}

const isInside = (root, p) => {
  const rel = path.relative(root, p);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};
const ext = (p) => path.extname(p).toLowerCase();

/**
 * Per-adapter allowlist. Each rule receives an already-resolved absolute path and the home dir.
 * Keep these narrow: only what the adapter genuinely needs.
 */
const RULES = {
  claude(p, home) {
    const projects = path.join(home, '.claude', 'projects');
    const sessions = path.join(home, '.claude', 'sessions');
    if (isInside(projects, p)) {
      if (ext(p) === '.jsonl') return true;
      // Workflow script meta, read as text only: <proj>/<sid>/workflows/scripts/<name>.js
      const rel = path.relative(projects, p).split(path.sep);
      return rel.length === 5 && rel[2] === 'workflows' && rel[3] === 'scripts' && ext(p) === '.js';
    }
    // Liveness registry: ONLY ^\d+\.json$ directly inside sessions/ (never *.key).
    if (path.dirname(p) === sessions) return /^\d+\.json$/.test(path.basename(p));
    return false;
  },
  omp(p, home) {
    const sessions = path.join(home, '.omp', 'agent', 'sessions');
    const db = path.join(home, '.omp', 'agent', 'agent.db');
    if (isInside(sessions, p)) return ext(p) === '.jsonl';
    return p === db || p === db + '-wal' || p === db + '-shm';
  },
  codex(p, home) {
    for (const d of ['sessions', 'archived_sessions']) {
      if (isInside(path.join(home, '.codex', d), p)) return ext(p) === '.jsonl';
    }
    return false;
  },
  vibe(p, home) {
    const root = path.join(home, '.vibe', 'logs', 'session');
    if (!isInside(root, p)) return false;
    const rel = path.relative(root, p).split(path.sep);
    if (rel.includes('active')) return false; // lock/registry files of live sessions
    const base = path.basename(p).toLowerCase();
    if (base.endsWith('.lock.json') || base.startsWith('.')) return false;
    return ext(p) === '.json' || ext(p) === '.jsonl';
  },
  // Not an adapter: core/limits.js reads exactly ONE file, ~/.claude.json, for the cached plan-usage
  // reading (cachedUsageUtilization) and the rate-limit tier, and drops every other key at once. The
  // tailer's guard only consults adapter ids, so transcripts can never be read under this id, and a
  // symlinked ~/.claude.json that points anywhere but itself is refused.
  'claude-account'(p, home) {
    return p === path.join(home, '.claude.json');
  },
  // Credential files for the live limit poll (core/credentials.js). Exact paths only; see header notes.
  'claude-credentials'(p, home) {
    return p === path.join(home, '.claude', '.credentials.json');
  },
  'codex-auth'(p, home) {
    return p === path.join(home, '.codex', 'auth.json');
  },
  // omp's agent.db, opened read-only by core/credentials.js readOpencodeGoKey() for ONE fixed query (the OpenCode Go
  // API key row of auth_credentials). Exact path, never through a link. Adapters keep using the 'omp' id, whose
  // sqlite access still refuses every auth/credential table through guardTable().
  'omp-auth-db'(p, home) {
    return p === path.join(home, '.omp', 'agent', 'agent.db');
  },
  // Git metadata for project/branch attribution (core/project.js): the repo marker and HEAD files only.
  'project-git'(p) {
    return isProjectGitPath(p);
  },
  // Git reflog for repo/commit timeline (core/project.js readReflog): only the two reflog file shapes.
  'project-reflog'(p) {
    return isProjectReflogPath(p);
  },
  agy(p, home) {
    // v1 is mtime-only: this allows stat() of presence markers. No adapter opens these files.
    const base = path.join(home, '.gemini', 'antigravity');
    return isInside(path.join(base, 'conversations'), p) || isInside(path.join(base, 'brain'), p);
  },
};

// ---------------------------------------------------------------- env-aware roots (newer adapters)

const VSCODE_APPS = ['Code', 'Code - Insiders', 'VSCodium', 'Cursor', 'Windsurf'];

/** Absolute value of env.vars[name] or null (relative/empty values are ignored on purpose). */
const envPath = (env, name) => {
  const v = env && env.vars && env.vars[name];
  return typeof v === 'string' && path.isAbsolute(v) ? v : null;
};

/**
 * XDG base dirs for the injected env. Without env.vars the spec defaults under env.home are used.
 * Windows has no XDG, but several of these CLIs (opencode, amp, crush) deliberately use the same
 * ~/.local/share layout there, so the fallback is shared.
 */
export function xdgDirs(env) {
  const home = env.home;
  return {
    data: envPath(env, 'XDG_DATA_HOME') || path.join(home, '.local', 'share'),
    config: envPath(env, 'XDG_CONFIG_HOME') || path.join(home, '.config'),
    state: envPath(env, 'XDG_STATE_HOME') || path.join(home, '.local', 'state'),
  };
}

/** VS Code-family `User/globalStorage` directories for this platform (not checked for existence). */
export function vscodeGlobalStorageDirs(env) {
  const home = env.home;
  return VSCODE_APPS.map((app) => {
    if (env.platform === 'darwin') return path.join(home, 'Library', 'Application Support', app, 'User', 'globalStorage');
    if (env.platform === 'win32') return path.join(envPath(env, 'APPDATA') || path.join(home, 'AppData', 'Roaming'), app, 'User', 'globalStorage');
    return path.join(xdgDirs(env).config, app, 'User', 'globalStorage');
  });
}

const fromVar = (env, name, ...fallback) => envPath(env, name) || path.join(env.home, ...fallback);
const dbName = (stem) => new RegExp(`^${stem}(-[a-z0-9]+)?\\.db(-wal|-shm)?$`, 'i');
const TASK_ID = /^[A-Za-z0-9_-]{4,80}$/;

/**
 * Data-driven roots + file rules for adapters added after the first five. `roots(env)` returns the
 * lexical directories the adapter may read below; `accept(rel, name)` decides on the path parts below
 * the matching root (rel includes the file name). Keep every accept() narrow: it is the allowlist.
 */
export const ADAPTER_SPECS = {
  pi: {
    roots: (env) => [envPath(env, 'PI_CODING_AGENT_SESSION_DIR') || path.join(fromVar(env, 'PI_CODING_AGENT_DIR', '.pi', 'agent'), 'sessions')],
    accept: (rel) => rel.length === 2 && rel[1].endsWith('.jsonl'),
  },
  qwen: {
    roots: (env) => [path.join(envPath(env, 'QWEN_RUNTIME_DIR') || fromVar(env, 'QWEN_HOME', '.qwen'), 'projects')],
    accept: (rel) => rel.length === 3 && rel[1] === 'chats' && rel[2].endsWith('.jsonl'),
  },
  gemini: {
    roots: (env) => [path.join(fromVar(env, 'GEMINI_CLI_HOME', '.gemini'), 'tmp')],
    // tmp/<slug|hash>/chats/session-*.json(l) or chats/<parent>/<sub>.jsonl; nothing else under tmp/.
    accept: (rel) => rel.length >= 3 && rel.length <= 4 && rel[1] === 'chats' && /\.jsonl?$/.test(rel[rel.length - 1]),
  },
  copilot: {
    roots: (env) => [path.join(fromVar(env, 'COPILOT_HOME', '.copilot'), 'session-state')],
    accept: (rel) => rel.length === 2 && rel[1] === 'events.jsonl',
  },
  droid: {
    roots: (env) => [path.join(fromVar(env, 'FACTORY_DIR', '.factory'), 'sessions')],
    accept: (rel) => rel.length === 2 && (rel[1].endsWith('.jsonl') || /^[0-9a-f-]{8,}\.settings\.json$/i.test(rel[1])),
  },
  amp: {
    roots: (env) => [path.join(xdgDirs(env).data, 'amp', 'threads')],
    accept: (rel) => rel.length === 1 && /^T-[0-9a-f-]+\.json$/i.test(rel[0]),
  },
  opencode: {
    roots: (env) => [path.join(xdgDirs(env).data, 'opencode')],
    accept: (rel) => rel.length === 1 && dbName('opencode').test(rel[0]),
  },
  goose: {
    roots: (env) => [path.join(xdgDirs(env).data, 'goose', 'sessions'), ...(envPath(env, 'GOOSE_PATH_ROOT') ? [path.join(envPath(env, 'GOOSE_PATH_ROOT'), 'data', 'sessions')] : [])],
    accept: (rel) => rel.length === 1 && /^sessions\.db(-wal|-shm)?$/.test(rel[0]),
  },
  cline: {
    roots: (env) => [
      ...vscodeGlobalStorageDirs(env).map((d) => path.join(d, 'saoudrizwan.claude-dev', 'tasks')),
      path.join(envPath(env, 'CLINE_DATA_DIR') || path.join(fromVar(env, 'CLINE_DIR', '.cline'), 'data'), 'sessions'),
    ],
    // VS Code tasks/<id>/{ui_messages,task_metadata}.json ; SDK sessions/<id>/<id>.json|<id>.messages.json
    accept: (rel) => rel.length === 2 && TASK_ID.test(rel[0]) && (rel[1] === 'ui_messages.json' || rel[1] === 'task_metadata.json' || rel[1] === `${rel[0]}.json` || rel[1] === `${rel[0]}.messages.json`),
  },
  roo: {
    roots: (env) => vscodeGlobalStorageDirs(env).map((d) => path.join(d, 'rooveterinaryinc.roo-cline', 'tasks')),
    accept: (rel) => rel.length === 2 && (rel[1] === 'ui_messages.json' || rel[1] === 'history_item.json'),
  },
  kilo: {
    roots: (env) => [path.join(xdgDirs(env).data, 'kilo'), ...vscodeGlobalStorageDirs(env).map((d) => path.join(d, 'kilocode.kilo-code', 'tasks'))],
    // kilo.db (+wal/shm) in the data dir; legacy (pre-7) Cline-style task files in globalStorage.
    accept: (rel) => (rel.length === 1 && dbName('kilo').test(rel[0])) || (rel.length === 2 && (rel[1] === 'ui_messages.json' || rel[1] === 'history_item.json')),
  },
};

/** Lexical roots for an adapter: ROOT_DIRS (legacy five, relative to home) or ADAPTER_SPECS. */
function lexicalRoots(adapterId, homeAbs, env) {
  if (ROOT_DIRS[adapterId]) return ROOT_DIRS[adapterId].map((rel) => path.join(homeAbs, ...rel));
  const spec = ADAPTER_SPECS[adapterId];
  return spec ? spec.roots({ ...env, home: homeAbs }) : [];
}

/** Roots an adapter reads (public so adapters.roots() and the allowlist can never disagree). */
export function adapterRoots(adapterId, env) {
  try {
    return lexicalRoots(adapterId, path.resolve(env.home), env);
  } catch {
    return [];
  }
}

for (const [id, spec] of Object.entries(ADAPTER_SPECS)) {
  RULES[id] = (p, home, env) => {
    for (const root of spec.roots({ ...env, home })) {
      if (isInside(root, p) && spec.accept(path.relative(root, p).split(path.sep), p) === true) return true;
    }
    return false;
  };
}

/** Directories (relative to home, as path parts) each RULES entry reads from; used by the symlink re-check. */
const ROOT_DIRS = {
  claude: [['.claude', 'projects'], ['.claude', 'sessions']],
  omp: [['.omp', 'agent', 'sessions'], ['.omp', 'agent']],
  codex: [['.codex', 'sessions'], ['.codex', 'archived_sessions']],
  vibe: [['.vibe', 'logs', 'session']],
  agy: [['.gemini', 'antigravity', 'conversations'], ['.gemini', 'antigravity', 'brain']],
  // home itself: lets a symlinked HOME resolve, while a symlinked .claude.json pointing at any other
  // file still fails the rule after mapping back.
  'claude-account': [[]],
};

/**
 * @param {string} adapterId
 * @param {string} p
 * @param {{home:string}} env
 */
export function isAllowedPath(adapterId, p, env) {
  try {
    if (adapterId === 'project-git') return typeof p === 'string' && path.isAbsolute(p) && !p.includes('\0') && isAllowedProjectGit(path.resolve(p));
    if (adapterId === 'project-reflog') return typeof p === 'string' && path.isAbsolute(p) && !p.includes('\0') && isAllowedProjectReflog(path.resolve(p));
    const exact = EXACT_ID_ALLOWED.has(adapterId);
    if (typeof p !== 'string' || (!exact && isDeniedPath(p)) || (exact && (p.includes('\0') || !p))) return false;
    const home = env && env.home;
    if (typeof home !== 'string' || !home) return false;
    const rule = RULES[adapterId];
    if (!rule) return false;
    const abs = path.resolve(p);
    if (rule(abs, path.resolve(home), env) !== true) return false;
    // Symlink defence: the lexical path is allowed; the real target must be too.
    let real = null;
    try {
      real = fs.realpathSync(abs);
    } catch {
      return true; // nonexistent: nothing to follow
    }
    if (real === abs) return true;
    if (exact) return false; // credential files are never read through a link
    if (isDeniedPath(real)) return false;
    // The real target must live under the REAL location of one of the adapter's allowed roots (the
    // roots themselves may be symlinks, e.g. ~/.claude -> dotfiles). It is then mapped back to the
    // lexical root and re-checked by the rule, so a link inside a root that leaves it, or lands on a
    // sibling that the rule does not allow, is still refused.
    const homeAbs = path.resolve(home);
    for (const lexRoot of lexicalRoots(adapterId, homeAbs, env)) {
      let realRoot;
      try {
        realRoot = fs.realpathSync(lexRoot);
      } catch {
        continue;
      }
      if (!isInside(realRoot, real)) continue;
      const mapped = path.join(lexRoot, path.relative(realRoot, real));
      if (!isDeniedPath(mapped) && rule(mapped, homeAbs, env) === true) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Throws Error{code:'KULIS_DENIED'} unless the path is allow-listed for the adapter and not denied.
 * The message names only the adapter and basename to avoid leaking full paths into logs.
 */
export function assertReadable(adapterId, p, env) {
  if (!isAllowedPath(adapterId, p, env)) {
    const name = typeof p === 'string' ? path.basename(p) : String(p);
    const err = new Error(`kulis: read denied for ${adapterId}:${name}`);
    err.code = 'KULIS_DENIED';
    throw err;
  }
}

// ---------------------------------------------------------------- kulis' own state (the ONLY write target)

/** Kulis' private state directory: <home>/.config/kulis. Everything Kulis writes lives directly inside it. */
export function kulisStateDir(home) {
  return path.join(path.resolve(home), '.config', 'kulis');
}

/** Agent data dirs Kulis must never write into (relative to home). */
const AGENT_DIRS = [['.claude'], ['.omp'], ['.gemini'], ['.codex'], ['.vibe'], ['.claude.json']];

/**
 * Throws Error{code:'KULIS_DENIED'} unless `p` is a plain file name directly inside kulisStateDir(home),
 * the directory is not a symlink, and neither it nor `p` resolves into an agent data dir. Pure check plus
 * lstat/realpath; never creates anything. Every write in src/ must call this first (repo-guard enforces it).
 */
export function assertKulisWritable(p, home) {
  const deny = (why) => {
    const err = new Error(`kulis: write denied (${why}): ${typeof p === 'string' ? path.basename(p) : String(p)}`);
    err.code = 'KULIS_DENIED';
    throw err;
  };
  if (typeof p !== 'string' || !p || p.includes('\0') || typeof home !== 'string' || !home) deny('bad path');
  const dir = kulisStateDir(home);
  const abs = path.resolve(p);
  if (path.dirname(abs) !== dir) deny('outside state dir');
  const homeAbs = path.resolve(home);
  const inAgentDir = (x) => AGENT_DIRS.some((parts) => { const d = path.join(homeAbs, ...parts); return x === d || isInside(d, x); });
  if (inAgentDir(abs)) deny('agent dir');
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) deny('state dir is not a plain directory');
    const real = fs.realpathSync(dir);
    let realHome = homeAbs;
    try { realHome = fs.realpathSync(homeAbs); } catch { /* keep lexical */ }
    if (AGENT_DIRS.some((parts) => { const d = path.join(realHome, ...parts); return real === d || isInside(d, real); })) deny('agent dir');
  } catch (e) {
    if (e && e.code === 'KULIS_DENIED') throw e;
    /* missing dir: the caller creates it, then calls again */
  }
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) deny('symlink');
  } catch (e) {
    if (e && e.code === 'KULIS_DENIED') throw e;
  }
}

// ---------------------------------------------------------------- Claude credentials write-back (the ONLY agent-dir write)

/** Temp sibling name used for the atomic rewrite of ~/.claude/.credentials.json. */
const CLAUDE_CRED_TMP = /^\.credentials\.json\.kulis-\d{1,10}\.tmp$/;

/**
 * Throws Error{code:'KULIS_DENIED'} unless `p` is exactly <home>/.claude/.credentials.json or its Kulis temp
 * sibling (.credentials.json.kulis-<pid>.tmp), ~/.claude is a plain directory reached without any symlink, and
 * `p` itself is not a symlink. Used ONLY by core/credentials.js to write back a refreshed Claude login on
 * platforms without the macOS Keychain. Pure check plus lstat/realpath; never creates anything.
 */
export function assertClaudeCredentialsWritable(p, home) {
  const deny = (why) => {
    const err = new Error(`kulis: write denied (${why}): ${typeof p === 'string' ? path.basename(p) : String(p)}`);
    err.code = 'KULIS_DENIED';
    throw err;
  };
  if (typeof p !== 'string' || !p || p.includes('\0') || typeof home !== 'string' || !home) deny('bad path');
  const dir = path.join(path.resolve(home), '.claude');
  const abs = path.resolve(p);
  if (path.dirname(abs) !== dir) deny('outside ~/.claude');
  const base = path.basename(abs);
  if (base !== '.credentials.json' && !CLAUDE_CRED_TMP.test(base)) deny('not the credentials file');
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) deny('~/.claude is not a plain directory');
    if (fs.realpathSync(dir) !== dir) deny('symlink on the path');
  } catch (e) {
    if (e && e.code === 'KULIS_DENIED') throw e;
    deny('~/.claude missing');
  }
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) deny('symlink');
  } catch (e) {
    if (e && e.code === 'KULIS_DENIED') throw e;
  }
}

// ---------------------------------------------------------------- sqlite guard

const DENIED_TABLE = /auth|cred|token|key|secret/i;
const ALLOWED_TABLES = new Set(['model_usage', 'usage_history']);
/**
 * Extra tables per adapter id (only reachable when the caller names its adapter). Content tables are
 * listed because the dashboard needs usage/title/parent; credential-bearing tables of the same
 * databases (opencode: account/control_account/credential/kv; goose: none) are never listed and are also
 * refused by DENIED_TABLE. Antigravity tables hold protobuf blobs that adapters decode for ints only.
 */
export const ADAPTER_TABLES = {
  opencode: ['session', 'session_v2', 'message', 'part'],
  kilo: ['session', 'session_v2', 'message', 'part'],
  goose: ['sessions', 'usage_ledger'],
  agy: ['gen_metadata', 'steps'],
};
// Column refusal is narrower than the table one on purpose: omp's model_usage legitimately has
// a `model_key` column (a model id, not a secret).
const DENIED_COLUMN =
  /auth|cred|secret|passw|email|api_?key|access_?key|private|^token$|_token$|^refresh|^session_key$/i;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Returns the table name unchanged or throws KULIS_DENIED. */
export function guardTable(name, adapterId) {
  const extra = adapterId && ADAPTER_TABLES[adapterId];
  if (typeof name !== 'string' || DENIED_TABLE.test(name) || !(ALLOWED_TABLES.has(name) || (extra && extra.includes(name)))) {
    const err = new Error(`kulis: sqlite table denied: ${String(name).slice(0, 40)}`);
    err.code = 'KULIS_DENIED';
    throw err;
  }
  return name;
}

/** Column names of a guarded table, minus secret-looking ones. Uses PRAGMA table_info only. */
export function safeColumns(db, table, adapterId) {
  guardTable(table, adapterId);
  return db
    .prepare(`PRAGMA table_info("${table}")`)
    .all()
    .map((c) => String(c.name))
    .filter((n) => IDENT.test(n) && !DENIED_COLUMN.test(n));
}

/**
 * SELECT explicit columns from a guarded table, incrementally by rowid.
 * Each returned row carries `_rowid`. Never uses SELECT *.
 * @returns {object[]}
 */
export function safeSelect(db, table, columns, { afterRowid = 0, limit = 1000, adapterId } = {}) {
  guardTable(table, adapterId);
  if (!Array.isArray(columns) || columns.length === 0) {
    const err = new Error('kulis: safeSelect needs an explicit column list');
    err.code = 'KULIS_DENIED';
    throw err;
  }
  for (const c of columns) {
    if (typeof c !== 'string' || !IDENT.test(c) || DENIED_COLUMN.test(c)) {
      const err = new Error(`kulis: sqlite column denied: ${String(c).slice(0, 40)}`);
      err.code = 'KULIS_DENIED';
      throw err;
    }
  }
  const lim = Math.max(1, Math.min(10000, Number(limit) | 0 || 1000));
  const after = Number(afterRowid) || 0;
  const sql = `SELECT rowid AS _rowid, ${columns.map((c) => `"${c}"`).join(', ')} FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`;
  return db.prepare(sql).all(after, lim);
}

/**
 * Rows whose `sinceColumn` is >= `since`, oldest first. For tables that are UPDATED IN PLACE (sessions,
 * streaming messages) where a rowid cursor would miss changes. `since` is bound as a parameter; the
 * column names are identifier-checked. Callers rely on idempotent event keys (>= re-delivers the
 * boundary row on purpose) and must page by advancing `since` to the max seen value.
 */
export function safeSelectSince(db, table, columns, sinceColumn, since, { limit = 1000, adapterId } = {}) {
  guardTable(table, adapterId);
  for (const c of [...columns, sinceColumn]) {
    if (typeof c !== 'string' || !IDENT.test(c) || DENIED_COLUMN.test(c)) {
      const err = new Error(`kulis: sqlite column denied: ${String(c).slice(0, 40)}`);
      err.code = 'KULIS_DENIED';
      throw err;
    }
  }
  if (!Array.isArray(columns) || columns.length === 0) {
    const err = new Error('kulis: safeSelectSince needs an explicit column list');
    err.code = 'KULIS_DENIED';
    throw err;
  }
  const lim = Math.max(1, Math.min(10000, Number(limit) | 0 || 1000));
  const sql = `SELECT rowid AS _rowid, ${columns.map((c) => `"${c}"`).join(', ')} FROM "${table}" WHERE "${sinceColumn}" >= ? ORDER BY "${sinceColumn}", rowid LIMIT ?`;
  return db.prepare(sql).all(since ?? 0, lim);
}

// ---------------------------------------------------------------- shared helpers

/** Upper bounds that keep per-record values (and their integer sums) far below 2^53. */
export const MAX_TOKENS = 1e12;
export const MAX_COST_USD = 1e6;

/**
 * Token counter from untrusted input: always a finite integer in [0, MAX_TOKENS]. NaN, Infinity
 * (JSON 1e999), negatives, non-numeric values all become 0. Never use bare Number(x)||0 for counters.
 */
export function safeCount(v) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.trunc(n), MAX_TOKENS);
}

/** Agent-reported cost in USD: a finite number in [0, MAX_COST_USD], else undefined (= not reported). */
export function safeCost(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined;
  return Math.min(v, MAX_COST_USD);
}

/** True for transient sqlite contention errors (SQLITE_BUSY/LOCKED) as opposed to a missing/corrupt db. */
export function isBusyError(e) {
  if (!e) return false;
  const code = Number(e.errcode) & 0xff;
  if (code === 5 || code === 6) return true;
  return /database (table )?is (locked|busy)|SQLITE_(BUSY|LOCKED)/i.test(String(e.message || e.code || ''));
}

const isWs = (s, i) => {
  const c = s.charCodeAt(i);
  return c <= 32 ? c === 32 || (c >= 9 && c <= 13) : c > 127 && /\s/.test(s[i]);
};

/** Raw index where the whitespace-collapsed text reaches `target` chars (one linear pass, no copies). */
function headEnd(s, target) {
  let len = 0;
  let inWs = true;
  for (let i = 0; i < s.length; i++) {
    if (isWs(s, i)) { if (!inWs) { len++; inWs = true; } } else { len++; inWs = false; }
    if (len >= target) return i + 1;
  }
  return s.length;
}

/**
 * Whitespace runs of RUN_MAX+ chars shrink to their last RUN_KEEP chars, in one linear pass
 * (a /\s{n,}/ regex rescans every start of a slightly shorter run). RUN_KEEP stays above every look-back of the
 * secret rules (256 chars), so their line and distance logic sees the same text.
 */
const RUN_MAX = 1024;
const RUN_KEEP = 512;
function shrinkRuns(s) {
  let out = '';
  let last = 0;
  for (let i = 0; i < s.length;) {
    if (!isWs(s, i)) { i++; continue; }
    let j = i;
    while (j < s.length && isWs(s, j)) j++;
    if (j - i >= RUN_MAX) {
      // Keep the run's own last chars (the line break nearest the next text stays where the line rules look for it),
      // plus one line break if the dropped part had one (it ends the previous line, for the line-end rules).
      const nl = s.slice(i, j - RUN_KEEP).includes('\n');
      out += s.slice(last, i) + (nl ? '\n' : '') + s.slice(j - RUN_KEEP, j);
      last = j;
    }
    i = j;
  }
  return last === 0 ? s : out + s.slice(last);
}

const TOKEN_REACH = 4096; // how far the head may grow to end at whitespace instead of inside a token

/**
 * Collapse whitespace and truncate to at most n chars (with an ellipsis). Secrets are scrubbed first, while the
 * text still has its line structure and whole tokens: the output redactor only sees the clipped text, where a
 * cut-off key or a collapsed YAML line no longer matches.
 */
export function clip(s, n = 160) {
  if (s === null || s === undefined) return '';
  const raw = typeof s === 'string' ? s : String(s);
  // Only the head can be shown: scrub a head a few times the shown length, measured in collapsed chars and ended at
  // whitespace (so the head itself splits no token), with its line structure intact for the secret rules.
  let end = headEnd(raw, n * 4 + 512);
  let split = false;
  if (end < raw.length) {
    let j = end;
    while (j < raw.length && j < end + TOKEN_REACH && !isWs(raw, j)) j++;
    split = j < raw.length && !isWs(raw, j);
    end = j;
  }
  let k = end;
  while (k < raw.length && isWs(raw, k)) k++;
  const more = k < raw.length; // only trailing whitespace dropped is not "more"
  const head = shrinkRuns(raw.slice(0, end));
  const t = scrubSecretText(head).replace(/\s+/g, ' ').trim();
  return cutText(t, n, { more, split });
}

/**
 * True when `raw` is an agent-injected wrapper (<system-reminder>..</system-reminder>, <command-name>,
 * <environment_context>, ...) rather than a real prompt that merely starts with '<' (e.g. "<T> generics ...").
 *
 * Rule: the text starts with an opening tag and either
 *  1. the tag is one the supported agents are known to inject (case-insensitive; Codex also uses a tag
 *     name with a space, "<permissions instructions>", and attributes, "<image name=[Image #1] ...>").
 *     Generic single-word names (image, skill, instructions) also need evidence: attributes, nothing after
 *     the tag, a child element on the next line, or their closing tag; or
 *  2. the whole text is that single element: it ends with the tag's own closing tag and nothing follows.
 * A real prompt that starts with markup but carries text of its own ("<div>hi</div> fix this",
 * "<T> generics break my build", "<my-widget> does not render") is kept. Trade-off: a prompt that is
 * nothing but one element ("<role>..</role>") is treated as a wrapper.
 */
const WRAPPER_TAGS = new Set([
  // Claude Code
  'system-reminder', 'task-notification', 'local-command-caveat', 'local-command-stdout', 'local-command-stderr',
  'command-name', 'command-message', 'command-args', 'command-contents', 'bash-input', 'bash-stdout', 'bash-stderr',
  'user-prompt-submit-hook', 'tools-used-before-summary', 'persisted-output', 'tool_use_error',
  'ide_opened_file', 'ide_selection', 'ide_diagnostics', 'session-start-hook',
  // Codex
  'environment_context', 'user_instructions', 'instructions', 'developer_instructions', 'skills_instructions',
  'permissions instructions', 'plugins_instructions', 'apps_instructions', 'app-context', 'recommended_plugins',
  'multi_agent_mode', 'multi_agent_role', 'collaboration_mode', 'send_user_message_question_reply', 'turn_aborted',
  'subagent_notification', 'image_resize_notice', 'codex_internal_context', 'model_switch', 'skill', 'image',
  'user_shell_command',
]);
export function isInjectedWrapper(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  const m = /^<([A-Za-z][\w-]*)((?:\s[^<>]{0,300})?)\/?>/.exec(s);
  if (!m) return false;
  const first = m[1];
  const rest = m[2].trim();
  // "<permissions instructions>": a multi-word name has no attribute syntax after the first word.
  const full = rest && !/[="'[\]]/.test(rest) ? `${first} ${rest.replace(/\s+/g, ' ')}` : first;
  const known = WRAPPER_TAGS.has(full.toLowerCase()) ? full : WRAPPER_TAGS.has(first.toLowerCase()) ? first : '';
  if (known) {
    // A specific name (hyphen/underscore/space) is evidence enough. A generic single word (<image>, <skill>,
    // <instructions>) is also ordinary prose ("<image> elements do not render"), so it needs more: attributes,
    // nothing after the tag, a child element on the next line, or its own closing tag anywhere.
    if (/[-_ ]/.test(known)) return true;
    const after = s.slice(m[0].length);
    if (/[="'[\]]/.test(rest) || after === '' || /^[ \t]*\n\s*</.test(after)) return true;
    if (s.toLowerCase().includes(`</${known.toLowerCase()}>`)) return true;
  }
  for (const name of new Set([full, first])) {
    const close = `</${name}>`;
    const i = s.indexOf(close);
    if (i > 0 && i + close.length === s.length) return true;
  }
  return false;
}

/** Timestamps further ahead than this are corrupt (or a skewed clock), not real activity. */
export const MAX_FUTURE_MS = 31 * 24 * 3600e3;

/**
 * Epoch ms from an ISO string / epoch seconds / epoch ms; null when unparseable or implausibly far in the
 * future (beyond `maxAheadMs` from now). The default leaves room for clock skew and for legitimately
 * future values such as Codex's weekly limit `resets_at`; callers fall back (`toMs(x) ?? st.lastTs ?? stamp`).
 */
const SQL_NAIVE = /^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d(\.\d+)?)?$/;

export function toMs(v, maxAheadMs = MAX_FUTURE_MS) {
  let t = null;
  // A digit-only string is an epoch like a number; Date.parse would read "5" or "12" as a 2001 date (R45-01).
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v)) v = Number(v);
  if (typeof v === 'number' && Number.isFinite(v)) t = v < 1e11 ? Math.round(v * 1000) : v;
  else if (typeof v === 'string' && v) {
    // SQLite's datetime('now') text ("2026-01-01 10:00:00[.sss]", no zone) is UTC; Date.parse reads it as local.
    const p = Date.parse(SQL_NAIVE.test(v) ? v.replace(' ', 'T') + 'Z' : v);
    t = Number.isNaN(p) ? null : p;
  }
  // 0 / negative is an unset field (or corrupt), never real activity in 1970: callers fall back instead.
  if (t === null || t <= 0) return null;
  return t > Date.now() + maxAheadMs ? null : t;
}

/**
 * Interpret discover()'s `sinceMs`: values below 1e12 are a window ("last N ms"), larger values an
 * absolute epoch cutoff. Returns an absolute cutoff in epoch ms.
 */
export function cutoffMs(sinceMs, now) {
  const n = typeof now === 'number' ? now : Date.now();
  if (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs)) return 0;
  return sinceMs < 1e12 ? n - sinceMs : sinceMs;
}

/**
 * Bounded, symlink-free directory walk. Lists and stats only; never reads file contents.
 * @param {string} root
 * @param {{maxDepth?:number, maxFiles?:number, minMtimeMs?:number,
 *          accept:(rel:string[], name:string)=>boolean}} o  rel = path parts below root (incl. name)
 * @returns {Array<{path:string, rel:string[], mtimeMs:number, size:number}>} newest first, <= maxFiles
 */
export function walkFiles(root, { maxDepth = 8, maxFiles = 20000, minMtimeMs = 0, accept }) {
  const out = [];
  const cap = Math.max(1, maxFiles) * 4; // bound memory on pathological trees
  const stack = [{ dir: root, rel: [], depth: 0 }];
  while (stack.length && out.length < cap) {
    const { dir, rel, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth + 1 < maxDepth) stack.push({ dir: full, rel: [...rel, e.name], depth: depth + 1 });
      } else if (e.isFile()) {
        const parts = [...rel, e.name];
        if (isDeniedPath(full) || !accept(parts, e.name)) continue;
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs < minMtimeMs) continue;
          out.push({ path: full, rel: parts, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          /* vanished between readdir and stat */
        }
      }
    }
  }
  // Equal mtimes (copied or restored homes) are ordered by path, so the read order never depends on the directory order.
  out.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out.slice(0, maxFiles);
}

/** True when the path exists and is a directory (never throws). */
export function dirExists(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- agent CLI spawn detection

/** Command name -> harness id for agent CLIs that another agent may start from its shell tool. */
const AGENT_CLIS = {
  omp: 'omp', agy: 'agy', codex: 'codex', claude: 'claude', gemini: 'gemini', vibe: 'vibe', opencode: 'opencode',
  goose: 'goose', amp: 'amp', qwen: 'qwen', droid: 'droid', pi: 'pi', kit: 'kit', copilot: 'copilot',
};
// A command word: at the start, or after ; & | ( ` newline, optionally behind do/then/else and wrappers such as
// `timeout 200`, `nohup`, `env A=b`, and optionally with a directory prefix (/opt/bin/omp). Generic option
// wrappers (`command -v codex`, `type -p x`) are NOT skipped: they only look the binary up. The word must be
// followed by whitespace: a bare `omp` is an interactive start the user sees anyway, and `omp.json` / `ompx`
// are not agent runs. The argument tail is a lookahead so it never swallows the next command of the same line.
// It runs on text where heredoc bodies are removed and quoted strings are blanked (see maskShell), so prose
// that merely starts with an agent name ("claude fixed ...", "omp is great") is never in command position.
const SPAWN_RE = /(?:^|[;&|(`\n])[ \t]*(?:(?:do|then|else|nohup|time|exec|caffeinate(?:[ \t]+-\w+)*|sudo|xargs|timeout[ \t]+\S+|env|\w+=(?:\$\(\([^\n]{0,200}?\)\)|\$\([^()\n]{0,200}\)|[^\s;&|$]|\$(?!\())+)[ \t]+)*(?:[\w.~-]*\/)*([a-z]+)(?=[ \t])(?=([^;&|\n]{0,300}))/g;
// A run-style invocation: print/prompt flag, an exec/run subcommand, or a prompt as the first argument.
// Everything else (`omp --version`, `claude mcp list`, `codex login`, a bare `gemini --help`) starts nothing.
const RUN_STYLE = /(?:^|\s)(?:-p|--print|--prompt|-x|--execute)(?=[\s=]|$)|^(?:\s+-[\w-]+(?:=\S+)?)*\s+(?:exec|run|e)(?=\s|$)|^\s+["']/;
// Runs that persist no session (omp -p --no-session, codex exec --ephemeral): a hint for them could only
// ever adopt an unrelated session, so they are not reported.
const NO_SESSION = /\s--(?:no-session|ephemeral)\b/;

/**
 * Prepare a shell command for command-position matching: join `\` line continuations, drop heredoc bodies
 * (everything between `<<TAG` and the line that is TAG) and blank the contents of '...' and "..." strings.
 * `$(...)` inside double quotes stays visible because it really runs. Pure and bounded; a best-effort scan,
 * not a shell parser (an unbalanced quote simply blanks to the end).
 */
function maskShell(text) {
  const lines = text.replace(/\\\r?\n/g, ' ').split('\n');
  const kept = [];
  let tag = null;
  for (const line of lines) {
    if (tag !== null) {
      if (line.trim() === tag) tag = null;
      continue;
    }
    kept.push(line);
    const h = /<<(?!<)-?[ \t]*(?:'([^']+)'|"([^"]+)"|([\w.-]+))/.exec(line);
    if (h) tag = h[1] ?? h[2] ?? h[3];
  }
  const src = kept.join('\n');
  let out = '';
  let q = null; // null | "'" | '"'
  let depth = 0; // inside "$( ... )" within a double quote
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q === null) {
      if (c === '\\') { out += ' '; i++; continue; }
      if (c === "'" || c === '"') { q = c; out += c; continue; }
      out += c;
    } else if (q === "'") {
      if (c === "'") { q = null; out += c; } else out += c === '\n' ? ' ' : '_';
    } else if (depth > 0) {
      if (c === '(') depth++;
      else if (c === ')') depth--;
      out += c;
    } else if (c === '\\') { out += '__'; i++; }
    else if (c === '$' && src[i + 1] === '(') { depth = 1; out += '$('; i++; }
    else if (c === '"') { q = null; out += c; }
    else out += c === '\n' ? ' ' : '_';
  }
  return out;
}

/**
 * Harness ids of the agent CLIs a shell command starts, one entry per invocation (max 8).
 * Used to link a session to the agent that launched it: such children are separate top-level sessions on
 * disk with no recorded parent. Pure, never throws; housekeeping calls (`omp --version`), lookups
 * (`command -v codex`), prose (commit messages, heredoc bodies) and --no-session runs are ignored.
 */
export function spawnedHarnesses(command) {
  const out = [];
  if (typeof command !== 'string' || !command) return out;
  const text = maskShell(command.length > 20000 ? command.slice(0, 20000) : command);
  SPAWN_RE.lastIndex = 0;
  let m;
  while ((m = SPAWN_RE.exec(text)) && out.length < 8) {
    const h = AGENT_CLIS[m[1]];
    if (h && RUN_STYLE.test(m[2]) && !NO_SESSION.test(m[2])) out.push(h);
  }
  return out;
}
