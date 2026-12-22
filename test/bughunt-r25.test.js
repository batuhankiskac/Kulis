import { test } from 'node:test';
import assert from 'node:assert/strict';

test('R28-01 timeline: an unstarted pending tool (started:false) does not put the axis at 1970', async () => {
  class N {
    constructor(t) { this.tag = t; this.attrs = {}; this.kids = []; this.dataset = {}; this.classList = { add() {} }; }
    setAttribute(k, v) { this.attrs[k] = v; } append(...k) { this.kids.push(...k); }
    set textContent(v) { this._t = v; } get textContent() { return this._t; }
    addEventListener() {} replaceChildren() {}
  }
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { createElementNS: (n, t) => new N(t), createElement: (t) => new N(t), createTextNode: (t) => ({ t }) };
  try {
    const { timelineChart, pendingNote } = await import('../web/views/timeline.js');
    const now = Date.UTC(2026, 11, 7, 12, 0, 0);
    const detail = { timeline: [{ ts: now - 60000, type: 'tool', text: 'a' }], pendingTool: { name: 'Bash', since: now - 30000, started: false }, exited: false };
    const r = timelineChart(detail, { startedAt: now - 120000, status: 'running' }, now);
    const pb = r.kids.find((k) => k.attrs?.class === 'tl-pending');
    assert.match(pb.kids[0].textContent, /for 30s/);
    assert.match(pendingNote(detail, now)?.textContent ?? '', /Waiting on Bash for 30s/);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'document', saved); else delete globalThis.document;
  }
});

