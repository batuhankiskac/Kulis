// Store: spawn adoption, exit markers, orchestrating parents, attention kinds and their once-only
// transitions, session detail. Synthetic events only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/core/store.js';

const T0 = 1_700_000_000_000;
const S = 1000;
const MINUTE = 60 * S;
const cfg = { idleMs: 90 * S, finishMs: 300 * S, graceMs: 20 * S, permissionMs: 45 * S, stallMs: 600 * S, spawnWindowMs: 120 * S };
const mk = () => createStore({ now: () => T0, cfg });
let n = 0;
const ev = (sessionId, ts, type, o = {}) => ({ key: `k${n++}`, harness: 'claude', sessionId, ts, type, ...o });
const session = (id, ts, o = {}) => ev(id, ts, 'session', { cwd: '/fake/p', ...o });
const tool = (id, ts, name = 'Bash', o = {}) => ev(id, ts, 'tool', { tool: { name, summary: '' }, ...o });
const spawn = (id, ts, harness, o = {}) => ev(id, ts, 'spawn', { spawn: { harness }, ...o });
const msg = (id, ts, o = {}) => ev(id, ts, 'message', { text: 'hello', ...o });
const usage = (id, ts, o = {}) => ev(id, ts, 'usage', { tokens: { in: 1, out: 1, cacheRead: 0, cacheWrite: 0 }, ...o });
const progress = (id, ts, o = {}) => ev(id, ts, 'progress', o);
const alive = (...ids) => new Map(ids.map((id) => [id, { pidAlive: true, registryStatus: 'busy' }]));

// ---------------------------------------------------------------- spawn adoption

test('spawn: a session started from another agent shell tool becomes its inferred child', () => {
  const s = mk();
  s.apply([session('P', T0), spawn('P', T0 + 10 * S, 'omp')]);
  s.apply([session('C', T0 + 12 * S, { harness: 'omp' })]);
  assert.equal(s.get('C').parentId, 'P');
  assert.equal(s.get('C').inferredParent, true);
  assert.deepEqual(s.get('P').children, ['C']);
});

test('spawn: works when the child is seen before the spawn event, and only inside the window', () => {
  const s = mk();
  s.apply([session('C', T0 + 30 * S, { harness: 'omp' }), session('LATE', T0 + 10 * MINUTE, { harness: 'omp' }), session('EARLY', T0 - 10 * S, { harness: 'omp' })]);
  s.apply([session('P', T0), spawn('P', T0 + 5 * S, 'omp')]);
  assert.equal(s.get('C').parentId, 'P');
  assert.equal(s.get('LATE').parentId, null, 'outside spawnWindowMs');
  assert.equal(s.get('EARLY').parentId, null, 'started before the spawn (beyond the 2 s slack)');
});

test('spawn: idempotent, and one spawn adopts exactly one session', () => {
  const s = mk();
  const batch = [session('P', T0), spawn('P', T0 + 1 * S, 'omp', { key: 'sp1' }), session('C1', T0 + 2 * S, { harness: 'omp' }), session('C2', T0 + 3 * S, { harness: 'omp' })];
  s.apply(batch);
  s.apply(batch); // replay of the same spawn key must not adopt C2
  assert.equal(s.get('C1').parentId, 'P');
  assert.equal(s.get('C2').parentId, null);
  assert.deepEqual(s.get('P').children, ['C1']);
});

test('spawn: two spawns pair with two children in time order', () => {
  const s = mk();
  s.apply([session('P', T0), spawn('P', T0 + 1 * S, 'omp'), spawn('P', T0 + 20 * S, 'omp')]);
  s.apply([session('B', T0 + 22 * S, { harness: 'omp' }), session('A', T0 + 3 * S, { harness: 'omp' })]);
  assert.equal(s.get('A').parentId, 'P');
  assert.equal(s.get('B').parentId, 'P');
});

test('spawn: never adopts the spawner itself, an ancestor (no cycles) or a session that already has a parent', () => {
  const s = mk();
  // Root R (omp) has a definite child K (claude). K runs `omp -p`: R is an omp session in the window, but it
  // is K's ancestor and must not become K's child.
  s.apply([session('R', T0, { harness: 'omp' }), session('K', T0 + 1 * S, { parentSessionId: 'R' }), spawn('K', T0 + 1 * S, 'omp')]);
  assert.equal(s.get('R').parentId, null);
  // A claude session spawning `claude -p` never adopts itself.
  s.apply([session('SELF', T0 + 5 * S), spawn('SELF', T0 + 5 * S, 'claude')]);
  assert.equal(s.get('SELF').parentId, null);
  // A session with a definite parent is not a candidate.
  s.apply([session('X', T0 + 6 * S, { harness: 'omp', parentSessionId: 'OTHER' })]);
  assert.equal(s.get('X').parentId, 'OTHER');
  assert.equal(s.get('X').inferredParent, false);
});

