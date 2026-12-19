// Curtain privacy masking: storage persistence, stable aliases, no leaks, no input mutation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCurtain } from '../web/lib/curtain.js';

function fakeStorage(init = {}) {
  const data = new Map(Object.entries(init));
  return {
    data,
    getItem(k) { return data.has(k) ? data.get(k) : null; },
    setItem(k, v) { data.set(k, String(v)); },
  };
}

function deepFreeze(v) {
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) deepFreeze(v[k]);
    Object.freeze(v);
  }
  return v;
}

function assertNoSecrets(value, secrets) {
  const text = JSON.stringify(value);
  for (const secret of secrets) assert.ok(!text.includes(secret), `leaked ${secret}`);
}

test('curtain: storage persistence, defaults and failure tolerance', () => {
  const store = fakeStorage();
  const c = createCurtain({ storage: store });
  assert.equal(c.active(), false);
  c.setActive(true);
  assert.equal(c.active(), true);
  assert.equal(store.data.get('kulis.curtain'), '1');

  const c2 = createCurtain({ storage: store });
  assert.equal(c2.active(), true);
  assert.equal(c2.toggle(), false);
  assert.equal(store.data.get('kulis.curtain'), '0');
  assert.equal(c2.toggle(), true);
  assert.equal(store.data.get('kulis.curtain'), '1');
  c2.setActive(false);
  assert.equal(c2.active(), false);
  assert.equal(store.data.get('kulis.curtain'), '0');

  const prefilled = createCurtain({ storage: fakeStorage({ 'kulis.curtain': '1' }) });
  assert.equal(prefilled.active(), true);

  const bare = createCurtain();
  assert.equal(bare.active(), false);
  assert.equal(bare.toggle(), true);
  assert.equal(bare.active(), true);
  bare.setActive(false);
  assert.equal(bare.active(), false);

  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  const b = createCurtain({ storage: broken });
  assert.equal(b.active(), false);
  assert.doesNotThrow(() => b.setActive(true));
  assert.equal(b.active(), true);
  assert.equal(b.toggle(), false);
});

test('curtain: aliases are stable, numbered from 1 per kind and shared across views', () => {
  const c = createCurtain();
  const a = c.maskSession({ id: 's1', title: 'Title A', project: 'Project Alpha', conflicts: [{ path: '/fake/a.js' }] });
  const b = c.maskSession({ id: 's2', title: 'Title B', project: 'Project Beta' });
  const a2 = c.maskSession({ id: 's1', title: 'Title A renamed', project: 'Project Alpha', conflicts: [{ path: '/fake/a.js' }] });

  assert.equal(a.title, 'Agent 1');
  assert.equal(b.title, 'Agent 2');
  assert.equal(a2.title, 'Agent 1');
  assert.equal(a.project, 'Project 1');
  assert.equal(b.project, 'Project 2');
  assert.equal(a2.project, 'Project 1');
  assert.equal(a.conflicts[0].path, 'File 1');
  assert.equal(a2.conflicts[0].path, 'File 1');

  assert.equal(c.maskStats({ by: { project: [{ name: 'Project Beta' }] } }).by.project[0].name, 'Project 2');
  assert.equal(c.maskActivity({ projects: ['Project Beta'] }).projects[0], 'Project 2');
  assert.equal(c.maskBudget({ config: { projects: { 'Project Alpha': 5 } } }).config.projects['Project 1'], 5);
  assert.equal(c.maskHotspots({ files: [{ path: '/fake/a.js' }], name: 'Project Alpha' }).files[0].path, 'File 1');

  const first = c.maskProjects({
    projects: [{ key: 'k1', name: 'Project Alpha', branches: [{ branch: 'branch-one', tokens: 2 }] }],
  });
  assert.equal(first.projects[0].name, 'Project 1');
  assert.equal(first.projects[0].branches[0].branch, 'Branch 1');

  const second = c.maskProjects({
    projects: [{ key: 'k2', name: 'Project Beta', branches: [{ branch: 'branch-two', tokens: 3 }, { branch: 'branch-one', tokens: 4 }] }],
  });
  assert.equal(second.projects[0].name, 'Project 2');
  assert.equal(second.projects[0].branches[0].branch, 'Branch 2');
  assert.equal(second.projects[0].branches[1].branch, 'Branch 1');

  const wait = c.maskWaiting({ queue: [{ id: 's2', title: 'Hidden', project: 'Project Beta', tool: 'Bash' }] });
  assert.equal(wait.queue[0].title, 'Agent 2');
  assert.equal(wait.queue[0].project, 'Project 2');
  assert.equal(wait.queue[0].tool, 'tool');

  assert.equal(c.maskSession({ id: 's9', project: '', cwd: '' }).project, '');
  assert.equal(c.maskSession({ id: 's10', project: null }).project, null);
  const act = c.maskActivity({ projects: ['', null, 7] });
  assert.deepEqual(act.projects, ['', null, 7]);
});

