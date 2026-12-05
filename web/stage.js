// stage.js - the "orchestra pit": a canvas visualisation of live agent sessions.
//
// Metaphor: each root session is a CONDUCTOR on a podium; its subagents are MUSICIANS on an arc
// behind it. Harnesses are colour-coded and grouped left-to-right along a curved stage. Tool
// calls become note particles flying along parent-child edges; token throughput drives glow and
// baton tempo. Waiting agents sway, idle ones dim, finished ones bow and walk to the BACKSTAGE shelf.
//
// Invariants (for the AI maintainer):
//  - Read-only view: this module only draws; it never mutates the session objects it is given.
//  - Pure browser module: no network, no storage. All text drawn comes from canvas fillText
//    (never HTML), so transcript snippets cannot inject markup. Tooltip uses textContent.
//  - Node cap MAX_NODES: extra sessions are counted in a '+N more' pill, never drawn.
//  - Animation pauses when the tab is hidden (visibilitychange) and degrades to ~2 fps with
//    snapping positions when prefers-reduced-motion is set.
//  - Layout targets are recomputed only when the session set changes (layoutDirty); per-frame
//    work is easing + drawing only.
import { hColor, hLabel, HARNESS_ORDER, shortModel, clip, fmtUsd } from './lib/format.js';
import { attentionKind, attentionShort, attentionFor } from './lib/attention.js';

const MAX_NODES = 48;
const SHELF_MAX = 10;
const SHELF_MAX_AGE = 12 * 3600 * 1000;
const NOTES = ['♪', '♫', '♩', '♬'];
const PRI = { running: 0, waiting: 1, idle: 2, finished: 3 };
// Cue marks for sessions that need the human: a spike-tape ring on the floor plus a speech tag over the head.
// Working agents get neither, so "needs you" reads from across the room. Colours: reply = warm, approval = curtain red.
const CUE = { input: { col: '#ffd166', mark: null }, permission: { col: '#ff6b7d', mark: '!' }, stalled: { col: '#9a93b0', mark: '?' } };

const hex = (h) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const rgba = (h, a) => { const [r, g, b] = hex(h); return `rgba(${r},${g},${b},${a})`; };
const mix = (h, t) => { const [r, g, b] = hex(h); const f = (c) => Math.round(t >= 0 ? c + (255 - c) * t : c * (1 + t)); return `rgb(${f(r)},${f(g)},${f(b)})`; };
const rnd = (a, b) => a + Math.random() * (b - a);
const tokTotal = (s) => (s?.tokens?.in ?? 0) + (s?.tokens?.out ?? 0) + (s?.tokens?.cacheWrite ?? 0);
const lastAct = (s) => (s?.activity ?? []).reduce((m, a) => (!m || a.ts > m.ts ? a : m), null);

