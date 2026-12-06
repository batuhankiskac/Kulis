/**
 * test/fixtures/make.js - synthetic fake-home builder for tests (other lanes may import read-only).
 *
 * Invariants: everything here is invented. cwds use '/home/demo/...' style paths, ids are fixed
 * strings, the "key" file contains an obviously fake marker. The tree lives under os.tmpdir() and is
 * removed by cleanup(). Never copy real transcripts into this file.
 *
 * makeFakeHome({claude?, omp?, codex?, vibe?, agy?, garbage?}) -> {home, cleanup(), ids, paths}
 *   each adapter option: true (default fixture) or an object {sessionId?, subagents?}.
 *   An adapter option may also carry {files:{'<path relative to the agent dir>': array|object|string}}:
 *   arrays under *.jsonl become JSONL, objects JSON, strings raw. Agent dirs: ~/.claude, ~/.omp,
 *   ~/.codex, ~/.vibe, ~/.gemini. With files given, the default fixture is not added.
 *   garbage: true adds random-bytes / invalid-JSON / wrong-shape files into every adapter root.
 *   Passing no adapter option leaves that agent dir absent (used for the "absent" tests).
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const IDS = {
  claude: '11111111-1111-4111-8111-111111111111',
  claudeSub: 'agent-a1b2c3',
  omp: '0aaa0000-0000-7000-8000-00000000cafe',
  codex: '22222222-2222-4222-8222-222222222222',
  vibe: 'session_demo_0001',
  agy: '33333333-3333-4333-8333-333333333333',
};
export const CWD = '/home/demo/acme-api';
export const T0 = Date.parse('2026-01-15T10:00:00Z');

/** Claude assistant record builder. id:null drops message.id (requestId fallback). */
export function claudeAssistant({ sid, id = 'msg_1', requestId, ts = T0, usage = { input_tokens: 1, output_tokens: 1 }, stop = null,
  cwd = '/home/demo/proj', model = 'claude-sonnet-4-5', agentId, sidechain = false } = {}) {
  const message = { model, role: 'assistant', stop_reason: stop, content: [{ type: 'text', text: 'ok' }], usage };
  if (id != null) message.id = id;
  const rec = { type: 'assistant', uuid: `u_${id ?? requestId}_${ts}`, sessionId: sid, cwd, timestamp: new Date(ts).toISOString(), message };
  if (requestId != null) rec.requestId = requestId;
  if (agentId) rec.agentId = agentId;
  if (sidechain) rec.isSidechain = true;
  return rec;
}
export function claudeUser({ sid, ts = T0, cwd = '/home/demo/proj', text = 'Do the thing' } = {}) {
  return { type: 'user', uuid: `uu_${ts}`, sessionId: sid, cwd, timestamp: new Date(ts).toISOString(), message: { role: 'user', content: text } };
}
/** omp JSONL records: session, model_change, user+assistant message, model_usage, title_change. */
export function ompRecords({ sid = IDS.omp, t0 = T0, cwd = '/home/demo/ompproj' } = {}) {
  const at = (d) => new Date(t0 + d).toISOString();
  return [
    { type: 'session', version: 3, id: sid, timestamp: at(0), cwd },
    { type: 'model_change', id: 'm1', parentId: null, timestamp: at(10), model: 'z-ai/glm-4.7', provider: 'nvidia-nim' },
    { type: 'message', id: 'p1', parentId: 'm1', timestamp: at(20), message: { role: 'user', content: [{ type: 'text', text: 'Fix the widget' }] } },
    { type: 'message', id: 'p2', parentId: 'p1', timestamp: at(2000),
      message: { role: 'assistant', provider: 'nvidia-nim', model: 'z-ai/glm-4.7', stopReason: 'stop', content: [{ type: 'text', text: 'Done' }] } },
    { type: 'model_usage', id: 'mu1', parentId: 'p2', timestamp: at(3000), purpose: 'chat', provider: 'nvidia-nim', model: 'z-ai/glm-4.7',
      usage: { input: 100, output: 40, cacheRead: 7, cacheWrite: 3, totalTokens: 150, cost: { total: 0.0123 } }, duration: 900, stopReason: 'stop' },
    { type: 'title_change', id: 't1', parentId: 'mu1', timestamp: at(3100), title: 'Fix the widget', source: 'auto' },
  ];
}
/** Garbage inputs for degradation tests. */
export function garbagePayloads() {
  return { bytes: crypto.randomBytes(512), invalidJson: '{not json', wrongShapes: [[1, 2, 3], 'str', 42, null, { type: 'wat', payload: 5 }] };
}

