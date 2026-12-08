// stage.js - the "orchestra pit": a canvas visualisation of live agent sessions.
//
// Metaphor: each root session is a CONDUCTOR on a podium; its subagents are MUSICIANS on an arc
// behind it. Harnesses are colour-coded and grouped left-to-right along a curved stage. Tool
// calls become note particles flying along parent-child edges; token throughput drives glow and
// baton tempo. Waiting agents sway, idle ones dim, finished ones bow and walk to the BACKSTAGE shelf.
//
// The story layer (pure helpers in lib/story.js):
//  - Notes are MEANINGFUL: one note per real tool call, glyph + colour by tool category (read/search,
//    edit/write, shell, web, delegate, other; messages are a plain ♪). Ambient throughput is shown as
//    small rising sparks, never as notes, so a note always means "this agent just did X".
//  - MUSIC STANDS: running/waiting agents get a small card in front of them with their current action
//    ("✎ store.js", "$ npm test"), task and live measured tok/s. Stands are layout boxes (layoutStage).
//  - Delegation: a new subagent gets a SCORE SHEET flying conductor -> musician with its short task title
//    and model; a subagent whose turn ends sends a ✓ RETURN NOTE back. Edges glow only while something
//    travels on them.
//  - A caption TICKER (DOM, textContent only) tells the last few events in plain words; it shares the bottom
//    strip with the burn meter. Hovering an agent shows its last activity items.
//  - Privacy: only short forms reach the canvas (file basenames, first command line, URL host, clipped
//    titles); see lib/story.js. Full prompts, patches and file contents are never drawn.
//
// Invariants (for the AI maintainer):
//  - Read-only view: this module only draws; it never mutates the session objects it is given.
//  - Pure browser module: no network, no storage. All text drawn comes from canvas fillText
//    (never HTML), so transcript snippets cannot inject markup. Tooltip uses textContent.
//  - Node cap MAX_NODES: extra sessions are counted in a '+N more' pill, never drawn. The pill also
//    absorbs the lowest-priority sessions when the canvas is too small to place everyone cleanly.
//  - Floor placement is the pure layoutStage() below (tested headlessly): agents, labels and group
//    labels are disjoint boxes inside the floor ellipse; crowding shortens/hides labels (full text
//    on hover), shrinks figures and adds tiers rather than letting anything overlap.
//  - Animation pauses when the tab is hidden (visibilitychange) and degrades to ~2 fps with
//    snapping positions when prefers-reduced-motion is set.
//  - Layout targets are recomputed only when the session set changes (layoutDirty); per-frame
//    work is easing + drawing only.
//  - CONFLICTS: two sessions that edited the same file recently (session.conflicts[{peer,path,lastTs}], computed by
//    the server) are joined by a red dashed line between their figures (conflictEdges(), drawn over the parent
//    edges). The line is derived from the sessions each frame, so it disappears when the server clears the flag.
//  - REPLAY: a scrubber over the last 24 h (frames from GET /api/replay, kept in createReplayState()). While replaying,
//    the stage draws synthetic sessions built from the frame (replaySessions()), NOT the live map: `live` keeps
//    receiving SSE updates untouched and `sessions` (what is drawn) is swapped, so replay never mutates live state.
//    Entities and particles are reset on every live<->replay switch so no live bookkeeping (token baselines, queued
//    effects) leaks across; 'Live' swaps the real map back.
import { hColor, hLabel, HARNESS_ORDER, shortModel, clip, fmtUsd, fmtAgo, fmtDuration, isLiveMeasured } from './lib/format.js';
import { attentionKind, attentionShort, attentionFor } from './lib/attention.js';
import { renderProgress, SEG_MAX } from './lib/progress.js';
import { NOTE_CATS, parseActivity, shortAction, storyEvents, createTicker, cardFor, shortTitle } from './lib/story.js';

const MAX_NODES = 48;
const SHELF_MAX = 10;
const SHELF_MAX_AGE = 12 * 3600 * 1000;
const TICKER_GLYPH = { spawn: ['♬', '#ffffff'], finish: ['✓', '#4fe3b0'], start: ['›', '#ece8f5'], attn: ['!', '#ffd166'] };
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

// ---- pure layout (no DOM; unit-tested in test/stage-layout.test.js) --------------------------
// Geometry of the stage floor, shared by the painted background and the layout so the two can
// never disagree. `curtain` is the painted curtain width on each side.
export function stageGeom(W, H) {
  return { cx: W / 2, cy: H * 0.645, rx: W * 0.47, ry: H * 0.315, curtain: Math.max(60, W * 0.075) };
}

// Figure extents in figure units (multiply by the entity scale). Keep in sync with figure():
// head top is at -40, the baton tip reaches x=+28.5 / y=-46, the podium and cue ring are ~25 wide,
// and the attention tag floats CUE_UP px (screen space) above FIG_UP.
const FIG_UP = 52, CUE_UP = 14, COND_HALF = 28, MUS_HALF = 16, BAND_H = 16;
export const STAGE_FONT = 'ui-sans-serif, system-ui';
export const MONO_FONT = 'ui-monospace, "SF Mono", Menlo, monospace';
const GROUP_FONT = `700 10.5px ${STAGE_FONT}`;
export const GROUP_PAD = 10;
const clampN = (v, a, b) => Math.max(a, Math.min(b, v));

/** Longest prefix of `text` (plus '…') whose measured width fits maxW; '' when not even 4 chars fit. */
export function ellipsize(text, maxW, font, measure) {
  if (!text || maxW <= 0) return '';
  if (measure(text, font) <= maxW) return text;
  let lo = 0, hi = text.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (measure(text.slice(0, mid).trimEnd() + '…', font) <= maxW) lo = mid; else hi = mid - 1; }
  return lo < 4 ? '' : text.slice(0, lo).trimEnd() + '…';
}

/**
 * Place conductors (root sessions) and their musicians (descendants) on the elliptical floor.
 *
 * Input: roots in display order, each { id, harness, harnessLabel, label, quiet, card, kids: [{ id, parent, label, card }] }.
 * `quiet` marks low-priority roots (idle): their titles are the first to go (hover still shows them).
 * `card` asks for a MUSIC STAND (a small card with the agent's current action) in front of the agent: under the
 * conductor's title, or in place of a musician's label. Stands are boxes like any other, so they obey the same
 * disjointness invariants; when they do not fit they are dropped (musicians first) and shown on hover instead.
 * measure(text, font) -> px width (canvas measureText in the browser, an estimate in tests).
 *
 * Model: every root is a rectangular BLOCK (conductor at the bottom centre, label under the feet,
 * its musicians in one or more rows behind/above it). Blocks are packed left-to-right into TIERS
 * (rows) starting at the front of the floor and stacking upwards, like orchestra risers. A thin
 * band under each tier carries the harness group labels.
 *
 * Invariants guaranteed when the returned `fit` is true (asserted by the tests):
 *  - no two label boxes overlap, no label overlaps another agent's figure box, no two figure boxes
 *    overlap, and group labels overlap neither (all boxes are disjoint by construction);
 *  - every foot point and label box lies inside the floor ellipse shrunk by a margin and between
 *    the curtains; figure tops stay below `topLimit` (pelmet + backstage shelf).
 *  - no tier box (figures, labels, group band) intersects an `avoid` rectangle (HTML HUD overlays,
 *    the backstage shelf, the '+N more' pill), given in canvas CSS px as { x0, y0, x1, y1 }.
 * Heads of the back tier may rise above the floor's back edge: people stand on the floor, so only
 * where they stand is constrained.
 *
 * Crowding is resolved by searching configurations in preference order: big figures, all stands and long
 * labels first, then shorter (ellipsized) titles, musician stands/labels off (hover still shows them),
 * smaller figures, conductor stands off, and finally conductor labels off. If nothing fits (tiny window or
 * far more agents than designed for) the smallest configuration is placed anyway and `fit` is false.
 */
