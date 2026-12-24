// Score view: event log, row selection, layout geometry and the renderer's frame policy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEventLog, scoreRows, scoreTicks, layoutScore, hitNote, hitRow, WINDOWS, EVENT_CAP, MAX_PAN_MS, coarseEvents } from '../web/lib/score.js';
import { createScore } from '../web/views/score.js';

const NOW = 1_800_000_000_000;
const S = (id, o = {}) => ({ id, harness: 'claude', title: 'task ' + id, model: 'claude-x', status: 'running', startedAt: NOW - 120_000, lastActivityAt: NOW - 1000, parentId: null, attention: null, activity: [], children: [], ...o });
const M = (...list) => new Map(list.map((s) => [s.id, s]));
const tool = (ago, text = 'Read /a/b.js') => ({ ts: NOW - ago, type: 'tool', text });

test('event log: merges without duplicates, sorts late arrivals, caps, ignores garbage', () => {
  const log = createEventLog({ cap: 5 });
  assert.equal(log.add('a', [tool(3000), tool(1000), tool(2000, 'Bash ls')]), 3);
  assert.equal(log.add('a', [tool(3000), tool(1000)]), 0, 'same items again add nothing');
  assert.deepEqual(log.get('a').map((e) => NOW - e.ts), [3000, 2000, 1000]);
  assert.deepEqual(log.get('a').map((e) => e.cat), ['read', 'shell', 'read']);
  assert.equal(log.add('a', [null, { ts: 'x', type: 'tool' }, { ts: NOW, type: 'weird' }, { ts: NaN, type: 'tool' }]), 0);
  assert.equal(log.add(42, [tool(1)]), 0); assert.equal(log.add('a', 'nope'), 0);
  log.add('a', [tool(900), tool(800), tool(700), { ts: NOW - 600, type: 'user', text: 'hi' }]);
  assert.equal(log.get('a').length, 5, 'capped');
  assert.equal(log.get('a')[0].ts, NOW - 1000, 'the oldest were dropped');
  assert.equal(log.get('a').at(-1).cat, 'user');
  assert.equal(log.add('a', [tool(3000)]), 1, 'a dropped event may come back; it is not remembered forever');
  assert.deepEqual(log.get('missing'), []);
  log.add('b', [tool(1)]); log.prune(new Set(['b']));
  assert.equal(log.has('a'), false); assert.equal(log.size, 1);
  assert.ok(EVENT_CAP >= 100);
});

test('rows: who is on the score, children under their parent, stable order, cap keeps who waits on you', () => {
  const win = { now: NOW, tStart: NOW - 300_000, tEnd: NOW };
  const sessions = M(
    S('old', { status: 'finished', startedAt: NOW - 9e6, lastActivityAt: NOW - 8e6 }),
    S('idle', { status: 'idle', startedAt: NOW - 9e6, lastActivityAt: NOW - 7e6 }),
    S('root2', { startedAt: NOW - 50_000 }),
    S('root1', { startedAt: NOW - 200_000 }),
    S('kidB', { parentId: 'root1', startedAt: NOW - 30_000 }),
    S('kidA', { parentId: 'root1', startedAt: NOW - 60_000, status: 'finished', lastActivityAt: NOW - 40_000 }),
    S('orphan', { parentId: 'gone', startedAt: NOW - 10_000 }),
    S('wait', { status: 'waiting', startedAt: NOW - 9e6, lastActivityAt: NOW - 6e6, attention: { kind: 'input', since: NOW - 6e6 } }),
  );
  const { rows, hidden } = scoreRows(sessions, win);
  assert.deepEqual(rows.map((r) => r.s.id), ['wait', 'root1', 'kidA', 'kidB', 'root2', 'orphan']);
  assert.deepEqual(rows.map((r) => r.depth), [0, 0, 1, 1, 0, 0]);
  assert.equal(rows[2].parent, 'root1'); assert.equal(hidden, 0);
  const capped = scoreRows(sessions, { ...win, maxRows: 3 });
  assert.equal(capped.rows.length, 3); assert.equal(capped.hidden, 3); assert.equal(capped.total, 6); assert.equal(capped.offset, 0);
  assert.deepEqual(scoreRows(sessions, { ...win, maxRows: 3, offset: 2 }).rows.map((r) => r.s.id), ['kidA', 'kidB', 'root2'], 'the offset scrolls through the rows');
  assert.equal(scoreRows(sessions, { ...win, maxRows: 3, offset: 99 }).offset, 3, 'the offset stops at the last page');
  assert.equal(scoreRows(sessions, { ...win, maxRows: 3, offset: -5 }).offset, 0);
  // Rows with nothing to show in the stretch are left out first; a shown child keeps its quiet parent.
  const fin = M(...[...sessions.values()].map((s) => ({ ...s, status: s.status === 'running' ? 'finished' : s.status })));
  const busy = scoreRows(fin, { ...win, maxRows: 3, played: (id) => id === 'kidA' });
  assert.deepEqual(busy.rows.map((r) => r.s.id), ['wait', 'root1', 'kidA']); assert.equal(busy.hidden, 0); assert.equal(busy.total, 3); assert.equal(busy.quiet, 3);
  const filled = scoreRows(fin, { ...win, maxRows: 5, played: (id) => id === 'kidA' });
  assert.equal(filled.rows.length, 5, 'free slots are filled with the most recently active quiet rows'); assert.equal(filled.quiet, 1);
  // Looking back in time: whoever was alive across that stretch; nobody counts as "running now" in the past.
  const past = scoreRows(sessions, { now: NOW, tStart: NOW - 8.2e6, tEnd: NOW - 7.9e6 });
  assert.deepEqual(past.rows.map((r) => r.s.id), ['idle', 'old', 'wait']);
  assert.deepEqual(scoreRows(sessions, { now: NOW, tStart: NOW - 9.9e6, tEnd: NOW - 9.5e6 }).rows, [], 'before anyone started');
  // A quiet parent is pulled in by its child; cycles and garbage do not hang or throw.
  const pulled = scoreRows(M(S('p', { status: 'idle', lastActivityAt: NOW - 9e6, startedAt: NOW - 9e6 }), S('c', { parentId: 'p' })), win);
  assert.deepEqual(pulled.rows.map((r) => r.s.id), ['p', 'c']);
  const loop = scoreRows(M(S('x', { parentId: 'y' }), S('y', { parentId: 'x' }), S('self', { parentId: 'self' })), win);
  assert.equal(loop.rows.length, 3);
  assert.deepEqual(scoreRows(null, win).rows, []);
  assert.deepEqual(scoreRows(M({ id: 5 }, { id: 'nostart' }), win).rows, []);
});

