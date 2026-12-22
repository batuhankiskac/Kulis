/**
 * adapters/pi.js - pi coding agent (badlogic/pi-mono, `@mariozechner/pi-coding-agent`) adapter.
 * Confidence: FROM DOCS (written from pi's session-format.md; not run against real pi files, none on the
 * development machine). omp is a fork of pi and shares the JSONL tree format, so this adapter is a thin
 * translation layer over omp.parse() instead of a second parser.
 *
 * Source layout (read-only): <PI_CODING_AGENT_SESSION_DIR | PI_CODING_AGENT_DIR/sessions | ~/.pi/agent/sessions>
 *   /--<cwd with separators replaced by ->--/<ISO timestamp>_<session uuid>.jsonl
 *
 * Differences from omp that the translation handles:
 *  - model_change carries `modelId` (omp: `model`); out-of-conversation `usage` entries and compaction /
 *    branch_summary entries with a `usage` object are mapped to omp's `model_usage` shape so their tokens
 *    count (pi's own totals include them); `session_info {name}` becomes a title.
 *  - header.parentSession is a PATH of the original session file: it is converted to that file's session id
 *    and the link is EXPLICIT (inferredParent removed). pi has no subagents, so there are no nested files.
 * Invariants: pure, never throws, discover lists/stats only; token events are replace-by-key like omp's.
 */
import path from 'node:path';
import omp from './omp.js';
import { detectRoots, discoverRoots, isObj } from './kit.js';
import { adapterRoots } from './safe.js';

const ID = 'pi';
const idOf = (name) => {
  const b = String(name).replace(/\.jsonl$/, '');
  const i = b.indexOf('_');
  return i >= 0 ? b.slice(i + 1) : b;
};

function translate(o) {
  if (!isObj(o)) return o;
  switch (o.type) {
    case 'session':
      return typeof o.parentSession === 'string' ? { ...o, parentSession: idOf(path.basename(o.parentSession)) } : o;
    case 'model_change':
      return { ...o, model: o.modelId ?? o.model };
    case 'usage':
      return isObj(o.usage) ? { ...o, type: 'model_usage' } : o;
    case 'compaction':
    case 'branch_summary':
      return isObj(o.usage) ? { ...o, type: 'model_usage', purpose: o.type } : o;
    case 'session_info':
      return typeof o.name === 'string' && o.name ? { type: 'title_change', id: o.id, timestamp: o.timestamp, title: o.name } : o;
    default:
      return o;
  }
}

export default {
  id: ID,
  label: 'pi',
  color: '#6ee7b7',
  confidence: 'from docs',
  apiVersion: 1,

  roots: (env) => adapterRoots(ID, env),

  detect: (env) =>
    detectRoots(ID, env, { present: 'pi sessions directory present (parser written from docs, shared with omp)', absent: 'no pi sessions directory (~/.pi/agent/sessions)', confidence: 'from docs' }),

  discover: (env, opts = {}) =>
    discoverRoots(ID, env, opts, (f) => ({ kind: 'jsonl', sessionHint: idOf(f.rel[f.rel.length - 1]) })),

  parse(ref, records, ctx = {}) {
    try {
      const mapped = (Array.isArray(records) ? records : []).map((r) => (r && isObj(r.obj) ? { ...r, obj: translate(r.obj) } : r));
      const events = omp.parse(ref, mapped, ctx);
      // A forked/branched session file starts with a verbatim copy of the parent's entries (same ids, their
      // original timestamps), and a fork of a fork copies those copies again. So a message's usage key names
      // the entry, not the file (entry id + its time): every copy shares the original's key and the store counts
      // it once. Entries older than this file's header are marked copied, so the original keeps them.
      const head = mapped.find((r) => r && isObj(r.obj) && r.obj.type === 'session')?.obj;
      // The copies may continue in later batches of the same file: the header is kept in the file's state.
      const st = isObj(ctx.fileState) ? ctx.fileState : {};
      if (!st.fork && head && typeof head.parentSession === 'string' && head.parentSession) {
        st.fork = { parent: head.parentSession.slice(0, 200), ts: Date.parse(head.timestamp) };
      }
      const { parent, ts: forkTs } = st.fork ?? { parent: null, ts: NaN };
      return events.map((ev) => {
        const e = { ...ev, harness: ID, key: ev.key.replace(/^omp:/, `${ID}:`) };
        delete e.inferredParent; // pi's parentSession link is explicit
        if (e.type === 'usage' && typeof e.sessionId === 'string' && Number.isFinite(e.ts)) {
          // Every usage kind (messages, compaction / branch_summary / usage entries), not only messages.
          const own = `${ID}:${e.sessionId}:`;
          if (e.key.startsWith(own)) e.key = `${ID}:${e.key.slice(own.length)}@${e.ts}`;
          if (Number.isFinite(forkTs) && e.ts < forkTs && e.sessionId !== parent) e.copiedFrom = parent;
        }
        return e;
      });
    } catch {
      return [];
    }
  },
};
