/**
 * project.js - attribute a session working directory to a project (git repo) and branch.
 *
 * Maintainer notes (invariants):
 *  - resolveProject(cwd) walks up from cwd to the first directory that contains `.git` (a directory, or a `gitdir:`
 *    file as in worktrees/submodules). A worktree checkout is its OWN project root (its directory), on purpose:
 *    parallel worktrees are separate lanes of work. No `.git` found => the cwd itself is the project.
 *  - The returned `root` is an absolute path and stays IN MEMORY: it must never reach an API payload, the archive or
 *    a log. Only `key` (`<basename>#<6 hex of sha256(root)>`) and `name` (basename) are shareable; the hash keeps two
 *    repos with the same folder name apart.
 *  - resolveBranch(root, hint) prefers the adapter-supplied hint (Claude gitBranch, Codex session_meta git.branch).
 *    Otherwise it reads HEAD: `ref: refs/heads/x` -> 'x', a detached sha -> '@' + 7 chars. Results are cached 30 s.
 *  - Every filesystem read goes through guard('project-git', path, env) (safe.js allows only <dir>/.git,
 *    <dir>/.git/HEAD and <dir>/.git/worktrees/<name>/HEAD). A denial or any I/O error is "not found", never a throw.
 *  - Bounded: LRU of 500 cwd -> project entries (5 min TTL) and 500 root -> branch entries (30 s TTL); the walk is
 *    capped at 64 levels. fsAccess:false (demo, tests) performs NO reads: the key derives from the cwd string.
 *  - Never throws; failures degrade to null (bad input) or the cwd fallback.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertReadable } from '../adapters/safe.js';

const MAX_ENTRIES = 500;
const PROJECT_TTL_MS = 5 * 60000;
const BRANCH_TTL_MS = 30000;
const MAX_DEPTH = 64;

/** Map with insertion-order LRU and a TTL; get() refreshes recency. */
function lru(max, ttlMs, now) {
  const m = new Map();
  return {
    get(k) {
      const e = m.get(k);
      if (!e) return undefined;
      const age = now() - e.at;
      if (age > ttlMs || age < 0) { // age < 0: the clock stepped back, the entry's age is unknown
        m.delete(k);
        return undefined;
      }
      m.delete(k);
      m.set(k, e);
      return e.v;
    },
    set(k, v) {
      m.delete(k);
      m.set(k, { v, at: now() });
      if (m.size > max) m.delete(m.keys().next().value);
    },
    get size() {
      return m.size;
    },
  };
}

const hex6 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 6);

export function makeProject(root) {
  // A Windows drive letter's case varies by tool (C:\Repo from a CLI, c:\Repo from VS Code): one key for both.
  // Upper case, the common spelling, so keys already saved in the archive stay the same.
  const id = /^[A-Za-z]:[\\/]/.test(root) ? root[0].toUpperCase() + root.slice(1) : root;
  const name = path.basename(id) || id; // from id: a drive root (C:\ vs c:\) must not split by its name either
  return { key: `${name}#${hex6(id)}`, name, root };
}

