// views/score.js - the Score: every agent is a line, every tool call a dot on it, time runs left to right.
//
// Invariants (for the AI maintainer):
//  - Read-only. All geometry comes from lib/score.js (pure, tested); this file only draws it and wires input.
//  - Text reaches the page through canvas fillText or DOM textContent only, and only the short forms produced by
//    lib/story.js (basenames, first command line, clipped titles) - never a raw tool summary.
//  - Frames are requested only between start() and stop(); under prefers-reduced-motion it redraws once a second
//    instead of animating. One detail fetch per session per page load fills in the history before the page opened;
//    /api/replay (category per time step, no text) is fetched for the stretch on screen, one request at a time.
//  - Sharing (Save image / Record) draws with neutral names ("Agent 1") and no project, file or command text
//    for as long as the capture lasts; the file is a local download, nothing is sent anywhere.
//  - Side effects: listeners on the canvas, the toolbar it builds inside `bar`, timers cleared by stop().
import { createEventLog, coarseEvents, layoutScore, hitNote, hitRow, WINDOWS, MAX_PAN_MS } from '../lib/score.js';
import { NOTE_CATS, NOTE_ORDER, shortAction, pastTense, shortTitle, who, cardFor } from '../lib/story.js';
import { needsUser, attentionShort } from '../lib/attention.js';
import { hColor, fmtDuration, clip } from '../lib/format.js';
import { hasProgress } from '../lib/progress.js';
import { savePng, recordCanvas, shareName, anonLabel } from '../lib/share.js';

