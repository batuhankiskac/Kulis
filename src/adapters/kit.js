/**
 * adapters/kit.js - small shared helpers for the data-driven adapters (pi, qwen, gemini, copilot, droid,
 * amp, opencode, kilo, goose, cline, roo). Pure functions; the only side effects are readdir/stat
 * (through safe.walkFiles) and existsSync-style checks. Never reads file contents, never throws.
 *
 * Invariant: the directories an adapter lists/watches come from safe.adapterRoots(id, env) and the file
 * filter is safe.ADAPTER_SPECS[id].accept, i.e. EXACTLY the allowlist the core guard enforces, so an
 * adapter can never discover a file the reader would then refuse (or the reverse).
 */
import path from 'node:path';
import { ADAPTER_SPECS, adapterRoots, cutoffMs, walkFiles, dirExists } from './safe.js';

/** Existing-root-aware detect(). `confidence` is 'verified' or 'from docs' and is always shown in the reason. */
export function detectRoots(id, env, { present, absent, confidence, state = 'ok' }) {
  try {
    const roots = adapterRoots(id, env);
    const have = roots.some((r) => dirExists(r));
    if (!have) return { state: 'absent', reason: absent };
    return { state, reason: `${present} [${confidence}]` };
  } catch (e) {
    return { state: 'absent', reason: String(e && e.message) };
  }
}

/**
 * Walk every root of the adapter and map each accepted file to a SourceRef (or null to skip).
 * @param {(f:{path:string, rel:string[], mtimeMs:number, size:number}, root:string)=>object|null} toRef
 */
export function discoverRoots(id, env, opts, toRef, { maxDepth = 6 } = {}) {
  try {
    const spec = ADAPTER_SPECS[id];
    const now = typeof env.now === 'number' ? env.now : Date.now();
    const minMtimeMs = cutoffMs(opts.sinceMs ?? 30 * 86400000, now);
    const out = [];
    for (const root of adapterRoots(id, env)) {
      if (!dirExists(root)) continue;
      const files = walkFiles(root, {
        maxDepth: Math.min(opts.maxDepth ?? maxDepth, maxDepth),
        maxFiles: opts.maxFiles ?? 20000,
        minMtimeMs,
        accept: (rel) => spec.accept(rel) === true,
      });
      for (const f of files) {
        const ref = toRef(f, root);
        if (ref) out.push({ adapterId: id, ...ref, path: f.path });
      }
    }
    return out.slice(0, opts.maxFiles ?? 20000);
  } catch {
    return [];
  }
}

/** Ensure a per-file state object with unknown/recognized counters (parse() contract). */
export function fileStateOf(ctx) {
  const st = ctx && ctx.fileState && typeof ctx.fileState === 'object' ? ctx.fileState : {};
  st.unknown = st.unknown || 0;
  st.recognized = st.recognized || 0;
  return st;
}

/** Plain-object guard for untrusted JSON. */
export const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const str = (v) => (typeof v === 'string' && v ? v : undefined);

/** mtime-only fallback session event, emitted when a file yielded nothing recognisable. */
export function mtimeEvent(id, sessionId, stamp, extra = {}) {
  return { harness: id, sessionId, ts: stamp, key: `${id}:${sessionId}:mtime`, type: 'session', ...extra };
}

/** file:// URI or plain path -> filesystem path (best effort; undefined when not a path). */
export function uriToPath(u) {
  if (typeof u !== 'string' || !u) return undefined;
  if (u.startsWith('file://')) {
    try {
      const p = decodeURIComponent(new URL(u).pathname);
      return /^\/[A-Za-z]:[\\/]/.test(p) ? p.slice(1) : p; // file:///C:/x is C:/x, not /C:/x (R92-03)
    } catch {
      return undefined;
    }
  }
  return u.startsWith('/') || /^[A-Za-z]:[\\/]/.test(u) ? u : undefined;
}

// ---------------------------------------------------------------------------------------------------------
// Tool-call fingerprints and edited-file extraction (consumed by core/insights.js and core/search.js).
// Invariants: pure, bounded work (inputs clipped before hashing/regex), never throw, never return raw args
// (only an 8-hex hash and absolute paths), so nothing secret-bearing leaves the adapter through these.
// ---------------------------------------------------------------------------------------------------------

