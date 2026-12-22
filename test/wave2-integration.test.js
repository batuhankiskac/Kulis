// Integration checks for the wave-2 features: demo endpoints, hidden-project event filtering and Curtain masks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startApp } from '../src/app.js';
import { createCurtain } from '../web/lib/curtain.js';
import { makeFakeHome, CWD } from './fixtures/make.js';

const get = async (port, p) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { Accept: 'application/json' } });
  return { status: r.status, body: await r.json().catch(() => null) };
};

test('demo API exposes wave-2 analytics endpoints with populated shapes', { timeout: 30_000 }, async () => {
  const missing = path.join(os.tmpdir(), `kulis-wave2-demo-missing-${process.pid}`);
  const app = await startApp({ home: missing, port: 0, demo: true, notify: false });
  try {
    const tools = await get(app.port, '/api/tools');
    assert.equal(tools.status, 200);
    assert.ok(Array.isArray(tools.body.tools) && tools.body.tools.length >= 1);
    assert.ok(tools.body.tools.some((t) => t.calls >= 1));
    assert.ok(tools.body.mcp.some((m) => m.server && m.calls >= 1));
    assert.ok(tools.body.tools.every((t) => !('summary' in t) && !('files' in t)));

    const tests = await get(app.port, '/api/tests');
    assert.equal(tests.status, 200);
    assert.ok(Array.isArray(tests.body.projects) && tests.body.projects.length >= 1);
    assert.ok(tests.body.projects.some((p) => p.lastTest && p.lastTest.kind === 'test'));
    assert.ok(tests.body.projects.every((p) => Array.isArray(p.timeline)));

    const waste = await get(app.port, '/api/waste');
    assert.equal(waste.status, 200);
    for (const k of ['today', 'd7', 'd30']) assert.equal(typeof waste.body.windows[k].failedCalls, 'number');
    for (const s of waste.body.stuck.sessions) assert.ok(s.cost === null || typeof s.cost === 'number', 'stuck cost must be a number or null');
    assert.ok(waste.body.rows && Array.isArray(waste.body.rows.byHarness));
    assert.equal(typeof waste.body.stuck.active, 'number');

    const trends = await get(app.port, '/api/trends');
    assert.equal(trends.status, 200);
    assert.equal(trends.body.series.length, 30);
    assert.ok(trends.body.comparisons.d7 && trends.body.comparisons.d30);
    assert.ok(Array.isArray(trends.body.models));

    const today = await get(app.port, '/api/today');
    assert.equal(today.status, 200);
    assert.ok(Array.isArray(today.body.events));
    assert.ok(today.body.summary && typeof today.body.summary.started === 'number');
    assert.ok(today.body.totals && today.body.totals.tokens && typeof today.body.totals.tokens.total === 'number');

    const commits = await get(app.port, '/api/commits');
    assert.equal(commits.status, 200);
    assert.ok(Array.isArray(commits.body.projects) && commits.body.projects.length >= 1);
    const commit = commits.body.projects[0].commits[0];
    assert.ok(commit && commit.sha && commit.message);
    assert.ok(!('root' in commits.body.projects[0]));

    const runs = await get(app.port, '/api/runs');
    assert.equal(runs.status, 200);
    assert.ok(runs.body.runs.length >= 1);
    assert.ok(Array.isArray(runs.body.runs[0].phaseEconomics?.phases));

    const budget = await get(app.port, '/api/budget');
    assert.equal(budget.status, 200);
    assert.ok(budget.body.projection && typeof budget.body.projection.dayFraction === 'number');
  } finally {
    await app.close();
  }
});

