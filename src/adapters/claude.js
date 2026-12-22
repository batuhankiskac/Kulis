/**
 * adapters/claude.js - Claude Code adapter (pure parser).
 *
 * Source layout (read-only):
 *   ~/.claude/projects/<cwd-dashed>/<sessionId>.jsonl                          main sessions
 *   ~/.claude/projects/<cwd-dashed>/<sessionId>/subagents/**\/agent-<id>.jsonl   subagent transcripts
 *   ~/.claude/sessions/<pid>.json                                              liveness registry
 *
 * Invariants:
 *  - Pure: no timers, watchers, handles. discover() lists/stats only; the core tailer reads content
 *    and hands parsed records to parse(). Never throws from detect/discover/parse/liveHints.
 *  - cwd comes from the record's own `cwd` field, NEVER decoded from the dashed directory name
 *    (decoding would leak the OS username and is lossy).
 *  - Streaming duplicates: Claude Code writes several assistant lines per API response (one per
 *    content block), all repeating message.id and usage. The usage event key is
 *    `claude:msg:<message.id || requestId>` (global: forked/resumed copies must not double count) so replace-by-key keeps the LAST usage
 *    instead of summing. Tool/text events use different key namespaces so they never collide.
 *  - Subagent sessions get sessionId `agent-<id>` (file basename; the records inside carry the PARENT
 *    sessionId, so it cannot be used) and parentSessionId = <sid> from the path.
 *  - Estimated speed (the only timing Claude Code allows): usage events carry durationMs = ts(assistant record) -
 *    ts(the single preceding input record: a real user prompt or ONE tool_result) with speedBasis:'estimated', never
 *    ttftMs. It is a lower-bound decode speed (the gap includes prefill and queueing). Omitted unless ALL hold: the
 *    base input was seen in THIS parse state (fileState.inTs; a tailer restart/offset resume loses it), exactly one
 *    input record/tool_result preceded the response (parallel tool results make the gap meaningless), the message id is
 *    the first one after that input, 300 ms < gap <= 10 min and output >= 20 tokens. Streaming snapshots of the same
 *    message id reuse the same base so the LAST snapshot (replace-by-key) carries the full duration.
 *  - liveHints reads only files matching ^\d+\.json$ in sessions/ (never *.key).
 * - Tool fingerprints: tool events carry tool.sig (kit.toolSig) and, for Edit/Write/MultiEdit/NotebookEdit, tool.files
 *    (absolute paths resolved against the record cwd). A tool_result block with is_error emits a 'tool_error' event
 *    {sig: kit.errorSig(tool name, text)}; the tool name comes from a bounded callId->name map in fileState (lost on
 *    a tailer restart: the name is then ''). The session event carries `branch` from the record's gitBranch.
 * - Pipeline plans (NormalizedEvent.plan, an optional field): update_plan / wrap_up (mcp__ccd_turn__*), TodoWrite and
 *    TaskCreate/TaskUpdate tool calls carry a task-list plan on their tool event; a background Agent/Task call marks itself (plan source 'agents'); a
 *    background Workflow's tool_result names its run directory and the later <task-notification> user record ends the
 *    call. A saved workflow's journal (<sid>/subagents/workflows/<runId>/journal.jsonl, ONLY that file name) yields
 *    {type, phase, label, agentId} per line as heartbeat progress events (result payloads are never read onward) and its script
 *    (<sid>/workflows/scripts/*-<runId>.js) is read as TEXT, size-capped and guard-checked, only to extract the phase titles.
 * Side effects: readdir/stat in discover and liveHints; readdir + one capped text read of a workflow script in parse().
 */
import fs from 'node:fs';
import path from 'node:path';
import { toolSig, errorSig, filesFromToolInput, normalizePlan, parseWorkflowMeta, cleanPlanText } from './kit.js';
import { clip, isInjectedWrapper, toMs, cutoffMs, walkFiles, dirExists, safeCount, spawnedHarnesses, assertReadable } from './safe.js';

const ID = 'claude';
const KNOWN_TYPES = new Set([
  'user', 'assistant', 'summary', 'ai-title', 'custom-title', 'system', 'attachment',
  'queue-operation', 'last-prompt', 'file-history-snapshot', 'cost-state', 'progress',
  'agent-name', 'pr-link', 'mode', 'permission-mode',
]);
const EST_MIN_GAP_MS = 300;
const EST_MAX_GAP_MS = 10 * 60000;
const EST_MIN_OUT = 20;
const ARG_KEYS = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt', 'skill', 'subject'];

