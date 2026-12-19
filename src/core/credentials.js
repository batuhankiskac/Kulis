/**
 * core/credentials.js - reads the user's EXISTING agent login so live-limits.js can ask the provider for the
 * current plan usage, and (Claude only) writes a refreshed login back to where it was read from, exactly the way
 * the Claude Code CLI does. The refresh decision itself lives in core/claude-auth.js; this module only does I/O.
 *
 * Maintainer notes (invariants):
 *  - A token lives only in the values returned to the caller. This module keeps no module-level state, no cache,
 *    and has no console / stdout / stderr use. Every failure (missing file, denied by the path guard, malformed
 *    JSON, exec error, expired token) yields null / false; nothing here throws or rejects. Error messages are
 *    never forwarded, so a token cannot leak via them.
 *  - readClaudeToken / readCodexToken return null for an expired token (expiresAt <= now + 30 s). The Claude
 *    refresh-token flow is NOT here: core/claude-auth.js reads the whole record with readClaudeCredentials(),
 *    decides, POSTs, and calls writeClaudeCredentials(). Codex logins are never refreshed or written.
 *  - Claude read: on macOS the credentials JSON lives in the login Keychain as generic password service
 *    'Claude Code-credentials'. It is read with one fixed-argv /usr/bin/security call (no shell, stderr not
 *    captured into results). If that fails, or on other platforms, ~/.claude/.credentials.json is read through
 *    assertReadable('claude-credentials'). Shape: {claudeAiOauth:{accessToken, refreshToken, expiresAt(ms),
 *    refreshTokenExpiresAt?, scopes[], subscriptionType, ...}, ...other top-level keys}.
 *  - Claude write (only for a refreshed login, only to the source it was read from):
 *      keychain: `/usr/bin/security -i` is spawned (no shell) and ONE line is written to its stdin:
 *        add-generic-password -U -a "<account>" -s "Claude Code-credentials" -X "<hex of the UTF-8 JSON>"
 *      Hex keeps the JSON free of quoting problems and keeps the secret out of argv (ps). account is
 *      $USER when it matches /^[a-zA-Z0-9._-]+$/, else "claude-code-user" (the CLI's own naming).
 *      When that line would exceed MAX_SECURITY_LINE (4032, the `security -i` line buffer; the CLI's own
 *      constant) the Claude Code CLI falls back to argv, and so do we, deliberately and with user approval:
 *        /usr/bin/security add-generic-password -U -a <account> -s "Claude Code-credentials" -X <hex>
 *      (no shell, stdio all discarded). Why: a real login document is often ~7 KB because of the top-level
 *      mcpOAuth object, which must be preserved, so the stdin path cannot carry it. Side effect: for the short
 *      life of that process the hex (= the credentials) is visible to local process listings of this user/root,
 *      exactly as with the CLI. Documents over MAX_FILE_BYTES (256 KiB) are refused.
 *      file: the merged JSON replaces ~/.claude/.credentials.json atomically (temp sibling, mode 0600, rename,
 *      chmod 0600) after assertClaudeCredentialsWritable(); an absent file is never created.
 *    The caller passes the complete merged document; every key it did not change is written back untouched.
 *  - Codex: ~/.codex/auth.json through assertReadable('codex-auth'). Shape: {tokens:{access_token, account_id}}.
 *    The access token is a JWT; its expiry is the payload `exp` claim (seconds). Only the payload segment is
 *    decoded, the signature is never checked (we are not authenticating anyone, only skipping stale tokens).
 *  - OpenCode Go (user-approved): the API key omp stores in its own SQLite database ~/.omp/agent/agent.db, table
 *    auth_credentials, rows provider='opencode-go' AND credential_type='api_key' AND disabled_cause IS NULL, column
 *    `data` = JSON {"key": "<api key>", "source": ...}. The newest row by updated_at wins. The path goes through
 *    assertReadable('omp-auth-db') (exact path, no symlink), must be a regular file, and is opened with
 *    DatabaseSync {readOnly:true} (omp keeps it in WAL mode; a read-only open never writes or checkpoints). Exactly
 *    one fixed SQL string (OPENCODE_GO_SQL) is run: no interpolation, no other table or column, one row at most.
 *    Only `key` is taken from the JSON; the handle is closed before returning. Adapters still cannot reach this
 *    table: their sqlite access goes through safe.guardTable(), which refuses auth/credential tables.
 *  - Never called in demo mode (app.js does not construct the live poller there).
 * Side effects: /usr/bin/security subprocesses (darwin, Claude only: reads, and `security -i` for a write-back),
 * reads of the two files above and one read-only query on ~/.omp/agent/agent.db, and the atomic rewrite of
 * ~/.claude/.credentials.json (non-Keychain write-back).
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { assertReadable, assertClaudeCredentialsWritable } from '../adapters/safe.js';

const SECURITY = '/usr/bin/security';
export const CLAUDE_KEYCHAIN_SERVICE = 'Claude Code-credentials';
/**
 * Longest stdin line handed to `security -i` (its line buffer is ~4 KiB); the Claude Code CLI uses the same 4032.
 * Longer payloads go through argv, exactly like the CLI (see header).
 */
