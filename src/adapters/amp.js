/**
 * adapters/amp.js - Amp (Sourcegraph) CLI adapter.
 * Confidence: FROM DOCS (Amp is closed source; shape taken from third-party adapters - the sidecar Go
 * package and lore-cli - and never run against real data; none on the development machine). Threads are
 * also synced to the cloud, so the local directory may be incomplete.
 *
 * Source layout (read-only): <XDG_DATA_HOME | ~/.local/share>/amp/threads/T-<uuid>.json - one JSON document
 * per thread, probably rewritten on every save (kind 'json'). Never read: secrets.json, session.json.
 * Thread: {id, created (ms), title?, messages:[{role, messageId, content[], state:{stopReason}, meta:{sentAt},
 * usage:{model, inputTokens, outputTokens, cacheCreationInputTokens, cacheReadInputTokens, timestamp}}],
 * env.initial.trees[0].uri (workspace file:// URI)}.
 * Invariants: every message key derives from messageId, so a rewritten thread replays idempotently;
 * no parent/child schema is known, so no parent links are emitted.
 * Pure; never throws.
 */
import { clip, toMs, safeCount, adapterRoots } from './safe.js';
import { detectRoots, discoverRoots, fileStateOf, isObj, str, mtimeEvent, uriToPath } from './kit.js';

const ID = 'amp';

export default {
  id: ID,
  label: 'Amp',
  color: '#f472b6',
  confidence: 'from docs',
  apiVersion: 1,

  roots: (env) => adapterRoots(ID, env),
  detect: (env) =>
    detectRoots(ID, env, { present: 'Amp threads directory present (shape from third-party adapters, never run against real data)', absent: 'no amp/threads directory under the XDG data dir', confidence: 'from docs' }),
  discover: (env, opts = {}) => discoverRoots(ID, env, opts, (f) => ({ kind: 'json', sessionHint: f.rel[0].replace(/\.json$/, '') })),

  parse(ref, records, ctx = {}) {
    const events = [];
    const st = fileStateOf(ctx);
    const stamp = ctx.stat?.mtimeMs ?? ctx.now ?? Date.now();
    const sid = ref.sessionHint || 'unknown';
    try {
      for (const rec of Array.isArray(records) ? records : []) {
        const o = rec && rec.obj;
        if (!isObj(o) || !Array.isArray(o.messages)) {
          st.unknown++;
          continue;
        }
        st.recognized++;
        // No thread time: the first-seen mtime, kept in fileState so a rewrite does not re-date old usage (R68-02).
        const created = toMs(o.created) ?? (st.firstSeen ??= stamp);
        const trees = isObj(o.env) && isObj(o.env.initial) && Array.isArray(o.env.initial.trees) ? o.env.initial.trees : [];
        const cwd = trees.length && isObj(trees[0]) ? uriToPath(trees[0].uri) : undefined;
        events.push({ harness: ID, sessionId: sid, ts: created, key: `${ID}:${sid}:session`, type: 'session', ...(cwd ? { cwd } : {}) });
        if (str(o.title)) events.push({ harness: ID, sessionId: sid, ts: created, key: `${ID}:${sid}:title`, type: 'title', title: clip(o.title, 120) });
        for (const [i, m] of o.messages.entries()) {
          if (!isObj(m)) continue;
          const mid = m.messageId ?? i;
          const u = isObj(m.usage) ? m.usage : null;
          const ts = toMs(u && u.timestamp) ?? toMs(isObj(m.meta) ? m.meta.sentAt : undefined) ?? created;
          const base = { harness: ID, sessionId: sid, ts };
          const stop = isObj(m.state) ? str(m.state.stopReason) : undefined;
          if (m.role === 'assistant' && u) {
            events.push({
              ...base,
              key: `${ID}:${sid}:msg:${mid}`,
              type: 'usage',
              ...(str(u.model) ? { model: u.model } : {}),
              ...(stop ? { stopReason: stop } : {}),
              tokens: { in: safeCount(u.inputTokens), out: safeCount(u.outputTokens), cacheRead: safeCount(u.cacheReadInputTokens), cacheWrite: safeCount(u.cacheCreationInputTokens) },
            });
          }
          let text = '';
          for (const [bi, b] of (Array.isArray(m.content) ? m.content : []).entries()) {
            if (!isObj(b)) continue;
            if (b.type === 'text' && typeof b.text === 'string') text += ' ' + b.text;
            else if (b.type === 'tool_use' && str(b.name)) {
              const inp = isObj(b.input) ? b.input : {};
              const sum = ['cmd', 'command', 'path', 'filePath', 'pattern', 'query', 'url', 'prompt', 'description'].map((k) => inp[k]).find((v) => typeof v === 'string' && v);
              events.push({ ...base, key: `${ID}:${sid}:tool:${str(b.id) || `${mid}:${bi}:${b.name}`}`, type: 'tool', tool: { name: b.name, summary: clip(sum || '', 100) } });
            }
          }
          text = clip(text, 160);
          if (text && (m.role === 'user' || m.role === 'assistant')) events.push({ ...base, key: `${ID}:${sid}:${m.role}:${mid}`, type: 'message', role: m.role, text });
        }
      }
    } catch {
      st.unknown++;
    }
    if (st.recognized === 0 || ref.kind === 'mtime') events.push(mtimeEvent(ID, sid, stamp));
    return events;
  },
};