const homeOf = (env) => (env && typeof env.home === 'string' ? env.home : null);
const projectsDir = (env) => (homeOf(env) ? path.join(homeOf(env), '.claude', 'projects') : null);
const sessionsDir = (env) => (homeOf(env) ? path.join(homeOf(env), '.claude', 'sessions') : null);

function toolSummary(input) {
  if (!input || typeof input !== 'object') return '';
  for (const k of ARG_KEYS) {
    if (typeof input[k] === 'string' && input[k]) return clip(input[k], 100);
  }
  return '';
}

/** <proj>/<sid>/subagents/workflows/<runId>/journal.jsonl (exactly that name; nothing else below workflows/). */
const isJournalRel = (rel) => rel.length === 6 && rel[2] === 'subagents' && rel[3] === 'workflows' && rel[5] === 'journal.jsonl';
const JOURNAL_PATH = /[\\/]([^\\/]+)[\\/]subagents[\\/]workflows[\\/]([^\\/]+)[\\/]journal\.jsonl$/;
const JOURNAL_TYPES = new Set(['launched', 'started', 'result']);
const SCRIPT_MAX = 256 * 1024;
const SCRIPT_TRIES = 6;
const RUN_ID = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * Phase titles of one workflow run from <sid>/workflows/scripts/*-<runId>.js, or null. Reads text only (never loads the
 * script as code), through the adapter's path guard, at most SCRIPT_MAX bytes. The home dir is the one discover() resolved the projects root from (carried on the ref).
 */
function readRunPhases(journalPath, runId, home) {
  try {
    if (!RUN_ID.test(runId) || typeof home !== 'string' || !home) return null;
    const sidDir = path.dirname(path.dirname(path.dirname(path.dirname(journalPath))));
    const dir = path.join(sidDir, 'workflows', 'scripts');
    const names = fs.readdirSync(dir).filter((n) => n.endsWith(`-${runId}.js`) || n === `${runId}.js`).sort();
    for (const n of names) {
      const p = path.join(dir, n);
      assertReadable(ID, p, { home });
      const st = fs.statSync(p);
      if (!st.isFile() || st.size > SCRIPT_MAX) continue; // reading a FIFO would block forever
      const titles = parseWorkflowMeta(fs.readFileSync(p, 'utf8'));
      if (titles) return titles;
    }
  } catch {
    /* no script, denied or unreadable: the run just has no phase list */
  }
  return null;
}

/** Journal lines of one workflow run -> plan events. Keeps type/phase/label/agentId only; `result` payloads are dropped here. */
function parseJournal(ref, records, ctx, st) {
  const events = [];
  const m = JOURNAL_PATH.exec(ref.path || '');
  if (!m) return events;
  const sid = m[1];
  const runId = m[2];
  const fallbackTs = ctx.stat?.mtimeMs ?? ctx.now ?? Date.now();
  const base = { harness: ID, sessionId: sid, ts: fallbackTs };
  if (!st.phasesDone && (st.phasesTries || 0) < SCRIPT_TRIES) {
    st.phasesTries = (st.phasesTries || 0) + 1;
    const phases = readRunPhases(ref.path, runId, ref.home);
    if (phases) {
      st.phasesDone = true;
      events.push({ ...base, key: `${ID}:${sid}:wf:${runId}:meta`, type: 'progress', heartbeat: true, plan: { source: 'workflow', op: 'phase', runId, phases } });
    }
  }
  for (const rec of Array.isArray(records) ? records : []) {
    const o = rec && rec.obj;
    if (!o || typeof o !== 'object' || Array.isArray(o) || !JOURNAL_TYPES.has(o.type)) {
      st.unknown = (st.unknown || 0) + 1;
      continue;
    }
    const j = { type: o.type };
    if (typeof o.phase === 'string') j.phase = cleanPlanText(o.phase);
    if (typeof o.label === 'string') j.label = cleanPlanText(o.label, 60);
    if (typeof o.agentId === 'string') j.agentId = cleanPlanText(o.agentId, 60);
    events.push({ ...base, key: `${ID}:${sid}:wf:${runId}:${rec.offset ?? 0}`, type: 'progress', heartbeat: true, plan: { source: 'workflow', op: 'phase', runId, journal: j } });
  }
  return events;
}

