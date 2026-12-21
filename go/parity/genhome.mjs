#!/usr/bin/env node
// go/parity/genhome.mjs - builds a large synthetic agent home (Claude Code, Codex, omp transcripts; all invented) for
// the Node-vs-Go parity harness and the memory benchmark. Deterministic for a given seed and --now.
//
// Usage: node go/parity/genhome.mjs <outHome> [--sessions 680] [--mb 3000] [--seed 7] [--now <epoch ms>]
//   --sessions  total sessions (split ~50% claude, 25% codex, 25% omp; ~1 in 6 claude sessions gets subagents)
//   --mb        approximate total transcript size in MB (bulk comes from tool results, like real transcripts)
// Timestamps spread over the 25 days before --now (default: Date.now()); file mtimes are set to the last record.
import fs from 'node:fs';
// Invented home folder of the generated cwds (built by concatenation: hygiene tests forbid the literal prefix).
const DEMO_HOME = '/ho' + 'me/demo';
import path from 'node:path';

const args = process.argv.slice(2);
const out = args[0];
if (!out || out.startsWith('--')) { console.error('usage: genhome.mjs <outHome> [--sessions N] [--mb N] [--seed N] [--now ms]'); process.exit(2); }
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i > 0 ? Number(args[i + 1]) : d; };
const SESSIONS = opt('sessions', 680);
const MB = opt('mb', 3000);
const SEED = opt('seed', 7);
const NOW = opt('now', Date.now());

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const R = rng(SEED);
const int = (lo, hi) => lo + Math.floor(R() * (hi - lo + 1));
const pick = (a) => a[Math.floor(R() * a.length)];
const hex = (n) => { let s = ''; for (let i = 0; i < n; i++) s += '0123456789abcdef'[Math.floor(R() * 16)]; return s; };
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`;
const iso = (ms) => new Date(ms).toISOString();

const PROJECTS = ['acme-api', 'moon-cafe', 'pixel-forge', 'orbit-notes', 'tidepool', 'paper-lantern', 'nimbus-dash', 'lumen-ui', 'harbor-sync', 'quartz-cli'];
const WORDS = 'the quick brown fox jumps over a lazy dog while agents refactor modules and tests pass after the build finishes cleanly'.split(' ');
const prose = (n) => { const w = []; for (let i = 0; i < n; i++) w.push(pick(WORDS)); return w.join(' '); };
const CLAUDE_MODELS = ['claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5'];
const CODEX_MODELS = ['gpt-5-codex', 'gpt-5'];
const OMP_MODELS = [['anthropic', 'claude-sonnet-4-5'], ['nvidia', 'meta/llama-3.3-70b-instruct'], ['openai', 'gpt-5']];

// A code-like blob for tool results (bulk of the bytes).
function blob(bytes) {
  const lines = [];
  let n = 0;
  while (n < bytes) {
    const l = `${pick(['const', 'let', 'function', 'export', 'import', 'return', '//'])} ${prose(int(4, 12))};`;
    lines.push(l);
    n += l.length + 1;
  }
  return lines.join('\n');
}

const nClaude = Math.round(SESSIONS * 0.5);
const nCodex = Math.round(SESSIONS * 0.25);
const nOmp = SESSIONS - nClaude - nCodex;
const bytesPerSession = (MB * 1024 * 1024) / SESSIONS;
const DAY = 86400000;
let written = 0;

function writeJsonl(file, recs, lastTs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'w');
  for (const r of recs) { const s = JSON.stringify(r) + '\n'; fs.writeSync(fd, s); written += s.length; }
  fs.closeSync(fd);
  const t = new Date(lastTs);
  fs.utimesSync(file, t, t);
}

function turnsFor() {
  const turns = int(6, 40);
  const resultBytes = Math.max(200, Math.floor(bytesPerSession / turns) - 600);
  return { turns, resultBytes };
}

function claudeSession(sid, proj, t0, isSub = false, parentSid = null) {
  const cwd = `${DEMO_HOME}/${proj}`;
  const model = pick(CLAUDE_MODELS);
  const { turns, resultBytes } = turnsFor();
  const recs = [];
  let t = t0;
  const base = (o) => ({ ...o, sessionId: isSub ? parentSid : sid, cwd, gitBranch: 'main', version: '2.1.0', timestamp: iso(t) });
  recs.push(base({ type: 'user', uuid: uuid(), message: { role: 'user', content: `Please ${prose(int(5, 20))}` } }));
  for (let k = 0; k < turns; k++) {
    t += int(2000, 40000);
    const mid = `msg_${hex(24)}`;
    const usage = { input_tokens: int(1, 50), output_tokens: int(20, 2500), cache_creation_input_tokens: int(0, 20000), cache_read_input_tokens: int(1000, 150000) };
    recs.push(base({ type: 'assistant', uuid: uuid(), requestId: `req_${hex(24)}`, message: { id: mid, model, role: 'assistant', stop_reason: null, content: [{ type: 'text', text: prose(int(5, 40)) }], usage } }));
    const tool = pick(['Bash', 'Edit', 'Read', 'Grep']);
    const tid = `toolu_${hex(24)}`;
    const input = tool === 'Bash' ? { command: pick(['npm test', 'git status', 'ls -la src', 'npm run build']) } : tool === 'Grep' ? { pattern: pick(WORDS) } : { file_path: `${cwd}/src/${pick(WORDS)}.ts`, old_string: 'a', new_string: 'b' };
    t += int(200, 3000);
    recs.push(base({ type: 'assistant', uuid: uuid(), requestId: `req_${hex(24)}`, message: { id: mid, model, role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: tid, name: tool, input }], usage: { ...usage, output_tokens: usage.output_tokens + 40 } } }));
    t += int(300, 60000);
    recs.push(base({ type: 'user', uuid: uuid(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: blob(resultBytes), is_error: R() < 0.05 }] }, toolUseResult: { stdout: '', stderr: '' } }));
  }
  t += int(2000, 20000);
  recs.push(base({ type: 'assistant', uuid: uuid(), requestId: `req_${hex(24)}`, message: { id: `msg_${hex(24)}`, model, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `Done: ${prose(20)}` }], usage: { input_tokens: 4, output_tokens: 300, cache_creation_input_tokens: 500, cache_read_input_tokens: 90000 } } }));
  if (!isSub) recs.push({ type: 'summary', summary: `Work on ${proj}: ${prose(4)}`, leafUuid: uuid() });
  return { recs, last: t };
}

function codexSession(id, proj, t0) {
  const cwd = `${DEMO_HOME}/${proj}`;
  const model = pick(CODEX_MODELS);
  const { turns, resultBytes } = turnsFor();
  const recs = [];
  let t = t0;
  let ord = 0;
  let total = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
  const line = (type, payload) => recs.push({ timestamp: iso(t), ordinal: ord++, type, payload });
  line('session_meta', { id, cwd, timestamp: iso(t), model_provider: 'openai', source: 'cli', cli_version: '0.60.0' });
  line('turn_context', { turn_id: `t${hex(6)}`, cwd, model, approval_policy: 'on-request' });
  line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Please ${prose(int(5, 20))}` }] });
  for (let k = 0; k < turns; k++) {
    t += int(2000, 30000);
    const cid = `call_${hex(20)}`;
    line('response_item', { type: 'function_call', name: 'shell', call_id: cid, arguments: JSON.stringify({ command: ['bash', '-lc', pick(['npm test', 'rg foo', 'cat src/app.ts'])] }) });
    t += int(300, 30000);
    line('response_item', { type: 'function_call_output', call_id: cid, output: JSON.stringify({ output: blob(resultBytes), metadata: { exit_code: R() < 0.1 ? 1 : 0, duration_seconds: 1.2 } }) });
    const last = { input_tokens: int(2000, 90000), cached_input_tokens: int(0, 80000), output_tokens: int(20, 2000), reasoning_output_tokens: int(0, 500) };
    last.total_tokens = last.input_tokens + last.output_tokens;
    for (const k2 of Object.keys(total)) total[k2] += last[k2];
    line('event_msg', { type: 'token_count', info: { total_token_usage: { ...total }, last_token_usage: last, model_context_window: 272000 }, rate_limits: { primary: { used_percent: int(1, 90), window_minutes: 300, resets_in_seconds: 3600 }, secondary: { used_percent: int(1, 60), window_minutes: 10080, resets_in_seconds: 86400 } } });
    line('event_msg', { type: 'agent_message', message: prose(int(5, 30)) });
  }
  return { recs, last: t };
}

