/**
 * adapters/kit.js - small shared helpers for the data-driven adapters (pi, qwen, gemini, copilot, droid,
 * amp, opencode, kilo, goose, cline, roo). Pure functions; the only side effects are readdir/stat
 * (through safe.walkFiles) and existsSync-style checks. Never reads file contents, never throws.
 *
 * Invariant: the directories an adapter lists/watches come from safe.adapterRoots(id, env) and the file
 * filter is safe.ADAPTER_SPECS[id].accept, i.e. EXACTLY the allowlist the core guard enforces, so an
 * adapter can never discover a file the reader would then refuse (or the reverse).
 */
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