test('curtain: maskSession hides names, paths and text while preserving numbers and identity', () => {
  const c = createCurtain();
  const input = deepFreeze({
    id: 'sess-1',
    parentId: 'root-0',
    harness: 'claude',
    model: 'claude-x',
    provider: 'anthropic',
    project: 'secret-project',
    cwd: '/fake/secret-repo',
    title: 'Secret Title',
    status: 'running',
    startedAt: 1000,
    lastActivityAt: 2000,
    inferredParent: false,
    activity: [{ ts: 1100, kind: 'tool', text: 'secret activity text' }, { ts: 1200, kind: 'message', text: 'another secret' }],
    attention: { kind: 'permission', since: 1500, tool: 'SecretTool' },
    stuck: { reason: 'repeat', since: 1300, tool: 'SecretStuckTool' },
    conflicts: [{ peer: 'sess-2', path: '/fake/secret-repo/src/secret.js', lastTs: 1400 }],
    progress: {
      done: 1,
      total: 3,
      current: 'secret current step',
      source: 'tasks',
      steps: [{ text: 'secret step one', status: 'completed' }, { text: 'secret step two', status: 'in_progress' }],
    },
    errors: { count: 2, recent: [{ ts: 1600, kind: 'http', status: 500, text: 'secret error text' }] },
    tokens: { in: 10, out: 20, cacheRead: 3, cacheWrite: 4 },
    cost: { apiEquivalentUsd: 1.25, billedUsd: 0.5 },
    speed: { tps: 44.5, basis: 'measured' },
    cache: { ratio: 0.4, savedUsd: 0.2 },
    ctx: { used: 100, window: 200000 },
    children: ['c1', 'c2'],
    flags: { pinned: true, rank: 2 },
    nested: { list: [1, 2, 3], note: 'keep' },
  });
  const before = JSON.stringify(input);
  const m = c.maskSession(input);
  assert.equal(JSON.stringify(input), before);

  assert.equal(m.id, 'sess-1');
  assert.equal(m.parentId, 'root-0');
  assert.equal(m.harness, 'claude');
  assert.equal(m.model, 'claude-x');
  assert.equal(m.provider, 'anthropic');
  assert.equal(m.status, 'running');
  assert.equal(m.title, 'Agent 1');
  assert.equal(m.project, 'Project 1');
  assert.equal(m.cwd, null);
  assert.deepEqual(m.activity, [{ ts: 1100, kind: 'tool', text: '[hidden]' }, { ts: 1200, kind: 'message', text: '[hidden]' }]);
  assert.deepEqual(m.attention, { kind: 'permission', since: 1500, tool: 'tool' });
  assert.deepEqual(m.stuck, { reason: 'repeat', since: 1300, tool: 'tool' });
  assert.deepEqual(m.conflicts, [{ peer: 'sess-2', path: 'File 1', lastTs: 1400 }]);
  assert.deepEqual(m.progress, {
    done: 1,
    total: 3,
    current: 'current step',
    source: 'tasks',
    steps: [{ text: 'Step 1', status: 'completed' }, { text: 'Step 2', status: 'in_progress' }],
  });
  assert.deepEqual(m.errors, { count: 2, recent: [{ ts: 1600, kind: 'http', status: 500, text: '[hidden]' }] });

  assert.deepEqual(m.tokens, input.tokens);
  assert.deepEqual(m.cost, input.cost);
  assert.deepEqual(m.speed, input.speed);
  assert.deepEqual(m.cache, input.cache);
  assert.deepEqual(m.ctx, input.ctx);
  assert.deepEqual(m.children, input.children);
  assert.deepEqual(m.flags, input.flags);
  assert.equal(m.startedAt, 1000);
  assert.equal(m.lastActivityAt, 2000);
  assert.equal(m.inferredParent, false);
  assert.deepEqual(m.nested, input.nested);
  assert.notStrictEqual(m.nested, input.nested);
  assert.notStrictEqual(m.tokens, input.tokens);
  assert.notStrictEqual(m.conflicts[0], input.conflicts[0]);
  assert.notStrictEqual(m.activity[0], input.activity[0]);

  assertNoSecrets(m, [
    'secret-project', '/fake/secret-repo', 'Secret Title', 'secret activity text', 'another secret',
    'SecretTool', 'SecretStuckTool', 'src/secret.js', 'secret current step', 'secret step one',
    'secret step two', 'secret error text',
  ]);

  const noTitle = c.maskSession({ id: 'sess-2' });
  assert.equal(Object.hasOwn(noTitle, 'title'), false);
  assert.equal(c.maskSession({ id: 'sess-3', title: null }).title, null);
  assert.equal(c.maskSession({ id: 'sess-4', title: '' }).title, '');
});

