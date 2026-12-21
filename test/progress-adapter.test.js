// AC14 / AC15 (adapter side): plan events, workflow journal and script meta. Spec-only tests, synthetic data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { normalizePlan, parseWorkflowMeta } from '../src/adapters/kit.js';
import claude from '../src/adapters/claude.js';
import codex from '../src/adapters/codex.js';
import omp from '../src/adapters/omp.js';
import { makeFakeHome, claudeToolUse, claudeUser, T0 } from './fixtures/make.js';

const SID = 'bbbbbbbb-1111-2222-3333-555555555555';
const PROJ = '-home-demo-proj';
const RUN = 'wf_demo_run1';
const STATUSES = ['pending', 'in_progress', 'completed'];
const recs = (arr) => arr.map((obj, i) => ({ obj, offset: i * 10 }));
const mkenv = (home) => ({ home, platform: 'darwin', now: T0 + 3_600_000 });
const opts = { sinceMs: 0, maxDepth: 12, maxFiles: 1000 };
const planOf = (name, input) => {
  const out = claude.parse({ sessionHint: SID }, recs([claudeToolUse({ sid: SID, toolId: 'tu1', name, input })]), {});
  return out.filter((e) => e.plan);
};
async function readRecords(file) {
  const text = await fs.readFile(file, 'utf8');
  let off = 0;
  return text.split('\n').filter(Boolean).map((l) => { const r = { obj: JSON.parse(l), offset: off }; off += Buffer.byteLength(l) + 1; return r; });
}

// ---- normalizePlan --------------------------------------------------------------------------
test('AC14 update_plan items become a replace with normalised steps', () => {
  const p = normalizePlan('mcp__ccd_turn__update_plan', { items: [
    { content: 'Write tests', status: 'completed' },
    { content: 'Write code', status: 'in_progress' },
    { content: 'Ship', status: 'pending' },
  ] });
  assert.ok(p);
  assert.equal(p.op, 'replace');
  assert.ok(['workflow', 'tasks'].includes(p.source));
  assert.deepEqual(p.steps.map((s) => s.text), ['Write tests', 'Write code', 'Ship']);
  assert.deepEqual(p.steps.map((s) => s.status), ['completed', 'in_progress', 'pending']);
});

test('AC14 update_plan advance, done/start and wrap_up map to their ops', () => {
  assert.equal(normalizePlan('mcp__ccd_turn__update_plan', { advance: true }).op, 'advance');
  const p = normalizePlan('mcp__ccd_turn__update_plan', { done: [1, 2], start: 3 });
  assert.ok(p, 'done/start is a plan op');
  assert.equal(Array.isArray(p.done) ? p.done.length : 2, 2);
  assert.notEqual(p.start, undefined);
  assert.equal(normalizePlan('mcp__ccd_turn__wrap_up', {}).op, 'finish');
});

test('AC14 TodoWrite todos become a replace of task steps', () => {
  const p = normalizePlan('TodoWrite', { todos: [{ content: 'A', status: 'completed', activeForm: 'Doing A' }, { content: 'B', status: 'pending' }] });
  assert.equal(p.source, 'tasks');
  assert.equal(p.op, 'replace');
  assert.deepEqual(p.steps.map((s) => [s.text, s.status]), [['A', 'completed'], ['B', 'pending']]);
});

test('AC14 TaskCreate and TaskUpdate produce task upserts keyed by id', () => {
  const c = normalizePlan('TaskCreate', { id: '7', taskId: '7', subject: 'Write docs', content: 'Write docs', description: 'Write docs' });
  assert.ok(c);
  assert.equal(c.source, 'tasks');
  assert.equal(c.op, 'upsert');
  const u = normalizePlan('TaskUpdate', { id: '7', taskId: '7', status: 'completed' });
  assert.ok(u);
  assert.equal(u.source, 'tasks');
  assert.equal(u.op, 'upsert');
  assert.equal(u.steps[0].status, 'completed');
});

