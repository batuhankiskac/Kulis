/**
 * adapters/gemini.js - Gemini CLI (google-gemini/gemini-cli) adapter.
 * Confidence: PARTLY VERIFIED. The JSONL envelope (metadata line, {$set:{messages,lastUpdated}} lines, file naming)
 * was checked structurally against two real files on the development machine, but those hold only user messages;
 * the assistant `tokens`/`toolCalls`/`model` fields come FROM DOCS (chatRecordingService.ts / chatRecordingTypes.ts
 * on GitHub main) and were never seen in real data. Do not confuse with Antigravity (agy),
 * which also lives under ~/.gemini but has its own adapter.
 *
 * Source layout (read-only): <GEMINI_CLI_HOME or ~>/.gemini/tmp/<project slug | legacy sha256>/chats/
 *   session-<YYYY-MM-DDTHH-mm>-<id8>.jsonl          current append-only JSONL (since ~April 2026)
 *   session-....json                                 legacy: ONE pretty JSON document, rewritten on save (kind 'json')
 *   <parentSessionId>/<subagentSessionId>.jsonl      subagent transcripts (parent link = directory name)
 * Never read: oauth_creds.json, google_accounts.json, *-oauth-tokens.json, settings.json, installation_id,
 * projects.json, anything outside tmp/*\/chats.
 *
 * (The real files also show a metadata line repeated on resume, and sessionId need not be a UUID, e.g. the A2A
 * server uses its own id: the file-name suffix is only a fallback.)
 * JSONL lines: a metadata line {sessionId, projectHash, startTime, lastUpdated, kind, summary?, directories?};
 * message lines {id, timestamp, type: user|info|error|warning|gemini, content, model?, tokens?, toolCalls?};
 * control lines {$set}, {$patch}, {$rewindTo}.
 *
 * Invariants:
 *  - A gemini message is re-appended whole when it gains tool calls/tokens, so keys are per message id
 *    (gemini:<sid>:msg:<id>): the last write wins under the store's replace-by-key. $patch/$rewindTo are
 *    counted as recognised but not applied (their effect on dashboard totals is negligible).
 *  - tokens.input INCLUDES tokens.cached; thoughts/tool tokens are billed as output:
 *    in = input - cached, out = output + thoughts + tool, cacheRead = cached.
 *  - cwd is unknown (only projectHash is stored); metadata.directories[0] is used when present.
 *  - Session id = metadata.sessionId once seen, else the 8-char id from the file name.
 * Pure; never throws; unknown records counted in fileState.unknown.
 */
import path from 'node:path';
import { clip, toMs, safeCount, adapterRoots } from './safe.js';
import { detectRoots, discoverRoots, fileStateOf, isObj, str, mtimeEvent, uriToPath } from './kit.js';

const ID = 'gemini';
const MSG_TYPES = new Set(['user', 'info', 'error', 'warning', 'gemini']);

const textOf = (c) => {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (isObj(p) && typeof p.text === 'string' ? p.text : typeof p === 'string' ? p : '')).join(' ');
  return isObj(c) && typeof c.text === 'string' ? c.text : '';
};
function argSummary(args) {
  if (!isObj(args)) return '';
  for (const k of ['command', 'file_path', 'absolute_path', 'path', 'pattern', 'query', 'url', 'prompt', 'description']) {
    if (typeof args[k] === 'string' && args[k]) return clip(args[k], 100);
  }
  return '';
}

