// Pure share-card models, canvas rendering, Markdown/JSON exports and local text download.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sessionCardModel, dayCardModel, drawSessionCard, drawDayCard,
  sessionMarkdown, sessionJson, dayMarkdown, dayJson, downloadText, eventLabel,
} from '../web/lib/export.js';

const NOW = 1_800_000_000_000;

const SESSION = {
  id: 'sess-12345678', title: 'Refactor secret billing flow', project: 'private-repo', cwd: '/work/secret/work/private-repo',
  harness: 'claude', model: 'claude-sonnet-4-5-20250929', provider: 'anthropic', status: 'finished',
  startedAt: NOW - 125_000, lastActivityAt: NOW,
  tokens: { in: 1200, out: 300, cacheRead: 4000, cacheWrite: 500 },
  cost: { basis: 'notional', apiEquivalentUsd: 1.25, billedUsd: 0, partial: true },
  speed: { tps: 84.4, basis: 'measured', ttftMs: 420 },
  cache: { ratio: 0.625, savedUsd: 0.5 },
  ctx: { tokens: 80_000, pct: 40, window: 200_000, level: 'ok' },
  children: ['a', 'b'], stuck: { reason: 'repeat', since: NOW - 1000 }, attention: { kind: 'permission', since: NOW - 500, tool: 'bash' },
  activity: [{ ts: NOW, type: 'tool', text: 'SECRET activity line with args --token=abc' }],
  progress: { done: 2, total: 5, current: 'SECRET phase', source: 'workflow', subagents: { running: 1, finished: 3 } },
  errors: { count: 2, recent: [{ status: 500, text: 'raw error secret' }] },
};

const DETAIL = {
  files: [{ path: '/work/secret/work/private-repo/src/secret-billing.js', edits: 3, sub: 1 }],
  filesMore: 1,
  vaultNotes: [{ path: 'Private/Secret Plan.md', edits: 2 }],
  timeline: [{ ts: NOW, type: 'message', text: 'SECRET transcript text' }],
  stuckLast: { reason: 'error', since: NOW - 5000, until: NOW - 1000, tool: 'Bash', episodes: 2, active: false },
};

const TODAY = {
  generatedAt: NOW, day: '2026-12-19',
  events: [
    { id: 'e1', type: 'session_started', ts: NOW - 60_000, sessionId: 'sess-1', harness: 'claude', project: 'private-repo', model: 'claude-sonnet-4-5-20250929', title: 'SECRET event title' },
    { id: 'e2', type: 'alert', ts: NOW - 30_000, level: 'warn', alertKind: 'budget' },
    { id: 'e3', type: 'record', ts: NOW - 20_000, recordName: 'longestSession', value: 3600000 },
    { id: 'e4', type: 'waiting_resolved', ts: NOW - 10_000, waitKind: 'permission', waitMs: 5000 },
  ],
  summary: { started: 2, finished: 1, waitingStarted: 1, waitingResolved: 1, alerts: 3, records: 1 },
  totals: {
    sessions: 4,
    tokens: { in: 10, out: 5, cacheRead: 2, cacheWrite: 1 },
    apiEquivalentUsd: 1.25, billedUsd: null, partial: true,
  },
  top: { model: 'claude-sonnet-4-5-20250929', harness: 'claude', project: 'private-repo' },
};