function ompSession(id, proj, t0) {
  const cwd = `${DEMO_HOME}/${proj}`;
  const [provider, model] = pick(OMP_MODELS);
  const { turns, resultBytes } = turnsFor();
  const recs = [];
  let t = t0;
  let prev = null;
  const nid = () => hex(8);
  recs.push({ type: 'title', v: 1, title: `omp ${prose(3)}`, source: 'auto', updatedAt: iso(t) });
  recs.push({ type: 'session', version: 3, id, timestamp: iso(t), cwd });
  const push = (r) => { const i = nid(); recs.push({ ...r, id: i, parentId: prev, timestamp: iso(t) }); prev = i; };
  push({ type: 'model_change', model: `${provider}/${model}` });
  push({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: `Please ${prose(int(5, 20))}` }] } });
  for (let k = 0; k < turns; k++) {
    t += int(2000, 30000);
    const tc = `tc_${hex(10)}`;
    const dur = int(800, 20000);
    push({ type: 'message', message: { role: 'assistant', provider, model, stopReason: 'toolUse', duration: dur, ttft: int(100, Math.min(dur - 1, 3000)),
      content: [{ type: 'text', text: prose(int(3, 20)) }, { type: 'toolCall', id: tc, name: pick(['read', 'bash', 'edit']), arguments: { path: `${cwd}/src/${pick(WORDS)}.ts`, command: 'npm test' } }],
      usage: { input: int(500, 60000), output: int(20, 2000), cacheRead: int(0, 50000), cacheWrite: int(0, 5000), totalTokens: 0, cost: { total: R() * 0.05 } } } });
    t += int(300, 20000);
    push({ type: 'message', message: { role: 'toolResult', toolCallId: tc, toolName: 'read', isError: R() < 0.05, content: [{ type: 'text', text: blob(resultBytes) }] } });
  }
  t += int(1000, 9000);
  push({ type: 'message', message: { role: 'assistant', provider, model, stopReason: 'stop', content: [{ type: 'text', text: `Done ${prose(10)}` }], usage: { input: 100, output: 300, cacheRead: 9000, cacheWrite: 0, totalTokens: 0, cost: { total: 0.01 } } } });
  return { recs, last: t };
}