/** `<tool-use-id>` of a background-task completion notice (user record or queue entry), else null. */
function notifiedCall(text) {
  if (typeof text !== 'string' || !text.startsWith('<task-notification>')) return null;
  const m = /<tool-use-id>\s*([^<\s]{1,80})\s*<\/tool-use-id>/.exec(text.slice(0, 1200));
  return m ? m[1] : null;
}

function textOf(content, { skipInjected = false } = {}) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    // skipInjected: an injected block (IDE context, reminder) before the prompt block must not hide the prompt.
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string' && !(skipInjected && isInjectedWrapper(b.text)))
    .map((b) => b.text)
    .join(' ');
}

/**
 * Records one input to the model (a real prompt = 1, a tool_result record = its block count) for the speed estimate.
 * The first input after an assistant response starts a fresh window (count restarts); later ones before the next
 * response add to the count, which disables the estimate (parallel tool results).
 */
function noteInput(st, ts, n, isResult = false) {
  // Claude Code writes tool_result records BETWEEN snapshots of one still-streaming message (A:X R A:X R). A
  // result after an answer is therefore only held as pending: it opens a new window (counting all results since) once a
  // different message starts; a later snapshot of the same message leaves the window and its estimate untouched.
  if (isResult && st.answered) {
    st.pend = st.pend || { count: 0, ts };
    st.pend.count += n;
    st.pend.ts = ts;
    return;
  }
  st.pend = null;
  if (st.answered || st.inCount === undefined) {
    st.inCount = 0;
    st.answered = false;
    st.estMid = undefined;
  }
  st.inCount += n;
  st.inTs = ts;
}