export const MAX_SECURITY_LINE = 4032;
const SECURITY_WRITE_TIMEOUT_MS = 10_000;
const SKEW_MS = 30_000;
const MAX_FILE_BYTES = 256 * 1024;
// Reading back must accept every document a write accepts (`security -w` prints binary items as hex: 2x).
const KEYCHAIN_MAX_BUFFER = MAX_FILE_BYTES * 2 + 1024;

/** Lazily promisified default so tests that inject execFileImpl never touch child_process. */
let defaultExec = null;
const runDefaultExec = (...args) => (defaultExec ??= promisify(execFile))(...args);

/**
 * Regular files only, size checked before reading: a FIFO at the path would block open() forever (and with it the
 * single-flight token promise), a device or a huge file would be read whole. O_NONBLOCK keeps open() of a FIFO
 * from blocking; O_NOFOLLOW refuses a symlink swapped in after the guard. null when the target is not acceptable.
 */
async function defaultReadFile(p) {
  const c = fsSync.constants;
  const fh = await fs.open(p, c.O_RDONLY | (c.O_NONBLOCK ?? 0) | (c.O_NOFOLLOW ?? 0));
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return await fh.readFile('utf8');
  } finally {
    await fh.close();
  }
}

/** String from a readFile/exec result that may be a string, Buffer or {stdout}. */
function asText(v) {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') {
    if (typeof v.stdout === 'string') return v.stdout;
    if (v.stdout && typeof v.stdout.toString === 'function') return v.stdout.toString('utf8');
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(v)) return v.toString('utf8');
  }
  return null;
}

/** Expiry (epoch ms) from a JWT's `exp` claim, or null when it cannot be decoded. Never throws. */
export function jwtExpMs(token) {
  try {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length < 2 || !parts[1]) return null;
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    const exp = payload && payload.exp;
    return typeof exp === 'number' && Number.isFinite(exp) && exp > 0 ? Math.round(exp * 1000) : null;
  } catch {
    return null;
  }
}

/** Epoch ms from a ms or seconds number; null when absent; NaN when present but unusable. */
function msOf(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) return NaN;
  return v < 1e11 ? Math.round(v * 1000) : v;
}
const okToken = (t) => typeof t === 'string' && t.length >= 8 && !/[\s\0]/.test(t);

/**
 * The OAuth fields of a parsed Claude credentials document, or null when it has no usable access token.
 * refreshToken / refreshTokenExpiresAt / scopes are null when absent or malformed. Pure; never throws.
 * @returns {{accessToken:string, expiresAt:number|null, refreshToken:string|null, refreshTokenExpiresAt:number|null, scopes:string[]|null}|null}
 */