export default {
  id: ID,
  label: 'Gemini CLI',
  color: '#60a5fa',
  confidence: 'partly verified (envelope real, token fields from docs)',
  apiVersion: 1,

  roots: (env) => adapterRoots(ID, env),
  detect: (env) =>
    detectRoots(ID, env, { present: 'Gemini CLI tmp directory present (JSONL envelope verified on real files; assistant token fields from docs)', absent: 'no ~/.gemini/tmp directory', confidence: 'partly verified' }),
  discover: (env, opts = {}) =>
    discoverRoots(ID, env, opts, (f) => {
      const name = f.rel[f.rel.length - 1];
      const stem = name.replace(/\.jsonl?$/, '');
      const nested = f.rel.length === 4; // <slug>/chats/<parent>/<sub>.jsonl
      const m = /^session-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-(?:\d+-)?([A-Za-z0-9]{1,8})$/.exec(stem);
      return {
        kind: name.endsWith('.jsonl') ? 'jsonl' : 'json',
        sessionHint: nested ? stem : m ? m[1] : stem,
        ...(nested ? { parentHint: f.rel[2] } : {}),
      };
    }),

  parse(ref, records, ctx = {}) {
    const events = [];
    const st = fileStateOf(ctx);
    const stamp = ctx.stat?.mtimeMs ?? ctx.now ?? Date.now();
    const hint = ref.sessionHint || path.basename(ref.path || 'unknown').replace(/\.jsonl?$/, '');
    const link = () => (ref.parentHint ? { parentSessionId: ref.parentHint } : {}); // directory name: explicit
    const sidNow = () => st.sid || hint;

    const meta = (o, rec) => {
      if (str(o.sessionId)) st.sid = o.sessionId;
      const sid = sidNow();
      const ts = toMs(o.startTime) ?? toMs(o.lastUpdated) ?? st.lastTs ?? stamp;
      if (!st.firstTs) st.firstTs = ts;
      // A plain absolute directory, POSIX (/x) or Windows (C:\x): uriToPath returns those unchanged.
      const dir = Array.isArray(o.directories) ? o.directories.find((d) => typeof d === 'string' && uriToPath(d) === d) : undefined;
      events.push({ harness: ID, sessionId: sid, ts: st.firstTs, ...link(), key: `${ID}:${sid}:session`, type: 'session', ...(dir ? { cwd: dir } : {}) });
      if (str(o.summary)) events.push({ harness: ID, sessionId: sid, ts, key: `${ID}:${sid}:title`, type: 'title', title: clip(o.summary, 120) });
      st.recognized++;
    };

    const message = (o, rec) => {
      const sid = sidNow();
      const ts = toMs(o.timestamp) ?? st.lastTs ?? stamp;
      st.lastTs = ts;
      const base = { harness: ID, sessionId: sid, ts, ...link() };
      const idk = str(o.id) || `o${rec.offset ?? 0}`;
      st.recognized++;
      if (!st.sessionEmitted) {
        st.sessionEmitted = true;
        events.push({ ...base, key: `${ID}:${sid}:session`, type: 'session', ts: st.firstTs ?? ts });
      }
      if (o.type === 'gemini') {
        const t = o.tokens;
        if (isObj(t)) {
          const cached = safeCount(t.cached);
          events.push({
            ...base,
            key: `${ID}:${sid}:msg:${idk}`,
            type: 'usage',
            ...(str(o.model) ? { model: o.model } : {}),
            tokens: { in: Math.max(0, safeCount(t.input) - cached), out: safeCount(t.output) + safeCount(t.thoughts) + safeCount(t.tool), cacheRead: cached, cacheWrite: 0 },
          });
        } else if (str(o.model) && o.model !== st.model) {
          st.model = o.model;
          events.push({ ...base, key: `${ID}:${sid}:model:${idk}`, type: 'model', model: o.model });
        }
        for (const [i, c] of (Array.isArray(o.toolCalls) ? o.toolCalls : []).entries()) {
          if (isObj(c) && str(c.name)) events.push({ ...base, key: `${ID}:${sid}:tool:${str(c.id) || `${idk}:${i}`}`, type: 'tool', tool: { name: c.name, summary: argSummary(c.args) } });
        }
      }
      if (o.type === 'gemini' || o.type === 'user') {
        const text = clip(textOf(o.content), 160);
        if (text) events.push({ ...base, key: `${ID}:${sid}:${o.type}:${idk}`, type: 'message', role: o.type === 'user' ? 'user' : 'assistant', text });
      }
    };

    try {
      for (const rec of Array.isArray(records) ? records : []) {
        const o = rec && rec.obj;
        if (!isObj(o)) {
          st.unknown++;
          continue;
        }
        if (Array.isArray(o.messages)) {
          // legacy whole-document session
          meta(o, rec);
          for (const [i, m] of o.messages.entries()) {
            if (isObj(m) && MSG_TYPES.has(m.type)) message(m, { offset: i });
            else st.unknown++;
          }
        } else if (o.sessionId && !o.type) meta(o, rec);
        else if (MSG_TYPES.has(o.type)) message(o, rec);
        else if ('$set' in o || '$patch' in o || '$rewindTo' in o) {
          st.recognized++;
          if (isObj(o.$set) && Array.isArray(o.$set.messages)) {
            // Deprecated-but-real form seen on actual files: the whole message list arrives in one $set line.
            for (const [i, m] of o.$set.messages.entries()) {
              if (isObj(m) && MSG_TYPES.has(m.type)) message(m, { offset: `${rec.offset ?? 0}.${i}` });
              else st.unknown++;
            }
          }
          if (isObj(o.$set) && str(o.$set.summary)) {
            const sid = sidNow();
            events.push({ harness: ID, sessionId: sid, ts: st.lastTs ?? stamp, key: `${ID}:${sid}:title`, type: 'title', title: clip(o.$set.summary, 120) });
          }
        } else st.unknown++;
      }
    } catch {
      st.unknown++;
    }
    if (st.recognized === 0 || ref.kind === 'mtime') events.push(mtimeEvent(ID, sidNow(), stamp, link()));
    return events;
  },
};