test('sessionCardModel is anonymous and carries metrics with unknown cost as null/unpriced', () => {
  const m = sessionCardModel(SESSION, DETAIL);
  assert.equal(m.kind, 'session');
  assert.equal(m.anonymous, true);
  assert.equal(m.harness, 'claude');
  assert.equal(m.model, 'claude-sonnet-4-5-20250929');
  assert.equal(m.durationMs, 125_000);
  assert.equal(m.tokensTotal, 6000);
  assert.equal(m.filesEdited, 2);
  assert.equal(m.subagents, 2);
  assert.deepEqual(m.cost, { basis: 'notional', apiEquivalentUsd: 1.25, billedUsd: 0, partial: true });
  assert.equal(m.contextPct, 40);
  assert.equal(m.cacheRatio, 0.625);
  assert.equal(m.speedTps, 84.4);
  assert.equal(m.stuck, 'repeat');
  const text = JSON.stringify(m);
  for (const secret of ['Refactor', 'private-repo', '/work/secret', 'secret-billing', 'Secret Plan', 'sess-12345678']) {
    assert.ok(!text.includes(secret), `anonymous card model leaked ${secret}`);
  }

  const unpriced = sessionCardModel({
    ...SESSION, cost: { basis: 'unpriced', apiEquivalentUsd: 0, billedUsd: 0, partial: true }, speed: { tps: NaN }, cache: null, ctx: null,
    children: undefined, stuck: null, attention: null,
  }, null);
  assert.deepEqual(unpriced.cost, { basis: 'unpriced', apiEquivalentUsd: null, billedUsd: null, partial: true });
  assert.equal(unpriced.speedTps, null);
  assert.equal(unpriced.cacheRatio, null);
  assert.equal(unpriced.contextPct, null);
  assert.equal(unpriced.filesEdited, null);
  assert.equal(unpriced.subagents, null);
  // Garbage input stays safe.
  const empty = sessionCardModel(null, undefined);
  assert.equal(empty.durationMs, null);
  assert.equal(empty.cost.basis, null);
  assert.equal(sessionCardModel({ tokens: {} }, null).tokensTotal, 0);
});

test('dayCardModel uses /api/today totals/summary/top and never exposes project or event titles', () => {
  const m = dayCardModel(TODAY);
  assert.equal(m.kind, 'day');
  assert.equal(m.day, '2026-12-19');
  assert.deepEqual(m.counts, { started: 2, finished: 1, waitingStarted: 1, waitingResolved: 1, alerts: 3, records: 1 });
  assert.equal(m.events, 4);
  assert.deepEqual(m.totals, { sessions: 4, tokensTotal: 18, apiEquivalentUsd: 1.25, billedUsd: null, partial: true });
  assert.deepEqual(m.top, { model: 'claude-sonnet-4-5-20250929', harness: 'claude' });
  const text = JSON.stringify(m);
  for (const secret of ['SECRET', 'private-repo', 'sess-1']) assert.ok(!text.includes(secret), `day card model leaked ${secret}`);

  const fallback = dayCardModel({ generatedAt: NOW, events: TODAY.events, summary: {} });
  assert.equal(fallback.day, new Date(NOW).toLocaleDateString('sv-SE'), 'falls back to local date from generatedAt');
  assert.equal(fallback.top.model, 'claude-sonnet-4-5-20250929');
  assert.equal(fallback.top.harness, 'claude');
  assert.equal(fallback.counts.started, null);
  assert.equal(fallback.totals.tokensTotal, null);
  assert.equal(dayCardModel(null).day, null);
});

function fakeCtx() {
  const calls = [];
  return {
    calls,
    fillStyle: '', strokeStyle: '', font: '', textBaseline: '', lineWidth: 1,
    fillRect(...a) { calls.push(['fillRect', ...a]); },
    strokeRect(...a) { calls.push(['strokeRect', ...a]); },
    fillText(t, x, y) { calls.push(['fillText', t, x, y]); },
    measureText(s) { return { width: String(s).length * 10 }; },
  };
}

test('drawSessionCard/drawDayCard use 1200x630, guard missing contexts, and draw no secrets', () => {
  assert.equal(drawSessionCard(null, null), false);
  assert.equal(drawSessionCard({ getContext: () => null }, null), false);
  assert.equal(drawDayCard({}, null), false);

  const ctx = fakeCtx();
  const canvas = { width: 0, height: 0, getContext: (type) => (type === '2d' ? ctx : null) };
  const model = sessionCardModel(SESSION, DETAIL);
  assert.equal(drawSessionCard(canvas, model), true);
  assert.equal(canvas.width, 1200);
  assert.equal(canvas.height, 630);
  const texts = ctx.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
  assert.ok(texts.some((t) => /Session/.test(t)));
  assert.ok(texts.some((t) => /sonnet-4-5/.test(t)));
  assert.ok(texts.some((t) => /notional|API-equiv|\$1\.25/.test(t)) || texts.some((t) => /Cost/.test(t)));
  const joined = texts.join(' | ');
  for (const secret of ['Refactor', 'private-repo', 'secret-billing', 'Secret Plan', 'sess-12345678', 'SECRET']) {
    assert.ok(!joined.includes(secret), `drawn card leaked ${secret}`);
  }

  const ctx2 = fakeCtx();
  const canvas2 = { width: 0, height: 0, getContext: () => ctx2 };
  assert.equal(drawDayCard(canvas2, dayCardModel(TODAY)), true);
  assert.equal(canvas2.width, 1200);
  assert.equal(canvas2.height, 630);
  const texts2 = ctx2.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]).join(' | ');
  assert.match(texts2, /2026-12-19/);
  assert.match(texts2, /Started|Finished|Tokens/);
  for (const secret of ['SECRET', 'private-repo', 'sess-1']) assert.ok(!texts2.includes(secret), `drawn day card leaked ${secret}`);
  // A ctx with only fillRect must not throw (all ctx calls are guarded).
  assert.equal(drawDayCard({ getContext: () => ({}) }, dayCardModel(TODAY)), true);
});

