/**
 * adapters/cline.js - Cline (default export) and the shared task parser reused by roo.js / kilo.js.
 * Confidence: FROM DOCS (written from cline/cline, RooCodeInc/Roo-Code and Kilo-Org/kilocode sources and a
 * third-party parser; no VS Code agent extension data exists on the development machine).
 *
 * Source layout (read-only; every file is a whole JSON document, kind 'json'):
 *  - VS Code family globalStorage (macOS ~/Library/Application Support/<App>/User/globalStorage, Linux
 *    $XDG_CONFIG_HOME/<App>/User/globalStorage, Windows %APPDATA%\<App>\...; App = Code, Code - Insiders,
 *    VSCodium, Cursor, Windsurf) / <extension id> / tasks / <taskId> / ui_messages.json | task_metadata.json
 *      Cline: saoudrizwan.claude-dev    Roo: rooveterinaryinc.roo-cline    legacy Kilo (<7): kilocode.kilo-code
 *      history_item.json (Roo/Kilo, per-task HistoryItem: parentTaskId, workspace, task) is also read.
 *  - Cline SDK / CLI: <CLINE_DATA_DIR | ~/.cline/data>/sessions/<id>/<id>.json (+ <id>.messages.json). Observed
 *    by a third party on one CLI version only.
 * Never read: secrets.json, globalState.json, settings/providers.json, taskHistory/_index caches, api_conversation_history.json.
 *
 * Records:
 *  - ui_messages.json: array of {ts(ms), type:'say'|'ask', say|ask, text}. say:'api_req_started' carries
 *    text = JSON {tokensIn, tokensOut, cacheWrites, cacheReads, cost?}; one usage event per request, key
 *    <id>:<task>:req:<ts> (the file is rewritten whole, keys are stable so replays replace). tool / command /
 *    use_mcp_server messages become tool events; completion_result becomes an 'end' event.
 *  - task_metadata.json: model_usage[{ts, model_id, model_provider_id}] -> latest model. Roo stores NO model.
 * Limits: Cline's legacy layout has no cwd, no title index and no parent links (Roo/Kilo get them from
 * history_item.json). Tokens use the harness's own accounting (tokensIn excludes cache reads/writes).
 * Pure; never throws.
 */
import path from 'node:path';
import { clip, toMs, safeCount, safeCost, adapterRoots } from './safe.js';
import { detectRoots, discoverRoots, fileStateOf, isObj, str, mtimeEvent } from './kit.js';

const parseJson = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

function toolSummary(text) {
  const j = typeof text === 'string' ? parseJson(text) : null;
  if (isObj(j)) {
    const name = str(j.tool) || 'tool';
    const arg = ['path', 'command', 'regex', 'query', 'url', 'content'].map((k) => j[k]).find((v) => typeof v === 'string' && v);
    return { name, summary: clip(arg || '', 100) };
  }
  return { name: 'tool', summary: clip(text, 100) };
}

