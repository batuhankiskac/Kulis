// Graph: pure force layout at scale, spatial-grid hit testing, and the canvas renderer's frame discipline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLayout, createGrid, createGraph } from '../web/lib/graph.js';

function lcg(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }
function randomGraph(n, m, seed = 7) {
  const r = lcg(seed); const edges = [];
  for (let i = 0; i < m; i++) edges.push([Math.floor(r() * n), Math.floor(r() * n)]);
  return edges;
}
const allFinite = (a) => { for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return false; return true; };

test('AC10 layout: 3000 nodes / 6000 edges stay finite within a loose per-tick budget', () => {
  const n = 3000;
  const edges = randomGraph(n, 6000);
  edges.push([5, 5], [1, 2], [1, 2], [2, 1]); // self loop and duplicates must not poison the sim
  const L = createLayout({ n, edges, seed: 1 });
  assert.ok(L.x instanceof Float32Array && L.y instanceof Float32Array);
  assert.equal(L.x.length, n);
  assert.equal(L.y.length, n);
  let worst = 0;
  for (let i = 0; i < 25; i++) {
    const t = performance.now();
    L.step(8);
    worst = Math.max(worst, performance.now() - t);
  }
  assert.ok(allFinite(L.x) && allFinite(L.y), 'no NaN or Infinity');
  assert.ok(worst < 1000, `tick took ${worst.toFixed(0)}ms`);
  assert.ok(Number.isFinite(L.alpha));
});

test('AC10 layout: edge cases do not throw', () => {
  for (const [n, edges] of [[0, []], [1, []], [2, []], [3, [[0, 1]]], [4, [[0, 0]]]]) {
    const L = createLayout({ n, edges, seed: 3 });
    assert.equal(L.x.length, n);
    for (let i = 0; i < 20; i++) L.step(4);
    assert.ok(allFinite(L.x) && allFinite(L.y));
  }
});

test('AC10 layout cools down, pulls neighbours together, and reheats', () => {
  const n = 60; const edges = [];
  for (let i = 0; i < n; i++) edges.push([i, (i + 1) % n]);
  const L = createLayout({ n, edges, seed: 11 });
  const a0 = L.alpha;
  let hot = true; let guard = 0;
  while (hot && guard++ < 5000) hot = L.step(50);
  assert.equal(hot, false, 'sim cools');
  assert.ok(L.alpha < a0);
  assert.ok(allFinite(L.x) && allFinite(L.y));
  const d = (i, j) => Math.hypot(L.x[i] - L.x[j], L.y[i] - L.y[j]);
  let ed = 0; for (const [i, j] of edges) ed += d(i, j); ed /= edges.length;
  let rd = 0; let c = 0; for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j += 7) { rd += d(i, j); c++; }
  rd /= c;
  assert.ok(ed < rd, `edge length ${ed} < mean pair ${rd}`);
  assert.equal(new Set(Array.from(L.x, (v) => v.toFixed(3))).size > 1, true, 'nodes are spread out');
  L.reheat();
  assert.ok(L.alpha > 0);
  assert.equal(L.step(0), true, 'hot again after reheat (one iteration; a longer budget may legitimately cool it)');
});

test('AC10 layout is deterministic for a seed and differs across seeds', () => {
  const edges = randomGraph(40, 80, 3);
  const run = (seed) => { const L = createLayout({ n: 40, edges, seed }); for (let i = 0; i < 30; i++) L.step(5); return Array.from(L.x); };
  assert.deepEqual(run(5), run(5));
  assert.notDeepEqual(run(5), run(6));
});