test('curtain: maskDetail hides timeline, tools, files, notes, stuck tools and errors', () => {
  const c = createCurtain();
  const input = deepFreeze({
    id: 'sess-1',
    exited: false,
    timeline: [
      { ts: 10, type: 'message', text: 'Secret question', key: 'k1' },
      { ts: 20, type: 'tool', text: 'Secret bash call', key: 'k2' },
    ],
    pendingTool: { name: 'HiddenTool', since: 1234, started: true, extra: 'Secret extra' },
    files: [{ path: '/fake/repo/secret.js', edits: 7, sub: 'sub-1', lastTs: 30 }],
    vaultNotes: [{ path: 'notes/secret-note.md', edits: 2 }, { path: 'private/secret.md', edits: 1 }],
    stuckLast: { reason: 'repeat', since: 40, until: 50, tool: 'SecretStuckTool', active: true, episodes: 2 },
    errors: { count: 1, recent: [{ ts: 60, kind: 'http', status: 500, text: 'secret error body' }] },
    usage: [{ ts: 70, in: 100, out: 50, cacheRead: 20, cacheWrite: 5, cost: 0.75, model: 'claude-x', provider: 'anthropic' }],
  });
  const before = JSON.stringify(input);
  const m = c.maskDetail(input);
  assert.equal(JSON.stringify(input), before);

  assert.equal(m.id, 'sess-1');
  assert.equal(m.exited, false);
  assert.deepEqual(m.timeline, [
    { ts: 10, type: 'message', text: '[message hidden]', key: 'k1' },
    { ts: 20, type: 'tool', text: 'tool call', key: 'k2' },
  ]);
  assert.deepEqual(m.pendingTool, { name: 'tool', since: 1234, started: true });
  assert.deepEqual(m.files, [{ path: 'File 1', edits: 7, sub: 'sub-1', lastTs: 30 }]);
  assert.deepEqual(m.vaultNotes, []);
  assert.deepEqual(m.stuckLast, { reason: 'repeat', since: 40, until: 50, tool: 'tool', active: true, episodes: 2 });
  assert.deepEqual(m.errors, { count: 1, recent: [{ ts: 60, kind: 'http', status: 500, text: '[hidden]' }] });
  assert.deepEqual(m.usage, input.usage);
  assert.notStrictEqual(m.usage, input.usage);
  assert.notStrictEqual(m.files[0], input.files[0]);

  assertNoSecrets(m, [
    'Secret question', 'Secret bash call', 'HiddenTool', 'Secret extra', '/fake/repo/secret.js',
    'notes/secret-note.md', 'private/secret.md', 'SecretStuckTool', 'secret error body',
  ]);
});

