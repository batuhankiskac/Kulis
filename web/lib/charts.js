// charts.js - hand-rolled SVG charts (sparkline, bars, heatmap, donut). No dependencies.
// Invariants: all text via textContent / attributes (never innerHTML with data); every function
// tolerates empty input and returns an SVG or HTML element ready to append.

const NS = 'http://www.w3.org/2000/svg';
export const svg = (tag, attrs = {}, children = []) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const c of children) e.append(c);
  return e;
};
const finite = (n) => (Number.isFinite(n) ? n : 0);

import { fmtUsd, hColor, hLabel } from './format.js';

/** Tiny DOM helper: el('div', 'cls', 'text'). Text is always set via textContent. */
export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}

/** Harness colour chip. */
export function harnessChip(id) {
  const c = el('span', 'chip chip-h', hLabel(id));
  // The swatch is drawn by CSS (.chip-h::before) from --hc; the chip itself has no fill.
  c.style.setProperty('--hc', hColor(id));
  return c;
}

/**
 * Cost chip. Three visually distinct kinds so notional money is never mistaken for a bill:
 *  - solid green 'Billed'   : real money, provider is paid
 *  - dashed amber 'API-equiv.': what the tokens WOULD cost at API prices (free/subscription)
 *  - dotted grey 'unpriced' : model missing from pricing.json (cost unknown, NOT zero)
 */
export function costChip(cost, { both = false } = {}) {
  const c = cost ?? {};
  if (c.basis === 'billed') {
    const e = el('span', 'chip chip-billed', `Billed ${fmtUsd(c.billedUsd)}`);
    e.title = 'Actually billed by a paid provider' + (c.partial ? ' (some usage is unpriced)' : '');
    return e;
  }
  if (c.basis === 'notional') {
    const e = el('span', 'chip chip-notional', `API-equiv. ${fmtUsd(c.apiEquivalentUsd)}${c.partial ? '+' : ''}`);
    e.title = 'Notional: this provider is free or flat-rate. This is what the same tokens would cost at API prices.' + (c.partial ? ' Some calls are unpriced, so this is a lower bound.' : '');
    return e;
  }
  if (c.basis === 'unpriced') {
    const e = el('span', 'chip chip-unpriced', 'unpriced');
    e.title = 'Model not found in pricing.json. Cost unknown (not zero).';
    return e;
  }
  return el('span', 'sub', '\u2014');
}

/** Smooth area sparkline. values: number[]. */
export function sparkline(values, { w = 160, h = 36, color = '#f08a5d' } = {}) {
  const v = (values ?? []).map(finite);
  const root = svg('svg', { viewBox: `0 0 ${w} ${h}`, width: w, height: h, class: 'spark', 'aria-hidden': 'true' });
  if (v.length === 0) return root; // empty svg: nothing to plot, nothing to throw
  if (v.length < 2) { root.append(svg('line', { x1: 0, y1: h - 1, x2: w, y2: h - 1, stroke: color, 'stroke-opacity': 0.3 })); return root; }
  const max = Math.max(...v, 1e-9);
  const pts = v.map((y, i) => [(i / (v.length - 1)) * w, h - 2 - (y / max) * (h - 6)]);
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
  const id = 'g' + Math.random().toString(36).slice(2, 8);
  const grad = svg('linearGradient', { id, x1: 0, y1: 0, x2: 0, y2: 1 }, [
    svg('stop', { offset: '0%', 'stop-color': color, 'stop-opacity': 0.45 }),
    svg('stop', { offset: '100%', 'stop-color': color, 'stop-opacity': 0 }),
  ]);
  root.append(svg('defs', {}, [grad]));
  root.append(svg('path', { d: `${line} L${w} ${h} L0 ${h} Z`, fill: `url(#${id})` }));
  root.append(svg('path', { d: line, fill: 'none', stroke: color, 'stroke-width': 1.6, 'stroke-linejoin': 'round' }));
  return root;
}

/**
 * Horizontal bar list. rows: [{label, value, color?, sub?}] ; fmt formats the value.
 * Returns a div so labels get real text layout (ellipsis) instead of SVG text.
 */