test('layout: notes sit on their row at their time; hand-offs, waiting bands, ticks and the now line', () => {
  const log = createEventLog();
  const sessions = M(
    S('root', { startedAt: NOW - 600_000 }),
    S('kid', { parentId: 'root', startedAt: NOW - 150_000, status: 'finished', lastActivityAt: NOW - 30_000 }),
    S('wait', { status: 'waiting', startedAt: NOW - 400_000, attention: { kind: 'permission', since: NOW - 60_000, tool: 'bash' } }),
  );
  log.add('root', [tool(400_000), tool(150_000, 'Agent review'), tool(0, 'Edit /x/y.js')]);
  log.add('kid', [tool(100_000), tool(60_000)]);
  const L = layoutScore({ sessions, log, now: NOW, windowMs: 300_000, W: 1000, H: 400 });
  assert.deepEqual(L.rows.map((r) => r.id), ['root', 'kid', 'wait']);
  assert.equal(L.notes.length, 4, 'the note from before the window is not drawn');
  const last = L.notes.find((n) => n.ev.ts === NOW);
  assert.equal(Math.round(last.x), Math.round(L.x1)); assert.ok(L.notes.every((n) => n.y === L.rows.find((r) => r.id === n.id).y), 'every dot sits on its agent line');
  assert.ok(L.rowH <= 72);
  assert.equal(last.cat, 'edit');
  const mid = L.notes.find((n) => n.ev.ts === NOW - 150_000);
  assert.ok(Math.abs(mid.x - (L.x0 + L.x1) / 2) < 1, 'half the window ago sits in the middle');
  assert.deepEqual(L.arcs.map((a) => [a.back, a.y0 === L.rows[0].y, a.y1 === L.rows[0].y]), [[false, true, false], [true, false, true]]);
  assert.equal(L.bands.length, 1);
  assert.ok(L.bands[0].x0 < L.bands[0].x1 && Math.round(L.bands[0].x1) === Math.round(L.x1));
  assert.equal(L.rows[0].head, true); assert.equal(L.rows[1].head, false);
  assert.ok(L.rows[1].xb < L.x1, 'a finished child ends before now');
  assert.equal(Math.round(L.nowX), Math.round(L.x1));
  assert.ok(L.ticks.length >= 3 && L.ticks.length <= 7 && L.ticks.every((t) => t.x >= L.x0 - 1 && t.x <= L.x1 + 1));
  assert.equal(hitNote(L, last.x + 2, last.y - 2), last);
  assert.equal(hitNote(L, 5, 5), null); assert.equal(hitNote(null, 1, 1), null);
  assert.equal(hitRow(L, L.rows[1].y + 3).id, 'kid'); assert.equal(hitRow(L, -500), null);
  // Panned back: no now line, no waiting band, no playing head.
  const P = layoutScore({ sessions, log, now: NOW, tEnd: NOW - 200_000, windowMs: 300_000, W: 1000, H: 400 });
  assert.equal(P.nowX, null); assert.equal(P.bands.length, 0); assert.ok(P.rows.every((r) => !r.head));
  // Degenerate input never throws and stays finite.
  for (const bad of [{}, { sessions: null, now: NOW }, { sessions, log: null, now: NOW, W: 0, H: 0 }, { sessions, log, now: NOW, windowMs: -1, tEnd: NaN }, { sessions, log, now: NOW, tEnd: NOW + 9e9 }]) {
    const X = layoutScore(bad);
    assert.ok(Number.isFinite(X.x0) && Number.isFinite(X.x1) && X.x1 > X.x0);
    for (const n of X.notes) assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y));
  }
  assert.deepEqual(scoreTicks(5, 5), []); assert.ok(scoreTicks(NOW - 3_600_000, NOW).length <= 12);
  assert.ok(WINDOWS.every((w) => w.ms > 0 && w.label));
  assert.equal(WINDOWS.at(-1).ms, MAX_PAN_MS, 'the widest window is the whole day the server remembers');
  const H3 = 3 * 3_600_000, day = scoreTicks(NOW - 86_400_000, NOW, H3);
  assert.ok(day.length >= 3 && day.length <= 7 && day.every((t) => (t + H3) % 14_400_000 === 0), 'day ticks land on round local hours');
});

