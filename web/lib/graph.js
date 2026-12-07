// lib/graph.js - force-directed note graph drawn on a canvas.
// Invariants: the layout core is pure (typed arrays, no DOM) and runs a Barnes-Hut quadtree so ~3000
// nodes stay cheap; the renderer asks for animation frames only while the layout is hot, otherwise a
// single frame per interaction. With `ambient: true` the settled graph keeps floating gently, but only
// while the canvas is on screen and the page is visible. Under prefers-reduced-motion the layout settles
// synchronously, is drawn once and never floats. Only titles/ids already fetched from the vault index
// are drawn; nothing leaves the page.
// Side effects: canvas drawing and listeners on the given canvas only.

const PALETTE = ['#f08a5d', '#7aa2ff', '#4fe3b0', '#ffd166', '#c58bff', '#ff6b7d', '#5fd1e0', '#b5e86a', '#ff9fd0', '#e0b27a', '#8fa0ff', '#9aa3b2'];
export const groupColor = (g) => PALETTE[((g | 0) % PALETTE.length + PALETTE.length) % PALETTE.length];

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function rng(seed) {
  let s = (seed >>> 0) || 0x9e3779b9;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

/** Pure force layout. step(budgetMs) runs iterations until the budget is spent; returns true while still hot. */
export function createLayout({ n = 0, edges = [], seed = 1 } = {}) {
  n = Math.max(0, n | 0);
  const x = new Float32Array(n), y = new Float32Array(n);
  const vx = new Float32Array(n), vy = new Float32Array(n);
  const rand = rng(seed);
  const R = Math.sqrt(n) * 5 + 10; // starts tight, then blooms outward
  for (let i = 0; i < n; i++) { const a = rand() * Math.PI * 2, r = Math.sqrt(rand()) * R; x[i] = Math.cos(a) * r; y[i] = Math.sin(a) * r; }
  const ea = [], eb = [];
  const deg = new Uint32Array(n);
  for (const e of edges) {
    const a = e?.[0] | 0, b = e?.[1] | 0;
    if (a === b || a < 0 || b < 0 || a >= n || b >= n) continue;
    ea.push(a); eb.push(b); deg[a]++; deg[b]++;
  }
  const m = ea.length;
  const EA = Int32Array.from(ea), EB = Int32Array.from(eb);

  // Quadtree storage (rebuilt every iteration).
  const cap = Math.max(8, n * 4 + 8);
  const tMass = new Float32Array(cap), tX = new Float32Array(cap), tY = new Float32Array(cap);
  const tCx = new Float32Array(cap), tCy = new Float32Array(cap), tHw = new Float32Array(cap);
  const tCh = new Int32Array(cap * 4), tBody = new Int32Array(cap);
  const stack = new Int32Array(256);
  let used = 0;
  function alloc(cx, cy, hw) {
    const k = used++;
    tMass[k] = 0; tX[k] = 0; tY[k] = 0; tCx[k] = cx; tCy[k] = cy; tHw[k] = hw; tBody[k] = -1;
    tCh[k * 4] = tCh[k * 4 + 1] = tCh[k * 4 + 2] = tCh[k * 4 + 3] = -1;
    return k;
  }
  const quad = (k, px, py) => (px >= tCx[k] ? 1 : 0) + (py >= tCy[k] ? 2 : 0);
  function childFor(k, q) {
    let c = tCh[k * 4 + q];
    if (c < 0) {
      const hw = tHw[k] / 2;
      c = alloc(tCx[k] + (q & 1 ? hw : -hw), tCy[k] + (q & 2 ? hw : -hw), hw);
      tCh[k * 4 + q] = c;
    }
    return c;
  }
  function build() {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i++) { if (x[i] < minX) minX = x[i]; if (x[i] > maxX) maxX = x[i]; if (y[i] < minY) minY = y[i]; if (y[i] > maxY) maxY = y[i]; }
    used = 0;
    const hw = Math.max(maxX - minX, maxY - minY, 1) / 2 + 1;
    alloc((minX + maxX) / 2, (minY + maxY) / 2, hw);
    for (let i = 0; i < n; i++) {
      let k = 0;
      for (let depth = 0; depth < 48; depth++) {
        tMass[k] += 1; tX[k] += x[i]; tY[k] += y[i];
        const leaf = tCh[k * 4] < 0 && tCh[k * 4 + 1] < 0 && tCh[k * 4 + 2] < 0 && tCh[k * 4 + 3] < 0;
        if (leaf && tBody[k] < 0 && tMass[k] === 1) { tBody[k] = i; break; }
        if (leaf && tBody[k] >= 0) {
          const o = tBody[k];
          if (used + 8 > cap || depth >= 47) { tBody[k] = -2; break; } // aggregate leaf: coincident points
          tBody[k] = -1;
          const c = childFor(k, quad(k, x[o], y[o]));
          tMass[c] += 1; tX[c] += x[o]; tY[c] += y[o]; tBody[c] = o;
        }
        if (used + 4 > cap) break;
        k = childFor(k, quad(k, x[i], y[i]));
      }
    }
  }

  const L = { alpha: 1, version: 0, pin: -1, px: 0, py: 0 };
  // Repulsion falls off as 1/d, so gravity sets the overall radius (~sqrt(n * REP / GRAV)) and keeps
  // unlinked notes in a ring close to the clusters instead of far out.
  const ALPHA_MIN = 0.02, DECAY = 0.985, THETA2 = 0.81, REP = 20, LINK = 30, GRAV = 0.06, DAMP = 0.62;

  function iterate() {
    if (n === 0) { L.alpha = 0; return; }
    build();
    const a = L.alpha;
    for (let i = 0; i < n; i++) {
      const px = x[i], py = y[i];
      let fx = 0, fy = 0, sp = 0;
      stack[sp++] = 0;
      while (sp > 0) {
        const k = stack[--sp];
        const mass = tMass[k];
        if (mass === 0) continue;
        const leafBody = tBody[k];
        if (leafBody === i && mass === 1) continue;
        const dx = tX[k] / mass - px, dy = tY[k] / mass - py;
        const d2 = dx * dx + dy * dy;
        const w = tHw[k] * 2;
        const isLeaf = tCh[k * 4] < 0 && tCh[k * 4 + 1] < 0 && tCh[k * 4 + 2] < 0 && tCh[k * 4 + 3] < 0;
        if (isLeaf || w * w < THETA2 * d2) {
          let dd = d2;
          let ux = dx, uy = dy;
          if (dd < 1) { ux += (i % 7) - 3 + 0.5; uy += (i % 5) - 2 + 0.5; dd = 1 + ux * ux + uy * uy; }
          const f = (REP * mass) / dd;
          fx -= ux * f; fy -= uy * f;
        } else {
          for (let q = 0; q < 4; q++) { const c = tCh[k * 4 + q]; if (c >= 0 && sp < 252) stack[sp++] = c; }
        }
      }
      fx -= x[i] * GRAV; fy -= y[i] * GRAV;
      vx[i] += fx * a; vy[i] += fy * a;
    }
    for (let e = 0; e < m; e++) {
      const i = EA[e], j = EB[e];
      let dx = x[j] + vx[j] - x[i] - vx[i], dy = y[j] + vy[j] - y[i] - vy[i];
      let d = Math.sqrt(dx * dx + dy * dy);
      if (d < 0.01) { dx = 0.1; dy = 0.1; d = 0.15; }
      const k = ((d - LINK) / d) * a * 0.35;
      const bias = deg[j] / (deg[i] + deg[j]);
      vx[i] += dx * k * bias; vy[i] += dy * k * bias;
      vx[j] -= dx * k * (1 - bias); vy[j] -= dy * k * (1 - bias);
    }
    const MAXV = 40;
    for (let i = 0; i < n; i++) {
      let ax = vx[i] * DAMP, ay = vy[i] * DAMP;
      if (!Number.isFinite(ax) || !Number.isFinite(ay)) { ax = 0; ay = 0; x[i] = Number.isFinite(x[i]) ? x[i] : 0; y[i] = Number.isFinite(y[i]) ? y[i] : 0; }
      if (ax > MAXV) ax = MAXV; else if (ax < -MAXV) ax = -MAXV;
      if (ay > MAXV) ay = MAXV; else if (ay < -MAXV) ay = -MAXV;
      vx[i] = ax; vy[i] = ay; x[i] += ax; y[i] += ay;
    }
    if (L.pin >= 0) { x[L.pin] = L.px; y[L.pin] = L.py; vx[L.pin] = 0; vy[L.pin] = 0; }
    L.alpha *= DECAY;
    L.version++;
  }

  return {
    x, y, n,
    get alpha() { return L.alpha; },
    get version() { return L.version; },
    get hot() { return L.alpha > ALPHA_MIN; },
    degree: deg,
    step(budgetMs = 8, maxIter = Infinity) {
      if (L.alpha <= ALPHA_MIN) return false;
      const t0 = now();
      let it = 0;
      do { iterate(); it++; } while (L.alpha > ALPHA_MIN && it < maxIter && now() - t0 < budgetMs);
      return L.alpha > ALPHA_MIN;
    },
    reheat(a = 0.5) { L.alpha = Math.max(L.alpha, a); },
    /** Holds node i at (px, py) while the rest of the layout keeps reacting; unpin() lets it go. */
    pin(i, px, py) {
      if (!(i >= 0 && i < n) || !Number.isFinite(px) || !Number.isFinite(py)) return;
      L.pin = i; L.px = px; L.py = py; x[i] = px; y[i] = py; vx[i] = 0; vy[i] = 0; L.version++;
    },
    unpin() { L.pin = -1; },
  };
}

