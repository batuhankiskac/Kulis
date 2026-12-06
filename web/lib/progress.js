// lib/progress.js - pipeline progress strip (session row, drawer, Stage tooltip).
// Invariants: built from DOM nodes only (createElement/textContent, no HTML strings); every value shown is COUNTED
// (steps done / total, subagents finished / running) - there is no percentage text anywhere; returns null when the
// session has nothing counted, so callers simply skip it. Read-only, no timers, no network.

/** Above this many steps the square segments become one continuous bar. */
export const SEG_MAX = 24;
const finiteInt = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** True when the progress object has anything to draw. */
export function hasProgress(p) {
  if (!p || typeof p !== 'object') return false;
  const sub = p.subagents || {};
  return (finiteInt(p.total) && p.total > 0 && finiteInt(p.done)) || !!p.current || (finiteInt(sub.running) && sub.running > 0) || (finiteInt(sub.finished) && sub.finished > 0);
}

/** Text of the subagent counter, e.g. 'sub 3 done / 2 running'; '' when none were counted. */
export function subLabel(p) {
  const sub = (p && p.subagents) || {};
  const f = finiteInt(sub.finished) ? sub.finished : 0;
  const r = finiteInt(sub.running) ? sub.running : 0;
  return f + r > 0 ? `sub ${f} done / ${r} running` : '';
}

const STATUS_MARK = { completed: '[x]', in_progress: '[>]', pending: '[ ]' };

/**
 * @param {{done:number|null,total:number|null,current:string|null,source:string,subagents?:{running:number,finished:number},steps?:{text:string,status:string}[]}|null|undefined} progress
 * @param {Document} [doc]
 * @param {{compact?:boolean}} [opts] compact: bar + counts + current step on one line; otherwise the drawer form with the task list
 * @returns {HTMLElement|null}
 */
export function renderProgress(progress, doc = document, { compact = false } = {}) {
  if (!hasProgress(progress)) return null;
  const mk = (tag, cls, text) => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  };
  const root = mk('div', `pg pg-${progress.source === 'workflow' ? 'workflow' : progress.source === 'tasks' ? 'tasks' : 'agents'}${compact ? ' pg-compact' : ''}`);
  const counted = finiteInt(progress.total) && progress.total > 0 && finiteInt(progress.done);
  if (counted) {
    const total = progress.total;
    const done = Math.min(progress.done, total);
    const bar = mk('span', total > SEG_MAX ? 'pg-bar pg-cont' : 'pg-bar pg-squares');
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', `${done} of ${total} ${progress.source === 'workflow' ? 'phases' : 'steps'} done`);
    if (total > SEG_MAX) {
      const fill = mk('i', 'pg-fill');
      fill.style.width = `${(done / total) * 100}%`;
      bar.appendChild(fill);
    } else {
      for (let i = 0; i < total; i++) bar.appendChild(mk('i', i < done ? 'pg-seg on' : 'pg-seg'));
    }
    root.appendChild(bar);
    root.appendChild(mk('span', 'pg-n num', `${done}/${total}`));
  }
  if (progress.current) {
    const cur = mk('span', 'pg-cur', progress.current);
    cur.setAttribute('title', `${progress.source === 'workflow' ? 'Workflow phase' : 'Current step'}: ${progress.current}`);
    root.appendChild(cur);
  }
  const sub = subLabel(progress);
  if (sub) root.appendChild(mk('span', 'pg-sub num', sub));
  if (!compact && Array.isArray(progress.steps) && progress.steps.length) {
    const ul = mk('ul', 'pg-steps');
    for (const st of progress.steps.slice(0, 50)) {
      const li = mk('li', `pg-step pg-${st && st.status === 'completed' ? 'done' : st && st.status === 'in_progress' ? 'now' : 'todo'}`);
      li.appendChild(mk('span', 'pg-mark num', STATUS_MARK[st && st.status] || STATUS_MARK.pending));
      li.appendChild(mk('span', 'pg-text', String((st && st.text) || '')));
      ul.appendChild(li);
    }
    root.appendChild(ul);
  }
  return root;
}