export function barList(rows, { fmt = String, max } = {}) {
  const box = document.createElement('div');
  box.className = 'bars';
  const top = max ?? Math.max(...rows.map((r) => finite(r.value)), 1e-9);
  if (!rows.length) { const e = document.createElement('div'); e.className = 'empty'; e.textContent = 'No data yet'; box.append(e); return box; }
  for (const r of rows) {
    const row = document.createElement('div');
    row.className = 'bar-row';
    const l = document.createElement('span'); l.className = 'bar-label'; l.textContent = r.label; l.title = r.label;
    const track = document.createElement('span'); track.className = 'bar-track';
    const fill = document.createElement('i'); fill.style.width = `${Math.max(1.5, (finite(r.value) / top) * 100)}%`; fill.style.background = r.color ?? 'var(--accent)';
    track.append(fill);
    const val = document.createElement('span'); val.className = 'bar-val'; val.textContent = fmt(r.value);
    row.append(l, track, val);
    if (r.sub) { const s = document.createElement('span'); s.className = 'bar-sub'; s.textContent = r.sub; row.append(s); }
    box.append(row);
  }
  return box;
}

/** Vertical columns chart; rows: [{label, value}] */
export function columns(rows, { w = 520, h = 120, color = '#7aa2ff', fmt = String } = {}) {
  const root = svg('svg', { viewBox: `0 0 ${w} ${h + 18}`, class: 'columns', role: 'img' });
  const max = Math.max(...rows.map((r) => finite(r.value)), 1e-9);
  const bw = w / Math.max(rows.length, 1);
  rows.forEach((r, i) => {
    const bh = (finite(r.value) / max) * (h - 8);
    const x = i * bw + bw * 0.14;
    const rect = svg('rect', { x, y: h - bh, width: bw * 0.72, height: Math.max(bh, 1), rx: 2, fill: color, 'fill-opacity': 0.35 + 0.65 * (finite(r.value) / max) });
    const t = svg('title'); t.textContent = `${r.label}: ${fmt(r.value)}`; rect.append(t);
    root.append(rect);
    if (rows.length <= 12 || i % Math.ceil(rows.length / 12) === 0) {
      const lab = svg('text', { x: x + bw * 0.36, y: h + 13, 'text-anchor': 'middle', class: 'axis' }); lab.textContent = r.label; root.append(lab);
    }
  });
  return root;
}

/** 7x24 heatmap. grid: number[7][24], rows Sunday..Saturday (Date#getDay order). */
export function heatmap(grid, { color = '#f08a5d' } = {}) {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const cell = 22, gap = 3, lx = 34, ty = 16;
  const w = lx + 24 * (cell + gap), h = ty + 7 * (cell + gap);
  const root = svg('svg', { viewBox: `0 0 ${w} ${h}`, class: 'heatmap', role: 'img' });
  const flat = (grid ?? []).flat().map(finite);
  const max = Math.max(...flat, 1e-9);
  for (let hr = 0; hr < 24; hr += 3) { const t = svg('text', { x: lx + hr * (cell + gap) + cell / 2, y: 11, 'text-anchor': 'middle', class: 'axis' }); t.textContent = String(hr).padStart(2, '0'); root.append(t); }
  days.forEach((d, r) => {
    const t = svg('text', { x: 0, y: ty + r * (cell + gap) + cell * 0.7, class: 'axis' }); t.textContent = d; root.append(t);
    for (let hr = 0; hr < 24; hr++) {
      const v = finite(grid?.[r]?.[hr]);
      const a = v === 0 ? 0.06 : 0.18 + 0.82 * Math.sqrt(v / max);
      const rect = svg('rect', { x: lx + hr * (cell + gap), y: ty + r * (cell + gap), width: cell, height: cell, rx: 4, fill: v === 0 ? '#ffffff' : color, 'fill-opacity': a });
      const ti = svg('title'); ti.textContent = `${d} ${String(hr).padStart(2, '0')}:00 — ${Math.round(v).toLocaleString('en-US')}`; rect.append(ti);
      root.append(rect);
    }
  });
  return root;
}

/** Donut chart. slices: [{label, value, color}] */
export function donut(slices, { size = 150 } = {}) {
  const root = svg('svg', { viewBox: '0 0 100 100', width: size, height: size, class: 'donut', role: 'img' });
  const total = slices.reduce((a, s) => a + finite(s.value), 0);
  root.append(svg('circle', { cx: 50, cy: 50, r: 38, fill: 'none', stroke: '#ffffff', 'stroke-opacity': 0.06, 'stroke-width': 14 }));
  if (total <= 0) return root;
  const C = 2 * Math.PI * 38;
  let off = 0;
  for (const s of slices) {
    const len = (finite(s.value) / total) * C;
    if (len <= 0) continue;
    const c = svg('circle', { cx: 50, cy: 50, r: 38, fill: 'none', stroke: s.color, 'stroke-width': 14, 'stroke-dasharray': `${Math.max(len - 0.8, 0.1)} ${C}`, 'stroke-dashoffset': -off, transform: 'rotate(-90 50 50)' });
    const t = svg('title'); t.textContent = s.label; c.append(t);
    root.append(c);
    off += len;
  }
  return root;
}