export function claudeOauthFields(doc) {
  try {
    const c = doc && typeof doc === 'object' ? doc.claudeAiOauth : null;
    if (!c || typeof c !== 'object') return null;
    if (!okToken(c.accessToken)) return null;
    const expiresAt = msOf(c.expiresAt);
    if (Number.isNaN(expiresAt)) return null;
    const rte = msOf(c.refreshTokenExpiresAt);
    const scopes = Array.isArray(c.scopes) && c.scopes.every((x) => typeof x === 'string' && /^[\x21-\x7e]{1,200}$/.test(x)) ? [...c.scopes] : null;
    return {
      accessToken: c.accessToken,
      expiresAt,
      refreshToken: okToken(c.refreshToken) ? c.refreshToken : null,
      refreshTokenExpiresAt: Number.isNaN(rte) ? null : rte,
      scopes,
    };
  } catch {
    return null;
  }
}

/** {token, expiresAt} from a parsed document; null when unusable or expired (expiresAt <= now + SKEW_MS). */
function claudeFromDoc(doc, now) {
  const f = claudeOauthFields(doc);
  if (!f) return null;
  if (f.expiresAt !== null && f.expiresAt <= now + SKEW_MS) return null;
  return { token: f.accessToken, expiresAt: f.expiresAt };
}

const parseDoc = (text) => {
  try {
    if (typeof text !== 'string' || !text.trim()) return null;
    const o = JSON.parse(text);
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch {
    return null;
  }
};

/**
 * The whole Claude credentials document and where it came from. A non-empty Keychain answer is authoritative
 * (source 'keychain', even when it does not parse: doc is then null); otherwise the file is tried (source 'file').
 * Never throws.
 * @returns {Promise<{source:'keychain'|'file', doc:object|null}|null>}
 */
export async function readClaudeCredentials({ platform = process.platform, execFileImpl, readFile = defaultReadFile, guard = assertReadable, env, home } = {}) {
  try {
    if (platform === 'darwin') {
      let text = null;
      try {
        if (typeof execFileImpl !== 'function') execFileImpl = runDefaultExec;
        text = asText(await execFileImpl(SECURITY, ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 3000, maxBuffer: KEYCHAIN_MAX_BUFFER }));
      } catch {
        text = null; // no Keychain item / access refused: fall through to the credentials file
      }
      if (text !== null && text.trim()) return { source: 'keychain', doc: parseDoc(text) };
    }
    const h = home ?? env?.home ?? os.homedir();
    const file = path.join(path.resolve(h), '.claude', '.credentials.json');
    guard('claude-credentials', file, env ?? { home: h });
    const raw = asText(await readFile(file));
    if (raw === null || raw.length > MAX_FILE_BYTES) return null;
    return { source: 'file', doc: parseDoc(raw) };
  } catch {
    return null;
  }
}

/**
 * Claude Code OAuth access token. Never throws.
 * @param {{platform?:string, execFileImpl?:Function, readFile?:(p:string)=>Promise<string|Buffer>|string, guard?:Function,
 *          env?:{home?:string}, home?:string, now?:()=>number}} [o]
 * @returns {Promise<{token:string, expiresAt:number|null}|null>}
 */
export async function readClaudeToken({ now = Date.now, ...o } = {}) {
  try {
    const t = now();
    const rec = await readClaudeCredentials(o);
    return rec ? claudeFromDoc(rec.doc, t) : null;
  } catch {
    return null;
  }
}

/** Keychain account name, the way the Claude Code CLI derives it. */
export function keychainAccount(user) {
  return typeof user === 'string' && /^[a-zA-Z0-9._-]+$/.test(user) ? user : 'claude-code-user';
}

/** Hex of the UTF-8 JSON, the `-X` form `security` takes (no quoting issues, one token). Pure. */
const hexOf = (text) => Buffer.from(String(text), 'utf8').toString('hex');

/**
 * The single `security -i` stdin line that stores `text`, or null when it is longer than MAX_SECURITY_LINE
 * (measured including the trailing newline; the CLI compares the whole command string against the same 4032).
 * Pure.
 */
export function securityWriteLine(text, user) {
  const hex = hexOf(text);
  const line = `add-generic-password -U -a "${keychainAccount(user)}" -s "${CLAUDE_KEYCHAIN_SERVICE}" -X "${hex}"\n`;
  return line.length > MAX_SECURITY_LINE ? null : line;
}