test('R29-02 web/app.js: a stats/limits fetch answer does not overwrite a newer SSE frame', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(src, /async function refreshStats\(\) \{ const g = statsGen;[^\n]*g === statsGen/);
  assert.match(src, /async function refreshLimits\(\) \{ const g = limitsGen;[^\n]*g === limitsGen/);
  assert.match(src, /case 'stats': statsGen\+\+;/);
  assert.match(src, /case 'limits': if \(d && Array\.isArray\(d\.providers\)\) \{ limitsGen\+\+;/);
});

test('R30-01 native: a second start() while probing does not spawn a second server; a stray child does not tear down the page', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../native/KulisWindow.swift', import.meta.url), 'utf8');
  assert.match(src, /func start\(\) \{\n\s+if starting \{ return \}/);
  assert.match(src, /starting = true\n\s+probe\(port: port\) \{ alive in\n\s+self\.starting = false/);
  assert.match(src, /if self\.quitting \|\| self\.child !== proc \{ return \}/);
});

test('R31-01 markdown: a note of near-miss brackets/links parses in linear time', async () => {
  const { parse } = await import('../web/lib/md.js');
  const hostile = ['['.repeat(1999) + ']', '![a](b', '[a]('];
  for (const unit of hostile) {
    const text = unit.repeat(Math.ceil(400_000 / unit.length));
    const t0 = performance.now();
    parse(text);
    assert.ok(performance.now() - t0 < 1500, `${JSON.stringify(unit.slice(0, 8))} took ${Math.round(performance.now() - t0)} ms`);
  }
});

test('R32-05 markdown: unmatched "[" in prose (half-open intervals) does not cost later links', async () => {
  const { parse } = await import('../web/lib/md.js');
  const count = (t) => { let c = 0; const walk = (x) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object') { if (x.t === 'link') c++; Object.values(x).forEach(walk); } }; walk(t); return c; };
  const p = Array.from({ length: 200 }, (_, i) => `for x in [${i}, ${i + 1}) we use [ref](https://e.com/${i}) here`).join(' ');
  assert.equal(count(parse(p)), 200);
});

test('R46-01b the Brain view sends a single CJK character to the full-text search', async () => {
  const { searchable } = await import('../web/views/brain.js');
  assert.equal(searchable('猫'), true);
  assert.equal(searchable('a'), false);
  assert.equal(searchable('ab'), true);
});

test('R55-02: list children past the depth cap are kept as text, not dropped', async () => {
  const { parse } = await import('../web/lib/md.js');
  const src = Array.from({ length: 12 }, (_, k) => '  '.repeat(k) + '- level' + k).join('\n');
  const all = JSON.stringify(parse(src));
  for (let k = 0; k < 12; k++) assert.ok(all.includes('level' + k), 'level' + k);
});

test('R55-03: a stray [[ does not swallow the rest of the paragraph', async () => {
  const { parse } = await import('../web/lib/md.js');
  const tree = parse('Use x[[0] as index.\nSee [docs](https://e.com) and **bold**.\nAlso [[Note]].');
  const flat = JSON.stringify(tree);
  assert.match(flat, /"t":"wiki","target":"Note"/);
  assert.match(flat, /https:\/\/e\.com/);
  assert.ok(!/"target":"0\]/.test(flat), flat);
});

test('R56-01: an exited session shows no growing "Waiting on" note', async () => {
  const { pendingNote } = await import('../web/views/timeline.js');
  const now = Date.now();
  assert.equal(pendingNote({ exited: true, pendingTool: { name: 'Bash', since: now - 3 * 86400e3 } }, now), null);
});

test('R56-02: a clock stepped back does not mute ticker tool lines', async () => {
  const { createTicker } = await import('../web/lib/story.js');
  const t = createTicker({ toolGapMs: 1800 });
  const ev = { kind: 'tool', who: 'a', phrase: 'ran ls' };
  assert.equal(t.push(ev, 1e12), true);
  assert.equal(t.push(ev, 1e12 - 3600e3), true);
  assert.equal(t.push(ev, 1e12 - 3600e3 + 100), false, 'throttle still applies after the step');
});

test('R56-05: rejected [[ openers stay linear and an alias may contain ]', async () => {
  const { parse } = await import('../web/lib/md.js');
  for (const src of ['[[]'.repeat(40000) + ']]', '![[]'.repeat(40000) + ']]', '[[a|b]'.repeat(30000) + ']]']) {
    const t = Date.now();
    parse(src);
    assert.ok(Date.now() - t < 1500, 'parse took ' + (Date.now() - t) + ' ms');
  }
  const flat = JSON.stringify(parse('[[Note|alias ] x]] and [[Note|[x] y]] and ![[img.png|300]]'));
  assert.match(flat, /"alias":"alias \] x"/);
  assert.match(flat, /"alias":"\[x\] y"/);
  assert.match(flat, /"t":"embed","target":"img.png"/);
});

test('R58-01: the weekly card covers the span since firstDay, not the count of active days', async () => {
  const { cardModel } = await import('../web/views/weekly.js');
  const r = cardModel({ history: { days: 3, firstDay: '2026-01-01' }, windows: { d7: { tokens: 5, calls: 1 } } }).range;
  assert.match(String(r), /7/, String(r));
  const { fmtLocalDate } = await import('../web/lib/format.js');
  const twoDaysAgo = fmtLocalDate(Date.now() - 2 * 86400e3);
  assert.match(String(cardModel({ history: { days: 1, firstDay: twoDaysAgo }, windows: { d7: {} } }).range), /3/);
});

test('R58-02: an unpriced cell with calls is not drawn as no activity in the cost heat map', async () => {
  const { buildHeat, cellLevel } = await import('../web/lib/heatmap.js');
  const g = buildHeat({ days: 7, from: '2026-12-02', projects: ['a'], models: ['m'], rows: [[0, 3, 0, 0, 5000, 0, 2]] }, { metric: 'usd' });
  assert.equal(cellLevel(g.cells[0][3], g.max), 1);
  assert.equal(cellLevel(g.cells[0][4], g.max), 0);
});

test('R73-02: a timeline spanning days labels its ticks with the day', async () => {
  const { timelineChart } = await import('../web/views/timeline.js');
  const now = Date.parse('2026-12-08T10:00:00Z');
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const mk = (t) => ({ tag: t, kids: [], attrs: {}, textContent: '', append(...c) { this.kids.push(...c); }, setAttribute(k, v) { this.attrs[k] = v; }, style: { setProperty() {} }, classList: { add() {} } });
  globalThis.document = { createElementNS: (_, t) => mk(t), createElement: mk, createTextNode: (t) => ({ textContent: String(t) }) };
  try {
    const root = timelineChart({ timeline: [{ ts: now - 96 * 3_600_000, type: 'user' }, { ts: now - 60_000, type: 'message' }] }, { status: 'idle', startedAt: now - 96 * 3_600_000 }, now);
    const labels = []; const walk = (n) => { for (const k of n.kids || []) { if (k.tag === 'text' && k.attrs.class === 'axis' && /\d\d:\d\d/.test(k.textContent)) labels.push(k.textContent); walk(k); } }; walk(root);
    assert.ok(labels.length >= 3, labels.join('|'));
    assert.equal(new Set(labels).size, labels.length, labels.join('|'));
  } finally { if (saved) Object.defineProperty(globalThis, 'document', saved); else delete globalThis.document; }
});

import fsR78 from 'node:fs';

// ---- R82 ----
test('R82-01 the weekly card ranks top models by tokens, so an unpriced heavy model is kept', async () => {
  const { cardModel } = await import('../web/views/weekly.js');
  const m = cardModel({ windows: { d7: { tokens: 1e7, apiEquivalentUsd: 0.5, calls: 5 } }, byWindow: { d7: { model: [
    { name: 'claude-sonnet-4', tokens: 100, apiEquivalentUsd: 0.01 },
    { name: 'claude-haiku-4', tokens: 50, apiEquivalentUsd: 0.005 },
    { name: 'x', tokens: 80, apiEquivalentUsd: 0.004 },
    { name: 'big-unpriced-model', tokens: 9e6, apiEquivalentUsd: null },
  ] } } });
  assert.deepEqual(m.models.map((x) => x.tokens), [9e6, 100, 80]);
});

// ---- R83 ----
test('R83-01 the macOS app treats --port=N like --port N (own server, no --port 0 override)', () => {
  const src = fsR78.readFileSync(new URL('../native/KulisWindow.swift', import.meta.url), 'utf8');
  assert.match(src, /let has = \{ \(f: String\) in extra\.contains\(where: \{ \$0 == f \|\| \$0\.hasPrefix\(f \+ "="\) \}\) \}/);
  assert.match(src, /let wantsOwn = has\("--demo"\) \|\| has\("--port"\) \|\| has\("--vault"\)/);
  assert.match(src, /if !has\("--port"\) && \(alive \|\| self\.portBusy\(port\)\)/);
  assert.doesNotMatch(src, /extra\.contains\("--port"\)/);
});

test('R85-02 the stats view keeps the cache line across a metric toggle and lists an unpriced harness', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../web/views/stats.js', import.meta.url), 'utf8');
  assert.match(src, /const line = cacheLine\(lastModels\);\n    if \(line\) body\.append\(line\);\n  \}/, 'draw() itself appends the cache line');
  assert.match(src, /update\(s, models\) \{ if \(!s\) return; last = s; lastModels = models; draw\(s\); \}/);
  assert.match(src, /const hs = entries\(s\.by\?\.harness\)\.filter\(\(e\) => e\.tokens > 0 \|\| e\.api > 0\);/);
});

// ---- R90 ----
test('R90-01 the value multiple never reads 0.0x for real usage nor 10.0x for 9.96', async () => {
  const { fmtMultiple } = await import('../web/lib/limits.js');
  assert.equal(fmtMultiple(0.01), '<0.1');
  assert.equal(fmtMultiple(0), '0.0');
  assert.equal(fmtMultiple(9.96), '10');
  assert.equal(fmtMultiple(2.34), '2.3');
  assert.equal(fmtMultiple(12.6), '13');
  const src = fsR78.readFileSync(new URL('../web/views/limits.js', import.meta.url), 'utf8');
  assert.match(src, /\$\{fmtMultiple\(mult\)\}× plan price/);
});

test('R94-02 code spans close on an equal-length run, in linear time for distinct run lengths', async () => {
  const { parse } = await import('../web/lib/md.js');
  const N = 1400;
  const t = Array.from({ length: N }, (_, i) => '`'.repeat(N - i)).join(' ');
  const t0 = performance.now();
  parse(t);
  assert.ok(performance.now() - t0 < 1000, `${Math.round(performance.now() - t0)} ms`); // was ~50 s
  const inl = parse('a ``b ` c`` d `e`')[0].inline;
  assert.deepEqual(inl.filter((x) => x.t === 'code').map((x) => x.v), ['b ` c', 'e']);
});

test('R94-03 the brain view memoizes note resolution per catalog', () => {
  const src = fsR78.readFileSync(new URL('../web/views/brain.js', import.meta.url), 'utf8');
  assert.match(src, /if \(resolved\.has\(k\)\) return resolved\.get\(k\);/);
  assert.match(src, /imgPaths = new Set\(\); resolved = new Map\(\);/);
});