export function layoutStage({ W, H, roots, measure, topLimit = 40, avoid = [] }) {
  const g = stageGeom(W, H);
  const M = 8;
  const ex = g.rx - M, ey = g.ry - M;
  const wall = g.cx - (g.curtain * 0.8 + 6);
  // Half-width of the usable floor at height y (ellipse chord, capped by the curtains).
  const halfAt = (y) => { const v = (y - g.cy) / ey; return v <= -1 || v >= 1 ? 0 : Math.min(wall, ex * Math.sqrt(1 - v * v)); };
  // Usable x-interval [l, r] for a tier whose feet span [footTop, bottom] and whose box spans
  // [boxTop, bottom]: the floor chord, pushed in by obstacles. An obstacle crossing the centre line
  // blocks the tier (we never split a tier around it); one on a side only moves that side's edge.
  const span = (footTop, boxTop, bottom) => {
    const h = Math.min(halfAt(footTop), halfAt(bottom));
    let l = g.cx - h, r = g.cx + h;
    for (const a of avoid) {
      if (a.y1 <= boxTop || a.y0 >= bottom || a.x1 <= l || a.x0 >= r) continue;
      if (a.x0 <= g.cx && a.x1 >= g.cx) return { l: g.cx, r: g.cx };
      if (a.x1 < g.cx) l = Math.max(l, a.x1 + 4); else r = Math.min(r, a.x0 - 4);
    }
    return { l, r: Math.max(l, r) };
  };
  const kBase = clampN(Math.min(H / 600, W / 1000), 0.7, 1.5);
  const anyCard = roots.some((r) => r.card), anyKidCard = roots.some((r) => (r.kids ?? []).some((c) => c.card));
  // cards: 2 = conductor and musician stands, 1 = conductor stands only, 0 = none (hover only).
  const cardLevels = anyKidCard ? (anyCard ? [2, 1, 0] : [2, 0]) : anyCard ? [1, 0] : [0];

  const configs = [];
  for (let k = kBase; k >= 0.5 - 1e-9; k = k > 0.5 && k * 0.9 < 0.5 ? 0.5 : k * 0.9) {
    for (const cap of [170, 130, 100, 80, 64, 48, 0]) {
      for (const mus of [true, false]) {
        for (const flat of [false, true]) {
          for (const cards of cardLevels) {
            // Score: halving the figure scale costs ~2.1, halving the title cap ~1.4, musician labels 0.3,
            // flat blocks (musicians beside rather than behind the conductor; short canvases) 0.6. Stands are what
            // tell the story (what is each agent doing), so they are worth about two figure-scale steps.
            const score = 3 * Math.log(k / kBase) + 2 * Math.log((cap || 20) / 170) + (mus ? 0.3 : 0) - (flat ? 0.6 : 0) + (cards === 2 ? 1.4 : cards === 1 ? 0.7 : 0);
            configs.push({ k, cap, mus, flat, cards, score });
          }
        }
      }
    }
    if (k === 0.5) break;
  }
  configs.sort((a, b) => b.score - a.score);

  const buildBlocks = (cfg) => {
    const { k, cap, mus, flat, cards } = cfg;
    const cs = 1.28 * k, ms = 0.95 * k;
    const cpx = Math.round(clampN(11.5 * k, 10, 12.5) * 2) / 2, mpx = Math.round(clampN(10 * k, 9, 11) * 2) / 2;
    const cFont = `600 ${cpx}px ${STAGE_FONT}`, mFont = `500 ${mpx}px ${STAGE_FONT}`;
    const cGap = 8 * cs + 2, mGap = 6 * ms + 2;
    // Music stands (two lines each, ellipsized to the stand at draw time):
    //  - conductor: a PLACARD that replaces its title label: line 1 the title (same cap), line 2 action + tok/s;
    //  - musician: in place of its label: line 1 model + short task, line 2 action + tok/s.
    const fpx = Math.round(clampN(10 * k, 9, 10.5) * 2) / 2, lineH = fpx + 4;
    const condCard = cards >= 1 && anyCard, musCard = cards === 2 && anyKidCard;
    const cCardW = Math.round(clampN(132 * k, 116, 160)), mCardW = Math.round(clampN(100 * k, 88, 116));
    const cCardH = 2 * lineH + 6, mCardH = 2 * lineH + 6;
    const cGapCard = 6 * cs + 2;
    const card = { fpx, lineH, cCardW, mCardW, cCardH, mCardH, condCard, musCard, cDy: cGapCard };
    // Reserved even for hidden labels so tiers keep one foot line.
    const condBelow = Math.max(cGap + cpx + 3, condCard ? cGapCard + cCardH + 2 : 0);
    const musLabBelow = mus ? mGap + mpx + 3 : 4 * ms;
    const musCardBelow = mGap + mCardH + 2;
    const musBelow = musCard ? Math.max(musLabBelow, musCardBelow) : musLabBelow;
    const condFigUp = FIG_UP * cs + CUE_UP, musFigUp = FIG_UP * ms + CUE_UP;
    const gutter = 12 * k;
    return roots.map((r) => {
      const label = cap && (cap >= 100 || !r.quiet) ? ellipsize(r.label, cap, cFont, measure) : '';
      const lw = label ? measure(label, cFont) : 0;
      const hasCard = condCard && !!r.card;
      const cw = hasCard ? Math.max(cCardW, Math.ceil((lw * (fpx + 1)) / cpx) + 16) : 0; // placard fits the capped title
      const colHalf = Math.max(COND_HALF * cs, lw / 2 + 4, hasCard ? cw / 2 + 4 : 0);
      const kids = r.kids ?? [];
      const kc = kids.map((c) => musCard && !!c.card);
      const kl = kids.map((c, i) => (mus && !kc[i] ? ellipsize(c.label, 90, mFont, measure) : ''));
      const mlw = Math.max(0, ...kl.map((t) => (t ? measure(t, mFont) : 0)));
      const cell = Math.max(2 * MUS_HALF * ms + 4 * k, mus ? mlw + 8 : 0, kc.some(Boolean) ? mCardW + 6 : 0);
      const kidBelow = (i) => (kc[i] ? musCardBelow : kl[i] ? mGap + mpx + 3 : 4 * ms);
      const base = { r, k, cs, ms, label, lw, kl, kc, kidBelow, cell, colHalf, cFont, mFont, cpx, mpx, cGap, mGap, flat, hasCard, cw, card, below: condBelow + BAND_H };
      if (flat && kids.length) {
        // Flat block: musicians flank the conductor on the same riser, a few px further back (lift)
        // for depth. Height is just one figure; width grows instead. Their stands may reach below the
        // conductor's, so the block bottom is whichever is lower.
        const side = Math.ceil(kids.length / 2), lift = 6 * k;
        const inner = 2 * (colHalf + side * cell);
        return { ...base, rows: 0, per: 0, lift, inner, w: inner + gutter, up: Math.max(condFigUp, lift + musFigUp), footUp: lift, below: Math.max(condBelow, musBelow - lift) + BAND_H };
      }
      const perMax = Math.max(2, Math.floor((wall * 1.2) / cell));
      const rows = kids.length ? Math.ceil(kids.length / perMax) : 0;
      const per = rows ? Math.ceil(kids.length / rows) : 0;
      const off0 = condFigUp + musBelow + 2, rowStep = musFigUp + musBelow + 2;
      const inner = Math.max(2 * colHalf, per * cell);
      return {
        ...base, rows, per, off0, rowStep, inner,
        w: inner + gutter,
        up: rows ? off0 + (rows - 1) * rowStep + musFigUp : condFigUp, // block top above the conductor's feet
        footUp: rows ? off0 + (rows - 1) * rowStep : 0, // highest musician foot above the conductor's feet
        // below: block bottom (incl. group band) below the conductor's feet (in base)
      };
    });
  };

  // Greedy tier packing for one config and one front-tier bottom y. Returns tiers or null.
  // A tier's foot line sits `below` (the deepest block bottom: labels, stands, group band) above its bottom.
  const pack = (blocks, yb, force) => {
    const tiers = [];
    let i = 0, bottom = yb;
    while (i < blocks.length) {
      const t = { bottom, blocks: [], w: 0, up: 0, footUp: 0, below: 0 };
      while (i < blocks.length) {
        const b = blocks[i];
        const up = Math.max(t.up, b.up), footUp = Math.max(t.footUp, b.footUp), w = t.w + b.w, below = Math.max(t.below, b.below);
        const foot = bottom - below;
        // Conservative rectangle check: the tier's full width must fit at its highest foot line and
        // at its bottom edge (chord width is concave in y, so the endpoints bound the whole range).
        const sp = span(foot - footUp, foot - up, bottom), avail = sp.r - sp.l;
        if (w > avail && t.blocks.length) break;
        if (w > avail && !force) return null;
        t.blocks.push(b); t.w = w; t.up = up; t.footUp = footUp; t.below = below; i++;
      }
      const foot = bottom - t.below;
      t.foot = foot; t.top = foot - t.up; t.span = span(foot - t.footUp, t.top, bottom); t.avail = t.span.r - t.span.l;
      if (t.w > t.avail + 0.01 && !force) return null; // a later, deeper block raised the foot line and narrowed the chord
      if (t.top < topLimit && !force) return null;
      tiers.push(t);
      bottom = t.top;
    }
    return tiers;
  };

  if (!roots.length) return { k: kBase, cap: 170, musLabels: true, cards: 0, fit: true, tiers: 0, items: [], groups: [], geom: g, halfAt };
  const ideal = g.cy + 0.3 * g.ry;
  const yMax = g.cy + ey * 0.98, yMin = g.cy - ey * 0.2;
  let best = null;
  for (const cfg of configs) {
    const blocks = buildBlocks(cfg);
    let pick = null;
    for (let yb = yMax; yb >= yMin; yb -= 4) {
      const tiers = pack(blocks, yb, false);
      if (!tiers) continue;
      const last = tiers[tiers.length - 1];
      const mid = (yb + (last.foot - last.footUp)) / 2;
      const d = Math.abs(mid - ideal);
      if (!pick || d < pick.d) pick = { tiers, d };
    }
    if (pick) { best = { cfg, tiers: pick.tiers, fit: true }; break; }
  }
  if (!best) {
    const cfg = configs[configs.length - 1];
    best = { cfg, tiers: roots.length ? pack(buildBlocks(cfg), yMax, true) : [], fit: false };
  }

  // Emit positions. Within a tier blocks are centred in the tier's span; spare width becomes extra
  // gaps (capped). Forced (overflowing) tiers may exceed the span; they are centred on it anyway.
  const items = [], groups = [];
  for (const t of best.tiers) {
    const n = t.blocks.length;
    const extra = Math.max(0, t.avail - t.w);
    const s = Math.min(extra / (n + 1), 48 * best.cfg.k);
    let x = (t.span.l + t.span.r) / 2 - (t.w + s * (n - 1)) / 2;
    const bandY = t.foot + t.below - BAND_H;
    for (const b of t.blocks) {
      const cx = x + b.w / 2;
      const r = b.r;
      const C = b.card;
      const lab = (cx0, foot, gap, px, w) => ({ x0: cx0 - w / 2, x1: cx0 + w / 2, y0: foot + gap, y1: foot + gap + px + 3 });
      items.push({
        id: r.id, role: 'conductor', parent: null, x: cx, y: t.foot, sc: b.cs,
        label: b.label, full: r.label, font: b.cFont, ldy: b.cGap + b.cpx * 0.82,
        fig: { x0: cx - COND_HALF * b.cs, x1: cx + COND_HALF * b.cs, y0: t.foot - FIG_UP * b.cs - CUE_UP, y1: t.foot + 8 * b.cs },
        // A placard carries the title, so the separate label box is dropped (the text stays in `label` for it).
        lab: b.label && !b.hasCard ? lab(cx, t.foot, b.cGap, b.cpx, b.lw) : null,
        card: b.hasCard ? { x0: cx - b.cw / 2, x1: cx + b.cw / 2, y0: t.foot + C.cDy, y1: t.foot + C.cDy + C.cCardH } : null,
        cardLines: 2, cardPx: C.fpx, cardLineH: C.lineH,
      });
      const kids = r.kids ?? [];
      const pushMus = (idx, mx, foot) => {
        const c = kids[idx];
        const mlw = b.kl[idx] ? measure(b.kl[idx], b.mFont) : 0;
        items.push({
          id: c.id, role: 'musician', parent: c.parent ?? r.id, x: mx, y: foot, sc: b.ms,
          label: b.kl[idx], full: c.label, font: b.mFont, ldy: b.mGap + b.mpx * 0.82,
          fig: { x0: mx - MUS_HALF * b.ms, x1: mx + MUS_HALF * b.ms, y0: foot - FIG_UP * b.ms - CUE_UP, y1: foot + 4 * b.ms },
          lab: b.kl[idx] ? lab(mx, foot, b.mGap, b.mpx, mlw) : null,
          card: b.kc[idx] ? { x0: mx - C.mCardW / 2, x1: mx + C.mCardW / 2, y0: foot + b.mGap, y1: foot + b.mGap + C.mCardH } : null,
          cardLines: 2, cardPx: C.fpx, cardLineH: C.lineH,
        });
      };
      if (b.flat) {
        // alternate right/left, nearest the conductor first; each musician owns a cell of width b.cell
        kids.forEach((_, idx) => { const side = idx % 2 ? -1 : 1, slot = idx >> 1; pushMus(idx, cx + side * (b.colHalf + b.cell * (slot + 0.5)), t.foot - b.lift); });
      }
      for (let q = 0, idx = 0; q < b.rows; q++) {
        const cnt = Math.min(b.per, kids.length - idx);
        for (let j = 0; j < cnt; j++, idx++) {
          const dx = (j - (cnt - 1) / 2) * b.cell;
          let foot = t.foot - b.off0 - q * b.rowStep;
          // Orchestra arc: with a single row, musicians that are horizontally clear of the conductor's
          // column (figure + label) step forward. They stay inside their own cell and above the block
          // bottom, so the disjointness invariant is unaffected.
          if (b.rows === 1 && Math.abs(dx) - b.cell / 2 > b.colHalf) {
            const u = Math.abs(dx) / (b.inner / 2);
            foot += Math.min(b.off0 * 0.45, b.off0 - b.kidBelow(idx) + 4 * b.cs) * u * u;
          }
          pushMus(idx, cx + dx, foot);
        }
      }
      // group runs: contiguous blocks of one harness within this tier
      const gl = groups[groups.length - 1];
      const bx0 = x + 4, bx1 = x + b.w - 4;
      // top: the highest foot line of the tier, so the painted rug under a group reaches everyone standing in it.
      if (gl && gl.id === r.harness && gl.tier === t) gl.x1 = bx1; else groups.push({ id: r.harness, name: r.harnessLabel ?? r.harness, tier: t, x0: bx0, x1: bx1, y: bandY + 10, top: t.foot - t.footUp - 6 });
      x += b.w + s;
    }
  }
  // Group label text must fit its own run minus padding, so neighbouring runs' labels keep a clear gap
  // (two runs side by side must never read as one phrase).
  for (const gr of groups) { delete gr.tier; gr.text = groupText(gr.name, gr.x1 - gr.x0 - 2 * GROUP_PAD, GROUP_FONT, measure); delete gr.name; }
  return { k: best.cfg.k, cap: best.cfg.cap, musLabels: best.cfg.mus, cards: best.cfg.cards, fit: best.fit, tiers: best.tiers.length, items, groups, geom: g, halfAt };
}