test('spawn: a later definite parent overrides the inferred one', () => {
  const s = mk();
  s.apply([session('P', T0), spawn('P', T0, 'omp'), session('C', T0 + S, { harness: 'omp' })]);
  assert.equal(s.get('C').parentId, 'P');
  s.apply([session('Q', T0), msg('C', T0 + 2 * S, { harness: 'omp', parentSessionId: 'Q' })]);
  assert.equal(s.get('C').parentId, 'Q');
  assert.equal(s.get('C').inferredParent, false);
  assert.deepEqual(s.get('P').children, []);
});

// ---------------------------------------------------------------- exit marker

test('exit: a harness exit marker finishes the session after the grace window, not after finishMs', () => {
  const s = mk();
  s.apply([session('A', T0), msg('A', T0 + S)]);
  s.tick(T0 + 2 * S);
  s.apply([ev('A', T0 + 3 * S, 'exit')]);
  assert.equal(s.detail('A').exited, true);
  assert.deepEqual(s.tick(T0 + 4 * S), []);
  assert.equal(s.get('A').status, 'idle', 'held during the grace window');
  const tr = s.tick(T0 + 4 * S + cfg.graceMs);
  assert.equal(s.get('A').status, 'finished');
  assert.equal(tr.length, 1);
  assert.equal(tr[0].to, 'finished');
  assert.equal(tr[0].midTurn, false, 'an exit is a clean end');
});

test('exit: later activity revives the session', () => {
  const s = mk();
  s.apply([session('A', T0), ev('A', T0 + S, 'exit')]);
  s.tick(T0 + 2 * S);
  s.tick(T0 + 30 * S);
  assert.equal(s.get('A').status, 'finished');
  s.apply([msg('A', T0 + 40 * S)]);
  assert.equal(s.detail('A').exited, false);
  s.tick(T0 + 41 * S);
  assert.equal(s.get('A').status, 'running');
});

test('finish: midTurn only when the harness reports stop reasons and the last one was not terminal', () => {
  const s = mk();
  s.apply([session('NS', T0), msg('NS', T0 + S)]); // no stop reasons at all (e.g. mtime-only harness)
  s.apply([session('MT', T0), usage('MT', T0 + S, { stopReason: 'tool_use' })]);
  s.apply([session('OK', T0), usage('OK', T0 + S, { stopReason: 'end_turn' })]);
  s.tick(T0 + 2 * S);
  s.tick(T0 + 400 * S);
  const tr = s.tick(T0 + 400 * S + cfg.graceMs);
  const by = Object.fromEntries(tr.filter((t) => t.to === 'finished').map((t) => [t.id, t.midTurn]));
  assert.deepEqual(by, { NS: false, MT: true, OK: false });
});

// ---------------------------------------------------------------- orchestrating parent

test('a quiet parent is shown running while a child runs, and finishes after the child', () => {
  const s = mk();
  s.apply([session('P', T0), msg('P', T0 + S), session('C', T0 + 2 * S, { parentSessionId: 'P' })]);
  // keep the child busy for a long time, the parent stays silent
  for (let t = 10; t <= 600; t += 10) {
    s.apply([msg('C', T0 + t * S)]);
    s.tick(T0 + t * S + 1);
  }
  assert.equal(s.get('C').status, 'running');
  assert.equal(s.get('P').status, 'running', 'orchestrating, not idle/finished');
  assert.equal(s.get('P').attention, null);
  // child goes quiet: both end eventually
  const end = T0 + 600 * S;
  s.tick(end + 400 * S);
  s.tick(end + 400 * S + 1);
  s.tick(end + 400 * S + cfg.graceMs + 2);
  s.tick(end + 400 * S + cfg.graceMs + 3);
  assert.equal(s.get('C').status, 'finished');
  assert.equal(s.get('P').status, 'finished');
});

// ---------------------------------------------------------------- attention