const SIG_CLIP = 2048;
const ERR_CLIP = 200;
const MAX_FILES = 20;
/** Keys whose values are per-call identifiers/timestamps. Target ids (session_id, bash_id, shell_id, task_id) are NOT
 * listed: they are the real argument of polling tools, and dropping them made polls of different processes look identical. */
const VOLATILE_KEY = /^(id|uuid|ts|timestamp|time|date|nonce|seed|call_?id|tool_?use_?id|tool_?call_?id|request_?id|message_?id|.*_at|.*At)$/;

function fnv8(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Canonical JSON-ish text: sorted keys, volatile keys dropped, whitespace collapsed, depth/size bounded. */
function normalize(v, depth = 0) {
  if (typeof v === 'string') return v.replace(/\s+/g, ' ').trim().slice(0, SIG_CLIP);
  if (v === null || typeof v !== 'object') return v;
  if (depth > 6) return '~';
  if (Array.isArray(v)) return v.slice(0, 64).map((x) => normalize(x, depth + 1));
  const out = {};
  for (const k of Object.keys(v).sort().slice(0, 64)) {
    if (VOLATILE_KEY.test(k)) continue;
    out[k] = normalize(v[k], depth + 1);
  }
  return out;
}

/** Deterministic 8-hex fingerprint of a tool call (name + normalized args); key order and whitespace do not matter. */
export function toolSig(name, args) {
  try {
    let a = args;
    if (typeof a === 'string') {
      const t = a.trim();
      if (t.startsWith('{') || t.startsWith('[')) {
        try { a = JSON.parse(t); } catch { /* keep the raw string */ }
      }
    }
    const body = JSON.stringify(normalize(a === undefined ? null : a)) || '';
    return fnv8(`${String(name)}\u0000${body.slice(0, SIG_CLIP)}`);
  } catch {
    return fnv8(String(name));
  }
}

/** Fingerprint of an error (tool name + first 200 chars of the normalized text; long digit runs/hex ids masked). */
export function errorSig(name, errText) {
  try {
    const t = String(errText ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\b[0-9a-f]{8,}\b/gi, '#')
      .replace(/\d{3,}/g, '#')
      .slice(0, ERR_CLIP);
    return fnv8(`err\u0000${String(name)}\u0000${t}`);
  } catch {
    return fnv8('err');
  }
}

/** A Windows absolute path: drive (C:\x, C:/x) or UNC (\\server\share; a POSIX //x stays POSIX). */
const WIN_ABS = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/;

/**
 * Absolute path of a tool argument. The path flavour follows the path itself (and, for a relative one, the session
 * cwd), not the host: a Windows session (C:\proj) resolves with win32 rules, a POSIX one with posix rules, so a
 * Windows cwd is usable (it used to be refused for not starting with '/') and results are the same on every host.
 */
function absolutize(p, cwd) {
  if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0')) return null;
  if (WIN_ABS.test(p)) return path.win32.normalize(p);
  if (p.startsWith('/')) return path.posix.normalize(p);
  // Relative with no usable base: unknowable.
  if (typeof cwd !== 'string' || cwd.includes('\0')) return null;
  if (WIN_ABS.test(cwd)) return path.win32.resolve(cwd, p);
  if (cwd.startsWith('/')) return path.posix.resolve(cwd, p);
  return null;
}

/** `*** Update|Add|Delete File: <path>` / `*** Move to: <path>` lines of an apply_patch body -> absolute paths. */
export function parseApplyPatchFiles(patchText, cwd) {
  try {
    if (typeof patchText !== 'string' || !patchText) return [];
    const out = [];
    // Greedy to end of line, trimmed in JS: a lazy `.+?\s*$` was quadratic on long inner whitespace (R41-04).
    const re = /^\*\*\* (?:Update File|Add File|Delete File|Move to): ([^\r\n]*)$/gm; // CR-only too (R42-06)
    let m;
    const text = patchText.slice(0, 1 << 20);
    while ((m = re.exec(text)) && out.length < MAX_FILES) {
      const p = m[1].trim();
      const abs = p ? absolutize(p, cwd) : null;
      if (abs && !out.includes(abs)) out.push(abs);
    }
    return out;
  } catch {
    return [];
  }
}

const EDIT_TOOL = /^(edit|write|multiedit|notebookedit|str_replace\w*|edit_file|write_file|create_file|apply_patch)$/i;
const PATH_KEYS = ['file_path', 'path', 'notebook_path', 'filePath', 'filepath', 'file'];

/** Absolute paths a file-editing tool call touches ([] for any other tool or malformed input). */
export function filesFromToolInput(name, input, cwd) {
  try {
    if (typeof name !== 'string' || !EDIT_TOOL.test(name)) return [];
    let a = input;
    if (typeof a === 'string') {
      let parsed;
      if (a.trimStart().startsWith('{')) { try { parsed = JSON.parse(a); } catch { /* not JSON */ } }
      if (parsed !== undefined) a = parsed; // arguments sent as a JSON string (R41-05)
      else if (/apply_patch/i.test(name) || a.includes('*** Begin Patch')) return parseApplyPatchFiles(a, cwd);
      else return [];
    }
    if (!isObj(a)) return [];
    if (/apply_patch/i.test(name)) {
      for (const k of ['input', 'patch', 'command', 'cmd']) {
        const v = Array.isArray(a[k]) ? a[k].join('\n') : a[k];
        if (typeof v === 'string') return parseApplyPatchFiles(v, cwd);
      }
      return [];
    }
    for (const k of PATH_KEYS) {
      const abs = absolutize(a[k], cwd);
      if (abs) return [abs];
    }
    return [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------------------
// Pipeline plans (task lists and saved-workflow phases). Pure, bounded, never throw. Step text is clipped and
// stripped of control characters here; redaction of secrets happens in the store at ingest.
// ---------------------------------------------------------------------------------------------------------

export const PLAN_STEPS_MAX = 50;
export const PLAN_TEXT_MAX = 120;
const META_BYTES_MAX = 256 * 1024;
const STEP_STATUS = new Set(['pending', 'in_progress', 'completed']);

/** Control characters out (tabs/newlines become spaces), whitespace collapsed, clipped to `max` characters. */
export function cleanPlanText(v, max = PLAN_TEXT_MAX) {
  if (typeof v !== 'string') return '';
  const t = v
    .replace(/[\t\n\r]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
  return /[\uD800-\uDBFF]$/.test(t) ? t.slice(0, -1) : t;
}

const stepStatus = (s) => (typeof s === 'string' && STEP_STATUS.has(s) ? s : 'pending');
const idOf = (v) => (typeof v === 'string' && v ? cleanPlanText(v, 40) : Number.isInteger(v) && v >= 0 ? String(v) : undefined);

function indexList(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const n of v) if (Number.isInteger(n) && n >= 1 && n <= 10000 && !out.includes(n)) out.push(n);
  return out.slice(0, PLAN_STEPS_MAX);
}

function stepsOf(list, textKeys) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const it of list) {
    if (out.length >= PLAN_STEPS_MAX) break;
    if (!isObj(it)) continue;
    let text = '';
    for (const k of textKeys) {
      text = cleanPlanText(it[k]);
      if (text) break;
    }
    if (text) out.push({ ...(idOf(it.id) ? { id: idOf(it.id) } : {}), text, status: stepStatus(it.status) });
  }
  return out;
}

/**
 * Task-list tool call -> plan event payload, or null when the tool is not a plan tool / the input has no usable shape.
 *   mcp__ccd_turn__update_plan  {items:[{content,status}]} replace | {advance:true} | {done:[n..], start:n} (1-based)
 *   mcp__ccd_turn__wrap_up      the turn is over: finish (every step completed)
 *   TodoWrite                   {todos:[{content,status}]} replace
 *   TaskCreate / TaskUpdate     upsert by id ({subject|content}, {taskId|id, status}); status 'deleted' removes the step
 * @returns {{source:'tasks', op:'replace'|'upsert'|'advance'|'finish', steps?:object[], done?:number[], start?:number}|null}
 */
export function normalizePlan(toolName, input) {
  try {
    if (typeof toolName !== 'string') return null;
    const name = toolName.toLowerCase();
    if (name === 'mcp__ccd_turn__wrap_up') return { source: 'tasks', op: 'finish' }; // any input, even '' (R41-08)
    let a = input;
    if (typeof a === 'string') {
      try { a = JSON.parse(a); } catch { return null; }
    }
    if (!isObj(a)) return null;
    if (name === 'mcp__ccd_turn__update_plan') {
      if (Array.isArray(a.items)) return { source: 'tasks', op: 'replace', steps: stepsOf(a.items, ['content', 'text', 'step']) };
      const done = indexList(a.done);
      const start = Number.isInteger(a.start) && a.start >= 1 && a.start <= 10000 ? a.start : undefined;
      if (a.advance === true || done.length || start !== undefined) {
        return { source: 'tasks', op: 'advance', ...(done.length ? { done } : {}), ...(start !== undefined ? { start } : {}) };
      }
      return null;
    }
    if (name === 'todowrite') {
      return Array.isArray(a.todos) ? { source: 'tasks', op: 'replace', steps: stepsOf(a.todos, ['content', 'subject', 'activeForm']) } : null;
    }
    if (name === 'taskcreate') {
      const text = cleanPlanText(a.subject) || cleanPlanText(a.content) || cleanPlanText(a.description);
      if (!text) return null;
      const id = idOf(a.id ?? a.taskId);
      return { source: 'tasks', op: 'upsert', steps: [{ ...(id ? { id } : {}), text, status: stepStatus(a.status) }] };
    }
    if (name === 'taskupdate') {
      const id = idOf(a.taskId ?? a.id);
      if (!id) return null;
      const text = cleanPlanText(a.subject) || cleanPlanText(a.content);
      const raw = a.status;
      if (raw === undefined && !text) return null;
      const status = raw === 'deleted' ? 'deleted' : raw === undefined ? undefined : stepStatus(raw);
      return { source: 'tasks', op: 'upsert', steps: [{ id, ...(text ? { text } : {}), ...(status ? { status } : {}), update: true }] };
    }
    return null;
  } catch {
    return null;
  }
}

/** Walks `s` from `i` (at an opening bracket) and returns the index just past its matching close, skipping strings/comments. */
function skipBalanced(s, i) {
  let depth = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'" || c === '`') {
      i = skipString(s, i);
    } else if (c === '/' && s[i + 1] === '/') {
      const nl = s.indexOf('\n', i);
      i = nl === -1 ? s.length : nl;
    } else if (c === '/' && s[i + 1] === '*') {
      const e = s.indexOf('*/', i + 2);
      i = e === -1 ? s.length : e + 1;
    } else if (c === '[' || c === '{' || c === '(') depth++;
    else if (c === ']' || c === '}' || c === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return s.length;
}

/** Index of the closing quote of the string starting at s[i]. */
function skipString(s, i) {
  const q = s[i];
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '\\') j++;
    else if (s[j] === q) return j;
  }
  return s.length;
}

/** Index of the closing '/' of a block comment starting at s[i] (s.length - 1 when unterminated). */
function blockEnd(s, i) {
  const e = s.indexOf('*/', i + 2);
  return e < 0 ? s.length - 1 : e + 1;
}

/** Literal string at s[i] (quote char) -> {value, end}; template literals with ${} are rejected (value null). */
function readString(s, i) {
  const end = skipString(s, i);
  const raw = s.slice(i + 1, end);
  if (s[i] === '`' && raw.includes('${')) return { value: null, end };
  const value = raw.replace(/\\(u\{[0-9a-fA-F]{1,6}\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/gs, (_m, g) => {
    if (g[0] === 'u' && g[1] === '{') { const cp = parseInt(g.slice(2, -1), 16); return cp <= 0x10ffff ? String.fromCodePoint(cp) : ''; } // R41-07
    if (g.length > 1) return String.fromCharCode(parseInt(g.slice(1), 16));
    return g === 'n' || g === 't' || g === 'r' ? ' ' : g;
  });
  return { value, end };
}

/** Title of one phase element: a string literal, or the string value of the object's top-level `title` key. */
function phaseTitle(el) {
  let i = 0;
  for (;;) { // leading whitespace and comments
    while (i < el.length && /\s/.test(el[i])) i++;
    if (el[i] === '/' && el[i + 1] === '*') i = blockEnd(el, i) + 1;
    else if (el[i] === '/' && el[i + 1] === '/') i = el.indexOf('\n', i) < 0 ? el.length : el.indexOf('\n', i) + 1;
    else break;
  }
  if (el[i] === '"' || el[i] === "'" || el[i] === '`') return readString(el, i).value;
  if (el[i] !== '{') return null;
  let depth = 0;
  for (; i < el.length; i++) {
    const c = el[i];
    if (c === '/' && el[i + 1] === '*') { i = blockEnd(el, i); continue; } // comments inside the object (R42-04)
    if (c === '/' && el[i + 1] === '/') { const nl = el.indexOf('\n', i); i = nl < 0 ? el.length : nl; continue; }
    if (c === '"' || c === "'" || c === '`') {
      const wasKey = depth === 1;
      const r = readString(el, i);
      if (wasKey && r.value === 'title') {
        const m = /^\s*:\s*/.exec(el.slice(r.end + 1));
        if (m) {
          const j = r.end + 1 + m[0].length;
          if (el[j] === '"' || el[j] === "'" || el[j] === '`') return readString(el, j).value;
        }
      }
      i = r.end;
    } else if (c === '[' || c === '{' || c === '(') depth++;
    else if (c === ']' || c === '}' || c === ')') depth--;
    else if (depth === 1 && /[A-Za-z_$]/.test(c) && !/[\w$]/.test(el[i - 1] || ' ')) {
      const m = /^([A-Za-z_$][\w$]*)\s*:\s*/.exec(el.slice(i));
      if (m && m[1] === 'title') {
        const j = i + m[0].length;
        if (el[j] === '"' || el[j] === "'" || el[j] === '`') return readString(el, j).value;
        return null;
      }
      if (m) i += m[1].length - 1;
    }
  }
  return null;
}

/**
 * Ordered phase titles of a saved workflow script: the `title` of every entry of `export const meta = { phases: [...] }`.
 * The script is only ever READ AS TEXT (bracket/string scanning below); it is never imported, evaluated or executed.
 * Input is capped at 256 KB; at most 50 titles of at most 120 characters, control characters stripped. null when absent.
 * @returns {string[]|null}
 */
export function parseWorkflowMeta(text) {
  try {
    if (typeof text !== 'string' || !text) return null;
    const src = text.length > META_BYTES_MAX ? text.slice(0, META_BYTES_MAX) : text;
    const m = /export\s+const\s+meta\s*=\s*\{/.exec(src);
    if (!m) return null;
    const objStart = m.index + m[0].length - 1;
    const objEnd = skipBalanced(src, objStart);
    const body = src.slice(objStart, objEnd);
    // The `phases` key at the top level of the meta object (not inside a nested value).
    let depth = 0;
    let at = -1;
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (c === '"' || c === "'" || c === '`') i = skipString(body, i);
      else if (c === '/' && body[i + 1] === '/') i = (body.indexOf('\n', i) + 1 || body.length) - 1;
      else if (c === '/' && body[i + 1] === '*') i = blockEnd(body, i); // R41-06
      else if (c === '[' || c === '{' || c === '(') depth++;
      else if (c === ']' || c === '}' || c === ')') depth--;
      else if (depth === 1 && body.startsWith('phases', i) && !/[\w$]/.test(body[i - 1] || ' ') && /^phases\s*:\s*\[/.test(body.slice(i, i + 40))) {
        at = body.indexOf('[', i);
        break;
      }
    }
    if (at < 0) return null;
    const arr = body.slice(at, skipBalanced(body, at));
    const titles = [];
    let start = 1;
    depth = 0;
    const push = (end) => {
      const el = arr.slice(start, end);
      if (el.trim()) {
        const t = cleanPlanText(phaseTitle(el) ?? '');
        if (t) titles.push(t);
      }
    };
    for (let i = 1; i < arr.length && titles.length < PLAN_STEPS_MAX; i++) {
      const c = arr[i];
      if (c === '"' || c === "'" || c === '`') i = skipString(arr, i);
      else if (c === '/' && arr[i + 1] === '/') i = (arr.indexOf('\n', i) + 1 || arr.length) - 1;
      else if (c === '/' && arr[i + 1] === '*') i = blockEnd(arr, i);
      else if (c === '[' || c === '{' || c === '(') depth++;
      else if (c === ']' || c === '}' || c === ')') {
        depth--;
        if (depth < 0) {
          push(i);
          break;
        }
      } else if (c === ',' && depth === 0) {
        push(i);
        start = i + 1;
      }
    }
    return titles.length ? titles.slice(0, PLAN_STEPS_MAX) : null;
  } catch {
    return null;
  }
}