/**
 * Overflow policy: how many of the top-priority live sessions to draw. layoutN(n) lays out the n
 * highest-priority ones. Never draw an overlapping crowd: if all `max` do not fit cleanly with
 * conductor titles readable (cap >= 64 px), binary-search the largest prefix that does; the rest go to the
 * '+N more' pill (the Sessions view lists everyone). Title-less layouts (cap 0, hover-only) are
 * accepted only when not even `minTitled` agents fit with titles (very short canvases). At least one
 * agent is drawn whenever max > 0 (then L.fit may be false).
 */
export function pickCount(max, layoutN, minTitled = 3) {
  let L = layoutN(max);
  const titled = (t) => t.fit && t.cap >= 64; // ~10 chars: below that a title is noise, hover is better
  if (max <= 1 || titled(L)) return { n: max, L };
  const largest = (ok, hiN) => {
    let lo = 1, hi = hiN, best = null;
    while (lo <= hi) { const mid = (lo + hi) >> 1; const t = layoutN(mid); if (ok(t)) { best = { n: mid, L: t }; lo = mid + 1; } else hi = mid - 1; }
    return best;
  };
  let b = largest(titled, max - 1);
  if (!b || b.n < Math.min(minTitled, max)) b = (L.fit ? { n: max, L } : largest((t) => t.fit, max - 1)) ?? b;
  return b ?? { n: 1, L: layoutN(1) };
}

/** Group label text for a run of width w: spaced caps, plain caps, ellipsized caps, or '' (bar only). */
export function groupText(label, w, font, measure) {
  const up = String(label).toUpperCase();
  const spaced = up.split('').join(' ');
  if (measure(spaced, font) <= w) return spaced;
  return ellipsize(up, w, font, measure);
}

// ---- conflicts and replay (pure; unit-tested in test/web-stage-replay.test.js) -------------------------------
/** Normalise conflicts from the snapshot / replay frames ({a,b,...} objects or [a,b] pairs) into [{a,b,path?}]. */
export function normConflicts(list) {
  const out = [];
  for (const c of Array.isArray(list) ? list : []) {
    const a = Array.isArray(c) ? c[0] : c?.a, b = Array.isArray(c) ? c[1] : c?.b;
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b || a === b) continue;
    out.push({ a, b, path: typeof c?.path === 'string' ? c.path : undefined });
  }
  return out;
}

/**
 * Pairs to join with a conflict line: [{a, b}], each unordered pair once, only when both ends exist in `nodesById`
 * (a Map or a plain object keyed by session id). A session never conflicts with itself. Pure; never throws.
 */
