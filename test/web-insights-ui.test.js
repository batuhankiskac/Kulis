// Conflict / stuck badges, search highlighting and debounce, provider-status chip, and static asset guards for the new UI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { badgesOf, needsUser, countNeedingUser } from '../web/lib/attention.js';
import { highlight, debounce, cleanRanges } from '../web/lib/search.js';

const WEB = join(import.meta.dirname, '..', 'web');
const NOW = 1_800_000_000_000;

test('badgesOf: stuck and conflict badges carry the reason; finished sessions get none', () => {
  const s = { id: 'a', status: 'running', stuck: { reason: 'repeat', since: NOW - 5 * 60_000 }, conflicts: [{ peer: 'b', path: '~/proj/src/store.js', lastTs: NOW }] };
  const b = badgesOf(s, NOW);
  assert.deepEqual(b.map((x) => x.kind), ['stuck', 'conflict']);
  assert.match(b[0].text, /Stuck.*same tool call/);
  assert.match(b[0].title, /5m/);
  assert.match(b[1].text, /Conflict.*store\.js/);
  assert.match(b[1].title, /~\/proj\/src\/store\.js/);
  assert.deepEqual(badgesOf({ ...s, status: 'finished' }, NOW), []);
  assert.deepEqual(badgesOf({ status: 'running' }, NOW), []);
  assert.deepEqual(badgesOf(null, NOW), []);
  assert.match(badgesOf({ status: 'running', stuck: { reason: 'error', since: NOW } }, NOW)[0].text, /same error/);
  assert.match(badgesOf({ status: 'running', stuck: { reason: 'burn', since: NOW } }, NOW)[0].text, /no edits/);
  assert.match(badgesOf({ status: 'running', conflicts: [{ path: 'a' }, { path: 'b' }] }, NOW)[0].text, /2 conflicts/);
});

test('badges are hints: they never make a session "need you"', () => {
  const s = { id: 'a', status: 'running', attention: null, stuck: { reason: 'repeat', since: NOW }, conflicts: [{ peer: 'b' }] };
  assert.equal(needsUser(s), false);
  assert.equal(countNeedingUser(new Map([['a', s]])), 0);
});

test('highlight escapes everything and wraps ranges in <mark>', () => {
  assert.equal(highlight('hello world', [[0, 5]]), '<mark>hello</mark> world');
  assert.equal(highlight('a<b>&"c', []), 'a&lt;b&gt;&amp;&quot;c');
  assert.equal(highlight('x <script>alert(1)</script>', [[2, 10]]), 'x <mark>&lt;script&gt;</mark>alert(1)&lt;/script&gt;');
  assert.equal(highlight('abcdef', [[4, 9], [0, 2], [1, 3]]), '<mark>abc</mark>d<mark>ef</mark>', 'sorted, merged, clamped');
  assert.equal(highlight('abc', [[2, 1], [NaN, 2], 'x', null, [-5, 0]]), 'abc', 'bad ranges are dropped');
  assert.equal(highlight(null, null), '');
  assert.doesNotMatch(highlight('<img src=x onerror=alert(1)>', [[0, 4]]), /<img/);
  assert.deepEqual(cleanRanges([[1, 3], [2, 6]], 4), [[1, 4]]);
});

test('debounce keeps only the last call, cancel and flush work', async () => {
  const calls = [];
  const d = debounce((x) => calls.push(x), 20);
  d(1); d(2); d(3);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(calls, [3]);
  d(4); d.cancel();
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(calls, [3]);
  d(5); d.flush();
  assert.deepEqual(calls, [3, 5]);
});

test('statusChip / incidentList: level colours, clipping, null when nothing known', async () => {
  const saved = globalThis.document;
  const mk = (tag) => { const n = { tag, children: [], className: '', style: {}, title: '', append(...c) { this.children.push(...c); }, set textContent(v) { this._t = String(v); this.children = []; }, get textContent() { return (this._t ?? '') + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }, setAttribute() {}, addEventListener() {} }; return n; };
  globalThis.document = { createElement: mk, createElementNS: (_, t) => mk(t) };
  try {
    const { statusChip, incidentList } = await import('../web/views/models.js');
    assert.equal(statusChip(null), null);
    assert.equal(statusChip(undefined), null);
    const ok = statusChip({ indicator: 'none', description: 'All Systems Operational', incidents: [] }, NOW);
    assert.match(ok.className, /st-ok/);
    assert.match(ok.textContent, /operational/);
    const bad = statusChip({ indicator: 'major', description: 'x'.repeat(500), incidents: [{ name: 'a' }], fetchedAt: NOW - 60_000 }, NOW);
    assert.match(bad.className, /st-bad/);
    assert.ok(bad.textContent.length < 100);
    assert.match(bad.title, /1 open incident/);
    assert.equal(incidentList(null), null);
    assert.equal(incidentList({ anthropic: { incidents: [] } }), null);
    const ul = incidentList({ anthropic: { incidents: [{ name: 'Elevated errors', status: 'investigating', impact: 'minor', updatedAt: NOW - 120_000 }] } }, NOW);
    assert.match(ul.textContent, /anthropic.*Elevated errors.*investigating/);
  } finally { globalThis.document = saved; }
});

test('new UI assets: no remote origins, no pill radii, wiring present in index.html', () => {
  const read = (f) => readFileSync(join(WEB, f), 'utf8');
  for (const f of ['views/projects.js', 'lib/search.js', 'lib/limits.js', 'lib/attention.js', 'stage.js', 'app.js', 'views/limits.js', 'views/health.js', 'views/models.js', 'index.html']) {
    assert.doesNotMatch(read(f).replace(/http:\/\/www\.w3\.org\/2000\/svg/g, ''), /https?:\/\//, f);
  }
  const css = read('styles.css');
  const block = css.slice(css.indexOf('top-bar limit gauge'));
  assert.ok(block.length > 500);
  assert.doesNotMatch(block, /border-radius:\s*(9|[1-9]\d)+px|border-radius:\s*50%/);
  const html = read('index.html');
  for (const id of ['data-view="projects"', 'id="view-projects"', 'id="top-limit"', 'id="search"', 'id="search-results"', 'id="stage-replay"']) assert.ok(html.includes(id), id);
  assert.match(read('app.js'), /'projects'/);
});