test('curtain: maskStats hides project names in by, byWindow and records and keeps other data', () => {
  const c = createCurtain();
  const rec = { project: 'secret-project', projectName: 'secret-project', durationMs: 4321 };
  const input = deepFreeze({
    generatedAt: 1700000000000,
    windows: { today: { tokens: { in: 10, out: 5, total: 15 }, apiEquivalentUsd: 0.5 } },
    by: {
      model: [{ name: 'claude-x', tokens: { total: 15 } }],
      provider: [{ name: 'anthropic', tokens: { total: 15 } }],
      project: [{ name: 'secret-project', key: 'a1b2c3d4e5f6', tokens: { total: 15 }, apiEquivalentUsd: 0.5 }],
      harness: [{ name: 'claude', sessions: 1 }],
    },
    byWindow: {
      today: { project: [{ name: 'secret-project', key: 'a1b2c3d4e5f6', tokens: { total: 15 } }], model: [{ name: 'claude-x' }] },
      d7: { project: [{ name: 'secret-project', key: 'a1b2c3d4e5f6', tokens: { total: 15 } }] },
      d30: { project: [] },
    },
    records: {
      longestSession: { id: 's1', harness: 'claude', project: 'secret-project', durationMs: 4321 },
      biggestCall: { key: 'call-key', tokens: 999, apiEquivalentUsd: 1.5, model: 'claude-x', provider: 'anthropic', harness: 'claude', project: 'secret-project', ts: 123 },
      mostSubagents: { id: 's2', count: 4, harness: 'claude', project: 'secret-project' },
      mostTokensDay: { day: '2025-06-01', tokens: 5000 },
      peakParallel: { count: 3, ts: 456 },
      bestCacheHit: { rate: 0.75, key: 'call-key-2', model: 'claude-x', harness: 'claude', project: 'secret-project', ts: 789, promptTokens: 100 },
      customRec: rec,
      nightOwlHour: 2,
    },
    providerHealth: [{ provider: 'anthropic', calls: 3, errors: 1, lastErrorText: 'safe-message' }],
    history: { firstDay: '2025-06-01', days: 3 },
  });
  const before = JSON.stringify(input);
  const m = c.maskStats(input);
  assert.equal(JSON.stringify(input), before);

  assert.equal(m.by.project[0].name, 'Project 1');
  assert.equal(m.by.project[0].key, 'a1b2c3d4e5f6');
  assert.deepEqual(m.by.project[0].tokens, { total: 15 });
  assert.deepEqual(m.by.model, input.by.model);
  assert.deepEqual(m.by.provider, input.by.provider);
  assert.deepEqual(m.by.harness, input.by.harness);
  assert.equal(m.byWindow.today.project[0].name, 'Project 1');
  assert.equal(m.byWindow.d7.project[0].name, 'Project 1');
  assert.deepEqual(m.byWindow.today.model, [{ name: 'claude-x' }]);
  assert.deepEqual(m.byWindow.d30.project, []);

  assert.equal(m.records.longestSession.project, 'Project 1');
  assert.equal(m.records.longestSession.durationMs, 4321);
  assert.equal(m.records.biggestCall.project, 'Project 1');
  assert.equal(m.records.biggestCall.tokens, 999);
  assert.equal(m.records.mostSubagents.project, 'Project 1');
  assert.equal(m.records.mostSubagents.count, 4);
  assert.equal(m.records.bestCacheHit.project, 'Project 1');
  assert.equal(m.records.bestCacheHit.rate, 0.75);
  assert.equal(m.records.customRec.project, 'Project 1');
  assert.equal(m.records.customRec.projectName, 'Project 1');
  assert.equal(m.records.customRec.durationMs, 4321);
  assert.deepEqual(m.records.mostTokensDay, input.records.mostTokensDay);
  assert.deepEqual(m.records.peakParallel, input.records.peakParallel);
  assert.equal(m.records.nightOwlHour, 2);
  assert.deepEqual(m.providerHealth, input.providerHealth);
  assert.deepEqual(m.history, input.history);
  assert.notStrictEqual(m.records.longestSession, input.records.longestSession);
  assert.notStrictEqual(m.providerHealth[0], input.providerHealth[0]);

  assertNoSecrets(m, ['secret-project']);
});