test('AC10 grid: hit returns a node within r or -1, and agrees with brute force', () => {
  const layout = { x: new Float32Array([0, 100, 103]), y: new Float32Array([0, 100, 100]) };
  const g = createGrid(layout, 20);
  assert.equal(g.hit(101, 100, 5), 1);
  assert.equal(g.hit(50, 50, 5), -1);
  assert.equal(g.hit(0, 1, 3), 0);
  assert.equal(g.hit(-500, -500, 5), -1);

  const r = lcg(9); const n = 3000;
  const big = { x: new Float32Array(n), y: new Float32Array(n) };
  for (let i = 0; i < n; i++) { big.x[i] = r() * 2000 - 1000; big.y[i] = r() * 2000 - 1000; }
  const grid = createGrid(big, 30);
  let t = performance.now();
  for (let k = 0; k < 400; k++) {
    const px = r() * 2000 - 1000; const py = r() * 2000 - 1000; const rad = 15;
    const got = grid.hit(px, py, rad);
    let any = false;
    for (let i = 0; i < n; i++) if (Math.hypot(big.x[i] - px, big.y[i] - py) <= rad) { any = true; break; }
    if (!any) assert.equal(got, -1);
    else { assert.ok(got >= 0); assert.ok(Math.hypot(big.x[got] - px, big.y[got] - py) <= rad + 1e-3); }
  }
  t = performance.now();
  for (let k = 0; k < 5000; k++) grid.hit(r() * 2000 - 1000, r() * 2000 - 1000, 12);
  assert.ok(performance.now() - t < 1000, 'hit-testing is not a linear scan per call');
});

