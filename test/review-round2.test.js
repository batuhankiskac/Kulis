// Regression tests for the second review round: spawn detection, per-call pending tracking, Claude never
// producing "permission", summary without tool-quiet, history never overwritten, bounded timelines and
// mid-turn evidence. Synthetic events and fake homes under os.tmpdir() only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createStore } from '../src/core/store.js';
import { createHistory, historyPath } from '../src/core/history.js';
import { kulisStateDir, spawnedHarnesses } from '../src/adapters/safe.js';
import { startApp } from '../src/app.js';

const T0 = 1_700_000_000_000;
const S = 1000;
const MIN = 60 * S;
const cfg = { idleMs: 90 * S, finishMs: 300 * S, graceMs: 20 * S, permissionMs: 45 * S, stallMs: 600 * S, spawnWindowMs: 120 * S };
const mk = () => createStore({ now: () => T0, cfg });
let n = 0;
const ev = (sessionId, ts, type, o = {}) => ({ key: `r${n++}`, harness: 'claude', sessionId, ts, type, ...o });
const session = (id, ts, o = {}) => ev(id, ts, 'session', { cwd: '/fake/p', ...o });
const tool = (id, ts, name, o = {}) => ev(id, ts, 'tool', { tool: { name, summary: '' }, ...o });
const spawn = (id, ts, harness) => ev(id, ts, 'spawn', { spawn: { harness } });
const progress = (id, ts, o = {}) => ev(id, ts, 'progress', o);
const msg = (id, ts, o = {}) => ev(id, ts, 'message', { text: 'hello', ...o });
const usage = (id, ts, o = {}) => ev(id, ts, 'usage', { tokens: { in: 1, out: 1, cacheRead: 0, cacheWrite: 0 }, ...o });
const alive = (...ids) => new Map(ids.map((id) => [id, { pidAlive: true, registryStatus: 'busy' }]));

// ---------------------------------------------------------------- 1. spawn detection

test('spawn detection: lookups, quoted prose and heredoc bodies are not launches', () => {
  const no = [
    'command -v codex && echo ok',
    'command -v omp',
    'which claude; type -p gemini',
    'git commit -m "fix\n\nclaude -p was noisy\nclaude fixed the parser"',
    "git commit -m 'omp -p x'",
    'cat <<EOF\nomp is great\nclaude -p "x"\nEOF',
    "cat > notes.md <<'EOT'\ncodex exec foo\nEOT\nls",
    'echo omp -p hello',
    'omp --cwd "$PWD"', // interactive start without a prompt
    'claude mcp list',
  ];
  for (const c of no) assert.deepEqual(spawnedHarnesses(c), [], JSON.stringify(c));
});

test('spawn detection: real launches still match (continuations, wrappers, loops, prompt argument)', () => {
  const yes = [
    ['cd /x && omp -p --cwd "$PWD" --max-time 20m \\\n  --no-skills "do the thing"', ['omp']],
    ['cd /x && timeout 200 omp -p -c --cwd x "review it"', ['omp']],
    ['for d in a b; do omp -p "x $d"; done', ['omp']],
    ['claude "fix the bug"', ['claude']],
    ['codex exec "fix it" && echo done', ['codex']],
    ['claude -p <<EOF\nthe prompt\nEOF', ['claude']],
    ['echo "$(omp -p hi)"', ['omp']],
  ];
  for (const [c, want] of yes) assert.deepEqual(spawnedHarnesses(c), want, JSON.stringify(c));
});

test('spawn adoption: a differing cwd still adopts; with several candidates the one in the spawner cwd wins', () => {
  const s = mk();
  s.apply([session('P', T0, { cwd: '/fake/p' }), spawn('P', T0 + 5 * S, 'omp')]);
  s.apply([session('C', T0 + 8 * S, { harness: 'omp', cwd: '/elsewhere' })]);
  assert.equal(s.get('C').parentId, 'P', 'agents cd before launching: cwd is no requirement');

  const t = mk();
  t.apply([session('P', T0, { cwd: '/fake/p' }), session('X', T0 + 6 * S, { harness: 'omp', cwd: '/other' }), session('Y', T0 + 8 * S, { harness: 'omp', cwd: '/fake/p' })]);
  t.apply([spawn('P', T0 + 5 * S, 'omp')]);
  assert.equal(t.get('Y').parentId, 'P', 'cwd match beats being earlier');
  assert.equal(t.get('X').parentId, null);
});

// ---------------------------------------------------------------- 2. parallel pending calls