test('curtain: maskProjects aliases project and branch names and preserves keys and numbers', () => {
  const c = createCurtain();
  const input = deepFreeze({
    range: '7d',
    projects: [{
      key: 'a1b2c3d4e5f6',
      name: 'secret-repo',
      usd: 12.5,
      partial: true,
      tokens: 1234,
      sessions: 3,
      activeMs: 60000,
      lastTs: 1700000000000,
      branches: [
        { branch: 'secret-branch', usd: 9.25, partial: false, tokens: 1000, sessions: 2, activeMs: 30000, lastTs: 1700000000000 },
        { branch: 'main', usd: 3.25, partial: true, tokens: 234, sessions: 1, activeMs: 15000, lastTs: 1600000000000 },
      ],
    }],
  });
  const before = JSON.stringify(input);
  const m = c.maskProjects(input);
  assert.equal(JSON.stringify(input), before);

  const p = m.projects[0];
  assert.equal(m.range, '7d');
  assert.equal(p.name, 'Project 1');
  assert.equal(p.key, 'a1b2c3d4e5f6');
  assert.equal(p.usd, 12.5);
  assert.equal(p.partial, true);
  assert.equal(p.tokens, 1234);
  assert.equal(p.sessions, 3);
  assert.equal(p.activeMs, 60000);
  assert.equal(p.lastTs, 1700000000000);
  assert.equal(p.branches[0].branch, 'Branch 1');
  assert.equal(p.branches[1].branch, 'Branch 2');
  assert.deepEqual(p.branches[0].usd, 9.25);
  assert.deepEqual(p.branches[1].sessions, 1);
  assert.notStrictEqual(p, input.projects[0]);
  assert.notStrictEqual(p.branches[0], input.projects[0].branches[0]);

  assertNoSecrets(m, ['secret-repo', 'secret-branch']);
});

test('curtain: maskActivity aliases projects and leaves models and rows untouched', () => {
  const c = createCurtain();
  const input = deepFreeze({
    days: 28,
    from: '2025-06-01',
    tz: 120,
    projects: ['secret-project-a', 'secret-project-b'],
    models: ['claude-x', 'gpt-y'],
    rows: [[0, 1, 0, 0, 1234, 0.75, 2], [27, 23, 1, 1, 55, 0.05, 1]],
  });
  const before = JSON.stringify(input);
  const m = c.maskActivity(input);
  assert.equal(JSON.stringify(input), before);

  assert.equal(m.days, 28);
  assert.equal(m.from, '2025-06-01');
  assert.equal(m.tz, 120);
  assert.deepEqual(m.projects, ['Project 1', 'Project 2']);
  assert.deepEqual(m.models, input.models);
  assert.deepEqual(m.rows, input.rows);
  assert.notStrictEqual(m.rows, input.rows);
  assert.notStrictEqual(m.rows[0], input.rows[0]);
  assertNoSecrets(m, ['secret-project-a', 'secret-project-b']);
});

test('curtain: maskHotspots aliases file paths and plain name/project fields', () => {
  const c = createCurtain();
  const input = deepFreeze({
    files: [
      { path: '/fake/repo/hidden-file.js', rawPath: '/fake/repo/hidden-file.js', edits: 9, key: 'file-key-1', project: 'secret-project-a' },
      { path: '/fake/repo/other-file.js', edits: 2 },
    ],
    name: 'secret-project-a',
    project: 'secret-project-b',
    key: 'hotkey-1',
    count: 4,
    since: 1700000000000,
  });
  const before = JSON.stringify(input);
  const m = c.maskHotspots(input);
  assert.equal(JSON.stringify(input), before);

  assert.equal(m.files[0].path, 'File 1');
  assert.equal(m.files[0].rawPath, 'File 1');
  assert.equal(m.files[1].path, 'File 2');
  assert.equal(m.files[0].project, 'Project 1');
  assert.equal(m.files[0].edits, 9);
  assert.equal(m.files[0].key, 'file-key-1');
  assert.equal(m.name, 'Project 1');
  assert.equal(m.project, 'Project 2');
  assert.equal(m.key, 'hotkey-1');
  assert.equal(m.count, 4);
  assert.equal(m.since, 1700000000000);
  assert.notStrictEqual(m.files[0], input.files[0]);
  assertNoSecrets(m, ['hidden-file.js', 'other-file.js', 'secret-project-a', 'secret-project-b']);
});