export function createStage({ canvas, tip, onSelect }) {
  const ctx = canvas.getContext('2d');
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reduced = motion.matches;
  motion.addEventListener?.('change', (e) => { reduced = e.matches; });

  let W = 0, H = 0, dpr = 1, bg = null;
  let sessions = new Map();
  const ents = new Map();
  const particles = [];
  let groups = [];
  let hiddenCount = 0;
  let layoutDirty = true;
  let raf = 0, running = false, lastT = 0, lastDraw = 0;
  let hover = null;
  let mouse = null;
  let shelfIds = [];

  // ---- static background (curtains, floor, footlights, audience) ----------------------------
  function ellipseGeom() { return { cx: W / 2, cy: H * 0.70, rx: W * 0.47, ry: H * 0.26 }; }
  function frontY(x) { const g = ellipseGeom(); const u = Math.min(1, Math.abs(x - g.cx) / g.rx); return g.cy + g.ry * Math.sqrt(1 - u * u); }

  function paintBg() {
    bg = document.createElement('canvas');
    bg.width = Math.max(1, Math.floor(W * dpr)); bg.height = Math.max(1, Math.floor(H * dpr));
    const c = bg.getContext('2d');
    c.scale(dpr, dpr);
    const room = c.createLinearGradient(0, 0, 0, H);
    room.addColorStop(0, '#0b0813'); room.addColorStop(0.55, '#120c1b'); room.addColorStop(1, '#07050b');
    c.fillStyle = room; c.fillRect(0, 0, W, H);
    // back wall glow
    const wall = c.createRadialGradient(W / 2, H * 0.35, 20, W / 2, H * 0.35, W * 0.6);
    wall.addColorStop(0, 'rgba(120,70,110,.22)'); wall.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = wall; c.fillRect(0, 0, W, H);
    // floor
    const g = ellipseGeom();
    const fl = c.createRadialGradient(g.cx, g.cy - g.ry * 0.3, 10, g.cx, g.cy, g.rx);
    fl.addColorStop(0, '#2a1d33'); fl.addColorStop(0.7, '#1a1224'); fl.addColorStop(1, '#0f0a16');
    c.beginPath(); c.ellipse(g.cx, g.cy, g.rx, g.ry, 0, 0, Math.PI * 2); c.fillStyle = fl; c.fill();
    c.save(); c.clip();
    c.strokeStyle = 'rgba(255,255,255,.035)'; c.lineWidth = 1;
    for (let i = 1; i < 14; i++) { c.beginPath(); c.ellipse(g.cx, g.cy, g.rx * (i / 14), g.ry * (i / 14), 0, 0, Math.PI * 2); c.stroke(); }
    for (let i = -10; i <= 10; i++) { c.beginPath(); c.moveTo(g.cx + i * g.rx * 0.1, g.cy - g.ry); c.lineTo(g.cx + i * g.rx * 0.2, g.cy + g.ry); c.stroke(); }
    c.restore();
    c.beginPath(); c.ellipse(g.cx, g.cy, g.rx, g.ry, 0, 0, Math.PI * 2);
    c.strokeStyle = 'rgba(240,138,93,.35)'; c.lineWidth = 2; c.stroke();
    // footlights
    for (let a = 0.12; a < Math.PI - 0.1; a += 0.075) {
      const x = g.cx + Math.cos(a) * g.rx * 1.0, y = g.cy + Math.sin(a) * g.ry * 1.0 + 6;
      const gl = c.createRadialGradient(x, y, 0, x, y, 12);
      gl.addColorStop(0, 'rgba(255,214,150,.85)'); gl.addColorStop(1, 'rgba(255,170,90,0)');
      c.fillStyle = gl; c.fillRect(x - 12, y - 12, 24, 24);
    }
    // curtains
    for (const side of [0, 1]) {
      const w = Math.max(60, W * 0.075);
      const x0 = side ? W - w : 0;
      const cg = c.createLinearGradient(x0, 0, x0 + w, 0);
      const dark = '#2a0912', mid = '#6d1426';
      if (side) { cg.addColorStop(0, '#00000000'); cg.addColorStop(0.35, mid); cg.addColorStop(1, dark); } else { cg.addColorStop(0, dark); cg.addColorStop(0.65, mid); cg.addColorStop(1, '#00000000'); }
      c.fillStyle = cg; c.fillRect(x0, 0, w, H);
      c.strokeStyle = 'rgba(0,0,0,.35)';
      for (let i = 0; i < 7; i++) { const x = x0 + (i / 7) * w + (side ? 0 : 0); c.beginPath(); c.moveTo(x, 0); c.bezierCurveTo(x + 6, H * 0.3, x - 6, H * 0.6, x + 2, H); c.stroke(); }
    }
    // pelmet
    c.fillStyle = '#4a0f1f'; c.fillRect(0, 0, W, 16);
    c.fillStyle = '#7a1a30';
    for (let x = 0; x < W + 40; x += 40) { c.beginPath(); c.moveTo(x, 14); c.quadraticCurveTo(x + 20, 36, x + 40, 14); c.closePath(); c.fill(); }
    // audience silhouettes
    c.fillStyle = '#040308';
    for (let x = -10; x < W + 20; x += 34) {
      const hh = 6 + ((x * 7919) % 11);
      c.beginPath(); c.arc(x + 12, H - 6 - hh * 0.2, 9, 0, Math.PI * 2); c.fill();
      c.beginPath(); c.ellipse(x + 12, H + 4, 17, 15 + hh * 0.4, 0, Math.PI, 0); c.fill();
    }
  }

  function resize() {
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = Math.max(320, Math.floor(r.width)); H = Math.max(260, Math.floor(r.height));
    canvas.width = Math.floor(W * dpr); canvas.height = Math.floor(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    paintBg();
    layoutDirty = true;
    if (!running) draw(performance.now());
  }

  // ---- layout ---------------------------------------------------------------------------------
  function ensure(s, now, silent) {
    let e = ents.get(s.id);
    if (!e) {
      const g = ellipseGeom();
      e = { id: s.id, s, x: g.cx, y: g.cy - 40, tx: g.cx, ty: g.cy, sc: 0.01, tsc: 1, alpha: 0, ta: 1, state: 'active', role: 'musician', parent: null, phase: Math.random() * 6.28, rate: 0, lastTok: tokTotal(s), lastAct: lastAct(s)?.ts ?? 0, bowAt: 0, born: now, color: hColor(s.harness) };
      ents.set(s.id, e);
    }
    e.s = s; e.color = hColor(s.harness);
    return e;
  }

  function computeLayout(now) {
    layoutDirty = false;
    const all = [...sessions.values()];
    const live = all.filter((s) => s.status !== 'finished')
      .sort((a, b) => (PRI[a.status] - PRI[b.status]) || (b.lastActivityAt - a.lastActivityAt));
    const shown = live.slice(0, MAX_NODES);
    hiddenCount = Math.max(0, live.length - shown.length);
    const shownSet = new Set(shown.map((s) => s.id));
    const kids = new Map();
    const roots = [];
    for (const s of shown) {
      if (s.parentId && shownSet.has(s.parentId)) { (kids.get(s.parentId) ?? kids.set(s.parentId, []).get(s.parentId)).push(s); } else roots.push(s);
    }
    const order = (h) => { const i = HARNESS_ORDER.indexOf(h); return i < 0 ? 99 : i; };
    roots.sort((a, b) => (order(a.harness) - order(b.harness)) || (a.startedAt - b.startedAt));
    const descOf = (s) => { const out = []; const q = [...(kids.get(s.id) ?? [])]; while (q.length) { const c = q.shift(); out.push(c); q.push(...(kids.get(c.id) ?? [])); } return out; };

    const k = Math.max(0.7, Math.min(1.5, H / 600, W / 1000));
    const x0 = Math.max(70, W * 0.08), x1 = W - Math.max(70, W * 0.08);
    const weights = roots.map((r) => 1 + Math.ceil(descOf(r).length / 1.4));
    const tw = weights.reduce((a, b) => a + b, 0) || 1;
    let cursor = x0;
    groups = [];
    roots.forEach((r, i) => {
      const slotW = Math.min(((x1 - x0) * weights[i]) / tw, 440 * k);
      weights[i] = slotW;
    });
    const used = weights.reduce((a, b) => a + b, 0);
    cursor = x0 + Math.max(0, (x1 - x0 - used) / 2);
    const placed = new Set();
    roots.forEach((r, i) => {
      const sw = weights[i];
      const cx = cursor + sw / 2;
      cursor += sw;
      const baseY = frontY(cx) - H * 0.2;
      const e = ensure(r, now); placed.add(r.id);
      Object.assign(e, { role: 'conductor', parent: null, tx: cx, ty: baseY, tsc: 1.28 * k, ta: 1 });
      if (e.state !== 'active') { e.state = 'active'; e.bowAt = 0; }
      const gl = groups[groups.length - 1];
      if (gl && gl.id === r.harness) { gl.x1 = cursor - 6; } else groups.push({ id: r.harness, x0: cursor - sw + 6, x1: cursor - 6 });
      const d = descOf(r);
      let idx = 0, ring = 0;
      while (idx < d.length) {
        const Rx = Math.max(40 * k, Math.min(sw / 2 - 16, (62 + ring * 48 + d.length * 4) * k));
        const Ry = (34 + ring * 30) * k;
        const cap = Math.max(3, Math.floor((Rx * 2.3) / (30 * k)));
        const n = Math.min(cap, d.length - idx);
        for (let j = 0; j < n; j++) {
          const f = n === 1 ? 0.5 : j / (n - 1);
          const th = Math.PI * (1.08 + f * 0.84);
          const c = d[idx + j];
          const ce = ensure(c, now); placed.add(c.id);
          const pid = c.parentId && shownSet.has(c.parentId) ? c.parentId : r.id;
          Object.assign(ce, { role: 'musician', parent: pid, tx: cx + Math.cos(th) * Rx, ty: baseY + 4 + Math.sin(th) * Ry, tsc: 0.95 * k, ta: 1 });
          if (ce.state !== 'active') { ce.state = 'active'; ce.bowAt = 0; }
        }
        idx += n; ring++;
      }
    });

    // finished: shelf
    const fin = all.filter((s) => s.status === 'finished' && (ents.has(s.id) || now - s.lastActivityAt < SHELF_MAX_AGE))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, SHELF_MAX);
    shelfIds = fin.map((s) => s.id);
    fin.forEach((s, i) => {
      const had = ents.get(s.id);
      const e = ensure(s, now); placed.add(s.id);
      e.parent = null; e.role = 'musician'; e.tsc = 0.5 * k; e.ta = 0.7;
      e.tx = W - 56 - i * 30 * k; e.ty = 60;
      if (!had) { e.x = e.tx; e.y = e.ty; e.sc = e.tsc; e.alpha = 0.7; e.state = 'shelf'; }
      else if (e.state === 'active') { e.state = 'bowing'; e.bowAt = now; }
    });
    for (const [id, e] of ents) {
      if (placed.has(id)) continue;
      if (e.state !== 'gone') { e.state = 'gone'; e.ta = 0; e.tsc = 0.01; }
    }
  }

  // ---- external updates -----------------------------------------------------------------------
  function setSessions(map) { sessions = map; layoutDirty = true; }

  /** Call with sessions that just changed (patch) to turn activity into notes and glow. */
  function noteChanged(list) {
    for (const s of list) {
      const e = ents.get(s.id);
      if (!e) continue;
      const t = tokTotal(s);
      if (t > e.lastTok) e.rate += t - e.lastTok;
      e.lastTok = t;
      const a = lastAct(s);
      if (a && a.ts > e.lastAct) {
        e.lastAct = a.ts;
        const n = a.type === 'tool' ? (1 + (Math.random() < 0.5 ? 1 : 0)) : 1;
        for (let i = 0; i < n; i++) emit(e);
      }
    }
  }

  function emit(e) {
    if (reduced || particles.length > 220 || e.state !== 'active') return;
    const par = e.parent ? ents.get(e.parent) : null;
    const sy = e.y - 36 * e.sc;
    let p;
    if (par && par.state === 'active') p = { x0: e.x, y0: sy, x1: par.x, y1: par.y - 40 * par.sc, cx: (e.x + par.x) / 2 + rnd(-20, 20), cy: Math.min(e.y, par.y) - rnd(50, 90) };
    else p = { x0: e.x, y0: sy, x1: e.x + rnd(-40, 40), y1: sy - rnd(110, 190), cx: e.x + rnd(-50, 50), cy: sy - rnd(50, 100) };
    particles.push({ ...p, t: 0, dur: rnd(1.1, 1.9), color: mix(e.color, 0.35), g: NOTES[(Math.random() * NOTES.length) | 0], size: rnd(13, 19) });
  }

  // ---- frame ----------------------------------------------------------------------------------
  function step(dt, now) {
    if (layoutDirty) computeLayout(now);
    const snap = reduced;
    for (const [id, e] of ents) {
      const ease = (r) => (snap ? 1 : 1 - Math.exp(-dt * r));
      if (e.state === 'bowing') {
        if (now - e.bowAt > (snap ? 50 : 1000)) e.state = 'walking';
      } else if (e.state === 'walking') {
        if (Math.hypot(e.tx - e.x, e.ty - e.y) < 3) e.state = 'shelf';
      }
      const frozen = e.state === 'bowing';
      const kPos = e.state === 'walking' ? ease(1.6) : e.state === 'active' ? ease(5) : ease(8);
      if (!frozen) { e.x += (e.tx - e.x) * kPos; e.y += (e.ty - e.y) * kPos; }
      e.sc += (e.tsc - e.sc) * ease(7);
      e.alpha += (e.ta - e.alpha) * ease(4);
      e.rate *= Math.exp(-dt / 4);
      const st = e.s.status;
      const glow = 1 - Math.exp(-e.rate / 6000);
      e.glow = e.state === 'active' && st === 'running' ? 0.18 + 0.82 * glow : e.state === 'active' && st === 'waiting' ? 0.12 : 0.03;
      const speed = e.state === 'walking' ? 7 : st === 'running' ? 2.2 + glow * 5 : st === 'waiting' ? 1.1 : 0;
      e.phase += dt * speed;
      if (!snap && e.state === 'active' && st === 'running' && Math.random() < dt * (0.35 + glow * 3.5)) emit(e);
      if (e.state === 'gone' && e.alpha < 0.03) ents.delete(id);
    }
    for (let i = particles.length - 1; i >= 0; i--) { particles[i].t += dt / particles[i].dur; if (particles[i].t >= 1) particles.splice(i, 1); }
  }

  const rr = (c, x, y, w, h, r) => { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); };

  function emblem(c, id, col) {
    c.fillStyle = col;
    c.beginPath();
    switch (id) {
      case 'omp': c.rect(-3.4, -3.4, 6.8, 6.8); break;
      case 'codex': c.moveTo(0, -4.4); c.lineTo(4.4, 0); c.lineTo(0, 4.4); c.lineTo(-4.4, 0); c.closePath(); break;
      case 'vibe': c.moveTo(0, -4.2); c.lineTo(4.2, 3.2); c.lineTo(-4.2, 3.2); c.closePath(); break;
      case 'agy': for (let i = 0; i < 8; i++) { const r = i % 2 ? 1.8 : 4.6; const a = (i * Math.PI) / 4 - Math.PI / 2; c.lineTo(Math.cos(a) * r, Math.sin(a) * r); } c.closePath(); break;
      default: c.arc(0, 0, 3.6, 0, Math.PI * 2);
    }
    c.fill();
  }

  function figure(e, now) {
    const s = e.s, st = s.status;
    const cond = e.role === 'conductor';
    const sc = e.sc * (cond ? 1 : 1);
    if (sc < 0.03) return;
    const col = e.color;
    const dim = e.state === 'active' ? (st === 'idle' ? 0.5 : 1) : 1;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, e.alpha * dim));
    ctx.translate(e.x, e.y);
    const ak = e.state === 'active' ? attentionKind(s) : null;
    const cue = ak ? CUE[ak] : null;
    if (cue) {
      // spike-tape ring that breathes slowly (static under reduced motion)
      const br = reduced ? 0.5 : 0.5 + 0.5 * Math.sin(now / 520 + e.phase);
      ctx.save(); ctx.strokeStyle = rgba(cue.col, 0.35 + 0.4 * br); ctx.lineWidth = 1.6; ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.ellipse(0, 3, (22 + br * 3) * sc, (7.5 + br * 1.2) * sc, 0, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
    }
    // shadow
    ctx.fillStyle = 'rgba(0,0,0,.5)'; ctx.beginPath(); ctx.ellipse(0, 3, 14 * sc, 4.5 * sc, 0, 0, Math.PI * 2); ctx.fill();
    // podium for conductors
    if (cond && e.state === 'active') {
      ctx.fillStyle = '#241a2e'; ctx.beginPath(); ctx.ellipse(0, 2, 22 * sc, 7 * sc, 0, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = rgba(col, 0.55); ctx.lineWidth = 1.5; ctx.stroke();
    }
    // glow
    if (e.glow > 0.04) {
      const R = (34 + e.glow * 34) * sc;
      const g = ctx.createRadialGradient(0, -22 * sc, 2, 0, -22 * sc, R);
      g.addColorStop(0, rgba(col, 0.1 + e.glow * 0.5)); g.addColorStop(1, rgba(col, 0));
      ctx.fillStyle = g; ctx.fillRect(-R, -22 * sc - R, R * 2, R * 2);
    }
    // pose
    let rot = 0, squash = 1, bob = 0;
    if (e.state === 'bowing') { const p = Math.min(1, (now - e.bowAt) / 1000); rot = Math.sin(p * Math.PI) * 0.55; squash = 1 - 0.16 * Math.sin(p * Math.PI); }
    else if (e.state === 'walking') bob = -Math.abs(Math.sin(e.phase)) * 3 * sc;
    else if (e.state === 'active' && st === 'running') bob = -Math.abs(Math.sin(e.phase)) * 2.2 * sc;
    else if (e.state === 'active' && st === 'waiting') rot = Math.sin(e.phase) * 0.09;
    ctx.translate(0, bob);
    ctx.rotate(rot);
    ctx.scale(sc, sc * squash);
    // body
    const bg2 = ctx.createLinearGradient(0, -28, 0, 0);
    bg2.addColorStop(0, mix(col, 0.15)); bg2.addColorStop(1, mix(col, -0.55));
    ctx.fillStyle = bg2;
    ctx.beginPath(); ctx.moveTo(-9.5, 0); ctx.quadraticCurveTo(-11, -20, -5.5, -27); ctx.lineTo(5.5, -27); ctx.quadraticCurveTo(11, -20, 9.5, 0); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = rgba('#ffffff', 0.12); ctx.lineWidth = 0.8; ctx.stroke();
    // head
    ctx.fillStyle = '#efe2d0'; ctx.beginPath(); ctx.arc(0, -34, 6.2, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = rgba(col, 0.9); ctx.lineWidth = 1.4; ctx.stroke();
    // emblem
    ctx.save(); ctx.translate(0, -16); emblem(ctx, s.harness, 'rgba(10,9,16,.78)'); ctx.restore();
    if (cond) {
      // baton
      const speed = st === 'running' ? 1 : 0.25;
      const a = -1.15 + Math.sin(e.phase * 1.7) * 0.6 * speed;
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.7; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(8, -22); ctx.lineTo(8 + Math.cos(a) * 24, -22 + Math.sin(a) * 24); ctx.stroke();
      ctx.fillStyle = rgba(col, 0.95); ctx.beginPath(); ctx.arc(8 + Math.cos(a) * 24, -22 + Math.sin(a) * 24, 2, 0, Math.PI * 2); ctx.fill();
    } else {
      // instrument: a little ring that shimmers with throughput
      ctx.lineWidth = 1.6; ctx.strokeStyle = mix(col, 0.35);
      const sway = st === 'running' ? Math.sin(e.phase * 1.3) * 2 : 0;
      ctx.beginPath(); ctx.arc(-8 + sway, -12, 4, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.restore();
    // overlays in screen space
    if (e.state === 'active') {
      const top = e.y - 52 * e.sc;
      const cueKind = attentionKind(s);
      if (cueKind && cueKind !== 'tool-quiet') {
        const cu = CUE[cueKind];
        ctx.save(); ctx.globalAlpha = e.alpha;
        ctx.fillStyle = 'rgba(20,16,30,.92)'; ctx.strokeStyle = cu.col; ctx.lineWidth = 1;
        rr(ctx, e.x - 12, top - 14, 24, 14, 6); ctx.fill(); ctx.stroke();
        ctx.fillStyle = cu.col;
        if (cu.mark) { ctx.font = '700 11px ui-sans-serif, system-ui'; ctx.textAlign = 'center'; ctx.fillText(cu.mark, e.x, top - 3); }
        else for (let i = 0; i < 3; i++) { ctx.globalAlpha = e.alpha * (reduced ? 0.8 : 0.4 + 0.6 * Math.max(0, Math.sin(now / 300 - i * 0.8))); ctx.beginPath(); ctx.arc(e.x - 6 + i * 6, top - 7, 1.6, 0, Math.PI * 2); ctx.fill(); }
        ctx.restore();
      } else if (st === 'idle') {
        ctx.save(); ctx.globalAlpha = e.alpha * 0.7; ctx.fillStyle = '#9a93b0'; ctx.font = 'italic 11px ui-sans-serif, system-ui'; ctx.textAlign = 'center'; ctx.fillText('z z', e.x + 10, top - 4); ctx.restore();
      }
    }
    // label
    if ((e.role === 'conductor' || (e.state === 'active' && ents.size <= 7) || hover === e.id) && e.alpha > 0.1) {
      ctx.save(); ctx.globalAlpha = Math.min(1, e.alpha) * (e.state === 'shelf' ? 0.55 : 0.9);
      ctx.textAlign = 'center'; ctx.font = `${e.role === 'conductor' ? 600 : 500} ${e.role === 'conductor' ? 11.5 : 10}px ui-sans-serif, system-ui`;
      const txt = e.role === 'conductor' ? clip(s.title || s.project || hLabel(s.harness), 22) : shortModel(s.model);
      ctx.fillStyle = 'rgba(0,0,0,.55)'; ctx.fillText(txt, e.x + 0.6, e.y + 19 * Math.max(0.8, e.sc) + 0.6);
      ctx.fillStyle = e.role === 'conductor' ? '#f2edf9' : '#bdb5d0'; ctx.fillText(txt, e.x, e.y + 19 * Math.max(0.8, e.sc));
      ctx.restore();
    }
    if (hover === e.id) { ctx.save(); ctx.strokeStyle = '#fff'; ctx.globalAlpha = 0.8; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.ellipse(e.x, e.y - 20 * e.sc, 20 * e.sc, 30 * e.sc, 0, 0, Math.PI * 2); ctx.stroke(); ctx.restore(); }
  }

  function draw(now) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (bg) ctx.drawImage(bg, 0, 0, W, H);
    const list = [...ents.values()];
    // spotlights
    ctx.save(); ctx.globalCompositeOperation = 'lighter';
    for (const e of list) {
      if (e.role !== 'conductor' || e.state !== 'active') continue;
      const w = 70 + e.glow * 40, topY = 14;
      const g = ctx.createLinearGradient(0, topY, 0, e.y);
      g.addColorStop(0, rgba(e.color, 0)); g.addColorStop(1, rgba(e.color, (0.05 + e.glow * 0.14) * e.alpha));
      ctx.fillStyle = g; ctx.beginPath(); ctx.moveTo(e.x - 6, topY); ctx.lineTo(e.x + 6, topY); ctx.lineTo(e.x + w, e.y + 6); ctx.lineTo(e.x - w, e.y + 6); ctx.closePath(); ctx.fill();
    }
    ctx.restore();
    // edges
    for (const e of list) {
      if (!e.parent || e.state !== 'active') continue;
      const p = ents.get(e.parent); if (!p) continue;
      ctx.save(); ctx.strokeStyle = rgba(e.color, (0.1 + e.glow * 0.35) * e.alpha); ctx.lineWidth = 1.2;
      if (e.s.inferredParent) ctx.setLineDash([4, 5]);
      ctx.beginPath(); ctx.moveTo(p.x, p.y - 14); ctx.quadraticCurveTo((p.x + e.x) / 2, Math.min(p.y, e.y) - 36, e.x, e.y - 20 * e.sc); ctx.stroke(); ctx.restore();
    }
    // group labels
    ctx.save(); ctx.textAlign = 'center'; ctx.font = '700 10.5px ui-sans-serif, system-ui'; ctx.globalAlpha = 0.85;
    for (const g of groups) {
      const cx = (g.x0 + g.x1) / 2;
      const y = Math.min(H - 30, frontY(cx) - H * 0.2 + 46);
      ctx.fillStyle = rgba(hColor(g.id), 0.9);
      ctx.fillText(hLabel(g.id).toUpperCase().split('').join(' '), cx, y);
      ctx.fillStyle = rgba(hColor(g.id), 0.35); ctx.fillRect(g.x0, y + 6, Math.max(0, g.x1 - g.x0), 2);
    }
    ctx.restore();
    // backstage shelf
    ctx.save();
    const shelfW = Math.max(120, Math.min(shelfIds.length, SHELF_MAX) * 30 * 0.9 + 60);
    ctx.fillStyle = 'rgba(255,255,255,.04)'; rr(ctx, W - shelfW - 20, 26, shelfW, 46, 10); ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,.1)'; ctx.setLineDash([3, 4]); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(190,180,210,.6)'; ctx.font = '700 9px ui-sans-serif, system-ui'; ctx.textAlign = 'right';
    ctx.fillText('B A C K S T A G E', W - 28, 40);
    ctx.restore();
    // figures sorted by depth
    list.sort((a, b) => a.y - b.y);
    for (const e of list) figure(e, now);
    // particles
    ctx.save(); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const p of particles) {
      const t = p.t, u = 1 - t;
      const x = u * u * p.x0 + 2 * u * t * p.cx + t * t * p.x1;
      const y = u * u * p.y0 + 2 * u * t * p.cy + t * t * p.y1;
      ctx.globalAlpha = Math.min(1, t * 6) * (1 - Math.pow(t, 3));
      ctx.font = `${p.size}px ui-sans-serif, system-ui`;
      ctx.shadowColor = p.color; ctx.shadowBlur = 10; ctx.fillStyle = p.color;
      ctx.fillText(p.g, x, y);
    }
    ctx.restore();
    if (hiddenCount > 0) {
      ctx.save(); const t = `+${hiddenCount} more`;
      ctx.font = '700 12px ui-sans-serif, system-ui'; const w = ctx.measureText(t).width + 20;
      ctx.fillStyle = 'rgba(20,16,30,.9)'; ctx.strokeStyle = 'rgba(255,255,255,.25)'; rr(ctx, 16 + Math.max(60, W * 0.075), H - 70, w, 24, 12); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#ece8f5'; ctx.textAlign = 'left'; ctx.fillText(t, 26 + Math.max(60, W * 0.075), H - 54); ctx.restore();
    }
  }

  function loop(now) {
    if (!running) return;
    raf = requestAnimationFrame(loop);
    if (reduced && now - lastDraw < 500) return;
    const dt = Math.min(0.1, (now - lastT) / 1000 || 0.016);
    lastT = now; lastDraw = now;
    step(dt, now);
    draw(now);
    if (mouse) updateHover();
  }

  function start() {
    if (running) return;
    running = true; lastT = performance.now();
    raf = requestAnimationFrame(loop);
  }
  function stop() { running = false; cancelAnimationFrame(raf); }
  // Pause when the tab is hidden: no CPU/GPU burn, and dt is re-based on resume.
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); else if (canvas.offsetParent) start(); });

  // ---- pointer ---------------------------------------------------------------------------------
  function pick(mx, my) {
    let best = null, bd = 1e9;
    for (const e of ents.values()) {
      if (e.state === 'gone' || e.alpha < 0.2) continue;
      const dx = mx - e.x, dy = my - (e.y - 20 * e.sc);
      const d = (dx * dx) / ((16 * e.sc) ** 2) + (dy * dy) / ((30 * e.sc) ** 2);
      if (d < 1.4 && d < bd) { bd = d; best = e; }
    }
    return best;
  }
  function updateHover() {
    const e = mouse ? pick(mouse.x, mouse.y) : null;
    hover = e?.id ?? null;
    canvas.style.cursor = e ? 'pointer' : 'default';
    if (!e) { tip.hidden = true; return; }
    const s = e.s, a = lastAct(s);
    tip.replaceChildren();
    const b = document.createElement('b'); b.textContent = s.title || s.project || s.id;
    const l1 = document.createElement('div'); l1.textContent = `${hLabel(s.harness)} · ${s.model ?? 'unknown model'} · ${s.status}`;
    const c = s.cost ?? {};
    const l2 = document.createElement('div'); l2.className = 'sub';
    l2.textContent = c.basis === 'billed' ? `billed ${fmtUsd(c.billedUsd)}` : c.basis === 'notional' ? `API-equiv. ${fmtUsd(c.apiEquivalentUsd)} (not billed)` : c.basis === 'unpriced' ? 'unpriced model' : 'no usage yet';
    tip.append(b, l1, l2);
    const why = attentionShort(s);
    if (why && attentionKind(s) !== 'tool-quiet') { const w = document.createElement('div'); w.className = `tip-attn attn-${attentionKind(s)}`; const f = attentionFor(s); w.textContent = f ? `${why} for ${f}` : why; tip.append(w); }
    if (a) { const d = document.createElement('div'); d.className = 'act'; d.textContent = clip(a.text || a.type, 120); tip.append(d); }
    tip.hidden = false;
    const r = canvas.getBoundingClientRect();
    tip.style.left = Math.min(r.width - 330, mouse.x + 16) + 'px';
    tip.style.top = Math.max(8, mouse.y - 20) + 'px';
  }
  canvas.addEventListener('mousemove', (ev) => { const r = canvas.getBoundingClientRect(); mouse = { x: ev.clientX - r.left, y: ev.clientY - r.top }; if (reduced) { updateHover(); } });
  canvas.addEventListener('mouseleave', () => { mouse = null; hover = null; tip.hidden = true; });
  canvas.addEventListener('click', () => { if (hover) onSelect?.(hover); });

  new ResizeObserver(resize).observe(canvas.parentElement);
  resize();

  return {
    setSessions, noteChanged, start, stop, resize,
    counts: () => ({ shown: [...ents.values()].filter((e) => e.state === 'active').length, hidden: hiddenCount }),
  };
}