const adapter = {
  id: ID,
  label: 'Claude Code',
  color: '#d97757',
  confidence: 'verified',
  apiVersion: 1,

  roots(env) {
    const p = projectsDir(env);
    return p ? [p] : [];
  },

  detect(env) {
    try {
      const p = projectsDir(env);
      if (!p || !dirExists(p)) return { state: 'absent', reason: 'no ~/.claude/projects directory' };
      return { state: 'ok', reason: 'projects directory present' };
    } catch (e) {
      return { state: 'absent', reason: String(e && e.message) };
    }
  },

  discover(env, opts = {}) {
    try {
      const root = projectsDir(env);
      if (!root || !dirExists(root)) return [];
      const now = typeof env.now === 'number' ? env.now : Date.now();
      const files = walkFiles(root, {
        maxDepth: opts.maxDepth ?? 8,
        maxFiles: opts.maxFiles ?? 20000,
        minMtimeMs: cutoffMs(opts.sinceMs ?? 30 * 86400000, now),
        accept: (rel, name) => {
          if (!name.endsWith('.jsonl')) return false;
          if (rel.length === 2) return true; // <proj>/<sid>.jsonl
          if (isJournalRel(rel)) return true; // <proj>/<sid>/subagents/workflows/<runId>/journal.jsonl
          return rel.length >= 4 && rel[2] === 'subagents' && name.startsWith('agent-');
        },
      });
      return files.map((f) => {
        const base = path.basename(f.path, '.jsonl');
        if (f.rel.length === 2) return { adapterId: ID, path: f.path, kind: 'jsonl', sessionHint: base };
        if (isJournalRel(f.rel)) return { adapterId: ID, path: f.path, kind: 'jsonl', sessionHint: f.rel[1], runHint: f.rel[4], home: homeOf(env) };
        return { adapterId: ID, path: f.path, kind: 'jsonl', sessionHint: base, parentHint: f.rel[1] };
      });
    } catch {
      return [];
    }
  },

  /**
   * Registry hints. `readJson` is the core's guarded reader; we only ever pass it ^\d+\.json$ paths.
   */
  liveHints(env, readJson) {
    const out = [];
    try {
      const dir = sessionsDir(env);
      if (!dir || !dirExists(dir)) return out;
      for (const name of fs.readdirSync(dir)) {
        if (!/^\d+\.json$/.test(name)) continue; // never *.key
        const j = readJson(path.join(dir, name));
        if (!j || typeof j !== 'object' || typeof j.sessionId !== 'string') continue;
        const pid = Number(j.pid ?? name.slice(0, -5));
        if (!Number.isInteger(pid) || pid <= 0) continue;
        out.push({
          sessionId: j.sessionId,
          pid,
          registryStatus: typeof j.status === 'string' ? j.status : undefined,
          updatedAt: toMs(j.updatedAt) ?? undefined,
        });
      }
    } catch {
      /* degrade to no hints */
    }
    return out;
  },

  parse(ref, records, ctx = {}) {
    const events = [];
    const fs_ = ctx.fileState && typeof ctx.fileState === 'object' ? ctx.fileState : {};
    fs_.unknown = fs_.unknown || 0;
    try {
      if (ref.path && JOURNAL_PATH.test(ref.path) && !ref.parentHint) return parseJournal(ref, records, ctx, fs_);
      const isSub = !!ref.parentHint;
      const hint = ref.sessionHint || (ref.path ? path.basename(ref.path, '.jsonl') : null);
      const fallbackTs = ctx.stat?.mtimeMs ?? ctx.now ?? Date.now();
      for (const rec of Array.isArray(records) ? records : []) {
        const o = rec && rec.obj;
        if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.type !== 'string') {
          fs_.unknown++;
          continue;
        }
        if (!KNOWN_TYPES.has(o.type)) {
          fs_.unknown++;
          continue;
        }
        const sid = hint || (typeof o.sessionId === 'string' ? o.sessionId : null);
        if (!sid) {
          fs_.unknown++;
          continue;
        }
        if (o.type === 'assistant' && (!o.message || typeof o.message !== 'object')) {
          fs_.unknown++; // wrong shape: do not even open a session for it
          continue;
        }
        const ts = toMs(o.timestamp) ?? fs_.lastTs ?? fallbackTs;
        fs_.lastTs = ts;
        const base = { harness: ID, sessionId: sid, ts };
        if (isSub) {
          base.parentSessionId = ref.parentHint;
          base.agentId = sid;
        }
        const off = rec.offset ?? 0;

        // Session header: first record, and again when the cwd first becomes known.
        const cwd = typeof o.cwd === 'string' && o.cwd ? o.cwd : null;
        if (fs_.firstTs === undefined) fs_.firstTs = ts;
        const branch = typeof o.gitBranch === 'string' && o.gitBranch && o.gitBranch !== 'HEAD' ? clip(o.gitBranch, 120) : null;
        if (!fs_.sessionEmitted || (cwd && !fs_.cwd) || (branch && branch !== fs_.branch)) {
          if (cwd) fs_.cwd = cwd;
          if (branch) fs_.branch = branch;
          fs_.sessionEmitted = true;
          events.push({ ...base, key: `${ID}:${sid}:session`, type: 'session', ts: fs_.firstTs, ...(fs_.cwd ? { cwd: fs_.cwd } : {}), ...(fs_.branch ? { branch: fs_.branch } : {}) });
        }

        if (o.type === 'summary' && typeof o.summary === 'string') {
          events.push({ ...base, key: `${ID}:${sid}:title`, type: 'title', title: clip(o.summary, 120) });
        } else if (o.type === 'ai-title' && typeof o.aiTitle === 'string') {
          events.push({ ...base, key: `${ID}:${sid}:title`, type: 'title', title: clip(o.aiTitle, 120) });
        } else if (o.type === 'custom-title' && typeof o.customTitle === 'string') {
          events.push({ ...base, key: `${ID}:${sid}:title`, type: 'title', title: clip(o.customTitle, 120) });
        } else if (o.type === 'assistant') {
          const m = o.message;
          const mid = (typeof m.id === 'string' && m.id) || (typeof o.requestId === 'string' && o.requestId) || o.uuid || `o${off}`;
          // Resumed/forked sessions copy earlier messages: key by message id globally so they are not double counted.
          const gid = (typeof m.id === 'string' && m.id) || (typeof o.requestId === 'string' && o.requestId) || null;
          const model = typeof m.model === 'string' ? m.model : undefined;
          const u = m.usage;
          if (u && typeof u === 'object' && model !== '<synthetic>') {
            const outTok = safeCount(u.output_tokens);
            // Estimate base: the first assistant message id after the input records; snapshots of it reuse the base.
            let est = null;
            if (fs_.pend) {
              if (mid !== fs_.lastMid) {
                fs_.inCount = fs_.pend.count;
                fs_.inTs = fs_.pend.ts;
                fs_.answered = false;
                fs_.estMid = undefined;
                fs_.pend = null;
              } // same message: results stay pending and keep counting toward the next message's window
            }
            if (fs_.inTs !== undefined && fs_.inCount === 1 && (fs_.estMid === undefined || fs_.estMid === mid)) {
              fs_.estMid = mid;
              const gap = ts - fs_.inTs;
              if (gap > EST_MIN_GAP_MS && gap <= EST_MAX_GAP_MS && outTok >= EST_MIN_OUT) est = gap;
            }
            fs_.answered = true;
            fs_.lastMid = mid;
            events.push({
              ...base,
              key: gid ? `${ID}:msg:${gid}` : `${ID}:${sid}:msg:${mid}`,
              type: 'usage',
              // A resumed/forked transcript repeats earlier records that still name the session they came from.
              ...(!isSub && typeof o.sessionId === 'string' && o.sessionId && o.sessionId !== sid ? { copiedFrom: o.sessionId.slice(0, 200) } : {}),
              model,
              provider: 'anthropic',
              tokens: {
                in: safeCount(u.input_tokens),
                out: safeCount(u.output_tokens),
                cacheRead: safeCount(u.cache_read_input_tokens),
                cacheWrite: safeCount(u.cache_creation_input_tokens),
                // One-hour TTL writes cost more than five-minute ones; priced separately (R44-04).
                ...(safeCount(u.cache_creation?.ephemeral_1h_input_tokens) > 0 ? { cacheWrite1h: Math.min(safeCount(u.cache_creation.ephemeral_1h_input_tokens), safeCount(u.cache_creation_input_tokens)) } : {}),
              },
              ...(typeof m.stop_reason === 'string' ? { stopReason: m.stop_reason } : {}),
              ...(est !== null ? { durationMs: est, speedBasis: 'estimated' } : {}),
            });
          }
          if (Array.isArray(m.content)) {
            for (const b of m.content) {
              if (b && b.type === 'tool_use' && typeof b.name === 'string') {
                const tid = b.id || `${mid}:${off}`;
                const files = filesFromToolInput(b.name, b.input, fs_.cwd);
                if (typeof b.id === 'string' && b.id) {
                  const names = (fs_.callNames = fs_.callNames || new Map());
                  names.set(b.id, b.name);
                  if (names.size > 256) names.delete(names.keys().next().value);
                }
                // A background Agent/Task is only done when its task-notification arrives (its tool_result is the launch
                // ack); the store pairs foreground calls with their result by callId on its own.
                const plan = b.name === 'Agent' || b.name === 'Task'
                  ? (b.input && b.input.run_in_background === true && typeof b.id === 'string' && b.id ? { source: 'agents', op: 'upsert', callId: b.id, bg: true } : null)
                  : normalizePlan(b.name, b.input);
                events.push({
                  ...base,
                  key: `${ID}:${sid}:tool:${tid}`,
                  type: 'tool',
                  ...(typeof b.id === 'string' && b.id ? { callId: b.id } : {}),
                  tool: { name: b.name, summary: toolSummary(b.input), ...(files.length ? { files } : {}), sig: toolSig(b.name, b.input) },
                  ...(plan ? { plan } : {}),
                });
                // An agent CLI started from Bash (omp -p, codex exec, ...) is a separate session on disk:
                // the spawn event lets the store adopt it as a child of this session.
                if (b.input && typeof b.input === 'object' && typeof b.input.command === 'string') {
                  spawnedHarnesses(b.input.command).forEach((h, i) => events.push({ ...base, key: `${ID}:${sid}:spawn:${tid}:${i}`, type: 'spawn', spawn: { harness: h } }));
                }
              }
            }
          }
          const text = clip(textOf(m.content), 160);
          if (text) {
            events.push({ ...base, key: `${ID}:${sid}:text:${o.uuid || `${mid}:${off}`}`, type: 'message', role: 'assistant', text });
          }
        } else if (o.type === 'queue-operation') {
          const cid = notifiedCall(o.content);
          if (cid) events.push({ ...base, key: `${ID}:${sid}:plan:q:${o.uuid || `o${off}`}`, type: 'progress', heartbeat: true, plan: { source: 'agents', op: 'finish', callId: cid } });
        } else if (o.type === 'progress') {
          // bash/agent progress lines: the tool is running, so it is not waiting for an approval. Hook progress
          // (PreToolUse hooks) runs BEFORE the permission prompt, so it proves life but not that the tool started.
          const dt = o.data && typeof o.data === 'object' && typeof o.data.type === 'string' ? o.data.type : '';
          // Hook progress is a pure heartbeat: it must not clear (nor start) the pending call. Real progress
          // lines carry the tool_use id of their call in parentToolUseID.
          const pid = typeof o.parentToolUseID === 'string' && o.parentToolUseID ? o.parentToolUseID : null;
          events.push({ ...base, key: `${ID}:${sid}:prog:${o.uuid || `o${off}`}`, type: 'progress', ...(pid ? { callId: pid } : {}), ...(/hook/i.test(dt) ? { heartbeat: true } : { toolStarted: true }) });
        } else if (o.type === 'user') {
          // isCompactSummary: the continuation summary written after a compaction is not a user prompt.
          if (o.isMeta || o.isCompactSummary === true) continue;
          const rawText = textOf(o.message && o.message.content);
          const shownText = textOf(o.message && o.message.content, { skipInjected: true });
          const text = clip(shownText, 160);
          const ncid = notifiedCall(rawText);
          if (ncid) events.push({ ...base, key: `${ID}:${sid}:plan:n:${o.uuid || `o${off}`}`, type: 'progress', heartbeat: true, plan: { source: 'agents', op: 'finish', callId: ncid } });
          if (!text || isInjectedWrapper(shownText)) {
            // tool_result-only / system-injected wrappers: nothing to show, but a tool result proves the
            // pending tool finished and that the session is alive.
            const c = o.message && o.message.content;
            // One result event per tool_result block (parallel calls come back in one record), each naming its call.
            if (Array.isArray(c)) {
              const rs = c.filter((b) => b && b.type === 'tool_result');
              if (rs.length) noteInput(fs_, ts, rs.length, true);
              rs.forEach((b, i) => {
                const rk = `${o.uuid || `o${off}`}${i ? `:${i}` : ''}`;
                const cid = typeof b.tool_use_id === 'string' && b.tool_use_id ? b.tool_use_id : null;
                events.push({ ...base, key: `${ID}:${sid}:res:${rk}`, type: 'progress', ...(cid ? { callId: cid } : {}) });
                // Additive normalized outcome: one per result block, autonomous from tool_error.
                events.push({ ...base, key: `${ID}:${sid}:tres:${rk}`, type: 'tool_result', callId: cid, ok: b.is_error !== true });
                if (cid && fs_.callNames && fs_.callNames.get(cid) === 'Workflow') {
                  const rm = /subagents[\\/]workflows[\\/]([A-Za-z0-9_-]{1,80})/.exec((textOf(b.content) || (typeof b.content === 'string' ? b.content : '')).slice(0, 4000));
                  if (rm) events.push({ ...base, key: `${ID}:${sid}:plan:wf:${rk}`, type: 'progress', heartbeat: true, plan: { source: 'workflow', op: 'phase', runId: rm[1], callId: cid } });
                }
                if (b.is_error === true) {
                  const tn = (cid && fs_.callNames && fs_.callNames.get(cid)) || '';
                  events.push({ ...base, key: `${ID}:${sid}:err:${rk}`, type: 'tool_error', ...(cid ? { callId: cid } : {}), sig: errorSig(tn, textOf(b.content) || (typeof b.content === 'string' ? b.content : '')) });
                }
              });
            }
            continue;
          }
          noteInput(fs_, ts, 1);
          events.push({ ...base, key: `${ID}:${sid}:user:${o.uuid || `o${off}`}`, type: 'message', role: 'user', text });
          if (isSub && !fs_.titled) {
            fs_.titled = true;
            events.push({ ...base, key: `${ID}:${sid}:title`, type: 'title', title: clip(text, 80) });
          }
        }
      }
    } catch {
      fs_.unknown++;
    }
    return events;
  },
};

export default adapter;