test('curtain: maskWaiting aliases queue and recent labels, projects and tool names', () => {
  const c = createCurtain();
  const input = deepFreeze({
    queue: [
      { id: 'sess-1', title: 'Secret queue title', project: 'secret-project-a', tool: 'Bash', since: 1000, waitMs: 40 },
      { id: 'sess-2', label: 'Secret queue label', project: 'secret-project-b', tool: 'Read', since: 2000 },
    ],
    recent: [
      { id: 'sess-3', label: 'Secret recent label', title: 'Secret recent title', project: 'secret-project-a', tool: 'Grep', ts: 3000, count: 2 },
    ],
    count: 3,
    oldest: 1000,
  });
  const before = JSON.stringify(input);
  const m = c.maskWaiting(input);
  assert.equal(JSON.stringify(input), before);

  assert.equal(m.queue[0].id, 'sess-1');
  assert.equal(m.queue[0].title, 'Agent 1');
  assert.equal(m.queue[0].project, 'Project 1');
  assert.equal(m.queue[0].tool, 'tool');
  assert.equal(m.queue[0].since, 1000);
  assert.equal(m.queue[0].waitMs, 40);
  assert.equal(m.queue[1].label, 'Agent 2');
  assert.equal(m.queue[1].project, 'Project 2');
  assert.equal(m.queue[1].tool, 'tool');
  assert.equal(m.queue[1].since, 2000);
  assert.equal(m.recent[0].label, 'Agent 3');
  assert.equal(m.recent[0].title, 'Agent 3');
  assert.equal(m.recent[0].project, 'Project 1');
  assert.equal(m.recent[0].tool, 'tool');
  assert.equal(m.recent[0].ts, 3000);
  assert.equal(m.recent[0].count, 2);
  assert.equal(m.count, 3);
  assert.equal(m.oldest, 1000);
  assert.notStrictEqual(m.queue[0], input.queue[0]);
  assertNoSecrets(m, [
    'Secret queue title', 'Secret queue label', 'Secret recent label', 'Secret recent title',
    'secret-project-a', 'secret-project-b', 'Bash', 'Read', 'Grep',
  ]);
});

test('curtain: maskBudget aliases project names and config keys, numbers untouched', () => {
  const c = createCurtain();
  const input = deepFreeze({
    projects: [
      { name: 'secret-project-a', spentUsd: 12.5, limitUsd: 20, remainingUsd: 7.5, tokens: 1000, over: false },
      { name: 'secret-project-b', spentUsd: 2.25, limitUsd: 5, remainingUsd: 2.75 },
    ],
    config: {
      projects: {
        'secret-project-a': { limitUsd: 20, spentUsd: 12.5, windows: 3 },
        'secret-project-b': 5,
      },
      windows: { d7: { limitUsd: 100 } },
      anomaly: { z: 2.5, count: 4 },
    },
    windows: { today: { usedUsd: 12.5, limitUsd: 20, pct: 62.5 } },
    anomaly: { score: 2.5, flagged: true, count: 1 },
  });
  const before = JSON.stringify(input);
  const m = c.maskBudget(input);
  assert.equal(JSON.stringify(input), before);

  assert.equal(m.projects[0].name, 'Project 1');
  assert.equal(m.projects[1].name, 'Project 2');
  assert.equal(m.projects[0].spentUsd, 12.5);
  assert.equal(m.projects[0].over, false);
  assert.deepEqual(m.config.projects['Project 1'], { limitUsd: 20, spentUsd: 12.5, windows: 3 });
  assert.equal(m.config.projects['Project 2'], 5);
  assert.deepEqual(m.config.windows, input.config.windows);
  assert.deepEqual(m.config.anomaly, input.config.anomaly);
  assert.deepEqual(m.windows, input.windows);
  assert.deepEqual(m.anomaly, input.anomaly);
  assert.notStrictEqual(m.config.projects['Project 1'], input.config.projects['secret-project-a']);
  assertNoSecrets(m, ['secret-project-a', 'secret-project-b']);
});