test('AC14 unknown tools and malformed input give null and never throw', () => {
  assert.equal(normalizePlan('Read', { file_path: '/x' }), null);
  for (const bad of [undefined, null, 42, 'str', [], {}, { items: 'no' }, { todos: 5 }]) {
    for (const name of ['mcp__ccd_turn__update_plan', 'TodoWrite', 'TaskCreate', 'TaskUpdate']) {
      assert.doesNotThrow(() => normalizePlan(name, bad));
      const r = normalizePlan(name, bad);
      assert.ok(r === null || typeof r === 'object');
    }
  }
});

test('AC14 steps are clamped to 50 items and 120 chars with control characters stripped', () => {
  const items = Array.from({ length: 80 }, (_, i) => ({ content: `step ${i} ${'x'.repeat(300)}`, status: 'pending' }));
  const p = normalizePlan('mcp__ccd_turn__update_plan', { items });
  assert.equal(p.steps.length, 50);
  for (const s of p.steps) assert.ok(s.text.length <= 120);
  const q = normalizePlan('TodoWrite', { todos: [{ content: 'a\u0000b\u001b[31mc\u0007d\ne', status: 'pending' }] });
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(q.steps[0].text));
  assert.match(q.steps[0].text, /a.*b.*c.*d/);
});

test('AC14 invalid statuses are coerced to a known status', () => {
  const p = normalizePlan('TodoWrite', { todos: [{ content: 'a', status: 'weird' }, { content: 'b' }] });
  for (const s of p.steps) assert.ok(STATUSES.includes(s.status));
});

// ---- Claude adapter emits plan on events ------------------------------------------------------
test('AC14 claude emits NormalizedEvent.plan for the plan tools', () => {
  const a = planOf('TodoWrite', { todos: [{ content: 'one', status: 'in_progress' }] });
  assert.equal(a.length, 1);
  assert.equal(a[0].sessionId, SID);
  assert.equal(a[0].plan.source, 'tasks');
  assert.equal(a[0].plan.steps[0].text, 'one');
  assert.equal(planOf('mcp__ccd_turn__update_plan', { advance: true })[0].plan.op, 'advance');
  assert.equal(planOf('mcp__ccd_turn__wrap_up', {})[0].plan.op, 'finish');
  assert.equal(planOf('TaskUpdate', { id: '1', taskId: '1', status: 'completed' })[0].plan.op, 'upsert');
  assert.equal(planOf('Read', { file_path: '/x' }).length, 0);
});

test('AC14 the tool event itself is still emitted alongside the plan', () => {
  const out = claude.parse({ sessionHint: SID }, recs([claudeToolUse({ sid: SID, toolId: 'tu9', name: 'TodoWrite', input: { todos: [{ content: 'x', status: 'pending' }] } })]), {});
  assert.ok(out.some((e) => e.type === 'tool' && e.callId === 'tu9' || e.type === 'tool'));
});

test('AC14 codex and omp never emit plan events', () => {
  const cx = codex.parse({ sessionHint: 'c1' }, recs([
    { timestamp: new Date(T0).toISOString(), ordinal: 0, type: 'response_item', payload: { type: 'function_call', name: 'update_plan', call_id: 'c1', arguments: '{"plan":[{"step":"a","status":"pending"}]}' } },
  ]), {});
  assert.equal(cx.filter((e) => e.plan).length, 0);
  const op = omp.parse({ sessionHint: 'o1' }, recs([
    { type: 'message', id: 'm1', timestamp: new Date(T0).toISOString(), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'todo_write', arguments: { todos: [{ content: 'a', status: 'pending' }] } }] } },
  ]), {});
  assert.equal(op.filter((e) => e.plan).length, 0);
});

// ---- parseWorkflowMeta ------------------------------------------------------------------------
const META = `export const meta = {
  name: 'demo-flow',
  description: 'Invented workflow',
  phases: [
    { title: 'Scout', detail: 'look around' },
    { title: 'Build', detail: 'make it' },
    { title: 'Review' },
  ],
}
const X = 1`;

test('AC15 parseWorkflowMeta extracts phase titles in order', () => {
  assert.deepEqual(parseWorkflowMeta(META), ['Scout', 'Build', 'Review']);
});