test('coarse history: replay frames fill the stretch before the exact events and never duplicate them', () => {
  const frames = [
    { t: NOW - 3_000_000, agents: [{ sid: 'a', harness: 'claude', active: true, cat: 'edit' }, { sid: 'b', active: false, cat: 'idle' }] },
    { t: NOW - 2_000_000, agents: [{ sid: 'a', active: true, cat: 'think' }, null, { sid: 7, active: true }] },
    { t: NOW - 200_000, agents: [{ sid: 'a', active: true, cat: 'shell' }] },
    { t: 'x', agents: [] }, null,
  ];
  const c = coarseEvents(frames);
  assert.deepEqual([...c.keys()], ['a']);
  assert.deepEqual(c.get('a').map((e) => [NOW - e.ts, e.cat, e.coarse, e.text]), [[3_000_000, 'edit', true, ''], [2_000_000, 'other', true, ''], [200_000, 'shell', true, '']]);
  assert.equal(coarseEvents('nope').size, 0);
  const sessions = M(S('a', { startedAt: NOW - 4_000_000 }));
  const log = createEventLog(); log.add('a', [tool(300_000), tool(100_000)]);
  const L = layoutScore({ sessions, log, coarse: c, now: NOW, windowMs: 3_600_000, W: 1000, H: 300 });
  assert.deepEqual(L.notes.map((n) => [NOW - n.ev.ts, !!n.ev.coarse]), [[3_000_000, true], [2_000_000, true], [300_000, false], [100_000, false]], 'the coarse dot inside the exact stretch is left out');
  // Dots of one kind that would land on the same pixel are drawn once.
  const dense = new Map([['a', Array.from({ length: 500 }, (_, i) => ({ ts: NOW - 3_000_000 + i * 1000, type: 'tool', text: '', cat: 'read', coarse: true }))]]);
  const D = layoutScore({ sessions, log: createEventLog(), coarse: dense, now: NOW, windowMs: 86_400_000, W: 1000, H: 300 });
  assert.ok(D.notes.length > 0 && D.notes.length < 20, String(D.notes.length));
});

test('layout: more agents than the height holds are counted as hidden, never squeezed below a readable row', () => {
  const many = M(...Array.from({ length: 40 }, (_, i) => S('s' + i, { startedAt: NOW - 1000 * (i + 1) })));
  const L = layoutScore({ sessions: many, log: createEventLog(), now: NOW, W: 900, H: 300 });
  assert.ok(L.rows.length >= 1 && L.rows.length < 40);
  assert.equal(L.rows.length + L.hidden, 40); assert.equal(L.total, 40);
  const L2 = layoutScore({ sessions: many, log: createEventLog(), now: NOW, W: 900, H: 300, offset: 5 });
  assert.equal(L2.offset, 5); assert.notEqual(L2.rows[0].id, L.rows[0].id);
  assert.ok(L.rowH >= 34);
});