// The totals of a day whose calls were all unpriced: billedUsd is a plain sum on the server, so it is 0, not null.
const UNPRICED_DAY = { sessions: 1, tokens: { in: 10, out: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, apiEquivalentUsd: null, billedUsd: 0, partial: false };
const drawnDay = (totals) => {
  const ctx = fakeCtx();
  drawDayCard({ getContext: () => ctx }, dayCardModel({ ...TODAY, totals }));
  return ctx.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]).join(' | ');
};

test('day card: a day with only unpriced calls reads "unpriced", never $0.00 billed', () => {
  assert.match(drawnDay(UNPRICED_DAY), /Today cost \| unpriced \| unknown, not zero/);
  assert.match(drawnDay({ ...UNPRICED_DAY, billedUsd: 0.4 }), /Today cost \| \$0\.40 \| billed/);
  assert.match(drawnDay({ ...UNPRICED_DAY, apiEquivalentUsd: 2, billedUsd: 0.4, partial: true }), /Today cost \| \$2\.00\+ \| API-equiv\./);
  assert.match(drawnDay(undefined), /Today cost \| — \| unknown/);
});

test('sessionMarkdown/sessionJson summarize visible fields without transcript, tool args or raw paths', () => {
  const md = sessionMarkdown(SESSION, DETAIL);
  assert.match(md, /^# Refactor secret billing flow/);
  assert.match(md, /Project.*private-repo/);
  assert.match(md, /Claude Code/);
  assert.match(md, /sonnet-4-5/);
  assert.match(md, /API-equivalent \$1\.25 \(partial, lower bound\)/);
  assert.match(md, /secret-billing\.js \(×3\)/);
  assert.match(md, /Private\/Secret Plan\.md/);
  for (const forbidden of ['SECRET activity', 'SECRET transcript', 'raw error secret', '--token=abc', '/work/secret/work']) {
    assert.ok(!md.includes(forbidden), `markdown leaked ${forbidden}`);
  }

  const obj = JSON.parse(sessionJson(SESSION, DETAIL));
  assert.equal(obj.v, 1);
  assert.equal(obj.kind, 'session');
  assert.equal(obj.title, SESSION.title);
  assert.equal(obj.tokens.total, 6000);
  assert.equal(obj.cost.basis, 'notional');
  assert.equal(obj.files[0].name, 'secret-billing.js', 'only the basename survives');
  assert.equal(obj.filesEdited, 2);
  assert.equal(obj.stuckLast.reason, 'error');
  assert.deepEqual(obj.progress, { done: 2, total: 5, source: 'workflow', agents: { running: 1, finished: 3 } });
  assert.equal(obj.attention.tool, undefined, 'attention tool name is not exported');
  const json = JSON.stringify(obj);
  for (const forbidden of ['SECRET activity', 'SECRET transcript', 'raw error secret', '/work/secret/work']) {
    assert.ok(!json.includes(forbidden), `JSON leaked ${forbidden}`);
  }
  // Unpriced cost is explicit, never $0.
  const unpriced = JSON.parse(sessionJson({ ...SESSION, cost: { basis: 'unpriced', apiEquivalentUsd: 0, billedUsd: 0 } }, null));
  assert.equal(unpriced.cost.apiEquivalentUsd, null);
  assert.match(sessionMarkdown({ ...SESSION, cost: { basis: 'unpriced' } }, null), /unpriced \(unknown, not zero\)/);
  // Bounded lists and strings.
  const many = { files: Array.from({ length: 50 }, (_, i) => ({ path: `/x/f${i}.js`, edits: 1 })), filesMore: 10 };
  const bounded = JSON.parse(sessionJson({ ...SESSION, title: 'T'.repeat(500) }, many));
  assert.equal(bounded.files.length, 20);
  assert.equal(bounded.filesEdited, 60);
  assert.ok(bounded.title.length <= 200);
  // Garbage never throws.
  assert.equal(typeof sessionMarkdown(null, null), 'string');
  assert.equal(JSON.parse(sessionJson(null, null)).kind, 'session');
});

test('dayMarkdown/dayJson export summary, totals, top names and bounded visible events', () => {
  const md = dayMarkdown(TODAY);
  assert.match(md, /^# Today — 2026-12-19/);
  assert.match(md, /Started: 2/);
  assert.match(md, /Finished: 1/);
  assert.match(md, /Alerts: 3/);
  assert.match(md, /Records: 1/);
  assert.match(md, /Sessions: 4/);
  assert.match(md, /Tokens: 18|Tokens: 18/);
  assert.match(md, /API-equivalent cost: \$1\.25\+/);
  assert.match(md, /Top model: sonnet-4-5/);
  assert.match(md, /Top harness: Claude Code/);
  assert.match(md, /Session started SECRET event title/);
  assert.match(md, /Alert \[warn\] budget/);
  assert.match(md, /Record longestSession = 3600000/);
  assert.match(md, /Waiting resolved permission waited 5s/);
  assert.equal(eventLabel('session_started'), 'Session started');
  assert.equal(eventLabel('weird'), 'weird');

  const obj = JSON.parse(dayJson(TODAY));
  assert.equal(obj.v, 1);
  assert.equal(obj.kind, 'day');
  assert.equal(obj.day, '2026-12-19');
  assert.deepEqual(obj.summary, TODAY.summary);
  assert.equal(obj.totals.tokens.total, 18);
  assert.equal(obj.totals.sessions, 4);
  assert.deepEqual(obj.top, { model: 'claude-sonnet-4-5-20250929', harness: 'claude' });
  assert.equal(obj.events.length, 4);
  assert.equal(obj.events.find((e) => e.id === 'e1').project, 'private-repo');

  const big = { ...TODAY, events: Array.from({ length: 500 }, (_, i) => ({ id: `e${i}`, type: 'alert', ts: NOW - i, level: 'info', alertKind: 'x'.repeat(300) })) };
  const bounded = JSON.parse(dayJson(big));
  assert.equal(bounded.events.length, 300, 'event list is bounded');
  assert.ok(bounded.events[0].alertKind.length <= 120);
  assert.equal(dayMarkdown(null).includes('No events recorded today.'), true);
});

test('downloadText feature detection, safe filename and local-only Blob URL flow', () => {
  const saved = ['document', 'URL', 'setTimeout'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  try {
    delete globalThis.document;
    assert.equal(downloadText('a.md', 'x'), false);

    const anchors = [];
    globalThis.document = {
      body: { append(a) { this.last = a; } },
      createElement(tag) {
        const a = { tag, href: '', download: '', rel: '', click() { a.clicked = true; }, remove() { a.removed = true; } };
        anchors.push(a);
        return a;
      },
    };
    let revoked = null;
    const OriginalURL = globalThis.URL;
    globalThis.URL = class extends OriginalURL {
      static createObjectURL(blob) { globalThis.__blob = blob; return 'blob:local'; }
      static revokeObjectURL(url) { revoked = url; }
    };
    let scheduled = null;
    globalThis.setTimeout = (fn, ms) => { scheduled = { fn, ms }; return { unref() {} }; };
    assert.equal(downloadText('../weird/name.md', '# hi', 'text/markdown;charset=utf-8'), true);
    const a = anchors[0];
    assert.equal(a.href, 'blob:local');
    assert.equal(a.download, 'weird-name.md', 'path separators are stripped from the filename');
    assert.equal(a.clicked, true);
    assert.equal(a.removed, true);
    assert.equal(globalThis.__blob.type, 'text/markdown;charset=utf-8');
    assert.equal(scheduled.ms, 10_000);
    scheduled.fn();
    assert.equal(revoked, 'blob:local');
    delete globalThis.__blob;
  } finally {
    for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  }
});