test('attention input: a root whose turn ended; notified once after the hold, never for subagents', () => {
  const s = mk();
  s.apply([session('A', T0), msg('A', T0 + S), session('SUB', T0, { parentSessionId: 'A' }), usage('SUB', T0 + S, { stopReason: 'end_turn' })]);
  s.tick(T0 + 2 * S); // seen running
  s.apply([usage('A', T0 + 3 * S, { stopReason: 'end_turn' })]);
  assert.deepEqual(s.tick(T0 + 4 * S).filter((t) => t.to === 'attention'), [], 'held for graceMs after the turn end');
  assert.deepEqual(s.get('A').attention, { kind: 'input', since: T0 + 3 * S });
  assert.equal(s.get('SUB').attention, null);
  const tr = s.tick(T0 + 3 * S + cfg.graceMs).filter((t) => t.to === 'attention');
  assert.equal(tr.length, 1);
  assert.equal(tr[0].kind, 'input');
  assert.equal(tr[0].isRoot, true);
  assert.equal(tr[0].lastActivityAt, T0 + 3 * S);
  assert.equal(s.tick(T0 + 60 * S).filter((t) => t.to === 'attention').length, 0, 'once only');
});

test('attention input: a quick reply inside the hold cancels the ping', () => {
  const s = mk();
  s.apply([session('A', T0), msg('A', T0 + S)]);
  s.tick(T0 + 2 * S);
  s.apply([usage('A', T0 + 3 * S, { stopReason: 'end_turn' })]);
  s.tick(T0 + 5 * S);
  s.apply([msg('A', T0 + 10 * S, { role: 'user' })]);
  assert.equal(s.tick(T0 + 30 * S).filter((t) => t.to === 'attention').length, 0);
  assert.equal(s.get('A').attention, null);
});

test('attention permission: only for harnesses that record tool starts, after permissionMs', () => {
  const s = mk();
  // P records starts (toolStarted progress); Q does not.
  s.apply([session('P', T0, { harness: 'omp' }), tool('P', T0 + S, 'read', { harness: 'omp' }), progress('P', T0 + 2 * S, { harness: 'omp', toolStarted: true }), progress('P', T0 + 3 * S, { harness: 'omp' })]);
  s.apply([tool('P', T0 + 4 * S, 'bash', { harness: 'omp' })]);
  s.apply([session('Q', T0), tool('Q', T0 + 4 * S, 'Bash')]);
  const hints = alive('P', 'Q');
  s.tick(T0 + 5 * S, hints);
  assert.equal(s.get('P').attention, null, 'not before permissionMs');
  const tr = s.tick(T0 + 4 * S + cfg.permissionMs, hints).filter((t) => t.to === 'attention');
  assert.deepEqual(s.get('P').attention, { kind: 'permission', since: T0 + 4 * S, tool: 'bash' });
  assert.equal(s.get('Q').attention.kind, 'tool-quiet', 'no start markers: only the soft state');
  assert.deepEqual(tr.map((t) => [t.id, t.kind, t.tool]), [['P', 'permission', 'bash']], 'tool-quiet never notifies');
  assert.equal(s.tick(T0 + 4 * S + cfg.permissionMs + S, hints).filter((t) => t.to === 'attention').length, 0, 'once only');
  // the tool starts: no longer waiting for approval
  s.apply([progress('P', T0 + 70 * S, { harness: 'omp', toolStarted: true })]);
  s.tick(T0 + 71 * S, hints);
  assert.equal(s.get('P').attention, null);
});

test('attention stalled: a live session quiet for stallMs while it should be working; long tools exempt', () => {
  const s = mk();
  s.apply([session('A', T0), msg('A', T0 + S, { role: 'user' })]);
  s.apply([session('L', T0), tool('L', T0 + S, 'Task')]);
  const hints = alive('A', 'L');
  s.tick(T0 + 2 * S, hints);
  s.tick(T0 + 300 * S, hints);
  assert.equal(s.get('A').attention, null);
  const tr = s.tick(T0 + S + cfg.stallMs, hints).filter((t) => t.to === 'attention');
  assert.deepEqual(s.get('A').attention, { kind: 'stalled', since: T0 + S });
  assert.equal(s.get('L').attention, null, 'a long Task call is not stalled');
  assert.deepEqual(tr.map((t) => [t.id, t.kind]), [['A', 'stalled']]);
});

