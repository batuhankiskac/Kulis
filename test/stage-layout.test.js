// Headless checks for the Stage canvas layout (web/stage.js layoutStage): at every agent count and
// window size we care about, figures and labels must stay on the floor and never overlap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutStage, ellipsize, stageGeom, pickCount } from '../web/stage.js';

// Pessimistic text width estimate (wider than real ui-sans-serif glyphs) so a pass here leaves
// slack in the browser, where canvas measureText is used instead.
const measure = (t, font) => { const px = Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 10); const bold = /^(6|7)00/.test(font); return t.length * px * (bold ? 0.62 : 0.58); };

const TITLES = ['Refactor menu card component', 'Add pagination to orders endpoint', 'Investigate memory leak in worker', 'Fix flaky checkout test', 'Write onboarding docs', 'Migrate auth to session tokens', 'Upgrade build tooling', 'Harden input validation', 'Add dark mode toggle', 'Draft release notes'];
const HARN = ['claude', 'omp', 'codex', 'vibe', 'agy'];
const HL = { claude: 'Claude Code', omp: 'oh-my-pi', codex: 'Codex', vibe: 'Mistral Vibe', agy: 'Antigravity' };

/** n agents shaped like demo mode: ~45% subagents spread over a few claude roots, rest solo roots. */
export function scenario(n, cards = false) {
  const roots = [];
  let made = 0, i = 0;
  while (made < n) {
    const harness = HARN[i % 5 === 0 || i % 5 === 1 ? 0 : i % 4];
    const r = { id: `r${i}`, harness, harnessLabel: HL[harness], label: TITLES[i % TITLES.length], card: cards, kids: [] };
    made++;
    const want = harness === 'claude' && i % 3 === 0 ? Math.min(n - made, 3 + (i % 4)) : 0;
    for (let j = 0; j < want; j++) { r.kids.push({ id: `r${i}k${j}`, parent: r.id, label: ['sonnet-4-5', 'haiku-4-5', 'opus-4-5'][j % 3], card: cards }); made++; }
    roots.push(r); i++;
  }
  roots.sort((a, b) => HARN.indexOf(a.harness) - HARN.indexOf(b.harness));
  return roots;
}

// The obstacles createStage passes in: legend HUD (top-left, two rows: harness counts + note legend), the
// bottom strip (caption ticker + burn meter, between the curtains), the backstage shelf at its widest, and the
// '+N more' pill just above the strip (see obstacles() / pillRect() in web/stage.js).
// legendY: the legend sits at top 14 normally and top 84 (below the shelf) under the narrow-screen media query.
export function hudAvoid(W, H, legendY = 10) {
  const cw = Math.max(60, W * 0.075);
  const narrow = legendY > 20;
  const stripTop = H - 10 - 56 - 4;
  return [
    { x0: narrow ? 10 : 76, y0: legendY, x1: 80 + W * (narrow ? 0.9 : 0.55) + 4, y1: legendY + (narrow ? 60 : 44) },
    { x0: narrow ? 8 : Math.max(70, W * 0.075) - 4, y0: stripTop, x1: W - (narrow ? 8 : Math.max(70, W * 0.075) - 4), y1: H - 6 },
    { x0: W - 20 - (10 * 30 * 1.5 + 50), y0: 26, x1: W - 20, y1: 78 },
    { x0: 16 + cw, y0: stripTop - 30, x1: 16 + cw + 120, y1: stripTop - 6 },
  ];
}

const overlap = (a, b) => a.x0 < b.x1 - 0.01 && b.x0 < a.x1 - 0.01 && a.y0 < b.y1 - 0.01 && b.y0 < a.y1 - 0.01;
function audit(L, W, H, avoid = []) {
  const g = stageGeom(W, H);
  const inFloor = (x, y) => ((x - g.cx) / g.rx) ** 2 + ((y - g.cy) / g.ry) ** 2 <= 1.0001;
  const wall = g.curtain * 0.8;
  const boxes = [];
  for (const it of L.items) {
    boxes.push({ id: it.id, kind: 'fig', b: it.fig });
    if (it.lab) boxes.push({ id: it.id, kind: 'lab', b: it.lab });
    if (it.card) boxes.push({ id: it.id, kind: 'card', b: it.card });
  }
  for (const gr of L.groups) boxes.push({ id: `g:${gr.id}:${gr.x0}`, kind: 'group', b: { x0: gr.x0, x1: gr.x1, y0: gr.y - 10, y1: gr.y + 5 } });
  let overlaps = 0, outside = 0;
  const why = [];
  for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
    if (boxes[a].id === boxes[b].id) continue;
    if (overlap(boxes[a].b, boxes[b].b)) { overlaps++; if (why.length < 3) why.push(`${boxes[a].id}/${boxes[a].kind} x ${boxes[b].id}/${boxes[b].kind}`); }
  }
  for (const it of L.items) {
    const pts = [[it.fig.x0, it.y], [it.fig.x1, it.y]];
    for (const b of [it.lab, it.card].filter(Boolean)) pts.push([b.x0, b.y0], [b.x1, b.y0], [b.x0, b.y1], [b.x1, b.y1]);
    for (const [x, y] of pts) if (!inFloor(x, y) || x < wall || x > W - wall) { outside++; if (why.length < 6) why.push(`${it.id} out at ${x | 0},${y | 0}`); }
    if (it.fig.y0 < 36) { outside++; why.push(`${it.id} top ${it.fig.y0 | 0}`); }
  }
  for (const it of L.items) for (const b of [it.fig, it.lab, it.card].filter(Boolean)) for (const a of avoid) if (overlap(a, b)) { overlaps++; if (why.length < 6) why.push(`${it.id} under HUD`); }
  for (const gr of L.groups) for (const [x, y] of [[gr.x0, gr.y + 5], [gr.x1, gr.y + 5], [gr.x0, gr.y - 10], [gr.x1, gr.y - 10]]) if (!inFloor(x, y)) { outside++; why.push(`group ${gr.id} out`); }
  return { overlaps, outside, why };
}