/**
 * The argv used when the stdin line would be too long for `security -i` (exactly the CLI's fallback).
 * The secret is then visible in local process listings for the short life of that process. Pure.
 */
export function securityWriteArgv(text, user) {
  return ['add-generic-password', '-U', '-a', keychainAccount(user), '-s', 'Claude Code-credentials', '-X', hexOf(text)];
}

/**
 * Run /usr/bin/security once and resolve true on exit code 0. Never rejects. Two fixed shapes only:
 *  - stdin: argv ['-i'], `line` written to stdin (the secret never reaches argv);
 *  - argv:  securityWriteArgv(...) (the CLI's fallback for payloads over MAX_SECURITY_LINE), stdin unused.
 * No shell; stdout/stderr are discarded (never read, never logged).
 */
function runSecurity(viaStdin, text, user, spawnImpl) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(ok);
    };
    try {
      const line = viaStdin ? securityWriteLine(text, user) : null;
      if (viaStdin && line === null) return finish(false);
      const argv = viaStdin ? ['-i'] : securityWriteArgv(text, user);
      const child = (typeof spawnImpl === 'function' ? spawnImpl : spawn)(SECURITY, argv, { stdio: [viaStdin ? 'pipe' : 'ignore', 'ignore', 'ignore'] });
      if (!child) return finish(false);
      timer = setTimeout(() => {
        try { child.kill?.('SIGKILL'); } catch { /* ignore */ }
        finish(false);
      }, SECURITY_WRITE_TIMEOUT_MS);
      timer.unref?.();
      child.on?.('error', () => finish(false));
      child.on?.('close', (code) => finish(code === 0));
      if (viaStdin) {
        if (!child.stdin) return finish(false);
        child.stdin.on?.('error', () => finish(false));
        child.stdin.write(line);
        child.stdin.end();
      }
    } catch {
      finish(false);
    }
  });
}

/** Atomic rewrite of ~/.claude/.credentials.json (must already exist). Returns true on success; never throws. */
function writeCredentialsFile(text, home) {
  let tmp = null;
  try {
    const file = path.join(path.resolve(home), '.claude', '.credentials.json');
    assertClaudeCredentialsWritable(file, home);
    const st = fsSync.lstatSync(file);
    if (!st.isFile()) return false;
    tmp = path.join(path.dirname(file), `.credentials.json.kulis-${process.pid}.tmp`);
    assertClaudeCredentialsWritable(tmp, home);
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fsSync.openSync(tmp, 'wx', 0o600);
        try {
          fsSync.writeFileSync(fd, text);
          fsSync.fsyncSync(fd); // the rename must never publish a file whose data is not on disk yet
        } finally {
          fsSync.closeSync(fd);
        }
        fsSync.renameSync(tmp, file);
        tmp = null;
        fsSync.chmodSync(file, 0o600);
        return true;
      } catch (e) {
        lastErr = e;
        const stale = e && e.code === 'EEXIST' && attempt === 0; // a temp left by a crash (pids are reused in containers)
        try { assertClaudeCredentialsWritable(tmp, home); fsSync.unlinkSync(tmp); } catch { /* leave it; it is 0600 */ }
        if (!stale) break;
      }
    }
    tmp = null;
    // A rename-replace can fail where an in-place write works: a single-file bind mount (EBUSY/EXDEV) or a folder
    // the user cannot write (EACCES/EPERM). Never on ENOSPC/EDQUOT/EIO: an in-place write there would cut the file.
    if (lastErr && IN_PLACE_OK.has(lastErr.code)) return writeInPlace(file, text, st);
    return false;
  } catch {
    if (tmp) {
      try { assertClaudeCredentialsWritable(tmp, home); fsSync.unlinkSync(tmp); } catch { /* leave it; it is 0600 */ }
    }
    return false;
  }
}

const IN_PLACE_OK = new Set(['EBUSY', 'EXDEV', 'EACCES', 'EPERM']);
/** Tests only: the in-place writer on ~/.claude/.credentials.json under `home` (same path and guard as the real write). */
export function _writeInPlaceForTest(home, text) {
  try {
    const file = path.join(path.resolve(home), '.claude', '.credentials.json');
    assertClaudeCredentialsWritable(file, home);
    return writeInPlace(file, text, fsSync.lstatSync(file));
  } catch {
    return false;
  }
}