export function conflictEdges(conflicts, nodesById) {
  const has = nodesById instanceof Map ? (id) => nodesById.has(id) : (id) => !!nodesById && Object.prototype.hasOwnProperty.call(nodesById, id);
  const seen = new Set();
  const out = [];
  for (const c of normConflicts(conflicts)) {
    if (!has(c.a) || !has(c.b)) continue;
    const key = c.a < c.b ? `${c.a}\u0000${c.b}` : `${c.b}\u0000${c.a}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ a: c.a, b: c.b });
  }
  return out;
}

/** Conflict pairs implied by live sessions' own `conflicts` lists ([{peer,...}]). */
export function sessionConflicts(sessions) {
  const out = [];
  for (const s of sessions.values()) {
    if (s.status === 'finished' || !Array.isArray(s.conflicts)) continue;
    for (const c of s.conflicts) if (c && typeof c.peer === 'string') out.push({ a: s.id, b: c.peer, path: c.path });
  }
  return out;
}

/**
 * Replay data holder. frames: server snapshots [{t, agents:[{sid,harness,active,cat}], edges:[{from,to,kind}], conflicts}] sorted by t.
 * set(frames) stores a sorted deep COPY (callers keep their frames); at(t) returns the newest frame with frame.t <= t (or null before the
 * first one), remembers t and flips `active` on; live() flips it off. Nothing here touches live session state.
 */
export function createReplayState() {
  const r = {
    active: false, t: null, frames: [],
    set(frames) { r.frames = (Array.isArray(frames) ? frames : []).filter((f) => f && Number.isFinite(f.t)).map((f) => structuredClone(f)).sort((a, b) => a.t - b.t); return r; },
    at(t) {
      r.t = Number.isFinite(t) ? t : null; r.active = r.t !== null;
      if (r.t === null) return null;
      let lo = 0, hi = r.frames.length - 1, best = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (r.frames[mid].t <= r.t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
      return best < 0 ? null : r.frames[best];
    },
    live() { r.active = false; r.t = null; return r; },
  };
  return r;
}

const CAT_TOOL = { read: 'Read', edit: 'Edit', shell: 'Bash', web: 'WebFetch', spawn: 'Task' };
/**
 * Synthetic session map for one replay frame, shaped like the live snapshot so the normal layout and figures draw it.
 * `known` (the live map) only lends titles, models and start times so seats stay stable; nothing is written to it.
 * Active agents are 'running', the rest 'idle' (finished agents are simply absent from the frame).
 */
export function replaySessions(frame, known = new Map()) {
  const out = new Map();
  const agents = Array.isArray(frame?.agents) ? frame.agents.filter((a) => a && typeof a.sid === 'string') : [];
  const ids = new Set(agents.map((a) => a.sid));
  const parent = new Map();
  for (const e of Array.isArray(frame?.edges) ? frame.edges : []) if (e?.kind === 'spawn' && ids.has(e.from) && ids.has(e.to) && e.from !== e.to) parent.set(e.to, e.from);
  for (const a of agents) {
    const k = known.get(a.sid);
    const pid = parent.get(a.sid) ?? (k?.parentId && ids.has(k.parentId) ? k.parentId : null);
    const tool = CAT_TOOL[a.cat];
    out.set(a.sid, {
      id: a.sid, harness: a.harness ?? k?.harness ?? 'other', status: a.active ? 'running' : 'idle', parentId: pid,
      title: k?.title ?? '', project: k?.project ?? '', model: k?.model, startedAt: k?.startedAt ?? 0, lastActivityAt: frame.t,
      activity: a.active && tool ? [{ ts: frame.t, type: 'tool', text: tool }] : [], replayed: true,
    });
  }
  return out;
}

export function createStage({ canvas, tip, ticker: tickerEl, replay: replayEl = null, fetchJson = null, onSelect }) {
  const ctx = canvas.getContext('2d');
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reduced = motion.matches;
  motion.addEventListener?.('change', (e) => { reduced = e.matches; });

  let W = 0, H = 0, dpr = 1, bg = null;
  let sessions = new Map(); // what is DRAWN: the live map, or the synthetic map of the replay frame
  let live = new Map(); // the real session map from SSE; never written to by replay
  const replay = createReplayState();
  let currentFrameConflicts = []; // conflicts of the frame being replayed
  let replayNotes = []; // active agents of the current replay frame: one note each once the layout exists
  const ents = new Map();
  const particles = [];
  let groups = [];
  let hiddenCount = 0;
  let layoutDirty = true;
  let raf = 0, running = false, lastT = 0, lastDraw = 0;
  let hover = null;
  let mouse = null;
  let shelfIds = [];
  let shelfK = 1;
  let stripTop = null; // top of the bottom HUD strip (ticker + burn), canvas px; null when absent
  let lastLayout = null;
  // Story state: last seen record per session id (lib/story.js storyEvents), queued visual effects that need
  // laid-out entities (sheets, return notes), and the ticker buffer.
  const seen = new Map();
  const fxQueue = [];
  const ticker = createTicker({ max: 3 });
  let tickerDirty = false;

  // ---- static background (curtains, floor, footlights, audience) ----------------------------
  const ellipseGeom = () => stageGeom(W, H);
  // Canvas text measurement for layoutStage (fonts are set per call; layout runs only on change).
  const measure = (text, font) => { ctx.font = font; return ctx.measureText(text).width; };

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
    // True CSS size (tiny floor only to keep the maths finite): clamping up would stretch the bitmap
    // and let the layout place agents below the visible canvas.
    W = Math.max(1, Math.floor(r.width)); H = Math.max(1, Math.floor(r.height));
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
    const order = (h) => { const i = HARNESS_ORDER.indexOf(h); return i < 0 ? 99 : i; };
    const k = Math.max(0.7, Math.min(1.5, H / 600, W / 1000)); // shelf scale only; floor scale comes from layoutStage
    // finished sessions go to the backstage shelf (computed first: the shelf is an obstacle for the floor)
    // `now` here is the rAF clock (page uptime); session times are epoch ms (R44-01).
    const wall = (replay.active && Number.isFinite(replay.t)) ? replay.t : Date.now();
    const fin = all.filter((s) => s.status === 'finished' && (ents.has(s.id) || wall - s.lastActivityAt < SHELF_MAX_AGE))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, SHELF_MAX);
    shelfIds = fin.map((s) => s.id);
    shelfK = k;
    const avoid = obstacles();
    // Lay out the n highest-priority live sessions (live is sorted running > waiting > idle, then recency).
    const layoutTop = (n) => {
      const shown = live.slice(0, n);
      const shownSet = new Set(shown.map((s) => s.id));
      const kids = new Map();
      const roots = [];
      for (const s of shown) {
        if (s.parentId && shownSet.has(s.parentId)) { (kids.get(s.parentId) ?? kids.set(s.parentId, []).get(s.parentId)).push(s); } else roots.push(s);
      }
      // STABLE order (harness, start time, id), never the priority order of `live`: that one changes with every
      // status flip and activity tick, and following it made musicians swap seats on every patch, so figures
      // were always mid-walk and visibly crossed each other.
      const byStart = (a, b) => (a.startedAt - b.startedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      roots.sort((a, b) => (order(a.harness) - order(b.harness)) || byStart(a, b));
      for (const list of kids.values()) list.sort(byStart);
      const descOf = (s) => { const out = []; const q = [...(kids.get(s.id) ?? [])]; while (q.length) { const c = q.shift(); out.push(c); q.push(...(kids.get(c.id) ?? [])); } return out; };
      const stand = (s) => s.status === 'running' || s.status === 'waiting'; // idle agents get no music stand
      return layoutStage({
        W, H, measure, avoid,
        roots: roots.map((r) => ({
          id: r.id, harness: r.harness, harnessLabel: hLabel(r.harness), label: r.title || r.project || hLabel(r.harness), quiet: r.status === 'idle', card: stand(r),
          kids: descOf(r).map((c) => ({ id: c.id, parent: c.parentId && shownSet.has(c.parentId) ? c.parentId : r.id, label: shortModel(c.model), card: stand(c) })),
        })),
      });
    };
    const { n, L } = pickCount(Math.min(MAX_NODES, live.length), layoutTop);
    hiddenCount = Math.max(0, live.length - n);

    const placed = new Set();
    groups = L.groups;
    lastLayout = L;
    for (const it of L.items) {
      const e = ensure(sessions.get(it.id), now); placed.add(it.id);
      // Stand box relative to the feet, so it follows the eased figure position.
      const card = it.card ? { dx: it.card.x0 - it.x, dy: it.card.y0 - it.y, w: it.card.x1 - it.card.x0, h: it.card.y1 - it.card.y0, lines: it.cardLines, px: it.cardPx, lh: it.cardLineH } : null;
      Object.assign(e, { role: it.role, parent: it.parent, tx: it.x, ty: it.y, tsc: it.sc, ta: 1, label: it.label, full: it.full, font: it.font, ldy: it.ldy, card });
      if (e.state !== 'active') { e.state = 'active'; e.bowAt = 0; }
    }

    // finished: shelf
    fin.forEach((s, i) => {
      const had = ents.get(s.id);
      const e = ensure(s, now); placed.add(s.id);
      e.parent = null; e.role = 'musician'; e.tsc = 0.5 * k; e.ta = 0.7; e.card = null;
      e.label = ''; e.full = s.title || s.project || shortModel(s.model); e.font = `500 10px ${STAGE_FONT}`; e.ldy = 14; // shelf: label on hover only
      e.tx = W - 56 - i * 30 * k; e.ty = 60;
      if (!had) { e.x = e.tx; e.y = e.ty; e.sc = e.tsc; e.alpha = 0.7; e.state = 'shelf'; }
      else if (e.state === 'active') { e.state = 'bowing'; e.bowAt = now; }
    });
    for (const [id, e] of ents) {
      if (placed.has(id)) continue;
      if (e.state !== 'gone') { e.state = 'gone'; e.ta = 0; e.tsc = 0.01; }
    }
  }

  // Shelf box (shared by draw() and obstacles() so the floor layout keeps clear of what is painted).
  function shelfRect() {
    const n = Math.min(shelfIds.length, SHELF_MAX);
    const w = Math.max(120, n * 30 * shelfK + 50);
    return { x0: W - w - 20, y0: 26, x1: W - 20, y1: 72 + 6 };
  }
  const PILL = { w: 120, h: 24 };
  // '+N more' pill: bottom-left, inside the curtain. Reserving it is cheap: on tall canvases that corner
  // is mostly outside the floor chord, on short ones it sits below the burn HUD where no tier goes.
  // Sits just above the bottom HUD strip when there is one.
  const pillRect = () => { const x0 = 16 + Math.max(60, W * 0.075); const y0 = (stripTop ?? H - 46) - PILL.h - 6; return { x0, y0, x1: x0 + PILL.w, y1: y0 + PILL.h }; };
  // Rectangles the floor layout must keep clear of: the HTML HUD overlays stacked on the canvas
  // (legend, burn meter; read from the DOM so CSS changes are picked up), the backstage shelf and the
  // '+N more' pill. The empty-state HUD covers everything and is ignored.
  function obstacles() {
    const out = [shelfRect()];
    const cr = canvas.getBoundingClientRect();
    stripTop = null;
    for (const el of canvas.parentElement?.querySelectorAll('.hud') ?? []) {
      if (el.hidden || el.id === 'hud-empty' || !el.childElementCount) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const box = { x0: r.left - cr.left - 4, y0: r.top - cr.top - 4, x1: r.right - cr.left + 4, y1: r.bottom - cr.top + 4 };
      if (el.classList.contains('hud-strip')) stripTop = box.y0;
      out.push(box);
    }
    out.push(pillRect());
    return out;
  }

  // ---- external updates -----------------------------------------------------------------------
  /**
   * Replace the session map. `reset` (SSE hello / reconnect) re-baselines the story: everything already on
   * stage is known, so a reconnect never replays a burst of hand-offs into the ticker.
   */
  function setSessions(map, { reset = false } = {}) {
    live = map;
    if (!replay.active) { sessions = map; layoutDirty = true; } // while replaying the live map is only remembered
    if (reset) {
      seen.clear();
      for (const s of map.values()) seen.set(s.id, storyEvents(undefined, s, { now: Infinity }).next);
      // Growth during the outage is not live activity: figures start from the new snapshot (R44-02).
      for (const [id, e] of ents) {
        const s = map.get(id);
        if (!s) continue;
        e.lastTok = tokTotal(s);
        e.lastAct = Math.max(e.lastAct, lastAct(s)?.ts ?? 0);
      }
    }
  }

  const parentOf = (id) => live.get(id) ?? null;

  /** Call with sessions that just changed (patch) to turn activity into notes, glow and story events. */
  function noteChanged(list) {
    const now = Date.now();
    for (const s of list) {
      const { events, next } = storyEvents(seen.get(s.id), s, { now, parentOf });
      seen.set(s.id, next);
      if (replay.active) continue; // keep the story baseline current, but draw nothing from live events while replaying
      for (const ev of events) {
        if (ticker.push(ev, now)) tickerDirty = true;
        // Only while the stage animates: stopped (another view, hidden tab) nothing drains the queue, and a burst of
        // stale sheets would play on return.
        if (running && (ev.kind === 'spawn' || (ev.kind === 'finish' && ev.parent))) fxQueue.push({ ...ev, at: now });
      }
      const e = ents.get(s.id);
      if (!e) continue;
      const t = tokTotal(s);
      if (running && t > e.lastTok) e.rate += t - e.lastTok; // stopped, nothing decays it (R44-02)
      e.lastTok = t;
      // One note per new activity item (newest 3 at most), shaped and coloured by tool category.
      const fresh = (s.activity ?? []).filter((a) => a.ts > e.lastAct).sort((a, b) => a.ts - b.ts).slice(-3);
      if (running) for (const a of fresh) emitNote(e, parseActivity(a).cat);
      if (fresh.length) e.lastAct = fresh[fresh.length - 1].ts;
    }
  }

  /** A note for one real event. Subagent notes fly to their conductor (reporting back); a conductor's rise. */
  function emitNote(e, cat) {
    if (reduced || particles.length > 220 || e.state !== 'active' || cat === 'spawn') return; // delegation is told by the score sheet
    const c = NOTE_CATS[cat] ?? NOTE_CATS.other;
    const par = e.parent ? ents.get(e.parent) : null;
    const sy = e.y - 36 * e.sc;
    let p;
    if (par && par.state === 'active') { p = { x0: e.x, y0: sy, x1: par.x, y1: par.y - 40 * par.sc, cx: (e.x + par.x) / 2 + rnd(-20, 20), cy: Math.min(e.y, par.y) - rnd(50, 90) }; e.flow = Math.min(1, (e.flow ?? 0) + 0.55); }
    else p = { x0: e.x, y0: sy, x1: e.x + rnd(-30, 30), y1: sy - rnd(90, 150), cx: e.x + rnd(-40, 40), cy: sy - rnd(40, 80) };
    particles.push({ kind: 'note', ...p, t: 0, dur: rnd(1.3, 1.9), color: c.color, g: c.glyph, size: rnd(14, 18), edge: par ? e.id : null });
  }

  /** Ambient throughput: a small rising spark in the harness colour (never a note: notes mean events). */
  function spark(e) {
    if (reduced || particles.length > 220 || e.state !== 'active') return;
    const sy = e.y - 30 * e.sc;
    particles.push({ kind: 'spark', x0: e.x + rnd(-8, 8), y0: sy, x1: e.x + rnd(-24, 24), y1: sy - rnd(50, 90), cx: e.x + rnd(-20, 20), cy: sy - rnd(20, 40), t: 0, dur: rnd(0.9, 1.4), color: mix(e.color, 0.4), size: rnd(1.2, 2.2) });
  }

  /** Sheets and return notes need both ends laid out: drain the queue after computeLayout. */
  function drainFx(now) {
    const wall = Date.now();
    for (let i = fxQueue.length - 1; i >= 0; i--) {
      const f = fxQueue[i];
      const kid = ents.get(f.id), par = ents.get(f.parent);
      const ready = kid && par && par.state === 'active' && kid.state !== 'gone';
      if (!ready && wall - f.at < 3000) continue; // child may appear on the next layout
      fxQueue.splice(i, 1);
      if (!ready || reduced) continue;
      if (f.kind === 'spawn') particles.push({ kind: 'sheet', from: f.parent, to: f.id, t: 0, dur: 2.6, title: f.title, model: f.model, color: par.color });
      else particles.push({ kind: 'return', from: f.id, to: f.parent, t: 0, dur: 2.0, color: '#4fe3b0' });
      kid.flow = 1;
    }
    void now;
  }

  // ---- frame ----------------------------------------------------------------------------------
  function step(dt, now) {
    if (layoutDirty) computeLayout(now);
    if (replayNotes.length) { for (const n of replayNotes) { const e = ents.get(n.sid); if (e) emitNote(e, n.cat); } replayNotes = []; }
    if (fxQueue.length) drainFx(now);
    if (tickerDirty) renderTicker();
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
      e.flow = (e.flow ?? 0) * Math.exp(-dt / 1.4); // edge glow: something travelled on this agent's edge recently
      const st = e.s.status;
      // Token-delta glow by default; a harness-MEASURED live decode speed (s.speed, freshness re-checked client-side) takes over when present.
      // Estimated speeds are lower bounds and never drive the stage.
      const tps = isLiveMeasured(e.s) ? e.s.speed.tps : null;
      const glow = Number.isFinite(tps) && tps > 0 ? 1 - Math.exp(-tps / 80) : 1 - Math.exp(-e.rate / 6000);
      e.glow = e.state === 'active' && st === 'running' ? 0.18 + 0.82 * glow : e.state === 'active' && st === 'waiting' ? 0.12 : 0.03;
      const speed = e.state === 'walking' ? 7 : st === 'running' ? 2.2 + glow * 5 : st === 'waiting' ? 1.1 : 0;
      e.phase += dt * speed;
      if (!snap && e.state === 'active' && st === 'running' && Math.random() < dt * (0.3 + glow * 2.5)) spark(e);
      if (e.state === 'gone' && e.alpha < 0.03) ents.delete(id);
    }
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.t += dt / p.dur;
      if (p.kind === 'sheet' || p.kind === 'return') { const c = ents.get(p.kind === 'sheet' ? p.to : p.from); if (c) c.flow = Math.max(c.flow ?? 0, 0.9); }
      if (p.t >= 1) particles.splice(i, 1);
    }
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
    // label: text and offset come from layoutStage, which guarantees it fits its own column.
    // Hidden or ellipsized labels are shown in full on hover (hoverLabel, drawn last).
    if (e.label && e.state === 'active' && e.alpha > 0.1 && hover !== e.id && !(e.card && cardFor(e.s, Date.now()))) {
      ctx.save(); ctx.globalAlpha = Math.min(1, e.alpha) * 0.9;
      ctx.textAlign = 'center'; ctx.font = e.font;
      const ly = e.y + e.ldy;
      ctx.fillStyle = 'rgba(0,0,0,.55)'; ctx.fillText(e.label, e.x + 0.6, ly + 0.6);
      ctx.fillStyle = e.role === 'conductor' ? '#f2edf9' : '#bdb5d0'; ctx.fillText(e.label, e.x, ly);
      ctx.restore();
    }
    stand(e);
    if (hover === e.id) { ctx.save(); ctx.strokeStyle = '#fff'; ctx.globalAlpha = 0.8; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.ellipse(e.x, e.y - 20 * e.sc, 20 * e.sc, 30 * e.sc, 0, 0, Math.PI * 2); ctx.stroke(); ctx.restore(); }
  }

  // Ellipsized text per (font, width, text), cached so steady frames do not re-measure.
  const fitCache = new Map();
  function fit(text, w, font) {
    const key = `${font}|${w | 0}|${text}`;
    let v = fitCache.get(key);
    if (v === undefined) { v = ellipsize(text, w, font, measure); if (fitCache.size > 800) fitCache.clear(); fitCache.set(key, v); }
    return v;
  }

  // MUSIC STAND: a flat light-table card in front of a running/waiting agent (box from layoutStage, relative
  // to the feet so it follows the eased figure). Line 1 for musicians: model (harness colour) + short task.
  // Last line: current action (category colour on the edge bar) and live measured tok/s. Waiting agents show
  // why in their cue colour. Content comes from cardFor() each frame; no card for idle/finished agents.
  function stand(e) {
    const c = e.card;
    if (!c || e.state !== 'active' || e.alpha < 0.1 || replay.active) return; // replayed agents have no live action text
    const info = cardFor(e.s, Date.now());
    if (!info) return;
    const x = Math.round(e.x + c.dx), y = Math.round(e.y + c.dy);
    const cue = info.attn ? CUE[info.attn] : null;
    const accent = cue ? cue.col : info.cat ? NOTE_CATS[info.cat].color : '#6a6382';
    const mono = `500 ${c.px}px ${MONO_FONT}`, sans = `600 ${c.px}px ${STAGE_FONT}`;
    ctx.save(); ctx.globalAlpha = Math.min(1, e.alpha) * (hover && hover !== e.id ? 0.85 : 1);
    ctx.fillStyle = 'rgba(13,11,20,.88)'; ctx.fillRect(x, y, c.w, c.h);
    ctx.strokeStyle = rgba(accent, 0.45); ctx.lineWidth = 1; ctx.strokeRect(x + 0.5, y + 0.5, c.w - 1, c.h - 1);
    ctx.fillStyle = accent; ctx.fillRect(x, y, 2, c.h);
    ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    let ly = y + 3 + c.lh / 2;
    const inner = c.w - 12;
    if (c.lines === 2 && e.role === 'conductor') {
      // placard: the (layout-capped) title, serif like the stage's headings
      const tf = `600 ${c.px + 1}px ${STAGE_FONT}`;
      ctx.font = tf; ctx.fillStyle = '#f2edf9'; ctx.fillText(fit(e.label || e.full || '', inner, tf), x + 7, ly);
      ly += c.lh;
    } else if (c.lines === 2) {
      // model family only ('haiku', 'sonnet', 'gpt'): the stand is narrow and the task matters more
      const model = (shortModel(e.s.model).split(/[-_ ]/)[0] || '').slice(0, 10);
      const m = fit(model, inner * 0.5, sans) || model.slice(0, 3);
      const mw = m ? measure(`${m} `, sans) : 0;
      ctx.font = sans; ctx.fillStyle = mix(e.color, 0.25); ctx.fillText(m, x + 7, ly);
      const task = fit(shortTitle(e.s.title || '', 40), inner - mw, `500 ${c.px}px ${STAGE_FONT}`);
      ctx.font = `500 ${c.px}px ${STAGE_FONT}`; ctx.fillStyle = '#bdb5d0'; ctx.fillText(task, x + 7 + mw, ly);
      ly += c.lh;
    }
    const tps = info.tps != null ? `${info.tps} tok/s` : '';
    const tw = tps ? measure(tps, mono) + 8 : 0;
    const act = fit(info.action, inner - tw, mono);
    ctx.font = mono; ctx.fillStyle = cue ? cue.col : '#ece8f5'; ctx.fillText(act, x + 7, ly);
    if (tps) { ctx.fillStyle = '#9a93b0'; ctx.textAlign = 'right'; ctx.fillText(tps, x + c.w - 5, ly); }
    // Counted pipeline progress as a 2 px strip on the card's bottom edge: one square per step (one bar above
    // SEG_MAX). Drawn only when the session has a counted total; nothing is guessed.
    const pg = e.s.progress;
    if (pg && Number.isFinite(pg.total) && pg.total > 0 && Number.isFinite(pg.done)) {
      const n = Math.min(pg.total, SEG_MAX), inner2 = c.w - 8, gap = 1, sw = Math.max(1, (inner2 - gap * (n - 1)) / n);
      const doneN = pg.total > SEG_MAX ? Math.round((pg.done / pg.total) * n) : Math.min(pg.done, n);
      for (let i = 0; i < n; i++) { ctx.fillStyle = i < doneN ? '#4fe3b0' : '#3a3150'; ctx.fillRect(x + 4 + i * (sw + gap), y + c.h - 3, sw, 2); }
    }
    ctx.restore();
  }
  // Full label of the hovered agent on an opaque pill, drawn above everything else, so a hidden or
  // ellipsized label is still readable without ever being laid out on top of a neighbour.
  function hoverLabel() {
    const e = hover ? ents.get(hover) : null;
    if (!e || !e.full || e.alpha < 0.1) return;
    ctx.save(); ctx.font = e.font || `500 10px ${STAGE_FONT}`;
    const w = ctx.measureText(e.full).width + 14;
    const px = Number(/(\d+(?:\.\d+)?)px/.exec(ctx.font)?.[1] ?? 10);
    const cx = Math.max(w / 2 + 4, Math.min(W - w / 2 - 4, e.x));
    const ly = Math.min(H - 6, e.y + (e.ldy ?? 14));
    ctx.fillStyle = 'rgba(20,16,30,.94)'; ctx.strokeStyle = rgba(e.color, 0.6); ctx.lineWidth = 1;
    rr(ctx, cx - w / 2, ly - px - 2, w, px + 7, 6); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#f2edf9'; ctx.textAlign = 'center'; ctx.fillText(e.full, cx, ly);
    ctx.restore();
  }

  // Point at t along the edge curve from entity a (upper body) to entity b, using their CURRENT positions so a
  // sheet chases a musician who is still walking to its place.
  function edgePoint(a, b, t) {
    const x0 = a.x, y0 = a.y - 40 * a.sc, x1 = b.x, y1 = b.y - 30 * b.sc;
    const cx = (x0 + x1) / 2, cy = Math.min(y0, y1) - 46, u = 1 - t;
    return [u * u * x0 + 2 * u * t * cx + t * t * x1, u * u * y0 + 2 * u * t * cy + t * t * y1];
  }
  const easeIO = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

  // SCORE SHEET (delegation: conductor -> musician, short task title + model) and RETURN NOTE (hand-back:
  // musician -> conductor, marked done). Both ride the edge between the two agents.
  function flight(p) {
    const a = ents.get(p.from), b = ents.get(p.to);
    if (!a || !b) return;
    const travel = p.kind === 'sheet' ? 0.75 : 1; // a sheet rests on the musician's stand for the last quarter
    const tt = easeIO(Math.min(1, p.t / travel));
    const [x, y] = edgePoint(a, b, tt);
    const fade = Math.min(1, p.t * 8) * (p.t > 0.85 ? Math.max(0, (1 - p.t) / 0.15) : 1);
    ctx.save(); ctx.globalAlpha = fade;
    if (p.kind === 'return') {
      ctx.shadowColor = p.color; ctx.shadowBlur = 12; ctx.fillStyle = '#ffffff'; ctx.font = `17px ${STAGE_FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('♪', x, y);
      ctx.shadowBlur = 0; ctx.fillStyle = p.color; ctx.beginPath(); ctx.arc(x + 8, y - 8, 5.5, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#0d0b14'; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.moveTo(x + 5.6, y - 8); ctx.lineTo(x + 7.4, y - 6); ctx.lineTo(x + 10.6, y - 10.2); ctx.stroke();
      ctx.restore(); return;
    }
    const tf = `600 10px ${STAGE_FONT}`, mf = `500 9px ${MONO_FONT}`;
    const w = Math.min(170, Math.max(measure(p.title, tf), measure(p.model || '', mf)) + 16), h = 28;
    const sc = 0.75 + 0.25 * Math.sin(Math.min(1, p.t / travel) * Math.PI / 2);
    ctx.translate(x, y); ctx.rotate(reduced ? 0 : Math.sin(p.t * Math.PI * 2) * 0.05); ctx.scale(sc, sc);
    ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 10; ctx.shadowOffsetY = 3;
    ctx.fillStyle = '#efe2d0'; ctx.fillRect(-w / 2, -h / 2, w, h);
    ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
    ctx.strokeStyle = 'rgba(42,29,51,.16)'; ctx.lineWidth = 0.8;
    for (let i = 0; i < 5; i++) { const ly = -h / 2 + 5 + i * 4.5; ctx.beginPath(); ctx.moveTo(-w / 2 + 4, ly); ctx.lineTo(w / 2 - 4, ly); ctx.stroke(); }
    ctx.fillStyle = p.color; ctx.fillRect(-w / 2, -h / 2, w, 2);
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.font = tf; ctx.fillStyle = '#21152b'; ctx.fillText(fit(p.title, w - 14, tf), -w / 2 + 7, -3);
    ctx.font = mf; ctx.fillStyle = '#6d1426'; ctx.fillText(p.model || '', -w / 2 + 7, 8);
    ctx.restore();
  }

  // Caption ticker (DOM; textContent only): the last few story events in plain words, newest last.
  function renderTicker() {
    tickerDirty = false;
    if (!tickerEl) return;
    const lines = ticker.lines();
    const rows = lines.map((l, i) => {
      const row = document.createElement('div');
      row.className = `tk-line${i < lines.length - 1 ? ' tk-old' : ''}`;
      const g = document.createElement('span'); g.className = 'tk-g';
      const [glyph, col] = l.kind === 'tool' ? [NOTE_CATS[l.cat]?.glyph ?? '♪', NOTE_CATS[l.cat]?.color] : l.kind === 'attn' ? ['!', CUE[l.attn]?.col ?? '#ffd166'] : TICKER_GLYPH[l.kind] ?? ['·', '#9a93b0'];
      g.textContent = glyph; if (col) g.style.color = col;
      const t = document.createElement('span'); t.className = 'tk-t'; t.textContent = l.text;
      row.append(g, t);
      return row;
    });
    if (!rows.length) { const r = document.createElement('div'); r.className = 'tk-line tk-old'; r.textContent = 'Waiting for the first cue…'; rows.push(r); }
    tickerEl.replaceChildren(...rows);
  }

  function drawConflicts(list, now) {
    const pairs = conflictEdges(replay.active ? currentFrameConflicts : sessionConflicts(sessions), ents);
    if (!pairs.length) return;
    ctx.save();
    ctx.lineCap = 'round';
    for (const { a, b } of pairs) {
      const ea = ents.get(a), eb = ents.get(b);
      if (!ea || !eb || ea.state !== 'active' || eb.state !== 'active') continue;
      const al = Math.min(ea.alpha, eb.alpha);
      if (al < 0.1) continue;
      const x0 = ea.x, y0 = ea.y - 26 * ea.sc, x1 = eb.x, y1 = eb.y - 26 * eb.sc;
      const cx = (x0 + x1) / 2, cy = Math.min(y0, y1) - 28 - Math.abs(x1 - x0) * 0.08;
      ctx.strokeStyle = rgba('#ff6b7d', 0.85 * al); ctx.lineWidth = 2; ctx.shadowColor = '#ff6b7d'; ctx.shadowBlur = 8;
      ctx.setLineDash([7, 5]); ctx.lineDashOffset = reduced ? 0 : -now / 40;
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.quadraticCurveTo(cx, cy, x1, y1); ctx.stroke();
      // tag at the middle of the curve (t = 0.5 on a quadratic: a quarter of each end plus half the control point)
      const mx = x0 / 4 + cx / 2 + x1 / 4, my = y0 / 4 + cy / 2 + y1 / 4;
      ctx.setLineDash([]); ctx.shadowBlur = 0;
      ctx.font = `700 10px ${STAGE_FONT}`; const tw = ctx.measureText('SAME FILE').width + 12;
      ctx.fillStyle = 'rgba(40,10,18,.92)'; ctx.fillRect(mx - tw / 2, my - 8, tw, 16);
      ctx.strokeStyle = rgba('#ff6b7d', 0.8 * al); ctx.lineWidth = 1; ctx.strokeRect(mx - tw / 2 + 0.5, my - 7.5, tw - 1, 15);
      ctx.fillStyle = '#ff9aa8'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('SAME FILE', mx, my + 0.5);
    }
    ctx.restore();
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
    // group rugs: a faint harness-coloured pool from the tier's highest foot line down to its label band,
    // so a group label visibly belongs to everyone standing on its rug (even musicians far behind).
    ctx.save();
    for (const g of groups) {
      const top = g.top ?? g.y - 40, bot = g.y + 5;
      if (bot - top < 2) continue;
      const gr = ctx.createLinearGradient(0, top, 0, bot);
      gr.addColorStop(0, rgba(hColor(g.id), 0)); gr.addColorStop(0.7, rgba(hColor(g.id), 0.035)); gr.addColorStop(1, rgba(hColor(g.id), 0.08));
      ctx.fillStyle = gr; ctx.fillRect(g.x0, top, g.x1 - g.x0, bot - top);
    }
    ctx.restore();
    // edges: dim at rest, lit (with a travelling dash) while a note, score sheet or return note is on them
    for (const e of list) {
      if (!e.parent || e.state !== 'active') continue;
      const p = ents.get(e.parent); if (!p) continue;
      const f = Math.min(1, e.flow ?? 0);
      const path = () => { ctx.beginPath(); ctx.moveTo(p.x, p.y - 14); ctx.quadraticCurveTo((p.x + e.x) / 2, Math.min(p.y, e.y) - 36, e.x, e.y - 20 * e.sc); };
      ctx.save(); ctx.strokeStyle = rgba(e.color, (0.07 + f * 0.5) * e.alpha); ctx.lineWidth = 1 + f * 1.4;
      if (e.s.inferredParent) ctx.setLineDash([4, 5]);
      path(); ctx.stroke();
      if (f > 0.12) {
        ctx.setLineDash([3, 11]); ctx.lineDashOffset = reduced ? 0 : -now / 28;
        ctx.strokeStyle = rgba('#ffffff', f * 0.5 * e.alpha); ctx.lineWidth = 1.6; path(); ctx.stroke();
      }
      ctx.restore();
    }
    // conflict lines: two agents editing the same file. Red dashed, drawn over the (dim) parent edges so it reads at a glance.
    drawConflicts(list, now);
    // group labels: text, run extents and band y come from layoutStage (a band reserved under each
    // tier, so they never collide with agents); text is pre-fitted to its run or empty (bar only).
    ctx.save(); ctx.textAlign = 'center'; ctx.font = `700 10.5px ${STAGE_FONT}`; ctx.globalAlpha = 0.85;
    for (const g of groups) {
      const cx = (g.x0 + g.x1) / 2;
      ctx.fillStyle = rgba(hColor(g.id), 0.9);
      if (g.text) ctx.fillText(g.text, cx, g.y);
      ctx.fillStyle = rgba(hColor(g.id), 0.35); ctx.fillRect(g.x0, g.y + 3, Math.max(0, g.x1 - g.x0), 2);
    }
    ctx.restore();
    // backstage shelf
    ctx.save();
    const sr = shelfRect();
    ctx.fillStyle = 'rgba(255,255,255,.04)'; rr(ctx, sr.x0, 26, sr.x1 - sr.x0, 46, 10); ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,.1)'; ctx.setLineDash([3, 4]); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(190,180,210,.6)'; ctx.font = '700 9px ui-sans-serif, system-ui'; ctx.textAlign = 'right';
    ctx.fillText('B A C K S T A G E', W - 28, 40);
    ctx.restore();
    // figures sorted by depth
    list.sort((a, b) => a.y - b.y);
    for (const e of list) figure(e, now);
    hoverLabel();
    // particles
    ctx.save(); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const p of particles) {
      if (p.kind === 'sheet' || p.kind === 'return') { flight(p); continue; }
      const t = p.t, u = 1 - t;
      const x = u * u * p.x0 + 2 * u * t * p.cx + t * t * p.x1;
      const y = u * u * p.y0 + 2 * u * t * p.cy + t * t * p.y1;
      ctx.globalAlpha = Math.min(1, t * 6) * (1 - Math.pow(t, 3));
      ctx.shadowColor = p.color; ctx.fillStyle = p.color;
      if (p.kind === 'spark') { ctx.globalAlpha *= 0.55; ctx.shadowBlur = 6; ctx.beginPath(); ctx.arc(x, y, p.size, 0, Math.PI * 2); ctx.fill(); continue; }
      ctx.font = `${p.size}px ui-sans-serif, system-ui`; ctx.shadowBlur = 10;
      ctx.fillText(p.g, x, y);
    }
    ctx.restore();
    if (hiddenCount > 0) {
      ctx.save(); const t = `+${hiddenCount} more`;
      ctx.font = '700 12px ui-sans-serif, system-ui'; const w = ctx.measureText(t).width + 20;
      ctx.fillStyle = 'rgba(20,16,30,.9)'; ctx.strokeStyle = 'rgba(255,255,255,.25)'; const pr = pillRect(); rr(ctx, pr.x0, pr.y0, Math.min(w, PILL.w), PILL.h, 3); ctx.fill(); ctx.stroke(); // reserved box: layout keeps clear of it
      ctx.fillStyle = '#ece8f5'; ctx.textAlign = 'left'; ctx.fillText(t, pr.x0 + 10, pr.y0 + 16); ctx.restore();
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
    if (running || document.hidden) return; // a background tab starts on its first visibilitychange instead
    running = true; lastT = performance.now();
    raf = requestAnimationFrame(loop);
  }
  function stop() { running = false; cancelAnimationFrame(raf); fxQueue.length = 0; }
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
  let tipSig = '';
  function updateHover() {
    const e = mouse ? pick(mouse.x, mouse.y) : null;
    hover = e?.id ?? null;
    canvas.style.cursor = e ? 'pointer' : 'default';
    if (!e) { tip.hidden = true; tipSig = ''; return; }
    const s = e.s;
    const r0 = canvas.getBoundingClientRect();
    const place = () => { tip.style.left = Math.max(8, Math.min(r0.width - 340, mouse.x + 16)) + 'px'; tip.style.top = Math.max(8, Math.min(r0.height - tip.offsetHeight - 8, mouse.y - 20)) + 'px'; };
    // Rebuild only when what it shows changed (this runs every frame while the pointer is on an agent).
    const sig = `${s.id}|${s.status}|${s.lastActivityAt}|${s.attention?.kind ?? ''}|${s.progress ? `${s.progress.done}/${s.progress.total}/${s.progress.current}/${s.progress.subagents?.running}/${s.progress.subagents?.finished}` : ''}|${Math.floor(Date.now() / 5000)}`;
    if (sig === tipSig && !tip.hidden) { place(); return; }
    tipSig = sig;
    tip.replaceChildren();
    const b = document.createElement('b'); b.textContent = s.title || s.project || s.id;
    const l1 = document.createElement('div'); l1.textContent = `${hLabel(s.harness)} · ${s.model ?? 'unknown model'} · ${s.status}`;
    const c = s.cost ?? {};
    const l2 = document.createElement('div'); l2.className = 'sub';
    l2.textContent = c.basis === 'billed' ? `billed ${fmtUsd(c.billedUsd)}` : c.basis === 'notional' ? `API-equiv. ${fmtUsd(c.apiEquivalentUsd)} (not billed)` : c.basis === 'unpriced' ? 'unpriced model' : 'no usage yet';
    tip.append(b, l1, l2);
    const pgEl = renderProgress(s.progress, document, { compact: true });
    if (pgEl) tip.append(pgEl);
    const why = attentionShort(s);
    if (why && attentionKind(s) !== 'tool-quiet') { const w = document.createElement('div'); w.className = `tip-attn attn-${attentionKind(s)}`; const f = attentionFor(s); w.textContent = f ? `${why} for ${f}` : why; tip.append(w); }
    // Last ~5 things it did, newest first, in the same short forms as the stands (never full patches).
    const acts = (s.activity ?? []).slice().sort((x, y) => y.ts - x.ts).slice(0, 5);
    if (acts.length) {
      const list = document.createElement('div'); list.className = 'tip-acts';
      const now = Date.now();
      for (const a of acts) {
        const p = parseActivity(a), c = NOTE_CATS[p.cat] ?? NOTE_CATS.other;
        const row = document.createElement('div'); row.className = 'tip-act';
        const g = document.createElement('span'); g.className = 'g'; g.textContent = c.glyph; g.style.color = c.color;
        const t = document.createElement('span'); t.className = 't'; t.textContent = a.type === 'tool' ? shortAction(a) : `“${clip(a.text || '', 70)}”`;
        const ago = document.createElement('span'); ago.className = 'ago'; ago.textContent = fmtAgo(a.ts, now);
        row.append(g, t, ago); list.append(row);
      }
      tip.append(list);
    }
    tip.hidden = false;
    place();
  }
  canvas.addEventListener('mousemove', (ev) => { const r = canvas.getBoundingClientRect(); mouse = { x: ev.clientX - r.left, y: ev.clientY - r.top }; if (reduced) { updateHover(); } });
  canvas.addEventListener('mouseleave', () => { mouse = null; hover = null; tip.hidden = true; });
  canvas.addEventListener('click', () => { if (hover) onSelect?.(hover); });

  // ---- replay scrubber -----------------------------------------------------------------------------
  // A range input over [now-24h, now]; the right end is "Live". Frames (GET /api/replay, 2 min steps) are fetched once per
  // scrub session and kept in `replay`; moving the slider only picks the newest frame at or before the chosen time.
  const SPAN_MS = 24 * 3600 * 1000, REPLAY_STEP_MS = 120000, REPLAY_TTL_MS = 120000, SLIDER_MAX = 1000;
  let replayLoadedAt = 0, replayGen = 0;
  const ui = { range: null, label: null, live: null };

  function resetEntities() { ents.clear(); particles.length = 0; fxQueue.length = 0; replayNotes = []; layoutDirty = true; }

  function paintReplayUi(text) {
    canvas.parentElement?.classList.toggle('replaying', replay.active);
    if (ui.live) ui.live.classList.toggle('on', !replay.active);
    if (ui.label) ui.label.textContent = text ?? (replay.active ? 'replay' : 'live');
    if (!replay.active && ui.range) ui.range.value = String(SLIDER_MAX);
    if (!running) draw(performance.now());
  }

  /** Back to real time: swap the live map in again; nothing from the replay survives. */
  function goLive() {
    replayGen++;
    const was = replay.active;
    replay.live(); currentFrameConflicts = [];
    if (was) { sessions = live; resetEntities(); }
    paintReplayUi('live');
  }

  function showFrame(t) {
    const entering = !replay.active;
    const f = replay.at(t);
    if (entering) resetEntities();
    currentFrameConflicts = f ? normConflicts(f.conflicts) : [];
    sessions = f ? replaySessions(f, live) : new Map();
    layoutDirty = true;
    replayNotes = f ? (f.agents ?? []).filter((a) => a?.active && a.cat).map((a) => ({ sid: a.sid, cat: a.cat })) : [];
    const ago = Math.max(0, Date.now() - t);
    const clock = new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    paintReplayUi(`${fmtDuration(ago)} ago · ${clock}${f ? '' : ' · no data'}`);
  }

  async function ensureFrames() {
    if (replay.frames.length && Date.now() - replayLoadedAt < REPLAY_TTL_MS) return true;
    if (!fetchJson) return false;
    const to = Date.now();
    let d = null;
    try { d = await fetchJson(`/api/replay?from=${to - SPAN_MS}&to=${to}&step=${REPLAY_STEP_MS}`); } catch { d = null; }
    if (!d || !Array.isArray(d.frames)) return false;
    replay.set(d.frames); replayLoadedAt = Date.now();
    return true;
  }

  async function scrub(v) {
    if (v >= SLIDER_MAX) { goLive(); return; }
    const my = ++replayGen;
    const t = Date.now() - (1 - v / SLIDER_MAX) * SPAN_MS;
    if (ui.label && !replay.active) ui.label.textContent = 'loading…';
    const ok = await ensureFrames();
    if (my !== replayGen) return; // a newer scrub (or Live) superseded this one
    if (!ok) { goLive(); if (ui.label) ui.label.textContent = 'replay unavailable'; return; }
    showFrame(t);
  }

  if (replayEl) {
    replayEl.replaceChildren();
    const mk = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text) x.textContent = text; return x; };
    ui.range = mk('input', 'replay-range'); ui.range.type = 'range'; ui.range.min = '0'; ui.range.max = String(SLIDER_MAX); ui.range.step = '1'; ui.range.value = String(SLIDER_MAX);
    ui.range.setAttribute('aria-label', 'Replay the last 24 hours of agent activity');
    ui.label = mk('span', 'replay-label', 'live');
    ui.live = mk('button', 'icon-btn replay-live on', 'Live'); ui.live.type = 'button'; ui.live.title = 'Back to real time';
    ui.range.addEventListener('input', () => scrub(Number(ui.range.value)));
    ui.live.addEventListener('click', goLive);
    replayEl.append(mk('span', 'replay-title', 'Replay · 24 h'), ui.range, ui.label, ui.live);
  }

  new ResizeObserver(resize).observe(canvas.parentElement);
  resize();

  return {
    setSessions, noteChanged, start, stop, resize,
    /** Replay controls (read-only for callers): whether the stage shows a past moment, and a way back to real time. */
    replaying: () => replay.active, goLive,
    /** Last layoutStage() result (read-only; for debugging and visual checks). */
    layout: () => lastLayout,
    /** Queued sheet/return effects (read-only; for tests). */
    pendingFx: () => fxQueue.length,
    counts: () => ({ shown: [...ents.values()].filter((e) => e.state === 'active').length, hidden: hiddenCount }),
  };
}