// Canvas sizes (not window sizes): the stage canvas is the window minus header, KPI rows and padding,
// so an 800x600 window gives roughly 760x240 and a 1920x1080 window roughly 1880x700.
const SIZES = [[800, 600], [1024, 700], [1280, 800], [1440, 900], [1920, 1080], [800, 900], [1280, 560], [1880, 700]];
const COUNTS = [1, 2, 5, 9, 17, 24, 30];

test('stage layout: no overlaps and everything on the floor (1..30 agents, 800x600..1920x1080)', () => {
  const rows = [];
  for (const [W, H] of SIZES) for (const n of COUNTS) {
    const roots = scenario(n);
    const avoid = hudAvoid(W, H);
    const L = layoutStage({ W, H, roots, measure, avoid });
    const total = L.items.length;
    assert.equal(total, n, 'every agent is placed exactly once');
    const a = audit(L, W, H, avoid);
    rows.push(`${W}x${H} n=${n}: fit=${L.fit} k=${L.k.toFixed(2)} cap=${L.cap} mus=${L.musLabels} tiers=${L.tiers} overlaps=${a.overlaps} outside=${a.outside}`);
    assert.ok(L.fit, `${W}x${H} n=${n} should fit`);
    assert.equal(a.overlaps, 0, `${W}x${H} n=${n} overlaps: ${a.why.join('; ')}`);
    assert.equal(a.outside, 0, `${W}x${H} n=${n} outside floor: ${a.why.join('; ')}`);
  }
  if (process.env.STAGE_LAYOUT_REPORT) console.log(rows.join('\n'));
});

test('stage layout with music stands: no overlaps and everything on the floor at every size and count', () => {
  const rows = [];
  for (const [W, H] of SIZES) for (const n of COUNTS) {
    const avoid = hudAvoid(W, H);
    const L = layoutStage({ W, H, roots: scenario(n, true), measure, avoid });
    assert.equal(L.items.length, n);
    const a = audit(L, W, H, avoid);
    rows.push(`${W}x${H} n=${n}: fit=${L.fit} k=${L.k.toFixed(2)} cards=${L.cards} cap=${L.cap} tiers=${L.tiers}`);
    assert.ok(L.fit, `${W}x${H} n=${n} should fit`);
    assert.equal(a.overlaps, 0, `${W}x${H} n=${n} overlaps: ${a.why.join('; ')}`);
    assert.equal(a.outside, 0, `${W}x${H} n=${n} outside floor: ${a.why.join('; ')}`);
    for (const it of L.items) {
      if (!it.card) continue;
      assert.ok(it.card.y0 >= it.y, 'a stand stands in front of (below) its agent\'s feet');
      assert.ok(it.card.x0 <= it.x && it.card.x1 >= it.x, 'a stand is centred on its agent');
      if (it.lab) assert.ok(it.lab.y1 <= it.card.y0 + 0.01, 'the title sits above the stand');
    }
  }
  if (process.env.STAGE_LAYOUT_REPORT) console.log(rows.join('\n'));
});

/** The live demo's shape: one Claude orchestrator with `kids` subagents plus solo roots of every harness. */
function demoShape(n, kids = 4) {
  const roots = [{ id: 'tree', harness: 'claude', harnessLabel: 'Claude Code', label: TITLES[0], card: true, kids: Array.from({ length: kids }, (_, j) => ({ id: `k${j}`, parent: 'tree', label: 'haiku-4-5', card: true })) }];
  for (let i = 0; roots.length + kids < n; i++) { const h = HARN[1 + (i % 4)]; roots.push({ id: `s${i}`, harness: h, harnessLabel: HL[h], label: TITLES[(i + 1) % TITLES.length], card: true, kids: [] }); }
  return roots;
}