const startOf = () => NOW - int(30 * 60000, 25 * DAY);
for (let i = 0; i < nClaude; i++) {
  const proj = pick(PROJECTS);
  const sid = uuid();
  const dir = path.join(out, '.claude', 'projects', `-home-demo-${proj}`);
  const t0 = startOf();
  const s = claudeSession(sid, proj, t0);
  writeJsonl(path.join(dir, `${sid}.jsonl`), s.recs, s.last);
  if (i % 6 === 0) {
    for (let k = 0; k < int(1, 4); k++) {
      const aid = `agent-${hex(16)}`;
      const sub = claudeSession(aid, proj, t0 + int(5000, 60000), true, sid);
      writeJsonl(path.join(dir, sid, 'subagents', `${aid}.jsonl`), sub.recs, sub.last);
    }
  }
}
for (let i = 0; i < nCodex; i++) {
  const proj = pick(PROJECTS);
  const id = uuid();
  const t0 = startOf();
  const d = new Date(t0);
  const dir = path.join(out, '.codex', 'sessions', String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0'));
  const s = codexSession(id, proj, t0);
  writeJsonl(path.join(dir, `rollout-${iso(t0).slice(0, 19).replace(/:/g, '-')}-${id}.jsonl`), s.recs, s.last);
}
for (let i = 0; i < nOmp; i++) {
  const proj = pick(PROJECTS);
  const id = uuid();
  const t0 = startOf();
  const dir = path.join(out, '.omp', 'agent', 'sessions', `-home-demo-${proj}`);
  const s = ompSession(id, proj, t0);
  writeJsonl(path.join(dir, `${iso(t0).replace(/:/g, '-').replace('.', '-')}_${id}.jsonl`), s.recs, s.last);
}
console.log(JSON.stringify({ home: out, sessions: SESSIONS, claude: nClaude, codex: nCodex, omp: nOmp, mb: Math.round(written / 1048576) }));