test('pending: parallel calls resolve one by one (by call id) and "not started" is tracked per call', () => {
  const s = mk();
  const o = { harness: 'omp' };
  s.apply([session('P', T0, o), tool('P', T0 + S, 'read', { ...o, callId: 'a' }), tool('P', T0 + S, 'bash', { ...o, callId: 'b' })]);
  s.apply([progress('P', T0 + 2 * S, { ...o, toolStarted: true, callId: 'a' })]);
  // A started, B did not: B is the one waiting for approval.
  assert.deepEqual(s.detail('P').pendingTool, { name: 'bash', since: T0 + S, started: false });
  s.tick(T0 + 3 * S, alive('P'));
  s.tick(T0 + S + cfg.permissionMs + S, alive('P'));
  assert.deepEqual(s.get('P').attention, { kind: 'permission', since: T0 + S, tool: 'bash' });
  // A's result must not clear B
  s.apply([progress('P', T0 + 50 * S, { ...o, callId: 'a' })]);
  assert.equal(s.detail('P').pendingTool.name, 'bash');
  s.tick(T0 + 51 * S, alive('P'));
  s.tick(T0 + 50 * S + cfg.permissionMs + S, alive('P'));
  assert.equal(s.get('P').attention.kind, 'permission');
  // B's result clears it; a replay of B's tool event does not bring it back
  s.apply([progress('P', T0 + 52 * S, { ...o, callId: 'b' })]);
  s.apply([tool('P', T0 + S, 'bash', { ...o, callId: 'b' })]);
  assert.equal(s.detail('P').pendingTool, null);
});

test('pending: events without call ids keep the single-slot behaviour; usage does not end id-tracked calls', () => {
  const s = mk();
  s.apply([session('A', T0), tool('A', T0 + S, 'Bash')]);
  s.apply([progress('A', T0 + 2 * S)]);
  assert.equal(s.detail('A').pendingTool, null);
  s.apply([tool('A', T0 + 3 * S, 'x', { callId: '1' }), tool('A', T0 + 3 * S, 'y', { callId: '2' })]);
  s.apply([usage('A', T0 + 4 * S)]);
  assert.equal(s.detail('A').pendingTool.name, 'x', 'a usage record between parallel tool_use blocks ends nothing');
  s.apply([msg('A', T0 + 5 * S, { role: 'assistant' })]);
  assert.equal(s.detail('A').pendingTool, null, 'later turn output ends whatever is left');
});

// ---------------------------------------------------------------- 3. permission only where starts are recorded

test('attention: Claude never produces permission (tool-quiet only), long tools are exempt for omp too', () => {
  const s = mk();
  // Claude: a bash progress line (toolStarted) sets no start markers; a silent MCP call is only tool-quiet.
  s.apply([session('C', T0), tool('C', T0 + S, 'Bash', { callId: 'b1' }), progress('C', T0 + 2 * S, { toolStarted: true, callId: 'b1' }), progress('C', T0 + 3 * S, { callId: 'b1' })]);
  s.apply([tool('C', T0 + 4 * S, 'mcp__x__search', { callId: 'm1' })]);
  s.tick(T0 + 5 * S, alive('C'));
  s.tick(T0 + 4 * S + cfg.permissionMs + S, alive('C'));
  assert.equal(s.get('C').attention.kind, 'tool-quiet');
  // omp: starts are recorded, but a long tool (Task) that has not started is not "waiting for approval".
  const o = { harness: 'omp' };
  s.apply([session('O', T0, o), tool('O', T0 + S, 'bash', { ...o, callId: 'a' }), progress('O', T0 + 2 * S, { ...o, toolStarted: true, callId: 'a' }), progress('O', T0 + 3 * S, { ...o, callId: 'a' })]);
  s.apply([tool('O', T0 + 4 * S, 'Task', { ...o, callId: 't' })]);
  s.tick(T0 + 5 * S, alive('O'));
  s.tick(T0 + 4 * S + cfg.permissionMs + S, alive('O'));
  assert.equal(s.get('O').attention, null);
});

// ---------------------------------------------------------------- 7. mid-turn needs evidence