// ---- renderer ----
function env() {
  const calls = [];
  const ctx = new Proxy({}, { get: (t, k) => (k in t ? t[k] : k === 'measureText' ? (s) => ({ width: String(s).length * 6 }) : (...a) => { calls.push([k, ...a]); }), set: (t, k, v) => { t[k] = v; return true; } });
  const ls = {};
  const mkEl = (tag) => ({ tag, children: [], style: {}, className: '', attrs: {}, hidden: false, textContent: '', classList: { toggle() {} }, setAttribute(k, v) { this.attrs[k] = v; }, append(...c) { this.children.push(...c); }, replaceChildren() { this.children = []; }, addEventListener(t, f) { (this.ls ||= {})[t] = f; } });
  const doc = { createElement: mkEl };
  const canvas = { width: 900, height: 400, clientWidth: 900, clientHeight: 400, offsetTop: 40, style: {}, ownerDocument: doc, getContext: () => ctx, getBoundingClientRect: () => ({ left: 0, top: 0 }), addEventListener: (t, f) => { ls[t] = f; }, removeEventListener: (t) => { delete ls[t]; } };
  const queue = [];
  const raf = (cb) => { queue.push(cb); return queue.length; };
  const caf = () => { queue.length = 0; };
  return { ctx, calls, ls, canvas, queue, raf, caf, tip: mkEl('div'), bar: mkEl('div') };
}
const texts = (e) => e.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);

test('renderer: draws only between start and stop, backfills each session once, shows short text only', async () => {
  const e = env();
  const fetches = [];
  const secret = 'Bash cat /srv/private/secret/path/file.txt && echo SECRET-TOKEN-' + 'x'.repeat(200);
  const fetchJson = async (u) => { fetches.push(u); return { timeline: [tool(90_000, secret), tool(80_000, 'Edit /deep/dir/app.js')] }; };
  const picked = [];
  const sc = createScore({ canvas: e.canvas, tip: e.tip, bar: e.bar, fetchJson, onSelect: (id) => picked.push(id), reducedMotion: false, raf: e.raf, caf: e.caf, clockNow: () => NOW });
  sc.setSessions(M(S('root', { title: 'Build the thing', activity: [tool(2000, 'Read /a/b/c.js')] }), S('kid', { parentId: 'root', title: 'Review it' })));
  assert.equal(e.queue.length, 0, 'nothing is drawn before start()');
  sc.start(); sc.start();
  assert.equal(e.queue.length, 1);
  e.queue.shift()();
  assert.equal(e.queue.length, 1, 'keeps animating while running');
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  e.queue.shift()(); e.queue.shift()();
  assert.deepEqual(fetches.filter((u) => u.startsWith('/api/session')).sort(), ['/api/session?id=kid', '/api/session?id=root'], 'one detail fetch per session');
  assert.equal(fetches.filter((u) => u.startsWith('/api/replay?from=')).length, 1, 'one replay fetch for the stretch on screen');
  assert.ok(sc.layout.notes.length >= 5, 'fetched history is on the score');
  const drawn = texts(e).join('\n');
  assert.match(drawn, /Build the thing/); assert.match(drawn, /Review it/); assert.match(drawn, /now/);
  assert.doesNotMatch(drawn, /SECRET-TOKEN|\/srv\/private/);
  // hover a note: the tip shows a short, clipped phrase; click a row opens it; a drag pans back in time
  const n = sc.layout.notes.find((x) => /SECRET/.test(x.ev.text));
  e.ls.mousemove({ clientX: n.x, clientY: n.y });
  assert.equal(e.tip.hidden, false);
  assert.ok(e.tip.textContent.length < 80, e.tip.textContent);
  assert.doesNotMatch(e.tip.textContent, /SECRET-TOKEN/);
  e.ls.mousedown({ clientX: 500, clientY: sc.layout.rows[1].y }); e.ls.mouseup({ clientX: 500, clientY: sc.layout.rows[1].y });
  assert.deepEqual(picked, ['kid']);
  e.ls.mousedown({ clientX: 400, clientY: 100 }); e.ls.mousemove({ clientX: 600, clientY: 100 }); e.ls.mouseup({ clientX: 600, clientY: 100 });
  assert.deepEqual(picked, ['kid'], 'a drag is not a click');
  e.queue.shift()();
  assert.equal(sc.layout.nowX, null, 'panned into the past');
  assert.match(e.bar.children[2].textContent, /ago/);
  e.bar.children[1].ls.click();
  e.queue.shift()();
  assert.notEqual(sc.layout.nowX, null, 'Live returns to now');
  e.ls.mouseleave({});
  assert.equal(e.tip.hidden, true);
  sc.stop();
  assert.equal(e.queue.length, 0, 'stop cancels the pending frame');
  assert.equal(sc.running, false);
  sc.destroy(); assert.doesNotThrow(() => sc.destroy());
  assert.equal(Object.keys(e.ls).length, 0);
});