/**
 * In-place rewrite of the regular file `file` (same inode as `st`, no symlink followed), all bytes or none: the old
 * bytes are read first and written back if the new ones cannot all be written. Never throws.
 */
function writeInPlace(file, text, st) {
  let fd = null;
  try {
    const c = fsSync.constants;
    fd = fsSync.openSync(file, c.O_RDWR | (c.O_NOFOLLOW ?? 0));
    const now = fsSync.fstatSync(fd);
    if (!now.isFile() || now.ino !== st.ino || now.dev !== st.dev || now.size > MAX_FILE_BYTES) return false;
    const old = Buffer.alloc(now.size);
    let got = 0;
    while (got < old.length) {
      const n = fsSync.readSync(fd, old, got, old.length - got, got);
      if (n <= 0) return false;
      got += n;
    }
    const put = (buf) => {
      fsSync.ftruncateSync(fd, 0);
      let off = 0;
      while (off < buf.length) {
        const n = fsSync.writeSync(fd, buf, off, buf.length - off, off);
        if (n <= 0) throw new Error('short write');
        off += n;
      }
      fsSync.fsyncSync(fd);
    };
    try {
      put(Buffer.from(text, 'utf8'));
      return true;
    } catch {
      try { put(old); } catch { /* nothing more can be done */ }
      return false;
    }
  } catch {
    return false;
  } finally {
    if (fd !== null) try { fsSync.closeSync(fd); } catch { /* closed */ }
  }
}

/**
 * Could ~/.claude/.credentials.json be rewritten at all? A regular file whose folder is writable (rename-replace) or
 * that is writable itself (in place). Checked BEFORE a refresh rotates the token away.
 */
function credentialsFileWritable(home) {
  try {
    const file = path.join(path.resolve(home), '.claude', '.credentials.json');
    const st = fsSync.lstatSync(file);
    if (!st.isFile()) return false;
    const ok = (p) => { try { fsSync.accessSync(p, fsSync.constants.W_OK); return true; } catch { return false; } };
    // Windows reports every folder as writable (only the read-only attribute is checked): there the file decides.
    return process.platform === 'win32' ? ok(file) : ok(path.dirname(file)) || ok(file);
  } catch {
    return false;
  }
}

/**
 * Write a complete (already merged) Claude credentials document back to `source`. Returns true when the write
 * command succeeded; the caller still verifies by reading back. Never throws; the document never reaches argv,
 * an error or a log.
 * @param {'keychain'|'file'} source
 * @param {object} doc
 * @param {{spawnImpl?:Function, user?:string, env?:{home?:string}, home?:string}} [o]
 * @returns {Promise<boolean>}
 */
export async function writeClaudeCredentials(source, doc, { spawnImpl, user = process.env.USER, env, home } = {}) {
  try {
    if (!doc || typeof doc !== 'object') return false;
    const text = JSON.stringify(doc);
    if (typeof text !== 'string' || text.length > MAX_FILE_BYTES) return false;
    if (source === 'keychain') {
      // Like the CLI: stdin when the line fits the `security -i` buffer, else argv (see header).
      return await runSecurity(securityWriteLine(text, user) !== null, text, user, spawnImpl);
    }
    if (source === 'file') return writeCredentialsFile(text, home ?? env?.home ?? os.homedir());
    return false;
  } catch {
    return false;
  }
}

/**
 * The read/write pair claude-auth.js works on. Keeps no state; every read goes to the Keychain/file again.
 * @returns {{read:()=>Promise<{source:'keychain'|'file', doc:object|null}|null>, write:(source:string, doc:object)=>Promise<boolean>, fitsWrite:(source:string, doc:object, extraChars:number)=>boolean}}
 */