test('finish: a long silent tool call is neither finished nor "stopped mid-turn" without evidence of death', () => {
  const run = (hints) => {
    const s = mk();
    s.apply([session('X', T0, { harness: 'codex' }), usage('X', T0 + S, { harness: 'codex', stopReason: 'tool_use' }), tool('X', T0 + 2 * S, 'shell', { harness: 'codex', callId: 'c' })]);
    const out = [];
    for (let t = 3; t <= 50 * 60; t += 30) out.push(...s.tick(T0 + t * S, hints).filter((x) => x.to === 'finished').map((x) => ({ ...x, at: t })));
    return { s, out };
  };
  // no pid hints at all: 6 minutes of silence (past finishMs) is a running test, not a dead agent
  const quiet = run(undefined);
  assert.ok(quiet.out.every((x) => x.at * S >= 30 * MIN), 'held until pendingHoldMs');
  assert.ok(quiet.out.every((x) => !x.midTurn), 'never claims mid-turn without evidence');
  // the pid is known to be gone: now it is evidence
  const dead = mk();
  dead.apply([session('X', T0, { harness: 'codex' }), usage('X', T0 + S, { harness: 'codex', stopReason: 'tool_use' }), tool('X', T0 + 2 * S, 'shell', { harness: 'codex', callId: 'c' })]);
  const tr = dead.tick(T0 + 10 * MIN, new Map([['X', { pidAlive: false }]])).concat(dead.tick(T0 + 11 * MIN, new Map([['X', { pidAlive: false }]])), dead.tick(T0 + 12 * MIN, new Map([['X', { pidAlive: false }]])));
  const fin = tr.find((x) => x.to === 'finished');
  assert.ok(fin && fin.midTurn === true);
});

// ---------------------------------------------------------------- 6. bounded timelines

test('timeline: old quiet sessions lose their ring, replays do not refill it, active ones keep it', () => {
  const s = createStore({ now: () => T0 + 31 * 3_600_000, cfg }); // the store clock must be past the events (a ts far ahead of it is clamped)
  const batch = [session('OLD', T0), msg('OLD', T0 + S), msg('OLD', T0 + 2 * S, { role: 'user' })];
  s.apply(batch);
  assert.equal(s.detail('OLD').timeline.length, 2);
  s.apply([session('LIVE', T0 + 30 * 3_600_000), msg('LIVE', T0 + 30 * 3_600_000 + S)]);
  s.tick(T0 + 30 * 3_600_000 + 2 * S, alive('LIVE'));
  assert.equal(s.detail('OLD').timeline.length, 0, 'quiet for over a day: dropped');
  assert.equal(s.detail('LIVE').timeline.length, 1);
  s.apply(batch); // a rescan replays the old events
  assert.equal(s.detail('OLD').timeline.length, 0);
  s.apply([msg('OLD', T0 + 30 * 3_600_000 + 5 * S)]);
  assert.equal(s.detail('OLD').timeline.length, 1, 'new activity is recorded again');
});

test('timeline: the total over all sessions is capped, least recently active first', () => {
  const s = mk();
  for (let i = 0; i < 160; i++) {
    const evs = [session(`S${i}`, T0 + i)];
    for (let k = 0; k < 600; k++) evs.push(msg(`S${i}`, T0 + i * 1000 + k, { text: `m${k}` }));
    s.apply(evs);
  }
  let total = 0;
  for (let i = 0; i < 160; i++) total += s.detail(`S${i}`).timeline.length;
  assert.ok(total <= 60_000, `total ${total}`);
  assert.equal(s.detail('S0').timeline.length, 0, 'oldest evicted');
  assert.equal(s.detail('S159').timeline.length, 600, 'newest kept in full');
});

// ---------------------------------------------------------------- 5. history never overwritten

test('history: an unusable file is moved aside, never overwritten, and reported', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r2-hist-'));
  try {
    fs.mkdirSync(kulisStateDir(home), { recursive: true });
    for (const [bad, reason] of [['{not json', 'parse error'], [JSON.stringify({ v: 2, stats: {} }), 'unknown version']]) {
      fs.writeFileSync(historyPath(home), bad);
      const h = createHistory({ home, now: () => 4242 });
      assert.deepEqual(h.load(), { stats: null, limits: null, net: null, alerts: null, budget: null, prices: null, limitSamples: null, sessions: null, savedAt: null });
      assert.equal(h.status().state, 'unusable');
      assert.equal(h.status().reason, reason);
      assert.equal(h.save({ stats: { days: {} }, limits: {} }), true);
      assert.equal(fs.readFileSync(path.join(kulisStateDir(home), 'history.json.bad-4242'), 'utf8'), bad, 'the unreadable file is kept');
      assert.equal(JSON.parse(fs.readFileSync(historyPath(home), 'utf8')).v, 1, 'a fresh valid file takes its place');
      assert.match(h.status().movedTo, /^history\.json\.bad-/);
      fs.rmSync(path.join(kulisStateDir(home), 'history.json.bad-4242'));
    }
    // too large: over the READ cap (256 MiB; a file between the 32 MiB write cap and it is loaded and trimmed, R85-03)
    fs.writeFileSync(historyPath(home), '{"v":1}');
    const h = createHistory({ home });
    fs.truncateSync(historyPath(home), 257 * 1024 * 1024); // sparse: no real disk use
    assert.equal(h.load().stats, null);
    assert.equal(h.status().reason, 'file too large');
    // a missing file is simply fresh
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r2-hist2-'));
    try {
      const f = createHistory({ home: fresh });
      f.load();
      assert.deepEqual(f.status(), { state: 'ok' });
    } finally { fs.rmSync(fresh, { recursive: true, force: true }); }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const getJson = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    let b = '';
    res.on('data', (d) => (b += d));
    res.on('end', () => resolve(JSON.parse(b)));
  }).on('error', reject);
});