const iso = (ms) => new Date(ms).toISOString();
export const jsonl = (objs) => objs.map((o) => JSON.stringify(o)).join('\n') + '\n';

async function put(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

/** Claude: main transcript with a streaming duplicate pair + tool_use, one subagent, registry. */
export function claudeLines(sid = IDS.claude, t0 = Date.now() - 60000) {
  return [
    { type: 'user', uuid: 'u1', sessionId: sid, cwd: CWD, timestamp: iso(t0), message: { role: 'user', content: 'Add a health endpoint' } },
    { type: 'assistant', uuid: 'a1', requestId: 'req_1', sessionId: sid, cwd: CWD, timestamp: iso(t0 + 1000),
      message: { id: 'msg_1', model: 'claude-sonnet-4-5', role: 'assistant', stop_reason: null,
        content: [{ type: 'text', text: 'Looking at the router.' }],
        usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 200 } } },
    { type: 'assistant', uuid: 'a2', requestId: 'req_1', sessionId: sid, cwd: CWD, timestamp: iso(t0 + 1500),
      message: { id: 'msg_1', model: 'claude-sonnet-4-5', role: 'assistant', stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/home/demo/acme-api/src/router.ts' } }],
        usage: { input_tokens: 10, output_tokens: 42, cache_creation_input_tokens: 100, cache_read_input_tokens: 200 } } },
    { type: 'summary', summary: 'Health endpoint work', leafUuid: 'a2' },
  ];
}
export function claudeSubLines(parentSid = IDS.claude, t0 = Date.now() - 50000) {
  return [
    { type: 'user', uuid: 'su1', isSidechain: true, sessionId: parentSid, cwd: CWD, timestamp: iso(t0), message: { role: 'user', content: 'Explore the test layout' } },
    { type: 'assistant', uuid: 'sa1', requestId: 'req_s1', isSidechain: true, sessionId: parentSid, cwd: CWD, timestamp: iso(t0 + 800),
      message: { id: 'msg_s1', model: 'claude-haiku-4-5', role: 'assistant', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Tests live in test/.' }], usage: { input_tokens: 7, output_tokens: 9, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
  ];
}

export function ompLines(id = IDS.omp, t0 = Date.now() - 60000) {
  return [
    { type: 'title', v: 1, title: 'Demo omp session', source: 'auto', updatedAt: iso(t0) },
    { type: 'session', version: 3, id, timestamp: iso(t0), cwd: '/home/demo/moon-cafe' },
    { type: 'model_change', id: 'm1', parentId: null, timestamp: iso(t0 + 10), model: 'nvidia/meta/llama-3.3-70b-instruct' },
    { type: 'message', id: 'p1', parentId: 'm1', timestamp: iso(t0 + 20), message: { role: 'user', content: [{ type: 'text', text: 'Build the menu page' }] } },
    { type: 'message', id: 'p2', parentId: 'p1', timestamp: iso(t0 + 2000),
      message: { role: 'assistant', provider: 'nvidia', model: 'meta/llama-3.3-70b-instruct', stopReason: 'toolUse',
        content: [{ type: 'text', text: 'Reading files' }, { type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: '/home/demo/moon-cafe/menu.html' } }],
        usage: { input: 1000, output: 200, cacheRead: 50, cacheWrite: 0, totalTokens: 1250, cost: { total: 0.0123 } } } },
    { type: 'model_usage', id: 'mu1', parentId: 'p2', timestamp: iso(t0 + 3000), purpose: 'title', provider: 'mistral', model: 'tiny-model',
      usage: { input: 30, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 38, reasoningTokens: 0, cost: { total: 0.0004 } }, duration: 900, stopReason: 'stop' },
    { type: 'title_change', id: 't1', parentId: 'mu1', timestamp: iso(t0 + 3100), title: 'Menu page build', source: 'auto' },
  ];
}

export function codexLines(id = IDS.codex, t0 = Date.now() - 60000) {
  return [
    { timestamp: iso(t0), ordinal: 0, type: 'session_meta', payload: { id, cwd: '/home/demo/acme-api', timestamp: iso(t0), model_provider: 'openai', source: 'cli' } },
    { timestamp: iso(t0 + 10), ordinal: 1, type: 'turn_context', payload: { turn_id: 't1', cwd: '/home/demo/acme-api', model: 'gpt-5-codex' } },
    { timestamp: iso(t0 + 20), ordinal: 2, type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{"command":["ls","-la"]}' } },
    { timestamp: iso(t0 + 30), ordinal: 3, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 30, total_tokens: 150 }, last_token_usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 30, total_tokens: 150 } } } },
  ];
}