test('curtain: maskToast replaces title and body per kind and keeps id/level/kind/native', () => {
  const c = createCurtain();
  const cases = [
    ['finished', 'An agent finished.'],
    ['batch', 'An agent finished.'],
    ['stalled', 'An agent went quiet.'],
    ['permission', 'An agent is waiting for approval.'],
    ['input', 'An agent is waiting for you.'],
    ['unknown-kind', 'Agent update.'],
    [undefined, 'Agent update.'],
  ];
  for (const [kind, body] of cases) {
    const input = deepFreeze({
      id: 'toast-1',
      kind,
      title: 'Secret toast title',
      body: 'secret toast body',
      level: 'warn',
      native: true,
      meta: { count: 1 },
    });
    const m = c.maskToast(input);
    assert.equal(m.title, 'Kulis');
    assert.equal(m.body, body);
    assert.equal(m.id, 'toast-1');
    assert.equal(m.kind, kind);
    assert.equal(m.level, 'warn');
    assert.equal(m.native, true);
    assert.deepEqual(m.meta, { count: 1 });
    assert.notStrictEqual(m.meta, input.meta);
    assertNoSecrets(m, ['Secret toast title', 'secret toast body']);
  }
});

test('curtain: maskSessions handles Map, array and other values without mutating inputs', () => {
  const c = createCurtain();
  const s1 = deepFreeze({ id: 's1', title: 'Alpha', project: 'proj-x' });
  const s2 = deepFreeze({ id: 's2', title: null, project: 'proj-y' });
  const map = new Map([['s1', s1], ['s2', s2]]);
  const maskedMap = c.maskSessions(map);
  assert.ok(maskedMap instanceof Map);
  assert.notStrictEqual(maskedMap, map);
  assert.deepEqual([...maskedMap.keys()], ['s1', 's2']);
  assert.equal(maskedMap.get('s1').title, 'Agent 1');
  assert.equal(maskedMap.get('s1').project, 'Project 1');
  assert.equal(maskedMap.get('s2').title, null);
  assert.equal(maskedMap.get('s2').project, 'Project 2');
  assert.equal(s1.title, 'Alpha');
  assert.equal(map.get('s1').title, 'Alpha');

  const arr = c.maskSessions([s1, null, 5]);
  assert.equal(arr.length, 3);
  assert.equal(arr[0].title, 'Agent 1');
  assert.equal(arr[1], null);
  assert.equal(arr[2], 5);
  assert.notStrictEqual(arr[0], s1);

  const plain = { s1: { title: 'Alpha' } };
  assert.strictEqual(c.maskSessions(plain), plain);
  assert.strictEqual(c.maskSessions('raw'), 'raw');
  assert.strictEqual(c.maskSessions(null), null);
});