test('hidden.json keeps matching projects out of snapshot, stats, search and projects', { timeout: 30_000 }, async () => {
  const fx = await makeFakeHome({ claude: true });
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-wave2-hidden-'));
  const cfgPath = path.join(cfgDir, 'hidden.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ projects: ['acme-api'] }));
  let app;
  try {
    app = await startApp({ home: fx.home, port: 0, notify: false, history: false, hiddenOverridePath: cfgPath });
    const snap = await get(app.port, '/api/snapshot');
    assert.equal(snap.status, 200);
    assert.equal(snap.body.sessions.length, 0, 'hidden project session never reaches the snapshot');
    assert.equal(snap.body.health.hidden.configured, 1);
    assert.equal(snap.body.health.hidden.projects?.length, undefined, 'health exposes no hidden names');
    const stats = await get(app.port, '/api/stats');
    assert.equal(stats.body.windows.today.calls, 0);
    const search = await get(app.port, '/api/search?q=health');
    assert.equal(search.status, 200);
    assert.equal(search.body.results.length, 0);
    const projects = await get(app.port, '/api/projects?range=7d');
    assert.equal(projects.body.projects.length, 0);
    await app.close();
    app = null;

    // Without the config the same fixture is visible (the filter, not the fixture, does the hiding).
    app = await startApp({ home: fx.home, port: 0, notify: false, history: false });
    const visible = await get(app.port, '/api/snapshot');
    assert.ok(visible.body.sessions.length >= 1);
    assert.ok(visible.body.sessions.some((s) => s.project === 'acme-api'));
  } finally {
    if (app) await app.close();
    await fx.cleanup();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('a cwd learned after first ingest still purges the hidden session everywhere', { timeout: 30_000 }, async () => {
  const fx = await makeFakeHome({ claude: true });
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-wave2-late-hidden-'));
  const cfgPath = path.join(cfgDir, 'hidden.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ paths: [CWD] }));
  const sid = fx.ids.claude;
  const t0 = Date.now() - 60_000;
  const iso = (ms) => new Date(ms).toISOString();
  // First version of the transcript has no cwd yet: hidden status cannot be decided at first ingest.
  fs.writeFileSync(
    fx.paths.claude,
    [
      { type: 'user', uuid: 'u1', sessionId: sid, timestamp: iso(t0), message: { role: 'user', content: 'early hidden marker alpha' } },
      {
        type: 'assistant', uuid: 'a1', requestId: 'req1', sessionId: sid, timestamp: iso(t0 + 1000),
        message: { id: 'msg_1', model: 'claude-sonnet-4-5', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'early hidden marker beta' }, { type: 'tool_use', id: 'toolu_1', name: 'Edit', input: { file_path: path.join(CWD, 'late.js'), old_string: 'a', new_string: 'b' } }], usage: { input_tokens: 10, output_tokens: 5 } },
      },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n',
  );
  let app;
  try {
    app = await startApp({ home: fx.home, port: 0, notify: false, history: false, hiddenOverridePath: cfgPath });
    const before = await get(app.port, '/api/snapshot');
    assert.ok(before.body.sessions.some((s) => s.id === sid), 'session without cwd is initially visible');
    const searchBefore = await get(app.port, '/api/search?q=early%20hidden%20marker');
    assert.ok(searchBefore.body.results.length >= 1);
    const todayBefore = await get(app.port, '/api/today');
    assert.ok(todayBefore.body.events.some((e) => e.sessionId === sid));
    assert.ok(JSON.stringify((await get(app.port, '/api/replay')).body).includes(sid));

    fs.appendFileSync(
      fx.paths.claude,
      JSON.stringify({
        type: 'user', uuid: 'u2', sessionId: sid, cwd: CWD, timestamp: iso(t0 + 2000),
        message: { role: 'user', content: 'now the cwd reveals the hidden project' },
      }) + '\n',
    );
    const until = async (fn, ms = 8000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (await fn()) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    };
    const gone = await until(async () => (await get(app.port, '/api/snapshot')).body.sessions.length === 0);
    assert.equal(gone, true, 'late hidden cwd removes the session from the snapshot');
    const after = await get(app.port, '/api/snapshot');
    assert.equal(after.body.sessions.length, 0);
    const searchAfter = await get(app.port, '/api/search?q=early%20hidden%20marker');
    assert.equal(searchAfter.body.results.length, 0);
    const statsAfter = await get(app.port, '/api/stats');
    assert.equal(statsAfter.body.windows.today.calls, 0);
    const archiveAfter = await get(app.port, '/api/archive?days=30');
    assert.equal(archiveAfter.body.sessions.length, 0);
    const todayAfter = await get(app.port, '/api/today');
    assert.equal(todayAfter.body.events.filter((e) => e.sessionId === sid).length, 0);
    assert.ok(!JSON.stringify((await get(app.port, '/api/replay')).body).includes(sid), 'replay frames are gone too');
  } finally {
    if (app) await app.close();
    await fx.cleanup();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('Curtain masks names and text in the new payloads', () => {
  const c = createCurtain();
  const today = c.maskToday({
    events: [{ type: 'session_started', project: 'secret-proj', title: 'secret title', sessionId: 'sid1' }],
    top: { project: 'secret-proj', model: 'model-a', harness: 'claude' },
  });
  assert.ok(!JSON.stringify(today).includes('secret-proj'));
  assert.ok(!JSON.stringify(today).includes('secret title'));

  const commits = c.maskCommits({ projects: [{ key: 'secret-proj#123456', name: 'secret-proj', branch: 'secret-branch', commits: [{ sha: 'a'.repeat(40), short: 'aaaaaaa', message: 'secret commit message', ref: 'secret-branch' }] }] });
  const ctext = JSON.stringify(commits);
  for (const leak of ['secret-proj', 'secret-branch', 'secret commit message']) assert.ok(!ctext.includes(leak), `commits leaked ${leak}`);

  const tests = c.maskTests({ projects: [{ project: 'secret-proj', lastTest: { kind: 'test', command: 'npm test -- secret', ok: true }, timeline: [{ command: 'pytest secret' }] }] });
  const ttext = JSON.stringify(tests);
  assert.ok(!ttext.includes('secret-proj') && !ttext.includes('secret'));

  const waste = c.maskWaste({ rows: { byProject: [{ name: 'secret-proj' }] }, stuck: { sessions: [] } });
  assert.ok(!JSON.stringify(waste).includes('secret-proj'));

  const tools = c.maskTools({ tools: [{ name: 'mcp__secret__query', mcp: 'secret' }], mcp: [{ server: 'secret' }] });
  const too = JSON.stringify(tools);
  assert.ok(!too.includes('secret'));

  const runs = c.maskRuns({ runs: [{ key: 'k', label: 'secret agent', phases: [{ title: 'secret phase', status: 'completed' }], phaseEconomics: { phases: [{ title: 'secret phase', durationMs: 1 }] } }] });
  assert.ok(!JSON.stringify(runs).includes('secret phase'));
});