/** Parse the contents of a HEAD file. */
export function parseHead(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  if (t.startsWith('ref:')) {
    const ref = t.slice(4).trim();
    const b = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref.replace(/^refs\//, '');
    return b ? b.slice(0, 200) : null;
  }
  return /^[0-9a-f]{7,64}$/i.test(t) ? `@${t.slice(0, 7)}` : null;
}

/**
 * @param {object} [o]
 * @param {(id:string, p:string, env:object)=>void} [o.guard]
 * @param {object} [o.env] {home}
 * @param {(p:string)=>string} [o.readFile] sync, utf8
 * @param {(p:string)=>{isDirectory():boolean,isFile():boolean,size?:number}} [o.stat] sync, throws when missing
 */
/**
 * Reads a tiny .git pointer or HEAD by handle: O_NONBLOCK so a FIFO swapped in after the guard's lstat cannot block
 * the main thread, O_NOFOLLOW for a leaf turned into a link, and fstat on the open handle for type and size (R80-01).
 */
function readGitFile(p) {
  const c = fs.constants;
  const fd = fs.openSync(p, c.O_RDONLY | (c.O_NONBLOCK ?? 0) | (c.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 4096) return null;
    const buf = Buffer.alloc(4097);
    let n = 0;
    for (let r; n < buf.length && (r = fs.readSync(fd, buf, n, buf.length - n, null)) > 0;) n += r;
    return n > 4096 ? null : buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

export function createProjectResolver({
  guard = assertReadable,
  env = {},
  readFile = readGitFile,
  stat = (p) => fs.statSync(p),
  now = Date.now,
  fsAccess = true,
} = {}) {
  const projects = lru(MAX_ENTRIES, PROJECT_TTL_MS, now);
  const branches = lru(MAX_ENTRIES, BRANCH_TTL_MS, now);
  const gitdirs = new Map(); // root -> directory holding HEAD (bounded with the project cache)

  /** Guarded stat/read: null on denial, missing file or any error. */
  const safeStat = (p) => {
    try {
      guard('project-git', p, env);
      return stat(p);
    } catch {
      return null;
    }
  };
  const safeRead = (p) => {
    try {
      guard('project-git', p, env);
      const t = readFile(p);
      return typeof t === 'string' && t.length <= 8192 ? t : null;
    } catch {
      return null;
    }
  };

  function remember(root, gitdir) {
    gitdirs.delete(root);
    gitdirs.set(root, gitdir);
    if (gitdirs.size > MAX_ENTRIES) gitdirs.delete(gitdirs.keys().next().value);
  }

  function walk(cwd) {
    let dir = cwd;
    for (let i = 0; i < MAX_DEPTH; i++) {
      const g = path.join(dir, '.git');
      const st = safeStat(g);
      if (st) {
        if (st.isDirectory()) {
          remember(dir, g);
          return dir;
        }
        if (st.isFile()) {
          const txt = safeRead(g);
          const m = txt && /^gitdir:\s*(.+)\s*$/m.exec(txt);
          if (m) {
            const target = path.resolve(dir, m[1].trim());
            remember(dir, target);
            return dir;
          }
        }
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    return null;
  }

  function resolveProject(cwd) {
    try {
      if (typeof cwd !== 'string' || !cwd || cwd.includes('\0') || !path.isAbsolute(cwd)) return null;
      const cwdN = path.resolve(cwd);
      const hit = projects.get(cwdN);
      if (hit) return { ...hit };
      const root = (fsAccess ? walk(cwdN) : null) ?? cwdN;
      const p = makeProject(root);
      projects.set(cwdN, p);
      return { ...p };
    } catch {
      return null;
    }
  }

  function resolveBranch(root, hint) {
    try {
      if (typeof hint === 'string' && hint.trim()) return hint.trim().slice(0, 200);
      if (!fsAccess || typeof root !== 'string' || !root) return null;
      const cached = branches.get(root);
      if (cached !== undefined) return cached;
      let gitdir = gitdirs.get(root);
      if (!gitdir) {
        // Root not seen via resolveProject (e.g. after LRU eviction): detect a plain repo or a worktree gitdir file.
        gitdir = path.join(root, '.git');
        const st = safeStat(gitdir);
        if (st && st.isFile()) {
          const m = /^gitdir:\s*(.+)\s*$/m.exec(safeRead(gitdir) ?? '');
          gitdir = m ? path.resolve(root, m[1].trim()) : gitdir;
        }
      }
      const txt = safeRead(path.join(gitdir, 'HEAD'));
      const b = txt === null ? null : parseHead(txt);
      branches.set(root, b);
      return b;
    } catch {
      return null;
    }
  }

  return { resolveProject, resolveBranch };
}