export function createClaudeCredentialStore({ platform = process.platform, execFileImpl, spawnImpl, readFile, guard, env, home, user = process.env.USER } = {}) {
  const ro = { platform, execFileImpl, env, home };
  if (readFile) ro.readFile = readFile;
  if (guard) ro.guard = guard;
  return {
    read: () => readClaudeCredentials(ro),
    write: (source, doc) => writeClaudeCredentials(source, doc, { spawnImpl, user, env, home }),
    /**
     * Would a write of `doc` grown by `extraChars` JSON chars be accepted? Only the sanity bound MAX_FILE_BYTES
     * (256 KiB of JSON) applies to both sources: the Keychain path switches to argv above MAX_SECURITY_LINE.
     */
    /** A refresh that could not be persisted would rotate the CLI's refresh token away: can `source` be rewritten? */
    canWrite(source) {
      return source === 'keychain' || (source === 'file' && credentialsFileWritable(home ?? env?.home ?? os.homedir()));
    },
    fitsWrite(source, doc, extraChars = 0) {
      try {
        const text = JSON.stringify(doc);
        return typeof text === 'string' && (source === 'keychain' || source === 'file') && text.length + extraChars <= MAX_FILE_BYTES;
      } catch {
        return false;
      }
    },
  };
}

/**
 * Codex (ChatGPT) access token plus account id. Never throws.
 * @returns {Promise<{token:string, accountId:string|null, expiresAt:number|null}|null>}
 */
export async function readCodexToken({ readFile = defaultReadFile, guard = assertReadable, env, home, now = Date.now } = {}) {
  try {
    const h = home ?? env?.home ?? os.homedir();
    const file = path.join(path.resolve(h), '.codex', 'auth.json');
    guard('codex-auth', file, env ?? { home: h });
    const raw = asText(await readFile(file));
    if (raw === null || raw.length > MAX_FILE_BYTES) return null;
    const o = JSON.parse(raw);
    const tk = o && typeof o === 'object' ? o.tokens : null;
    if (!tk || typeof tk !== 'object') return null;
    const token = tk.access_token;
    if (typeof token !== 'string' || token.length < 8 || /[\s\0]/.test(token)) return null;
    const expiresAt = jwtExpMs(token);
    if (expiresAt === null || expiresAt <= now() + SKEW_MS) return null;
    const acct = tk.account_id;
    const accountId = typeof acct === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(acct) ? acct : null;
    return { token, accountId, expiresAt };
  } catch {
    return null;
  }
}

/**
 * The ONLY statement ever run on omp's agent.db by this module: a fixed literal, never built from input.
 * Exported so a test can pin it.
 */
export const OPENCODE_GO_SQL = "SELECT data FROM auth_credentials WHERE provider = 'opencode-go' AND credential_type = 'api_key' AND disabled_cause IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT 1";

const defaultOpenDb = (p) => new DatabaseSync(p, { readOnly: true });

/**
 * OpenCode Go API key that omp stored (see header). Never throws; null when there is no usable key.
 * @param {{openDb?:(p:string)=>{prepare:Function, close:Function}, guard?:Function, env?:{home?:string}, home?:string}} [o]
 * @returns {Promise<{token:string}|null>}
 */
export async function readOpencodeGoKey({ openDb = defaultOpenDb, guard = assertReadable, env, home } = {}) {
  let db = null;
  try {
    const h = home ?? env?.home ?? os.homedir();
    const file = path.join(path.resolve(h), '.omp', 'agent', 'agent.db');
    guard('omp-auth-db', file, env ?? { home: h });
    // A FIFO or device at the path would block or misbehave inside sqlite: regular files only (lstat: no link).
    const st = fsSync.lstatSync(file);
    if (!st.isFile()) return null;
    db = openDb(file);
    const row = db.prepare(OPENCODE_GO_SQL).get();
    const raw = row && typeof row.data === 'string' ? row.data : null;
    if (raw === null || raw.length > 64 * 1024) return null;
    const o = JSON.parse(raw);
    const key = o && typeof o === 'object' && !Array.isArray(o) ? o.key : null;
    if (typeof key !== 'string' || key.length < 8 || key.length > 512 || /[\s\0]/.test(key) || /[^\x21-\x7e]/.test(key)) return null;
    return { token: key };
  } catch {
    return null;
  } finally {
    if (db) try { db.close(); } catch { /* already closed */ }
  }
}