test('renderer: reduced motion redraws on a slow timer instead of animating; empty state has words', () => {
  const e = env();
  const sc = createScore({ canvas: e.canvas, bar: e.bar, reducedMotion: true, raf: e.raf, caf: e.caf, clockNow: () => NOW });
  sc.start();
  assert.equal(e.queue.length, 0);
  assert.match(texts(e).join('\n'), /score is empty/);
  e.calls.length = 0;
  sc.setSessions(M(S('a')));
  assert.match(texts(e).join('\n'), /task a/, 'new data is drawn at once');
  sc.setSessions('garbage'); sc.noteChanged(null); sc.noteChanged([null, {}, S('b')]);
  sc.stop();
  e.calls.length = 0; sc.setSessions(M(S('a')));
  assert.equal(e.calls.length, 0, 'no drawing after stop');
});

test('renderer: a vertical wheel walks the rows that did not fit; sharing draws neutral names and restores them', async () => {
  const e = env();
  const sc = createScore({ canvas: e.canvas, tip: e.tip, bar: e.bar, reducedMotion: true, raf: e.raf, caf: e.caf, clockNow: () => NOW });
  sc.setSessions(M(...Array.from({ length: 30 }, (_, i) => S('s' + i, { title: 'Secret project ' + i, startedAt: NOW - 1000 * (i + 1) }))));
  sc.start();
  const max = sc.layout.total - sc.layout.rows.length;
  assert.ok(sc.layout.hidden > 0); assert.equal(sc.layout.offset, max, 'opens on the newest rows');
  assert.match(texts(e).join('\n'), /\d+-30 of 30/);
  let prevented = 0;
  e.ls.wheel({ deltaX: 0, deltaY: -90, preventDefault: () => { prevented++; } });
  assert.equal(sc.layout.offset, max - 3); assert.equal(prevented, 1);
  e.ls.wheel({ deltaX: 0, deltaY: -9000, preventDefault: () => { prevented++; } });
  assert.equal(sc.layout.offset, 0);
  e.ls.wheel({ deltaX: 0, deltaY: -50, preventDefault: () => { prevented++; } });
  assert.equal(prevented, 2, 'at the top the page scrolls again');
  sc.setSessions(M(...Array.from({ length: 31 }, (_, i) => S('s' + i, { title: 'Secret project ' + i, startedAt: NOW - 1000 * (i + 1) }))));
  assert.equal(sc.layout.offset, 0, 'a scrolled view stays where it is when rows arrive');
  // Sharing: the captured frame carries no titles; afterwards the titles are back.
  let captured = '';
  e.canvas.toBlob = (cb) => { captured = texts(e).join('\n'); cb(null); };
  e.calls.length = 0;
  assert.equal(await sc.share(false), false, 'no blob here, so nothing was saved');
  assert.match(captured, /Agent 1/); assert.doesNotMatch(captured, /Secret project/);
  assert.match(texts(e).join('\n'), /Secret project/, 'the normal drawing is back');
  sc.destroy();
});

test('share: file names are safe and dated, labels are neutral, missing browser features resolve to false', async () => {
  const { shareName, anonLabel, savePng, recordCanvas } = await import('../web/lib/share.js');
  assert.equal(shareName('Score view!', 'png', new Date(2026, 11, 7, 9, 5)), 'kulis-score-view-20261207-0905.png');
  assert.equal(shareName('', 'webm', new Date(2026, 0, 1, 0, 0)), 'kulis-frame-20260101-0000.webm');
  assert.equal(anonLabel(0), 'Agent 1'); assert.equal(anonLabel(4, 1), 'Subagent');
  assert.equal(await savePng({}, 'x.png'), false);
  assert.equal(await recordCanvas({}, 'x.webm', 10), false);
});

test('coarse history takes the server\'s "agent" category as delegation', async () => {
  const { coarseEvents } = await import('../web/lib/score.js');
  const frames = ['agent', 'spawn', 'read', 'think', 'message'].map((cat, i) => ({ t: 1000 + i, agents: [{ sid: 's', active: true, cat }] }));
  assert.deepEqual(coarseEvents(frames).get('s').map((e) => e.cat), ['spawn', 'spawn', 'read', 'other', 'other']);
});