test('attention: sessions never seen running (old at startup) do not produce transitions', () => {
  const s = mk();
  s.apply([session('OLD', T0), usage('OLD', T0 + S, { stopReason: 'end_turn' })]);
  const tr = s.tick(T0 + 30 * S).filter((t) => t.to === 'attention');
  assert.equal(s.get('OLD').attention.kind, 'input', 'state is still shown');
  assert.deepEqual(tr, []);
});

// ---------------------------------------------------------------- detail

test('detail: timeline (tool/message/user), pending tool and exit flag; idempotent; null for unknown ids', () => {
  const s = mk();
  const batch = [session('A', T0), msg('A', T0 + S, { role: 'user', text: 'do it' }), msg('A', T0 + 2 * S, { role: 'assistant', text: 'ok' }), tool('A', T0 + 3 * S, 'Bash', { tool: { name: 'Bash', summary: 'npm test' } })];
  s.apply(batch);
  s.apply(batch);
  const d = s.detail('A');
  assert.deepEqual(d.timeline.map((x) => [x.type, x.text]), [['user', 'do it'], ['message', 'ok'], ['tool', 'Bash npm test']]);
  assert.deepEqual(Object.keys(d.timeline[0]).sort(), ['key', 'text', 'ts', 'type']);
  assert.deepEqual(d.pendingTool, { name: 'Bash', since: T0 + 3 * S, started: false });
  assert.equal(d.exited, false);
  assert.equal(s.detail('nope'), null);
  // a tool result clears the pending tool
  s.apply([progress('A', T0 + 4 * S)]);
  assert.equal(s.detail('A').pendingTool, null);
});

// ---------------------------------------------------------------- live pid, long quiet: no stuck "your turn"

test('attention: a live-pid session quiet for finishMs stops asking for input and reads idle; new activity revives', () => {
  const s = mk();
  s.apply([session('L', T0), msg('L', T0 + S), usage('L', T0 + 2 * S, { stopReason: 'end_turn' })]);
  const waitingHint = new Map([['L', { pidAlive: true, registryStatus: 'waiting' }]]);
  const last = s.get('L').lastActivityAt;
  s.tick(last + 30 * S, waitingHint);
  assert.equal(s.get('L').attention?.kind, 'input', 'fresh turn end is your turn');
  assert.equal(s.get('L').status, 'waiting');
  const tr = s.tick(last + cfg.finishMs + S, waitingHint);
  assert.ok(tr.some((t) => t.id === 'L' && t.to === 'finished'), 'the single finish transition is still emitted');
  assert.equal(s.get('L').attention, null, 'no stuck input attention after finishMs of quiet');
  assert.notEqual(s.get('L').status, 'waiting', 'reads as idle, not waiting');
  assert.equal(s.get('L').status, 'idle');
  s.apply([msg('L', last + cfg.finishMs + 10 * S), usage('L', last + cfg.finishMs + 11 * S, { stopReason: 'end_turn' })]);
  s.tick(last + cfg.finishMs + 12 * S, waitingHint);
  assert.equal(s.get('L').attention?.kind, 'input', 'new activity revives the normal waiting state');
});

test('attention: an open CLI whose turn ended is not "stalled" days later (it only sits there)', () => {
  const s = mk();
  s.apply([session('W', T0), msg('W', T0 + S), usage('W', T0 + 2 * S, { stopReason: 'end_turn' })]);
  const open = new Map([['W', { pidAlive: true, registryStatus: 'waiting' }]]);
  s.tick(T0 + 3 * S, open);
  assert.equal(s.get('W').attention?.kind, 'input');
  s.tick(T0 + 2 * S + cfg.stallMs, open);
  assert.equal(s.get('W').attention, null, 'past finishMs: neither "your turn" nor "stalled"');
  s.tick(T0 + 45 * 60 * MINUTE, open);
  assert.equal(s.get('W').attention, null);
  assert.equal(s.get('W').status, 'idle');
});

test('attention: an unresolved call on an open CLI stops being "stalled" after pendingHoldMs', () => {
  const s = createStore({ now: () => T0, cfg: { ...cfg, pendingHoldMs: 1800 * S } });
  s.apply([session('X', T0), tool('X', T0 + S, 'Bash')]);
  const open = new Map([['X', { pidAlive: true }]]);
  s.tick(T0 + 2 * S, open);
  s.tick(T0 + S + cfg.stallMs, open);
  assert.equal(s.get('X').attention?.kind, 'stalled');
  s.tick(T0 + S + 1800 * S, open);
  assert.equal(s.get('X').attention, null);
});