/** Shared parser. `id` is the harness id used for keys/harness. */
export function parseTask(id, ref, records, ctx = {}) {
  const events = [];
  const st = fileStateOf(ctx);
  // A ts-less record keeps the time this file was first seen: the mtime moves on every rewrite, the key does not, so
  // re-dating it would move the same spend to a later day (R92-02, as amp's R68-02).
  const mtime = ctx.stat?.mtimeMs ?? ctx.now ?? Date.now();
  const stamp = (st.firstSeen ??= mtime);
  const sid = ref.sessionHint || 'unknown';
  const file = path.basename(ref.path || '');
  const base = (ts, extra) => ({ harness: id, sessionId: sid, ts, ...extra });
  try {
    for (const rec of Array.isArray(records) ? records : []) {
      const o = rec && rec.obj;
      if (file === 'ui_messages.json' && Array.isArray(o)) {
        st.recognized++;
        const first = o.find((m) => isObj(m) && toMs(m.ts) !== null);
        const t0 = first ? toMs(first.ts) : stamp;
        const task = o.find((m) => isObj(m) && m.type === 'say' && m.say === 'text' && typeof m.text === 'string');
        events.push({ ...base(t0), key: `${id}:${sid}:session`, type: 'session', ...(task ? { title: clip(task.text, 120) } : {}) });
        // Key discriminator: the ts alone collapses messages with a missing or repeated ts. First use of a ts keeps the
        // plain key; later ones (and ts-less ones) get a positional suffix. ui_messages.json is append-only, so stable.
        const usedTs = new Map();
        for (const [mi, m] of o.entries()) {
          if (!isObj(m)) continue;
          const ts = toMs(m.ts) ?? stamp;
          const n = usedTs.get(m.ts) ?? 0;
          usedTs.set(m.ts, n + 1);
          const kt = m.ts === undefined || m.ts === null ? `i${mi}` : n ? `${m.ts}#${mi}` : `${m.ts}`;
          if (m.say === 'api_req_started') {
            const j = parseJson(m.text);
            if (!isObj(j)) continue;
            const rc = safeCost(j.cost);
            events.push({
              ...base(ts), key: `${id}:${sid}:req:${kt}`, type: 'usage',
              tokens: { in: safeCount(j.tokensIn), out: safeCount(j.tokensOut), cacheRead: safeCount(j.cacheReads), cacheWrite: safeCount(j.cacheWrites) },
              ...(rc !== undefined ? { reportedCost: rc } : {}),
            });
          } else if ((m.say === 'tool' || m.ask === 'tool') && typeof m.text === 'string') {
            events.push({ ...base(ts), key: `${id}:${sid}:tool:${kt}`, type: 'tool', tool: toolSummary(m.text) });
          } else if (m.ask === 'command' && typeof m.text === 'string') {
            events.push({ ...base(ts), key: `${id}:${sid}:tool:${kt}`, type: 'tool', tool: { name: 'command', summary: clip(m.text, 100) } });
          } else if (m.ask === 'use_mcp_server' || m.say === 'mcp_server_request_started') {
            events.push({ ...base(ts), key: `${id}:${sid}:tool:${kt}`, type: 'tool', tool: { name: 'mcp', summary: '' } });
          } else if (m.say === 'completion_result' || m.ask === 'completion_result') {
            events.push({ ...base(ts), key: `${id}:${sid}:end:${kt}`, type: 'end', stopReason: 'end_turn' });
          }
        }
      } else if (file === 'task_metadata.json' && isObj(o) && Array.isArray(o.model_usage)) {
        st.recognized++;
        const last = [...o.model_usage].reverse().find((m) => isObj(m) && str(m.model_id));
        if (last) events.push({ ...base(toMs(last.ts) ?? stamp), key: `${id}:${sid}:model:${last.ts}`, type: 'model', model: last.model_id, ...(str(last.model_provider_id) ? { provider: last.model_provider_id } : {}) });
      } else if (file === 'history_item.json' && isObj(o) && (o.task !== undefined || o.id !== undefined)) {
        st.recognized++;
        const par = str(o.parentTaskId);
        events.push({
          ...base(toMs(o.ts) ?? stamp, par && par !== sid ? { parentSessionId: par } : {}),
          key: `${id}:${sid}:session`, type: 'session',
          ...(str(o.workspace) ? { cwd: o.workspace } : {}),
          ...(str(o.task) ? { title: clip(o.task, 120) } : {}),
        });
      } else if (file === `${sid}.json` && isObj(o) && str(o.session_id)) {
        // Cline SDK session descriptor
        st.recognized++;
        const par = str(o.parent_session_id);
        const ts = toMs(o.started_at) ?? stamp;
        const title = isObj(o.metadata) ? str(o.metadata.title) : undefined;
        events.push({ ...base(ts, par && par !== sid ? { parentSessionId: par } : {}), key: `${id}:${sid}:session`, type: 'session', ...(str(o.cwd) ? { cwd: o.cwd } : {}), ...(title ? { title: clip(title, 120) } : {}) });
        if (str(o.model)) events.push({ ...base(ts), key: `${id}:${sid}:model`, type: 'model', model: o.model, ...(str(o.provider) ? { provider: o.provider } : {}) });
      } else if (file === `${sid}.messages.json` && isObj(o) && Array.isArray(o.messages)) {
        st.recognized++;
        for (const [i, m] of o.messages.entries()) {
          if (!isObj(m) || m.role !== 'assistant') continue;
          const ts = toMs(m.ts) ?? stamp;
          const mt = isObj(m.metrics) ? m.metrics : null;
          const mi = isObj(m.modelInfo) ? m.modelInfo : {};
          if (mt) {
            const rc = safeCost(mt.cost);
            events.push({
              ...base(ts), key: `${id}:${sid}:msg:${str(m.id) || i}`, type: 'usage',
              ...(str(mi.id) ? { model: mi.id } : {}), ...(str(mi.provider) ? { provider: mi.provider } : {}),
              tokens: { in: safeCount(mt.inputTokens), out: safeCount(mt.outputTokens), cacheRead: safeCount(mt.cacheReadTokens), cacheWrite: safeCount(mt.cacheWriteTokens) },
              ...(rc !== undefined ? { reportedCost: rc } : {}),
            });
          }
          for (const [bi, b] of (Array.isArray(m.content) ? m.content : []).entries()) {
            if (isObj(b) && b.type === 'tool_use' && str(b.name)) events.push({ ...base(ts), key: `${id}:${sid}:tool:${str(b.id) || `${i}:${bi}:${b.name}`}`, type: 'tool', tool: { name: b.name, summary: '' } });
          }
        }
      } else st.unknown++;
    }
  } catch {
    st.unknown++;
  }
  if (st.recognized === 0 || ref.kind === 'mtime') events.push(mtimeEvent(id, sid, mtime));
  return events;
}

/** Task-file refs for an adapter id (kind 'json', hint = task/session directory name). */
export function discoverTasks(id, env, opts) {
  return discoverRoots(id, env, opts, (f) => ({ kind: 'json', sessionHint: f.rel[0] }));
}

export function createTaskAdapter({ id, label, color, extension }) {
  return {
    id, label, color,
    confidence: 'from docs',
    apiVersion: 1,
    roots: (env) => adapterRoots(id, env),
    detect: (env) =>
      detectRoots(id, env, { present: `${label} task storage present (${extension}; parser written from source, not run against real files)`, absent: `no ${label} task storage (VS Code globalStorage ${extension})`, confidence: 'from docs' }),
    discover: (env, opts = {}) => discoverTasks(id, env, opts),
    parse: (ref, records, ctx) => parseTask(id, ref, records, ctx),
  };
}

export default createTaskAdapter({ id: 'cline', label: 'Cline', color: '#34d399', extension: 'saoudrizwan.claude-dev' });
