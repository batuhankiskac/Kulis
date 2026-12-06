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
      return decodeURIComponent(new URL(u).pathname);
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

function absolutize(p, cwd) {
  if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0')) return null;
  const abs = p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
  if (abs) return path.normalize(p);
  if (typeof cwd !== 'string' || !cwd.startsWith('/')) return null; // relative with no usable base: unknowable
  return path.resolve(cwd, p);
}

/** `*** Update|Add|Delete File: <path>` / `*** Move to: <path>` lines of an apply_patch body -> absolute paths. */
export function parseApplyPatchFiles(patchText, cwd) {
  try {
    if (typeof patchText !== 'string' || !patchText) return [];
    const out = [];
    const re = /^\*\*\* (?:Update File|Add File|Delete File|Move to): (.+?)\s*$/gm;
    let m;
    const text = patchText.slice(0, 1 << 20);
    while ((m = re.exec(text)) && out.length < MAX_FILES) {
      const abs = absolutize(m[1], cwd);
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
      if (/apply_patch/i.test(name) || a.includes('*** Begin Patch')) return parseApplyPatchFiles(a, cwd);
      try { a = JSON.parse(a); } catch { return []; }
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