const SANS = 'ui-sans-serif, system-ui, -apple-system, sans-serif';
const MONO = 'ui-monospace, "SF Mono", Menlo, monospace';
const COL = { bg: '#0b0a12', line: '#ffffff1c', lineDim: '#ffffff0d', text: '#ece8f5', dim: '#9a93b0', faint: '#6a6382', accent: '#f08a5d', warn: '#ffd166', user: '#ff9fd0' };
const NOTE_R = { edit: 5.5, shell: 4.5, read: 4, web: 4.5, spawn: 5, other: 3.5, message: 2.5, user: 4 };
const CLIP_MS = 8000;
const POP_MS = 700, FETCH_MAX = 3, REPLAY_GAP_MS = 400, REPLAY_STEPS = 240;
const pad2 = (n) => String(n).padStart(2, '0');
const clock = (ts, secs) => { const d = new Date(ts); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}${secs ? ':' + pad2(d.getSeconds()) : ''}`; };

export function createScore({ canvas, tip = null, bar = null, fetchJson = null, onSelect = () => {}, reducedMotion, raf = globalThis.requestAnimationFrame?.bind(globalThis), caf = globalThis.cancelAnimationFrame?.bind(globalThis), clockNow = () => Date.now() } = {}) {
  const ctx = canvas.getContext?.('2d') ?? null;
  const doc = canvas.ownerDocument ?? globalThis.document;
  const log = createEventLog();
  const fetched = new Map(); // session id -> 'done' | { retryAt, tries } after a failure
  const BACKOFF_MS = 5000, BACKOFF_MAX_MS = 5 * 60_000;
  let coarse = new Map(), replayKey = '', replayBusy = false, replayAt = 0, replayFails = 0;
  let sessions = new Map();
  let windowMs = WINDOWS[1].ms, panMs = 0, rowOffset = 0, wheelAcc = 0, stick = true; // stick: stay on the newest rows until the user scrolls up
  let running = false, frameId = 0, timer = null, inflight = 0;
  let W = 300, H = 200, dpr = 1;
  let anon = false, busyShare = false;
  let layout = null, hover = null, hoverRow = null, mouse = null, drag = null, moved = false;
  const reduced = () => (typeof reducedMotion === 'boolean' ? reducedMotion : !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

  // ---- toolbar: window length, back to live, legend
  const ui = { win: [], live: null, when: null, shot: null, rec: null };
  if (bar && doc) {
    const mk = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    bar.replaceChildren();
    const seg = mk('div', 'score-seg');
    seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'Time shown');
    WINDOWS.forEach((w) => {
      const b = mk('button', 'score-btn', w.label);
      b.type = 'button';
      b.addEventListener('click', () => { windowMs = w.ms; paintBar(); redraw(); });
      ui.win.push([w.ms, b]); seg.append(b);
    });
    ui.when = mk('span', 'score-when sub mono', '');
    ui.live = mk('button', 'score-btn score-live', 'Live');
    ui.live.type = 'button';
    ui.live.addEventListener('click', () => { panMs = 0; paintBar(); redraw(); });
    const legend = mk('div', 'score-legend');
    for (const k of NOTE_ORDER) {
      const it = mk('span', 'score-key');
      const dot = mk('i');
      dot.style.background = NOTE_CATS[k].color;
      it.append(dot, mk('span', '', NOTE_CATS[k].label));
      legend.append(it);
    }
    const you = mk('span', 'score-key'); const yd = mk('i'); yd.style.background = COL.user; you.append(yd, mk('span', '', 'you')); legend.append(you);
    ui.shot = mk('button', 'score-btn score-share', 'Save image');
    ui.shot.type = 'button'; ui.shot.title = 'Save this view as a PNG with agent names and projects hidden';
    ui.shot.addEventListener('click', () => share(false));
    ui.rec = mk('button', 'score-btn score-share', 'Record 8 s');
    ui.rec.type = 'button'; ui.rec.title = 'Record a short clip with agent names and projects hidden';
    ui.rec.addEventListener('click', () => share(true));
    bar.append(seg, ui.live, ui.when, legend, ui.shot, ui.rec);
  }
  function paintBar() {
    for (const [ms, b] of ui.win) { const on = ms === windowMs; b.classList?.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
    if (ui.live) { ui.live.classList?.toggle('on', panMs === 0); ui.live.setAttribute('aria-pressed', String(panMs === 0)); }
    if (ui.when) ui.when.textContent = panMs > 0 ? `${fmtDuration(panMs)} ago` : '';
  }

  /** Capture with neutral names; the normal drawing returns when the capture ends. */
  async function share(clip) {
    if (busyShare || !running) return false;
    busyShare = true; anon = true; hover = null; if (tip) tip.hidden = true;
    const btn = clip ? ui.rec : ui.shot, label = btn?.textContent;
    if (btn) btn.textContent = clip ? 'Recording…' : 'Saving…';
    draw();
    let ok = false;
    try { ok = clip ? await recordCanvas(canvas, shareName('score', 'webm'), CLIP_MS) : await savePng(canvas, shareName('score', 'png')); } catch { ok = false; }
    anon = false; busyShare = false;
    if (btn) { btn.textContent = ok ? 'Saved' : 'Not supported here'; setTimeout(() => { btn.textContent = label; }, 1800).unref?.(); }
    redraw();
    return ok;
  }

  function size() {
    const cw = canvas.clientWidth || 300, ch = canvas.clientHeight || 200, d = globalThis.devicePixelRatio || 1;
    if (cw !== W || ch !== H || d !== dpr || canvas.width !== Math.round(cw * d)) {
      W = cw; H = ch; dpr = d;
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    }
  }

  // ---- data
  function take(s) { if (s && typeof s.id === 'string') log.add(s.id, s.activity); }
  function setSessions(map, { reset = false } = {}) {
    sessions = map instanceof Map ? map : new Map();
    // A reconnect (hello) may follow a gap longer than the snapshot's few activity items: fetch timelines again (R45-02).
    if (reset) for (const [id, st] of fetched) if (st === 'done') fetched.delete(id);
    for (const s of sessions.values()) take(s);
    if (log.size > sessions.size + 50) log.prune(new Set(sessions.keys()));
    redraw();
  }
  function noteChanged(list) { for (const s of list ?? []) take(s); redraw(); }
  /** History from before the page opened: the drawer timeline of each session on the score, fetched once. */
  function backfill() {
    if (!fetchJson || !layout) return;
    for (const r of layout.rows) {
      if (inflight >= FETCH_MAX) return;
      const st = fetched.get(r.id);
      if (st === 'done' || (st && clockNow() < st.retryAt)) continue;
      const tries = st ? st.tries : 0;
      fetched.set(r.id, 'done'); inflight++;
      const fail = () => { fetched.set(r.id, { tries: tries + 1, retryAt: clockNow() + Math.min(BACKOFF_MAX_MS, BACKOFF_MS * 2 ** tries) }); /* the live notes still arrive */ };
      // The app's fetchJson resolves null on any failure instead of rejecting: both count as a failed attempt.
      Promise.resolve(fetchJson('/api/session?id=' + encodeURIComponent(r.id)))
        .then((d) => { if (Array.isArray(d?.timeline)) log.add(r.id, d.timeline); else fail(); })
        .catch(fail)
        .finally(() => { inflight--; redraw(); });
    }
  }
  /** Older history: what kind of work each agent did per time step, for the stretch on screen (up to 24 h back). */
  function loadReplay() {
    if (!fetchJson || replayBusy) return;
    const now = clockNow(), to = now - panMs;
    const quarter = Math.max(20_000, windowMs / 4);
    const key = `${windowMs}|${Math.floor(to / quarter)}`;
    if (key === replayKey || now - replayAt < REPLAY_GAP_MS) return;
    replayKey = key; replayBusy = true;
    const step = Math.max(5000, Math.round(windowMs / REPLAY_STEPS));
    const from = Math.round(to - windowMs * 1.5), end = Math.round(Math.min(now, to + windowMs / 4));
    Promise.resolve(fetchJson(`/api/replay?from=${from}&to=${end}&step=${step}`))
      .then((d) => {
        if (Array.isArray(d?.frames)) { replayFails = 0; coarse = coarseEvents(d.frames); } else { replayFails++; if (replayKey === key) replayKey = ''; } // null = the app's fetchJson failed
      })
      .catch(() => { replayFails++; if (replayKey === key) replayKey = ''; /* the exact notes are still there; REPLAY_GAP_MS paces the retry */ })
      .finally(() => { replayBusy = false; replayAt = clockNow() + (replayFails > 1 ? Math.min(30_000, 500 * 2 ** (replayFails - 2)) : 0); redraw(); });
  }

  // ---- drawing
  function fit(text, maxW) {
    const s = String(text ?? '');
    if (!ctx || ctx.measureText(s).width <= maxW) return s;
    let lo = 0, hi = s.length;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid; else hi = mid - 1; }
    return lo > 0 ? s.slice(0, lo) + '…' : '';
  }
  function subline(s, now) {
    if (needsUser(s)) return { text: attentionShort(s), color: COL.warn };
    const bits = [who(s)];
    if (hasProgress(s.progress) && Number.isFinite(s.progress.total) && s.progress.total > 0) bits.push(`${s.progress.done ?? 0}/${s.progress.total}`);
    const card = cardFor(s, now);
    if (card?.action) bits.push(card.action);
    else if (s.status === 'finished') bits.push('finished');
    else if (Number.isFinite(s.lastActivityAt)) bits.push(`quiet ${fmtDuration(now - s.lastActivityAt)}`);
    return { text: bits.filter(Boolean).join(' · '), color: COL.dim };
  }

  const hLabelOf = (s) => String(s.harness ?? 'agent');
  function draw() {
    if (!ctx) return;
    size();
    const now = clockNow();
    const still = reduced();
    layout = layoutScore({ sessions, log, coarse, now, tEnd: now - panMs, windowMs, W, H, offset: stick ? Number.MAX_SAFE_INTEGER : rowOffset, tzOffsetMs: (t) => -new Date(t).getTimezoneOffset() * 60_000 });
    const L = layout;
    // The layout is rebuilt every frame: re-resolve the hovered note against it (R45-03).
    if (hover && mouse && !drag) hover = anon ? null : hitNote(L, mouse[0], mouse[1]);
    rowOffset = L.offset;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = COL.bg; ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'middle';
    // time axis
    ctx.font = `11px ${MONO}`; ctx.textAlign = 'center';
    const axisY = H - 16;
    for (const t of L.ticks) {
      ctx.strokeStyle = COL.lineDim; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(t.x, 34); ctx.lineTo(t.x, axisY - 10); ctx.stroke();
      ctx.fillStyle = COL.faint; ctx.fillText(clock(t.t, windowMs <= 5 * 60_000), t.x, axisY);
    }
    if (!L.rows.length) {
      ctx.fillStyle = COL.dim; ctx.font = `14px ${SANS}`; ctx.textAlign = 'center';
      ctx.fillText(panMs > 0 ? 'Nothing was played in this stretch.' : 'The score is empty. Start an agent in any terminal and its notes appear here.', W / 2, H / 2);
      return;
    }
    // one line per agent, waiting bands, labels
    for (const r of L.rows) {
      const hot = hoverRow === r.id;
      if (hot) { ctx.fillStyle = '#ffffff08'; ctx.fillRect(0, r.y - L.rowH / 2, W, L.rowH); }
      ctx.strokeStyle = COL.lineDim; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(L.x0, r.y); ctx.lineTo(L.x1, r.y); ctx.stroke();
      if (r.alive) { ctx.strokeStyle = r.s.status === 'finished' ? COL.line : hColor(r.s.harness) + '88'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(r.xa, r.y); ctx.lineTo(r.xb, r.y); ctx.stroke(); }
    }
    for (const b of L.bands) {
      const bh = Math.min(16, L.rowH / 2 - 3);
      const pulse = still ? 0.1 : 0.06 + 0.07 * (0.5 + 0.5 * Math.sin(now / 520));
      ctx.globalAlpha = pulse; ctx.fillStyle = COL.warn; ctx.fillRect(b.x0, b.y - bh, Math.max(3, b.x1 - b.x0), bh * 2);
      ctx.globalAlpha = 0.55; ctx.strokeStyle = COL.warn; ctx.lineWidth = 1; ctx.strokeRect(b.x0 + 0.5, b.y - bh + 0.5, Math.max(3, b.x1 - b.x0) - 1, bh * 2 - 1);
      const txt = `${(!anon && attentionShort(b.s)) || 'Waiting on you'} · ${fmtDuration(Math.max(0, now - b.since))}`;
      ctx.font = `11px ${SANS}`; ctx.textAlign = 'right';
      ctx.globalAlpha = 1;
      if (b.x1 - b.x0 > ctx.measureText(txt).width + 14) { ctx.fillStyle = COL.warn; ctx.fillText(txt, b.x1 - 9, b.y - bh + 10); }
    }
    // hand-offs: a curve from the parent's line to the child's, dashed for the way back
    for (const a of L.arcs) {
      const bend = Math.min(26, Math.abs(a.y1 - a.y0) * 0.6) * (a.back ? 1 : -1);
      ctx.strokeStyle = a.back ? '#ffffff66' : '#ffffffaa'; ctx.lineWidth = 1.3;
      ctx.setLineDash(a.back ? [4, 3] : []);
      ctx.beginPath(); ctx.moveTo(a.x, a.y0); ctx.bezierCurveTo(a.x + bend, a.y0 + (a.y1 - a.y0) * 0.35, a.x + bend, a.y0 + (a.y1 - a.y0) * 0.65, a.x, a.y1); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(a.x, a.y1, 2.5, 0, Math.PI * 2); ctx.fill();
    }
    // notes
    for (const n of L.notes) {
      const c = n.cat === 'user' ? COL.user : (NOTE_CATS[n.cat]?.color ?? NOTE_CATS.other.color);
      const age = now - n.ev.ts;
      const pop = !still && age >= 0 && age < POP_MS ? 1 - age / POP_MS : 0;
      const r = (NOTE_R[n.cat] ?? 4) * (1 + pop * 0.9);
      const isHover = hover === n;
      if (pop > 0) { ctx.globalAlpha = pop * 0.5; ctx.strokeStyle = c; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(n.x, n.y, r + 5 + (1 - pop) * 8, 0, Math.PI * 2); ctx.stroke(); ctx.globalAlpha = 1; }
      if (n.cat === 'message') { ctx.strokeStyle = c; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.arc(n.x, n.y, r, 0, Math.PI * 2); ctx.stroke(); continue; }
      if (n.cat === 'user') { ctx.fillStyle = c; ctx.beginPath(); ctx.moveTo(n.x, n.y - r - 2); ctx.lineTo(n.x + r, n.y); ctx.lineTo(n.x, n.y + r + 2); ctx.lineTo(n.x - r, n.y); ctx.closePath(); ctx.fill(); continue; }
      ctx.fillStyle = c; ctx.beginPath(); ctx.arc(n.x, n.y, r, 0, Math.PI * 2); ctx.fill();
      if (isHover) { ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(n.x, n.y, r + 3, 0, Math.PI * 2); ctx.stroke(); }
    }
    // the playing head of every running agent
    for (const r of L.rows) {
      if (!r.head || L.nowX === null) continue;
      const beat = still ? 0.6 : 0.5 + 0.5 * Math.sin(now / 260);
      ctx.globalAlpha = 0.25 + beat * 0.3; ctx.fillStyle = hColor(r.s.harness); ctx.beginPath(); ctx.arc(L.nowX, r.y, 7 + beat * 3, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1; ctx.beginPath(); ctx.arc(L.nowX, r.y, 3.5, 0, Math.PI * 2); ctx.fill();
    }
    if (L.nowX !== null) {
      ctx.strokeStyle = COL.accent; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(L.nowX + 0.5, 30); ctx.lineTo(L.nowX + 0.5, axisY - 10); ctx.stroke();
      ctx.font = `11px ${MONO}`; ctx.textAlign = 'right'; ctx.fillStyle = COL.accent; ctx.fillText('now', L.nowX, 22);
    }
    // labels (drawn last, on a strip that hides notes scrolling under them)
    ctx.fillStyle = COL.bg; ctx.fillRect(0, 30, L.x0 - 10, H - 30 - 26);
    let rootNo = 0;
    for (const r of L.rows) {
      const lx = 16 + r.depth * 16, maxW = L.x0 - 22 - lx;
      const name = anon ? anonLabel(r.depth ? 0 : rootNo++, r.depth) : shortTitle(r.s.title, 48) || who(r.s);
      if (r.depth) { ctx.strokeStyle = COL.line; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(lx - 10, r.y - L.rowH / 2 + 2); ctx.lineTo(lx - 10, r.y - 6); ctx.lineTo(lx - 4, r.y - 6); ctx.stroke(); }
      ctx.fillStyle = hColor(r.s.harness); ctx.fillRect(lx, r.y - 11, 7, 7);
      ctx.textAlign = 'left';
      ctx.font = `600 13px ${SANS}`; ctx.fillStyle = r.s.status === 'finished' ? COL.dim : COL.text;
      ctx.fillText(fit(name, maxW - 12), lx + 12, r.y - 7);
      const sub = anon ? { text: needsUser(r.s) ? 'waiting' : r.s.status === 'finished' ? 'finished' : hLabelOf(r.s), color: COL.dim } : subline(r.s, now);
      ctx.font = `11px ${SANS}`; ctx.fillStyle = sub.color;
      ctx.fillText(fit(sub.text, maxW), lx, r.y + 9);
    }
    if (L.hidden > 0 || L.quiet > 0) {
      const bits = [];
      if (L.hidden > 0) bits.push(`${L.offset + 1}-${L.offset + L.rows.length} of ${L.total} · scroll`);
      if (L.quiet > 0) bits.push(`${L.quiet} quiet not shown`);
      ctx.font = `11px ${SANS}`; ctx.textAlign = 'left'; ctx.fillStyle = COL.faint; ctx.fillText(fit(bits.join(' · '), L.x0 - 24), 16, axisY);
    }
  }

  function showTip() {
    if (!tip) return;
    if (!hover || !mouse) { tip.hidden = true; return; }
    const ev = hover.ev;
    const what = ev.coarse ? `around then: ${NOTE_CATS[ev.cat]?.label ?? 'working'}` : ev.type === 'user' ? 'you wrote' : ev.type === 'message' ? 'wrote a message' : (pastTense(ev) || shortAction(ev));
    tip.textContent = `${clock(ev.ts, !ev.coarse)}  ${clip(what, 60)}`;
    tip.hidden = false;
    if (tip.style) { tip.style.left = `${Math.min(W - 240, Math.max(8, mouse[0] + 12))}px`; tip.style.top = `${Math.max(8, mouse[1] + (canvas.offsetTop || 0) - 34)}px`; }
  }

  // ---- loop
  function redraw() { if (running && (reduced() || !raf)) draw(); }
  function loop() {
    if (!running) return;
    draw(); backfill(); loadReplay();
    frameId = raf(loop);
  }
  function start() {
    if (running) return;
    running = true; paintBar();
    if (!reduced() && raf) frameId = raf(loop);
    else { draw(); backfill(); loadReplay(); timer = setInterval(() => { draw(); backfill(); loadReplay(); }, 1000); timer.unref?.(); }
  }
  function stop() {
    running = false;
    if (frameId) caf?.(frameId);
    frameId = 0;
    if (timer !== null) { clearInterval(timer); timer = null; }
    hover = null; hoverRow = null; drag = null; if (tip) tip.hidden = true;
  }

  // ---- input: hover a note, click a line to open the session, drag to look back
  const pos = (e) => { const r = canvas.getBoundingClientRect?.() ?? { left: 0, top: 0 }; return [(e.clientX ?? 0) - r.left, (e.clientY ?? 0) - r.top]; };
  const onDown = (e) => { const [x] = pos(e); drag = { x, pan: panMs }; moved = false; };
  const onMove = (e) => {
    const p = pos(e); mouse = p;
    if (drag && layout) {
      const dx = p[0] - drag.x;
      if (moved || Math.abs(dx) > 4) {
        moved = true;
        const msPerPx = windowMs / Math.max(1, layout.x1 - layout.x0);
        panMs = Math.min(MAX_PAN_MS, Math.max(0, drag.pan + dx * msPerPx));
        hover = null; paintBar(); showTip(); redraw();
      }
      return;
    }
    const n = anon ? null : hitNote(layout, p[0], p[1]);
    const row = hitRow(layout, p[1]);
    if (n !== hover || (row?.id ?? null) !== hoverRow) {
      hover = n; hoverRow = row?.id ?? null;
      if (canvas.style) canvas.style.cursor = row ? 'pointer' : 'grab';
      redraw();
    }
    showTip();
  };
  const onUp = (e) => {
    const was = drag; drag = null;
    if (!was || moved) return;
    const row = hitRow(layout, pos(e)[1]);
    if (row) onSelect(row.id);
  };
  const onLeave = () => { drag = null; mouse = null; if (hover || hoverRow) { hover = null; hoverRow = null; redraw(); } showTip(); };
  const onWheel = (e) => {
    if (!layout) return;
    const dx = Math.abs(e.deltaX ?? 0) > Math.abs(e.deltaY ?? 0) ? e.deltaX : 0;
    if (!dx) {
      // A vertical wheel walks through the rows that did not fit; with nothing hidden it keeps scrolling the page.
      const dy = e.deltaY ?? 0;
      if (!dy || layout.hidden <= 0) return;
      const max = layout.total - layout.rows.length;
      if ((dy < 0 && rowOffset <= 0) || (dy > 0 && rowOffset >= max)) { wheelAcc = 0; return; }
      if (wheelAcc && Math.sign(wheelAcc) !== Math.sign(dy)) wheelAcc = 0;
      e.preventDefault?.();
      wheelAcc += dy;
      const stepRows = Math.trunc(wheelAcc / 30);
      if (stepRows) { wheelAcc -= stepRows * 30; rowOffset = Math.min(max, Math.max(0, rowOffset + stepRows)); stick = rowOffset >= max; hover = null; redraw(); }
      return;
    }
    e.preventDefault?.();
    panMs = Math.min(MAX_PAN_MS, Math.max(0, panMs - dx * (windowMs / Math.max(1, layout.x1 - layout.x0))));
    paintBar(); redraw();
  };
  const listeners = [['mousedown', onDown], ['mousemove', onMove], ['mouseup', onUp], ['mouseleave', onLeave], ['wheel', onWheel]];
  for (const [t, f] of listeners) canvas.addEventListener?.(t, f, t === 'wheel' ? { passive: false } : undefined);
  paintBar();

  return {
    setSessions, noteChanged, start, stop, share,
    resize() { redraw(); },
    get running() { return running; },
    /** Test and debugging aid: the last computed layout. */
    get layout() { return layout; },
    destroy() { stop(); for (const [t, f] of listeners) canvas.removeEventListener?.(t, f); },
  };
}