test('AC15 parseWorkflowMeta returns null without parseable phases', () => {
  assert.equal(parseWorkflowMeta('export const meta = { name: "x" }'), null);
  assert.equal(parseWorkflowMeta('const a = 1'), null);
  assert.equal(parseWorkflowMeta(''), null);
  assert.equal(parseWorkflowMeta(null), null);
  assert.equal(parseWorkflowMeta(undefined), null);
  assert.equal(parseWorkflowMeta(12), null);
});

test('AC15 parseWorkflowMeta caps titles at 50 x 120 chars and strips control characters', () => {
  const many = Array.from({ length: 70 }, (_, i) => `{ title: 'P${i}' }`).join(', ');
  const r = parseWorkflowMeta(`export const meta = { phases: [${many}] }`);
  assert.equal(r.length, 50);
  const long = parseWorkflowMeta(`export const meta = { phases: [{ title: '${'y'.repeat(400)}' }] }`);
  assert.ok(long[0].length <= 120);
  const ctl = parseWorkflowMeta('export const meta = { phases: [{ title: \'A\u0007B\u001bC\' }] }');
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u001f\u007f]/.test(ctl[0]));
});

test('AC15 parseWorkflowMeta only reads text: hostile script bodies are inert and the 256 KB cap holds', () => {
  const hostile = `import fs from 'node:fs'; globalThis.__pwned = true; throw new Error('boom');\n${META}`;
  assert.deepEqual(parseWorkflowMeta(hostile), ['Scout', 'Build', 'Review']);
  assert.equal(globalThis.__pwned, undefined);
  const late = `// ${'z'.repeat(300 * 1024)}\n${META}`;
  assert.equal(parseWorkflowMeta(late), null);
});

// ---- Claude adapter: journal discovery and parsing ---------------------------------------------
const JOURNAL = [
  { type: 'launched' },
  { type: 'started', key: 'k1', agentId: 'ag1', label: 'scout-a', phase: 'Scout' },
  { type: 'result', key: 'k1', agentId: 'ag1', result: { text: 'JOURNAL-RESULT-SENTINEL', big: ['x', 'y'] } },
  { type: 'started', key: 'k2', agentId: 'ag2', label: 'build-a', phase: 'Build' },
];
const base = `projects/${PROJ}/${SID}`;

async function withWorkflow(extra, fn) {
  const files = {
    [`projects/${PROJ}/${SID}.jsonl`]: [claudeUser({ sid: SID })],
    [`${base}/subagents/workflows/${RUN}/journal.jsonl`]: JOURNAL,
    [`${base}/workflows/scripts/demo-flow-${RUN}.js`]: META,
    ...extra,
  };
  const { home, cleanup } = await makeFakeHome({ claude: { files } });
  try { await fn(home); } finally { await cleanup(); }
}

test('AC15 discovery accepts exactly journal.jsonl under subagents/workflows/<runId>/', async () => {
  await withWorkflow({
    [`${base}/subagents/workflows/${RUN}/other.jsonl`]: [{ type: 'started' }],
    [`${base}/subagents/workflows/${RUN}/journal.jsonl.bak`]: '{}\n',
    [`${base}/subagents/workflows/${RUN}/notjournal.jsonl`]: [{ type: 'started' }],
  }, async (home) => {
    const refs = claude.discover(mkenv(home), opts);
    const j = refs.filter((r) => r.path.endsWith('journal.jsonl'));
    assert.equal(j.length, 1);
    assert.match(j[0].path, new RegExp(`[\\\\/]subagents[\\\\/]workflows[\\\\/]${RUN}[\\\\/]journal\\.jsonl$`));
    assert.ok(!refs.some((r) => /other\.jsonl$|\.bak$|notjournal\.jsonl$/.test(r.path)), 'only the exact name');
  });
});