test('app: an unusable history file shows in /api/health and survives the run (moved aside)', { timeout: 60_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-r2-app-'));
  try {
    fs.mkdirSync(kulisStateDir(home), { recursive: true });
    fs.writeFileSync(historyPath(home), 'garbage');
    const app = await startApp({ home, port: 0, notify: false });
    const h = await getJson(app.port, '/api/health');
    assert.equal(h.history.state, 'unusable');
    assert.equal(h.history.reason, 'parse error');
    await app.close(); // saves the history on close
    const files = fs.readdirSync(kulisStateDir(home));
    const bad = files.find((f) => f.startsWith('history.json.bad-'));
    assert.ok(bad, `moved aside: ${files}`);
    assert.equal(fs.readFileSync(path.join(kulisStateDir(home), bad), 'utf8'), 'garbage');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- adapters put call ids on tool / result events

import claude from '../src/adapters/claude.js';
import omp from '../src/adapters/omp.js';
import codex from '../src/adapters/codex.js';

const recs = (objs) => objs.map((obj, i) => ({ obj, offset: i * 100 }));
const ts = (s) => new Date(Date.UTC(2026, 0, 15, 10, 0, s)).toISOString();

test('adapters: call ids on tool starts and results (claude parallel results, omp, codex)', () => {
  const cref = { adapterId: 'claude', path: '/x/s.jsonl', kind: 'jsonl', sessionHint: 'S1' };
  const c = claude.parse(cref, recs([
    { type: 'assistant', timestamp: ts(1), uuid: 'u1', message: { id: 'm1', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }, { type: 'tool_use', id: 't2', name: 'Read', input: {} }] } },
    { type: 'progress', timestamp: ts(2), uuid: 'u2', parentToolUseID: 't1', data: { type: 'bash_progress' } },
    { type: 'progress', timestamp: ts(2), uuid: 'u3', parentToolUseID: 't2', data: { type: 'hook_progress' } },
    { type: 'user', timestamp: ts(3), uuid: 'u4', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a' }, { type: 'tool_result', tool_use_id: 't2', content: 'b' }] } },
  ]), { fileState: {} });
  assert.deepEqual(c.filter((e) => e.type === 'tool').map((e) => e.callId), ['t1', 't2']);
  assert.deepEqual(c.filter((e) => e.type === 'progress').map((e) => [e.callId, !!e.toolStarted, !!e.heartbeat]), [['t1', true, false], ['t2', false, true], ['t1', false, false], ['t2', false, false]]);
  assert.equal(new Set(c.map((e) => e.key)).size, c.length);

  const oref = { adapterId: 'omp', path: '/x/omp.jsonl', kind: 'jsonl', sessionHint: 'O1' };
  const o = omp.parse(oref, recs([
    { type: 'session', id: 'a0', timestamp: ts(0), cwd: '/work/p' },
    { type: 'message', id: 'a1', timestamp: ts(1), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }] } },
    { type: 'custom', id: 'a2', customType: 'tool_execution_start', timestamp: ts(2), data: { toolCallId: 'c1', toolName: 'bash' } },
    { type: 'message', id: 'a3', timestamp: ts(3), message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } },
  ]), { fileState: {} });
  assert.deepEqual(o.filter((e) => e.type === 'tool' || e.type === 'progress').map((e) => e.callId), ['c1', 'c1', 'c1']);

  const xref = { adapterId: 'codex', path: '/x/rollout.jsonl', kind: 'jsonl', sessionHint: 'X1' };
  const x = codex.parse(xref, recs([
    { timestamp: ts(1), type: 'session_meta', payload: { id: 'X1', cwd: '/work/p', timestamp: ts(1) } },
    { timestamp: ts(2), type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'k1', arguments: '{}' } },
    { timestamp: ts(3), type: 'response_item', payload: { type: 'function_call_output', call_id: 'k1', output: 'ok' } },
  ]), { fileState: {} });
  assert.deepEqual(x.filter((e) => e.type === 'tool' || e.type === 'progress').map((e) => [e.type, e.callId]), [['tool', 'k1'], ['progress', 'k1']]);
});