/** Spatial grid over a layout's positions; hit() returns the nearest node within radius r (world units) or -1. */
export function createGrid(layout, cell = 24) {
  let buckets = new Map();
  let ver = -1;
  const key = (cx, cy) => cx * 73856093 ^ cy * 19349663;
  function rebuild() {
    buckets = new Map();
    const { x, y } = layout;
    const n = x.length;
    for (let i = 0; i < n; i++) {
      const k = key(Math.floor(x[i] / cell), Math.floor(y[i] / cell));
      const b = buckets.get(k);
      if (b) b.push(i); else buckets.set(k, [i]);
    }
    ver = layout.version;
  }
  return {
    rebuild,
    hit(px, py, r = cell) {
      if (ver !== layout.version) rebuild();
      const { x, y } = layout;
      const c0 = Math.floor((px - r) / cell), c1 = Math.floor((px + r) / cell);
      const r0 = Math.floor((py - r) / cell), r1 = Math.floor((py + r) / cell);
      let best = -1, bd = r * r;
      for (let cx = c0; cx <= c1; cx++) for (let cy = r0; cy <= r1; cy++) {
        const b = buckets.get(key(cx, cy));
        if (!b) continue;
        for (const i of b) { const dx = x[i] - px, dy = y[i] - py, d = dx * dx + dy * dy; if (d <= bd) { bd = d; best = i; } }
      }
      return best;
    },
  };
}