test('stage layout: a demo-sized crowd keeps every stand on common window sizes', () => {
  // Canvas sizes measured in the browser for 1280x800, 1440x900 and 1920x1080 windows (stage min-height applies).
  for (const [W, H, n] of [[1238, 620, 14], [1398, 720, 18], [1878, 900, 22]]) {
    const L = layoutStage({ W, H, roots: demoShape(n), measure, avoid: hudAvoid(W, H) });
    const want = 2;
    assert.ok(L.fit, `${W}x${H} n=${n}`);
    assert.ok(L.cards >= want, `${W}x${H} n=${n}: cards level ${L.cards} < ${want}`);
    const conductors = L.items.filter((i) => i.role === 'conductor');
    assert.ok(conductors.every((c) => c.label.length >= 8), 'titles stay readable alongside stands');
  }
});

test('stage layout: stands are dropped (never overlapped) when the canvas is too small', () => {
  const L = layoutStage({ W: 758, H: 240, roots: scenario(9, true), measure, avoid: hudAvoid(758, 240, 84) });
  const a = audit(L, 758, 240, hudAvoid(758, 240, 84));
  if (L.fit) assert.equal(a.overlaps, 0);
  assert.ok(L.cards < 2, 'a tiny stage cannot afford musician stands');
});

test('stage layout: short canvases (small windows) fit what they can, never overlapping', () => {
  // computeLayout draws pickCount()'s prefix of the agents and pills the rest; use the same policy.
  const rows = [];
  for (const [W, H, legendY] of [[758, 240, 84], [758, 240, 10], [595, 185, 84], [1000, 320, 10], [320, 200, 84], [748, 518, 84]]) {
    const avoid = hudAvoid(W, H, legendY);
    const best = pickCount(30, (n) => layoutStage({ W, H, roots: scenario(n), measure, avoid }));
    rows.push(`${W}x${H} legend@${legendY}: ${best.n} of 30 drawn, fit=${best.L.fit} k=${best.L.k.toFixed(2)} cap=${best.L.cap} tiers=${best.L.tiers}`);
    assert.ok(best.n >= 1);
    if (!best.L.fit) continue; // canvas too small for even one clean agent: drawn anyway, nothing to assert
    const a = audit(best.L, W, H, avoid);
    assert.equal(a.overlaps, 0, `${W}x${H}: ${a.why.join('; ')}`);
    assert.equal(a.outside, 0, `${W}x${H}: ${a.why.join('; ')}`);
  }
  if (process.env.STAGE_LAYOUT_REPORT) console.log(rows.join('\n'));
});

test('pickCount prefers titled layouts, then any clean fit, and always draws someone', () => {
  const fake = (rule) => (n) => rule(n);
  assert.equal(pickCount(10, fake(() => ({ fit: true, cap: 100 }))).n, 10);
  assert.equal(pickCount(10, fake((n) => ({ fit: n <= 8, cap: n <= 6 ? 100 : 0 }))).n, 6); // titled beats more
  assert.equal(pickCount(10, fake((n) => ({ fit: n <= 8, cap: n <= 2 ? 100 : 0 }))).n, 8); // < 3 titled: take the clean crowd
  assert.equal(pickCount(10, fake((n) => ({ fit: true, cap: n <= 5 ? 64 : 48 }))).n, 5); // 48 px titles do not count as titled
  assert.equal(pickCount(10, fake(() => ({ fit: false, cap: 0 }))).n, 1);
  assert.equal(pickCount(0, fake(() => ({ fit: true, cap: 170 }))).n, 0);
});

test('stage layout: conductor titles stay readable at the demo crowd size (17 agents, 800x600)', () => {
  const L = layoutStage({ W: 800, H: 600, roots: scenario(17), measure, avoid: hudAvoid(800, 600) });
  const conductors = L.items.filter((i) => i.role === 'conductor');
  assert.ok(conductors.every((c) => c.label.length >= 8), conductors.map((c) => c.label).join(' | '));
  assert.ok(L.tiers >= 2, 'a crowd uses more than one row instead of a single bottom band');
});

test('stage layout: a lone agent stands mid-floor, not on the front edge', () => {
  const W = 1280, H = 800, g = stageGeom(W, H);
  const L = layoutStage({ W, H, roots: scenario(1), measure });
  const c = L.items[0];
  assert.ok(Math.abs(c.x - g.cx) < 1);
  assert.ok(c.y > g.cy && c.y < g.cy + g.ry * 0.6, `y=${c.y}`);
});

test('stage layout: overflow beyond capacity still places everyone and reports fit=false', () => {
  const L = layoutStage({ W: 320, H: 260, roots: scenario(30), measure });
  assert.equal(L.items.length, 30);
  assert.equal(L.fit, false);
});

test('stage layout: an empty stage is a valid (empty) layout', () => {
  const L = layoutStage({ W: 800, H: 600, roots: [], measure });
  assert.equal(L.fit, true);
  assert.deepEqual(L.items, []);
});

test('ellipsize keeps whole strings that fit and marks cut ones', () => {
  assert.equal(ellipsize('short', 1000, '10px x', measure), 'short');
  const e = ellipsize('Add pagination to orders endpoint', 80, '10px x', measure);
  assert.ok(e.endsWith('…') && measure(e, '10px x') <= 80);
  assert.equal(ellipsize('abcdefgh', 5, '10px x', measure), '');
});