// ---- renderer ----
function env() {
  const log = [];
  const store = {};
  const ctx = new Proxy(store, {
    get: (t, k) => (k in t ? t[k] : k === 'measureText' ? () => ({ width: 10 }) : () => undefined),
    set: (t, k, v) => { t[k] = v; log.push([k, v]); return true; },
  });
  const ls = {};
  const canvas = {
    width: 400, height: 300, clientWidth: 400, clientHeight: 300, style: {}, parentElement: null,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300, x: 0, y: 0 }),
    addEventListener: (t, f) => { (ls[t] ||= []).push(f); },
    removeEventListener: (t, f) => { ls[t] = (ls[t] || []).filter((x) => x !== f); },
    setPointerCapture() {}, releasePointerCapture() {},
  };
  const queue = [];
  const raf = (cb) => { queue.push(cb); return queue.length; };
  let now = 1000;
  const frames = (max = 6000) => { let k = 0; while (queue.length && k < max) { queue.shift()((now += 16)); k++; } return k; };
  const fire = (types, ev) => { for (const t of types) for (const f of [...(ls[t] || [])]) f({ type: t, preventDefault() {}, stopPropagation() {}, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', ...ev }); };
  return { canvas, ctx, log, queue, raf, frames, fire, ls };
}
const edge = (a, b) => Object.assign([a, b], { from: a, to: b, source: a, target: b });
function sample(n = 6) {
  const nodes = []; const edges = [];
  for (let i = 0; i < n; i++) nodes.push({ id: (i % 2 ? 'alpha/' : 'beta/') + 'n' + i + '.md', path: (i % 2 ? 'alpha/' : 'beta/') + 'n' + i + '.md', title: 'note' + i, label: 'note' + i, group: i % 2 ? 'alpha' : 'beta', degree: 1 });
  for (let i = 1; i < n; i++) edges.push(edge(nodes[i - 1].id, nodes[i].id));
  return { nodes, edges, groups: ['alpha', 'beta'] };
}
const mount = (e, extra = {}) => {
  const savedW = globalThis.window; const savedD = globalThis.devicePixelRatio;
  globalThis.window = { addEventListener() {}, removeEventListener() {}, devicePixelRatio: 1, requestAnimationFrame: e.raf, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  globalThis.devicePixelRatio = 1;
  const d = sample();
  const g = createGraph(e.canvas, { nodes: d.nodes, edges: d.edges, groups: d.groups, onOpen: () => {}, reducedMotion: false, raf: e.raf, ...extra });
  return { g, d, restore: () => { globalThis.window = savedW; globalThis.devicePixelRatio = savedD; } };
};

test('AC10 renderer stops requesting frames once cooled and idle', () => {
  const e = env(); const { g, restore } = mount(e);
  try {
    const k = e.frames();
    assert.ok(k > 0, 'it drew something');
    assert.equal(e.queue.length, 0, 'no frame pending when cooled and idle');
    assert.ok(k < 6000, 'settled in bounded frames');
    g.setHighlight(null); g.setFilter('note'); g.setFilter('');
    e.frames();
    assert.equal(e.queue.length, 0, 'filter changes do not keep it spinning');
  } finally { restore(); }
});

test('AC10 renderer: prefers-reduced-motion skips animated settling', () => {
  const e = env(); const { g, restore } = mount(e, { reducedMotion: true });
  try {
    const k = e.frames();
    assert.ok(k <= 4, `reduced motion drew ${k} frames`);
    assert.equal(e.queue.length, 0);
    assert.ok(e.log.length >= 0 && g);
  } finally { restore(); }
});

test('AC10 renderer: setFilter dims non-matching nodes (draw state differs)', () => {
  const e = env(); const { g, restore } = mount(e);
  try {
    e.frames();
    const states = (fn) => { e.log.length = 0; fn(); e.frames(); return new Set(e.log.filter(([k]) => /fillStyle|strokeStyle|globalAlpha/.test(k)).map(([k, v]) => k + '=' + v)); };
    const plain = states(() => g.setFilter(''));
    const dimmed = states(() => g.setFilter('note3'));
    assert.notDeepEqual([...dimmed].sort(), [...plain].sort());
  } finally { restore(); }
});

test('AC10 renderer: hover highlight, focus, local graph and setData do not throw', () => {
  const e = env(); const { g, d, restore } = mount(e);
  try {
    e.frames();
    assert.doesNotThrow(() => { g.setHighlight(d.nodes[2].id); g.setHighlight(null); g.focus(d.nodes[1].id); g.focus('missing'); g.local(d.nodes[3].id); g.local(null); });
    assert.doesNotThrow(() => g.setData({ nodes: d.nodes.slice(0, 3), edges: [edge(d.nodes[0].id, d.nodes[1].id)], groups: d.groups }));
    e.frames();
  } finally { restore(); }
});

test('AC10 renderer: clicking a node opens its note', () => {
  const e = env(); const opened = [];
  const { g, d, restore } = mount(e, { onOpen: (id) => opened.push(id) });
  try {
    e.frames();
    for (let y = 4; y < 300 && !opened.length; y += 3) {
      for (let x = 4; x < 400 && !opened.length; x += 3) {
        const p = { clientX: x, clientY: y, offsetX: x, offsetY: y, x, y, pageX: x, pageY: y };
        e.fire(['pointermove', 'mousemove'], p);
        e.fire(['pointerdown', 'mousedown'], p);
        e.fire(['pointerup', 'mouseup', 'click'], p);
      }
    }
    assert.ok(opened.length >= 1, 'some node is clickable');
    assert.ok(d.nodes.some((n) => n.id === opened[0]), 'onOpen receives a node id');
  } finally { restore(); }
});

test('AC10 renderer supports wheel zoom and drag pan, then settles again', () => {
  const e = env(); const { g, restore } = mount(e);
  try {
    e.frames();
    assert.doesNotThrow(() => {
      e.fire(['wheel'], { clientX: 200, clientY: 150, offsetX: 200, offsetY: 150, deltaY: -120, deltaMode: 0 });
      e.fire(['pointerdown', 'mousedown'], { clientX: 10, clientY: 10, offsetX: 10, offsetY: 10 });
      e.fire(['pointermove', 'mousemove'], { clientX: 60, clientY: 40, offsetX: 60, offsetY: 40 });
      e.fire(['pointerup', 'mouseup'], { clientX: 60, clientY: 40, offsetX: 60, offsetY: 40 });
    });
    e.frames();
    assert.equal(e.queue.length, 0, 'idle again after interaction');
    assert.ok(Object.keys(e.ls).some((t) => /wheel/.test(t)), 'wheel listener registered');
  } finally { restore(); }
});

test('AC10 destroy stops frames and is safe to repeat', () => {
  const e = env(); const { g, restore } = mount(e);
  try {
    g.destroy();
    e.frames(50);
    assert.equal(e.queue.length, 0, 'nothing rescheduled after destroy');
    assert.doesNotThrow(() => g.destroy());
  } finally { restore(); }
});

test('layout: a pinned node stays where it is held while neighbours follow, and unpin releases it', () => {
  const L = createLayout({ n: 3, edges: [[0, 1], [1, 2]], seed: 3 });
  while (L.step(50));
  const before = Math.hypot(L.x[1] - 500, L.y[1] - 500);
  L.pin(0, 500, 500); L.reheat(1);
  while (L.step(50));
  assert.equal(L.x[0], 500); assert.equal(L.y[0], 500);
  assert.ok(Math.hypot(L.x[1] - 500, L.y[1] - 500) < before, 'the neighbour was pulled toward the pinned node');
  L.unpin(); L.reheat(1);
  while (L.step(50));
  assert.ok(Math.hypot(L.x[0] - 500, L.y[0] - 500) > 1, 'released node moves again');
  assert.doesNotThrow(() => { L.pin(-1, 0, 0); L.pin(99, 0, 0); L.pin(0, NaN, 0); });
});

test('renderer: ambient keeps floating after settling, but not under reduced motion or after destroy', () => {
  const e = env(); const { g, restore } = mount(e, { ambient: true });
  try {
    e.frames(2000);
    assert.equal(e.queue.length, 1, 'a settled ambient graph keeps one frame pending');
    g.destroy(); e.frames(50);
    assert.equal(e.queue.length, 0);
  } finally { restore(); }
  const e2 = env(); const m2 = mount(e2, { ambient: true, reducedMotion: true });
  try { e2.frames(50); assert.equal(e2.queue.length, 0, 'reduced motion never floats'); } finally { m2.restore(); }
});

test('renderer: dragging a node moves it instead of panning, and does not open the note', () => {
  const e = env(); let opened = 0;
  const { restore } = mount(e, { onOpen: () => { opened++; } });
  try {
    e.frames();
    const fills = () => { e.log.length = 0; e.fire(['mousemove'], { clientX: 1, clientY: 1 }); e.frames(); return e.log.length; };
    fills();
    // Find a node on screen by probing for the pointer cursor.
    let hit = null;
    for (let px = 0; px < 400 && !hit; px += 4) for (let py = 0; py < 300 && !hit; py += 4) {
      e.fire(['mousemove'], { clientX: px, clientY: py });
      if (e.canvas.style.cursor === 'pointer') hit = [px, py];
    }
    assert.ok(hit, 'found a node under the pointer');
    e.fire(['mousedown'], { clientX: hit[0], clientY: hit[1] });
    e.fire(['mousemove'], { clientX: hit[0] + 40, clientY: hit[1] + 30 });
    assert.ok(e.queue.length > 0, 'the drag reheats the layout');
    e.fire(['mouseup'], { clientX: hit[0] + 40, clientY: hit[1] + 30 });
    e.fire(['click'], { clientX: hit[0] + 40, clientY: hit[1] + 30 });
    e.frames();
    assert.equal(opened, 0, 'a drag is not a click');
    assert.equal(e.queue.length, 0, 'settles again after the drag');
  } finally { restore(); }
});

// ---- live vault features ----
const G = (ids, edges, extra = {}) => ({ nodes: ids.map((id, i) => ({ id, t: 'note ' + id, g: i % 2, c: 1000 * (i + 1), ...(extra[id] ?? {}) })), edges, groups: ['a', 'b'] });
const nodeDraws = (e, fn) => { let k = 0; const real = e.ctx.arc; e.ctx.arc = () => { k++; }; try { fn(); e.frames(); } finally { e.ctx.arc = real; } return k; };

test('layout: switched-off nodes keep their place and stop pushing the rest; params clamp', () => {
  const L = createLayout({ n: 4, edges: [[0, 1], [2, 3]], seed: 5 });
  while (L.step(50));
  const x2 = L.x[2], y2 = L.y[2];
  L.setOff(Uint8Array.from([0, 0, 1, 1])); L.reheat(1);
  while (L.step(50));
  assert.equal(L.x[2], x2); assert.equal(L.y[2], y2);
  assert.ok(Math.hypot(L.x[0], L.y[0]) < 40 && Math.hypot(L.x[1], L.y[1]) < 40, 'the remaining pair settles around the centre');
  L.setOff(Uint8Array.from([1, 1, 1, 1])); L.reheat(1);
  assert.doesNotThrow(() => { while (L.step(50)); });
  L.setOff(null);
  assert.doesNotThrow(() => { L.setParams({ rep: 1e9, link: -5, grav: NaN }); L.setParams(); L.setParams(null); L.reheat(1); while (L.step(50)); });
  for (let i = 0; i < 4; i++) assert.ok(Number.isFinite(L.x[i]) && Number.isFinite(L.y[i]));
  const K = createLayout({ n: 2, edges: [], seed: 1, init: { x: [7, NaN], y: [9, 3] }, alpha: 0 });
  assert.equal(K.x[0], 7); assert.equal(K.y[0], 9); assert.equal(K.hot, false);
});

test('renderer: a refreshed index keeps known notes in place and the flash runs out', () => {
  const e = env();
  const d = G(['a', 'b', 'c'], [[0, 1], [1, 2]]);
  const g = createGraph(e.canvas, { ...d, reducedMotion: false, raf: e.raf });
  e.frames();
  assert.equal(g.pulse(['a', 'missing']), 1);
  assert.ok(e.queue.length > 0, 'a flash asks for frames');
  const k = e.frames();
  assert.ok(k >= 100 && k < 400, `flash lasted ${k} frames`);
  assert.equal(e.queue.length, 0);
  g.setData(G(['a', 'b', 'c', 'new'], [[0, 1], [1, 2], [3, 0]]));
  const k2 = e.frames();
  assert.ok(k2 > 0 && k2 < 250, `a refresh re-settles gently (${k2} frames), not from scratch`);
  assert.equal(e.queue.length, 0);
  assert.equal(g.pulse([]), 0); assert.equal(g.pulse(null), 0);
  g.destroy();
});

test('renderer: hiding a folder or cutting the timeline removes those notes from the drawing', () => {
  const e = env();
  const g = createGraph(e.canvas, { ...G(['a', 'b', 'c', 'd'], [[0, 1], [2, 3]]), reducedMotion: true, raf: e.raf });
  e.frames();
  const all = nodeDraws(e, () => g.resize());
  const half = nodeDraws(e, () => g.setGroupsOff(['b']));
  assert.equal(all, 4); assert.equal(half, 2);
  assert.equal(nodeDraws(e, () => g.setGroupsOff([])), 4);
  assert.deepEqual(g.timeRange(), [1000, 4000]);
  assert.equal(nodeDraws(e, () => g.setTimeCut(2500)), 2);
  assert.ok(nodeDraws(e, () => g.setTimeCut(null)) >= 4, 'everything is back (plus any flash rings)');
  assert.equal(nodeDraws(e, () => g.setTimeCut(0)), 0);
  g.setTimeCut(NaN);
  assert.doesNotThrow(() => { g.setForces({ rep: 50, grav: 'x' }); g.setForces(null); g.setFloat(2); g.setFloat('x'); e.frames(); });
  assert.equal(g.forces.rep, 50);
  assert.equal(e.queue.length, 0);
  assert.equal(createGraph(env().canvas, { nodes: [{ id: 'x' }], edges: [] }).timeRange(), null);
  g.destroy();
});

test('renderer: setFilter also lights up content-search ids, and a tagged flash draws the writer label in its colour', () => {
  const e = env();
  const g = createGraph(e.canvas, { ...G(['a', 'b', 'c'], [[0, 1]]), reducedMotion: false, raf: e.raf });
  e.frames();
  const states = (fn) => { e.log.length = 0; fn(); e.frames(); return e.log.filter(([k]) => k === 'globalAlpha').map(([, v]) => v).join(','); };
  const plain = states(() => g.setFilter(''));
  const byIds = states(() => g.setFilter('', new Set(['b'])));
  assert.notEqual(byIds, plain, 'ids dim the other notes');
  assert.equal(states(() => g.setFilter('', new Set())), plain, 'an empty id set is no filter');
  const texts = [];
  const real = e.ctx.fillText;
  e.ctx.fillText = (t) => texts.push(t);
  e.log.length = 0;
  assert.equal(g.pulse(['a'], new Map([['a', { color: '#123456', label: 'Claude' }]])), 1);
  e.frames(3);
  assert.ok(texts.includes('Claude'), 'writer label drawn');
  assert.ok(e.log.some(([k, v]) => k === 'strokeStyle' && v === '#123456'), 'ring in the writer colour');
  e.frames();
  texts.length = 0;
  g.pulse(['a']);
  e.frames(3);
  assert.ok(!texts.includes('Claude'), 'an untagged flash drops the old label');
  e.ctx.fillText = real;
  g.destroy();
});

test('renderer: withoutLabels draws a frame with no note names for the callback, then the names come back', async () => {
  const e = env();
  const g = createGraph(e.canvas, { ...G(['a', 'b', 'c'], [[0, 1]]), reducedMotion: true, raf: e.raf });
  e.frames();
  const texts = [];
  e.ctx.fillText = (t) => texts.push(t);
  g.resize(); e.frames();
  assert.ok(texts.length > 0, 'names are normally drawn');
  texts.length = 0;
  let during = -1;
  assert.equal(await g.withoutLabels(async () => { during = texts.length; return 'done'; }), 'done');
  assert.equal(during, 0, 'the captured frame has no text');
  e.frames();
  assert.ok(texts.length > 0, 'names are back afterwards');
  await assert.rejects(g.withoutLabels(async () => { throw new Error('x'); }));
  texts.length = 0; g.resize(); e.frames();
  assert.ok(texts.length > 0, 'a failed capture does not leave the names hidden');
  g.destroy();
});

test('R37-01 a hidden canvas (zero client size) keeps its backing store instead of compounding devicePixelRatio', () => {
  const e = env();
  const { g, d, restore } = mount(e);
  try {
    globalThis.devicePixelRatio = 2;
    g.resize(); e.frames(3);
    assert.equal(e.canvas.width, 800);
    e.canvas.clientWidth = 0; e.canvas.clientHeight = 0; // display:none
    for (let i = 0; i < 4; i++) { g.setData(d); e.frames(3); }
    assert.equal(e.canvas.width, 800);
    assert.equal(e.canvas.height, 600);
    e.canvas.clientWidth = 500; e.canvas.clientHeight = 300;
    g.resize(); e.frames(3);
    assert.equal(e.canvas.width, 1000);
  } finally { g.destroy?.(); restore(); }
});

test('R44-03 a touch tap (pointer events then compat mouse events) opens the note once', () => {
  const e = env(); const opened = [];
  const { restore } = mount(e, { onOpen: (id) => opened.push(id) });
  try {
    e.frames();
    let hit = null;
    for (let px = 0; px < 400 && !hit; px += 4) for (let py = 0; py < 300 && !hit; py += 4) {
      e.fire(['mousemove'], { clientX: px, clientY: py });
      if (e.canvas.style.cursor === 'pointer') hit = [px, py];
    }
    assert.ok(hit, 'found a node under the pointer');
    const at = { clientX: hit[0], clientY: hit[1] };
    e.fire(['pointerdown'], at); e.fire(['pointerup'], at);
    e.fire(['mousedown'], at); e.fire(['mouseup'], at); e.fire(['click'], at);
    assert.equal(opened.length, 1, String(opened));
  } finally { restore(); }
});

test('R45-04 a quick second tap on another node still opens it', () => {
  const e = env(); const opened = [];
  const { restore } = mount(e, { onOpen: (id) => opened.push(id) });
  try {
    e.frames();
    const hits = [];
    for (let px = 0; px < 400; px += 4) for (let py = 0; py < 300; py += 4) {
      e.fire(['mousemove'], { clientX: px, clientY: py });
      if (e.canvas.style.cursor === 'pointer') hits.push([px, py]);
    }
    const tap = ([x, y]) => { const at = { clientX: x, clientY: y }; e.fire(['pointerdown'], at); e.fire(['pointerup'], at); e.fire(['mousedown'], at); e.fire(['mouseup'], at); e.fire(['click'], at); };
    for (const h of hits) {
      const before = opened.length;
      tap(h);
      assert.equal(opened.length, before + 1, 'each tap opens exactly once');
      if (new Set(opened).size > 1) break;
    }
    assert.ok(new Set(opened).size > 1, `opened ${opened}`);
  } finally { restore(); }
});