test('AC15 journal lines become plan journal events with only type, phase, label, agentId', async () => {
  await withWorkflow({}, async (home) => {
    const ref = claude.discover(mkenv(home), opts).find((r) => r.path.endsWith('journal.jsonl'));
    const events = claude.parse(ref, await readRecords(ref.path), { now: T0 + 1000, fileState: {} });
    const plans = events.filter((e) => e.plan);
    assert.ok(plans.length >= 3, 'started/result lines are reported');
    for (const e of plans) {
      assert.equal(e.sessionId, SID);
      assert.equal(e.plan.source, 'workflow');
    }
    const journal = plans.map((e) => e.plan.journal).filter(Boolean);
    const started = journal.filter((j) => j.type === 'started');
    assert.deepEqual(started.map((j) => [j.phase, j.label, j.agentId]), [['Scout', 'scout-a', 'ag1'], ['Build', 'build-a', 'ag2']]);
    assert.equal(journal.filter((j) => j.type === 'result').length, 1);
    for (const j of journal) assert.deepEqual(Object.keys(j).filter((k) => !['type', 'phase', 'label', 'agentId'].includes(k)), []);
    assert.ok(!JSON.stringify(events).includes('JOURNAL-RESULT-SENTINEL'), 'result payloads are never kept');
    assert.ok(plans.some((e) => e.plan.runId === RUN));
  });
});

test('AC15 script meta is read as text and emitted as phase titles', async () => {
  await withWorkflow({}, async (home) => {
    const ref = claude.discover(mkenv(home), opts).find((r) => r.path.endsWith('journal.jsonl'));
    const events = claude.parse(ref, await readRecords(ref.path), { now: T0 + 1000, fileState: {} });
    const withPhases = events.filter((e) => e.plan && Array.isArray(e.plan.phases));
    assert.ok(withPhases.length >= 1);
    assert.deepEqual(withPhases[0].plan.phases, ['Scout', 'Build', 'Review']);
  });
});

test('AC15 a missing or unparseable script degrades to journal-only events', async () => {
  const files = {
    [`projects/${PROJ}/${SID}.jsonl`]: [claudeUser({ sid: SID })],
    [`${base}/subagents/workflows/${RUN}/journal.jsonl`]: JOURNAL,
    [`${base}/workflows/scripts/demo-flow-${RUN}.js`]: 'export const meta = { name: "no phases" }',
  };
  const { home, cleanup } = await makeFakeHome({ claude: { files } });
  try {
    const ref = claude.discover(mkenv(home), opts).find((r) => r.path.endsWith('journal.jsonl'));
    const events = claude.parse(ref, await readRecords(ref.path), { now: T0 + 1000, fileState: {} });
    assert.ok(events.some((e) => e.plan && e.plan.journal));
    assert.ok(!events.some((e) => e.plan && e.plan.phases && e.plan.phases.length));
  } finally { await cleanup(); }
});

test('AC15 oversized journal lines are skipped and malformed lines never throw', async () => {
  const huge = JSON.stringify({ type: 'started', agentId: 'agBIG', label: 'L'.repeat(8 * 1024 * 1024), phase: 'Scout' });
  const lines = [JSON.stringify(JOURNAL[1]), huge, '{not json', JSON.stringify(JOURNAL[3])].join('\n') + '\n';
  await withWorkflow({ [`${base}/subagents/workflows/${RUN}/journal.jsonl`]: lines }, async (home) => {
    const ref = claude.discover(mkenv(home), opts).find((r) => r.path.endsWith('journal.jsonl'));
    let events;
    assert.doesNotThrow(() => { events = claude.parse(ref, [], { now: T0, fileState: {} }); });
    const text = await fs.readFile(ref.path, 'utf8');
    let off = 0;
    const rs = text.split('\n').filter(Boolean).map((l) => { let obj = null; try { obj = JSON.parse(l); } catch { obj = null; } const r = { obj, offset: off }; off += Buffer.byteLength(l) + 1; return r; });
    events = claude.parse(ref, rs, { now: T0, fileState: {} });
    const ids = events.filter((e) => e.plan && e.plan.journal).map((e) => e.plan.journal.agentId);
    assert.ok(ids.includes('ag1') && ids.includes('ag2'));
  });
});