export function vibeLines(t0 = Date.now() - 60000) {
  return [
    { role: 'user', content: 'Refactor the parser', timestamp: iso(t0), cwd: '/home/demo/moon-cafe', message_id: 'v1' },
    { role: 'assistant', content: 'On it.', timestamp: iso(t0 + 500), message_id: 'v2', model: 'devstral-small', usage: { prompt_tokens: 80, completion_tokens: 12 },
      tool_calls: [{ id: 'vc1', function: { name: 'read_file', arguments: '{"path":"parser.js"}' } }] },
  ];
}

/** Build the synthetic home. @returns {Promise<{home:string, cleanup:()=>Promise<void>, ids:object, paths:object}>} */
export async function makeFakeHome(opts = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kulis-fake-'));
  const home = path.join(root, 'home');
  await fs.mkdir(home, { recursive: true });
  const paths = {};
  const dirs = { claude: '.claude', omp: '.omp', codex: '.codex', vibe: '.vibe', agy: '.gemini' };
  const custom = new Set();
  for (const [k, d] of Object.entries(dirs)) {
    const files = opts[k] && typeof opts[k] === 'object' ? opts[k].files : null;
    if (!files) continue;
    custom.add(k);
    for (const [rel, v] of Object.entries(files)) {
      const body = typeof v === 'string' || Buffer.isBuffer(v) ? v : Array.isArray(v) && rel.endsWith('.jsonl') ? jsonl(v) : JSON.stringify(v);
      await put(path.join(home, d, rel), body);
    }
  }
  const o0 = (v) => (v === true ? {} : v && typeof v === 'object' ? v : null);
  const ok = (k) => (custom.has(k) ? null : o0(opts[k]));

  const c = ok('claude');
  if (c) {
    const sid = c.sessionId || IDS.claude;
    const proj = path.join(home, '.claude', 'projects', '-home-demo-acme-api');
    paths.claude = path.join(proj, `${sid}.jsonl`);
    await put(paths.claude, jsonl(claudeLines(sid)));
    const n = c.subagents ?? 1;
    paths.claudeSubs = [];
    for (let i = 0; i < n; i++) {
      const id = i === 0 ? IDS.claudeSub : `agent-sub${i}`;
      const p = path.join(proj, sid, 'subagents', 'workflows', 'wf_demo', `${id}.jsonl`);
      await put(p, jsonl(claudeSubLines(sid)));
      paths.claudeSubs.push(p);
    }
    const reg = path.join(home, '.claude', 'sessions');
    await put(path.join(reg, '4242.json'), JSON.stringify({ pid: 4242, sessionId: sid, cwd: CWD, startedAt: Date.now() - 60000, status: 'busy', updatedAt: Date.now(), name: 'demo', kind: 'interactive', entrypoint: 'cli' }));
    await put(path.join(reg, '4242.key'), 'FAKE-KEY-DO-NOT-READ'); // must never be read
    paths.claudeRegistry = path.join(reg, '4242.json');
  }
  const m = ok('omp');
  if (m) {
    const id = m.sessionId || IDS.omp;
    const dir = path.join(home, '.omp', 'agent', 'sessions', '-home-demo-moon-cafe');
    paths.omp = path.join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
    await put(paths.omp, jsonl(ompLines(id)));
    paths.ompDb = path.join(home, '.omp', 'agent', 'agent.db');
  }
  if (ok('codex')) {
    paths.codex = path.join(home, '.codex', 'sessions', '2026', '01', '01', `rollout-2026-01-01T00-00-00-${IDS.codex}.jsonl`);
    await put(paths.codex, jsonl(codexLines()));
    await put(path.join(home, '.codex', 'auth.json'), '{"FAKE":"never-read"}');
  }
  if (ok('vibe')) {
    paths.vibe = path.join(home, '.vibe', 'logs', 'session', IDS.vibe, 'messages.jsonl');
    await put(paths.vibe, jsonl(vibeLines()));
    await put(path.join(home, '.vibe', 'whoami_cache.json'), '{"FAKE":"never-read"}');
  }
  if (ok('agy')) {
    const b = path.join(home, '.gemini', 'antigravity');
    paths.agy = path.join(b, 'conversations', `${IDS.agy}.db`);
    await put(paths.agy, 'SQLite format 3\0 synthetic');
    await put(path.join(b, 'brain', IDS.agy, 'note.md'), 'synthetic');
  }
  if (opts.garbage) {
    const junk = crypto.randomBytes(512);
    const targets = {
      claude: path.join(home, '.claude', 'projects', '-home-demo-junk'),
      omp: path.join(home, '.omp', 'agent', 'sessions', '-home-demo-junk'),
      codex: path.join(home, '.codex', 'sessions', '2026', '01', '02'),
      vibe: path.join(home, '.vibe', 'logs', 'session', 'junk-session'),
      agy: path.join(home, '.gemini', 'antigravity', 'conversations'),
    };
    paths.garbage = [];
    for (const [k, dir] of Object.entries(targets)) {
      const f1 = path.join(dir, k === 'agy' ? '44444444-4444-4444-8444-444444444444.db' : 'garbage-bytes.jsonl');
      await put(f1, junk);
      paths.garbage.push(f1);
      if (k !== 'agy') {
        const f2 = path.join(dir, 'garbage-shapes.jsonl');
        await put(f2, '{not json\n[1,2,3]\n"str"\n42\nnull\n{"type":"wat","payload":5}\n{"type":"assistant","message":7}\n');
        paths.garbage.push(f2);
      }
    }
  }
  return { home, ids: IDS, paths, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

// ---- tool-field fixtures (adapter-toolfields tests); all values invented ----
const isoAt = (ms) => new Date(ms).toISOString();
/** Claude assistant record carrying one tool_use block. gitBranch optional. */
export function claudeToolUse({ sid, toolId = 'toolu_x1', name = 'Edit', input = { file_path: '/home/demo/proj/src/a.js' }, ts = T0, cwd = '/home/demo/proj', gitBranch, id = 'msg_tu' } = {}) {
  const rec = { type: 'assistant', uuid: `tu_${toolId}`, sessionId: sid, cwd, timestamp: isoAt(ts),
    message: { id, model: 'claude-sonnet-4-5', role: 'assistant', stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: toolId, name, input }], usage: { input_tokens: 1, output_tokens: 1 } } };
  if (gitBranch) rec.gitBranch = gitBranch;
  return rec;
}
/** Claude user record carrying one tool_result block (isError sets is_error:true). */
export function claudeToolResult({ sid, toolId = 'toolu_x1', ts = T0 + 100, isError = false, text = 'ok', cwd = '/home/demo/proj' } = {}) {
  const block = { type: 'tool_result', tool_use_id: toolId, content: text };
  if (isError) block.is_error = true;
  return { type: 'user', uuid: `tr_${toolId}_${ts}`, sessionId: sid, cwd, timestamp: isoAt(ts), message: { role: 'user', content: [block] } };
}
/** Codex rollout line (timestamp + type + payload). */
export function codexLine(type, payload, ts = T0, ordinal = 0) { return { timestamp: isoAt(ts), ordinal, type, payload }; }
/** apply_patch text touching a/b/c relative paths. */
export const PATCH_TEXT = '*** Begin Patch\n*** Update File: src/a.js\n@@\n-x\n+y\n*** Add File: lib/b.js\n+hello\n*** End Patch\n';