test('curtain: malformed and missing fields are tolerated and fail closed', () => {
  const c = createCurtain();
  for (const x of [null, undefined, 0, 'text', []]) {
    assert.doesNotThrow(() => c.maskSession(x));
    assert.doesNotThrow(() => c.maskDetail(x));
    assert.doesNotThrow(() => c.maskStats(x));
    assert.doesNotThrow(() => c.maskProjects(x));
    assert.doesNotThrow(() => c.maskActivity(x));
    assert.doesNotThrow(() => c.maskHotspots(x));
    assert.doesNotThrow(() => c.maskWaiting(x));
    assert.doesNotThrow(() => c.maskBudget(x));
    assert.doesNotThrow(() => c.maskToast(x));
  }
  assert.equal(c.maskSession(null), null);
  assert.equal(c.maskDetail(undefined), undefined);
  assert.equal(c.maskStats(null), null);

  const sess = c.maskSession({
    id: 's1',
    title: 42,
    project: '',
    cwd: null,
    activity: 'secret activity text',
    attention: 'secret attention',
    stuck: 7,
    conflicts: 'secret conflicts',
    progress: 'secret progress',
    errors: { count: 1, recent: ['secret error'] },
  });
  assert.equal(sess.title, 42);
  assert.equal(sess.project, '');
  assert.equal(sess.cwd, null);
  assert.equal(sess.attention, null);
  assert.equal(sess.stuck, null);
  assert.deepEqual(sess.conflicts, []);
  assert.equal(sess.progress, null);
  assert.deepEqual(sess.errors.recent, [{ text: '[hidden]' }]);
  assertNoSecrets(sess, ['secret activity text', 'secret attention', 'secret conflicts', 'secret progress', 'secret error']);

  const detail = c.maskDetail({
    id: 's1',
    timeline: 'secret timeline',
    pendingTool: { name: 'Bash' },
    files: null,
    vaultNotes: [{ path: 'secret-note.md' }],
    errors: 'secret error',
  });
  assert.deepEqual(detail.timeline, []);
  assert.deepEqual(detail.pendingTool, { name: 'tool', since: undefined, started: undefined });
  assert.equal(detail.files, null);
  assert.deepEqual(detail.vaultNotes, []);
  assert.equal(detail.errors, null);
  assertNoSecrets(detail, ['secret timeline', 'Bash', 'secret-note.md', 'secret error']);

  const stats = c.maskStats({
    by: null,
    byWindow: { d7: null, d30: { project: [null, { key: 'a1b2c3d4', name: 'secret-proj' }] } },
    records: { longestSession: null, custom: { projectName: 'secret-proj', count: 4 } },
    providerHealth: [{ provider: 'p', calls: 1 }],
  });
  assert.equal(stats.by, null);
  assert.equal(stats.byWindow.d7, null);
  assert.equal(stats.byWindow.d30.project[1].name, 'Project 1');
  assert.equal(stats.records.longestSession, null);
  assert.equal(stats.records.custom.projectName, 'Project 1');
  assert.equal(stats.records.custom.count, 4);
  assert.deepEqual(stats.providerHealth, [{ provider: 'p', calls: 1 }]);
  assertNoSecrets(stats, ['secret-proj']);

  const projects = c.maskProjects({
    projects: [null, { key: 'k1' }, { key: 'k2', name: 'secret-proj', branches: [null, { branch: 'secret-branch' }] }],
  });
  assert.deepEqual(projects.projects[0], null);
  assert.equal(projects.projects[1].key, 'k1');
  assert.equal(projects.projects[1].name, undefined);
  assert.equal(projects.projects[2].name, 'Project 1');
  assert.deepEqual(projects.projects[2].branches[0], null);
  assert.equal(projects.projects[2].branches[1].branch, 'Branch 1');
  assertNoSecrets(projects, ['secret-proj', 'secret-branch']);

  const activity = c.maskActivity({ projects: 'secret-proj', models: null });
  assert.equal(activity.projects, 'secret-proj');
  assert.equal(activity.models, null);

  const hotspots = c.maskHotspots({ files: [{ path: 'secret-file.js' }, null, 7], project: '', name: null, key: 'k' });
  assert.equal(hotspots.files[0].path, 'File 1');
  assert.equal(hotspots.files[1], null);
  assert.equal(hotspots.files[2], 7);
  assert.equal(hotspots.project, '');
  assert.equal(hotspots.name, null);
  assert.equal(hotspots.key, 'k');
  assertNoSecrets(hotspots, ['secret-file.js']);

  const waiting = c.maskWaiting({
    queue: [{ id: 'sess-1', title: 'secret-title', tool: '', project: null }, null],
    recent: [{ id: 'sess-2', label: 'secret-label', tool: 'Bash' }],
  });
  assert.equal(waiting.queue[0].title, 'Agent 1');
  assert.equal(waiting.queue[0].tool, '');
  assert.equal(waiting.queue[0].project, null);
  assert.equal(waiting.queue[1], null);
  assert.equal(waiting.recent[0].label, 'Agent 2');
  assert.equal(waiting.recent[0].tool, 'tool');
  assertNoSecrets(waiting, ['secret-title', 'secret-label', 'Bash']);

  const budget = c.maskBudget({
    projects: [null, { name: '' }, { name: 'secret-proj', spentUsd: 3 }],
    config: { projects: { 'secret-proj': 10, '': null }, windows: null },
  });
  assert.deepEqual(budget.projects[0], null);
  assert.equal(budget.projects[1].name, '');
  assert.equal(budget.projects[2].name, 'Project 1');
  assert.equal(budget.projects[2].spentUsd, 3);
  assert.equal(budget.config.projects['Project 1'], 10);
  assert.equal(budget.config.projects[''], null);
  assert.equal(budget.config.windows, null);
  assertNoSecrets(budget, ['secret-proj']);

  assert.equal(c.maskToast(null), null);
  assert.equal(c.maskToast('raw'), 'raw');
});