const nfc = (s) => String(s ?? '').normalize('NFC').toLowerCase();

/** Canvas renderer. See the module header for the frame policy. */
export function createGraph(canvas, { nodes = [], edges = [], groups = [], onOpen = () => {}, reducedMotion, ambient = false, raf = globalThis.requestAnimationFrame?.bind(globalThis) } = {}) {
  let data = { nodes, edges, groups };
  let layout = createLayout({ n: 0 });
  let grid = createGrid(layout, 24);
  let idIndex = new Map();
  let adj = [];
  let match = null;       // Uint8Array or null (filter)
  let visible = null;     // Uint8Array or null (local graph)
  let hl = -1;            // externally highlighted node
  let hover = -1;
  let view = { k: 1, tx: 0, ty: 0 };
  let destroyed = false, scheduled = false, dirty = false;
  let drag = null;                      // { px, py, tx, ty, node } while the pointer is down
  let autoFit = true;                   // follow the layout until the user pans or zooms
  let ph = new Float32Array(0);         // per-node float phase and speed (ambient motion)
  const FLOAT = 2.4, FLOAT_MAX = 4000;  // world units; above FLOAT_MAX nodes the graph stays still when settled
  let w = 300, h = 200, dpr = 1;
  const ctx = canvas.getContext?.('2d') ?? null;
  const reduced = () => (typeof reducedMotion === 'boolean' ? reducedMotion : !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

  function size() {
    const cw = canvas.clientWidth || canvas.width || 300, ch = canvas.clientHeight || canvas.height || 200;
    const d = globalThis.devicePixelRatio || 1;
    if (cw !== w || ch !== h || d !== dpr || canvas.width !== Math.round(cw * d)) {
      w = cw; h = ch; dpr = d;
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
  }
  const toWorld = (sx, sy) => [(sx - view.tx) / view.k, (sy - view.ty) / view.k];

  const onScreen = () => (canvas.offsetParent === undefined || canvas.offsetParent !== null) && !globalThis.document?.hidden;
  const floating = () => ambient && !!raf && layout.n > 0 && layout.n <= FLOAT_MAX && !reduced() && onScreen();

  function fitTarget() {
    const { x, y, n } = layout;
    if (!n) return null;
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (let i = 0; i < n; i++) { if (visible && !visible[i]) continue; if (x[i] < a) a = x[i]; if (x[i] > c) c = x[i]; if (y[i] < b) b = y[i]; if (y[i] > d) d = y[i]; }
    if (!Number.isFinite(a)) return null;
    size();
    const pad = 30;
    const k = Math.max(0.05, Math.min((w - pad * 2) / Math.max(c - a, 40), (h - pad * 2) / Math.max(d - b, 40), 3));
    return { k, tx: w / 2 - ((a + c) / 2) * k, ty: h / 2 - ((b + d) / 2) * k };
  }
  function fit() { const t = fitTarget(); if (t) view = t; }
  // While the layout is still moving, glide toward the fitted view instead of jumping to it.
  function follow() {
    const t = fitTarget();
    if (!t) return;
    const e = 0.14;
    view = { k: view.k + (t.k - view.k) * e, tx: view.tx + (t.tx - view.tx) * e, ty: view.ty + (t.ty - view.ty) * e };
  }

  function draw() {
    dirty = false;
    if (!ctx) return;
    size();
    const { x, y, n } = layout;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!n) return;
    const { k, tx, ty } = view;
    const focus = hover >= 0 ? hover : hl;
    const nb = focus >= 0 ? new Set([focus, ...adj[focus]]) : null;
    const fl = floating() ? now() / 1000 : -1;
    const sx = fl < 0 ? (i) => x[i] * k + tx : (i) => (x[i] + Math.sin(fl * ph[i * 3 + 2] + ph[i * 3]) * FLOAT) * k + tx;
    const sy = fl < 0 ? (i) => y[i] * k + ty : (i) => (y[i] + Math.cos(fl * ph[i * 3 + 2] * 0.83 + ph[i * 3 + 1]) * FLOAT) * k + ty;
    const dimmed = (i) => (nb && !nb.has(i)) || (match && !match[i]);
    // Edges: three batches (dim, normal, highlighted), culled when both ends are off the same side.
    const E = data.edges;
    const segs = [[], [], []];
    for (let e = 0; e < E.length; e++) {
      const i = E[e][0], j = E[e][1];
      if (i >= n || j >= n) continue;
      if (visible && !(visible[i] && visible[j])) continue;
      const ax = sx(i), ay = sy(i), bx = sx(j), by = sy(j);
      if ((ax < 0 && bx < 0) || (ay < 0 && by < 0) || (ax > w && bx > w) || (ay > h && by > h)) continue;
      const hot = focus >= 0 && (i === focus || j === focus);
      const dim = !hot && (nb || (match && !(match[i] && match[j])));
      segs[hot ? 2 : dim ? 0 : 1].push(ax, ay, bx, by);
    }
    const styles = [['rgba(154,147,176,0.07)', 1], ['rgba(154,147,176,0.28)', 1], ['rgba(240,138,93,0.9)', 1.4]];
    for (let s = 0; s < 3; s++) {
      const a = segs[s]; if (!a.length) continue;
      ctx.strokeStyle = styles[s][0]; ctx.lineWidth = styles[s][1]; ctx.beginPath();
      for (let q = 0; q < a.length; q += 4) { ctx.moveTo(a[q], a[q + 1]); ctx.lineTo(a[q + 2], a[q + 3]); }
      ctx.stroke();
    }
    // Nodes: batched per group and dim state.
    for (const pass of [true, false]) {
      ctx.globalAlpha = pass ? 0.18 : 1;
      const byG = new Map();
      for (let i = 0; i < n; i++) {
        if (visible && !visible[i]) continue;
        if (!!dimmed(i) !== pass) continue;
        const X = sx(i), Y = sy(i);
        if (X < -10 || Y < -10 || X > w + 10 || Y > h + 10) continue;
        const g = (data.nodes[i]?.g ?? 0) | 0;
        let p = byG.get(g); if (!p) { p = []; byG.set(g, p); }
        p.push(X, Y, (2 + Math.min(7, Math.sqrt(layout.degree[i]) * 1.1)) * Math.min(1.6, Math.max(0.7, Math.sqrt(k))));
      }
      for (const [g, p] of byG) {
        ctx.fillStyle = groupColor(g); ctx.beginPath();
        for (let q = 0; q < p.length; q += 3) { ctx.moveTo(p[q] + p[q + 2], p[q + 1]); ctx.arc(p[q], p[q + 1], p[q + 2], 0, Math.PI * 2); }
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    if (focus >= 0) {
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(sx(focus), sy(focus), 9, 0, Math.PI * 2); ctx.stroke();
    }
    // Labels: only when zoomed in, or for the highlighted neighbourhood.
    ctx.font = '11px ui-sans-serif, system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.fillStyle = '#ece8f5';
    let drawn = 0;
    const label = (i) => {
      const t = data.nodes[i]?.t; if (!t) return;
      const X = sx(i), Y = sy(i);
      if (X < 0 || Y < 0 || X > w || Y > h) return;
      ctx.fillText(String(t).slice(0, 40), X, Y - 11); drawn++;
    };
    if (nb) { for (const i of nb) { if (drawn > 60) break; if (!visible || visible[i]) label(i); } }
    else if (k > 1.6) { for (let i = 0; i < n && drawn < 250; i++) { if ((!visible || visible[i]) && (!match || match[i])) label(i); } }
  }

  function frame() {
    scheduled = false;
    if (destroyed) return;
    let hot = false;
    // A couple of iterations per frame on ordinary vaults so the settling is visible; big ones use the time budget.
    if (layout.hot && !reduced()) { hot = layout.step(8, layout.n <= 1500 ? 2 : Infinity); if (autoFit && !drag) follow(); }
    draw();
    if (hot || floating()) request();
  }
  function request() {
    if (destroyed || scheduled) return;
    if (!raf) { draw(); return; }
    scheduled = true; raf(frame);
  }
  const invalidate = () => { dirty = true; request(); };

  function build(index) {
    data = { nodes: index?.nodes ?? [], edges: index?.edges ?? [], groups: index?.groups ?? [] };
    layout = createLayout({ n: data.nodes.length, edges: data.edges, seed: 7 });
    grid = createGrid(layout, 24);
    idIndex = new Map(); data.nodes.forEach((nd, i) => idIndex.set(nd.id, i));
    adj = Array.from({ length: data.nodes.length }, () => []);
    for (const e of data.edges) { if (adj[e[0]] && adj[e[1]]) { adj[e[0]].push(e[1]); adj[e[1]].push(e[0]); } }
    match = null; visible = null; hl = -1; hover = -1; autoFit = true; drag = null;
    ph = new Float32Array(data.nodes.length * 3);
    const pr = rng(data.nodes.length + 11);
    for (let i = 0; i < data.nodes.length; i++) { ph[i * 3] = pr() * 6.283; ph[i * 3 + 1] = pr() * 6.283; ph[i * 3 + 2] = 0.55 + pr() * 0.75; }
    if (reduced() || !raf) {
      const t0 = now();
      while (layout.step(50) && now() - t0 < 1500);
    } else layout.step(4, 2); // the rest settles over animation frames
    fit();
    invalidate();
  }

  function setFilter(q) {
    const s = nfc(q).trim();
    if (!s) match = null;
    else { match = new Uint8Array(layout.n); data.nodes.forEach((nd, i) => { if (nfc(nd.t).includes(s) || nfc(nd.id).includes(s)) match[i] = 1; }); }
    invalidate();
  }
  function setHighlight(id) { hl = id == null ? -1 : (idIndex.get(id) ?? -1); invalidate(); }
  function local(id) {
    if (id == null || !idIndex.has(id)) { visible = null; invalidate(); return; }
    const s = idIndex.get(id);
    visible = new Uint8Array(layout.n);
    visible[s] = 1;
    for (const a of adj[s]) { visible[a] = 1; for (const b of adj[a]) visible[b] = 1; }
    hl = s;
    invalidate();
  }
  function focus(id) {
    const i = idIndex.get(id);
    if (i === undefined) return;
    size();
    const k = Math.max(view.k, 1.7);
    view = { k, tx: w / 2 - layout.x[i] * k, ty: h / 2 - layout.y[i] * k };
    hl = i;
    invalidate();
  }

  // ---- interaction
  let moved = false, lastOpen = 0;
  const pos = (e) => {
    const r = canvas.getBoundingClientRect?.() ?? { left: 0, top: 0 };
    return [(e.clientX ?? 0) - r.left, (e.clientY ?? 0) - r.top];
  };
  function pick(sx_, sy_) {
    const [wx, wy] = toWorld(sx_, sy_);
    const i = grid.hit(wx, wy, 10 / view.k);
    return i >= 0 && (!visible || visible[i]) ? i : -1;
  }
  const onDown = (e) => { const [px, py] = pos(e); drag = { px, py, tx: view.tx, ty: view.ty, node: pick(px, py) }; moved = false; };
  const onMove = (e) => {
    const [px, py] = pos(e);
    if (drag) {
      const dx = px - drag.px, dy = py - drag.py;
      if (moved || Math.abs(dx) + Math.abs(dy) > 4) {
        moved = true;
        if (drag.node >= 0 && !reduced()) {
          // Dragging a node: it follows the pointer and its neighbours are pulled along.
          const [wx, wy] = toWorld(px, py);
          layout.pin(drag.node, wx, wy); layout.reheat(0.3);
        } else { autoFit = false; view.tx = drag.tx + dx; view.ty = drag.ty + dy; }
        invalidate();
      }
      return;
    }
    const i = pick(px, py);
    if (i !== hover) { hover = i; if (canvas.style) canvas.style.cursor = i >= 0 ? 'pointer' : 'grab'; invalidate(); }
  };
  const open = (px, py) => {
    const i = pick(px, py);
    if (i >= 0) { lastOpen = now(); onOpen(data.nodes[i].id); }
  };
  const onUp = (e) => {
    const was = drag; drag = null;
    if (!was) return;
    layout.unpin();
    if (!moved) { const [px, py] = pos(e); open(px, py); }
    else if (was.node >= 0) { lastOpen = now(); invalidate(); } // a drag is not a click
  };
  const onClick = (e) => { if (now() - lastOpen < 400) return; const [px, py] = pos(e); open(px, py); };
  const onLeave = () => { drag = null; layout.unpin(); if (hover !== -1) { hover = -1; invalidate(); } };
  const onWheel = (e) => {
    e.preventDefault?.();
    const [px, py] = pos(e);
    const f = Math.exp(-(e.deltaY ?? 0) * 0.0015);
    const k = Math.min(8, Math.max(0.05, view.k * f));
    const r = k / view.k;
    view = { k, tx: px - (px - view.tx) * r, ty: py - (py - view.ty) * r };
    autoFit = false;
    invalidate();
  };
  const L = (t, f, o) => canvas.addEventListener?.(t, f, o);
  L('pointerdown', onDown); L('pointermove', onMove); L('pointerup', onUp); L('pointerleave', onLeave);
  L('mousedown', onDown); L('mousemove', onMove); L('mouseup', onUp); L('mouseleave', onLeave);
  L('click', onClick); L('wheel', onWheel, { passive: false });
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => invalidate()) : null;
  ro?.observe?.(canvas);
  const onVis = () => invalidate(); // floating pauses while the page is hidden; pick it up again
  globalThis.document?.addEventListener?.('visibilitychange', onVis);

  build(data);

  return {
    setFilter, setHighlight, setData: build, focus, local,
    resize() { invalidate(); },
    fit() { autoFit = true; fit(); invalidate(); },
    destroy() {
      destroyed = true;
      for (const [t, f] of [['pointerdown', onDown], ['pointermove', onMove], ['pointerup', onUp], ['pointerleave', onLeave], ['mousedown', onDown], ['mousemove', onMove], ['mouseup', onUp], ['mouseleave', onLeave], ['click', onClick], ['wheel', onWheel]]) canvas.removeEventListener?.(t, f);
      ro?.disconnect?.();
      globalThis.document?.removeEventListener?.('visibilitychange', onVis);
    },
  };
}
