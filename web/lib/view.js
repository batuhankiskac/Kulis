// view.js - the life cycle of a view that polls one endpoint while it is shown.
// Invariants (for the AI maintainer):
//  - Polls with a setTimeout chain only while visible; hide() clears the timer and bumps a generation counter, so an
//    answer still in flight is dropped. An answer overtaken by a newer request is dropped too.
//  - A missing or rejected payload keeps the previous data; with no data the view says so, it never throws.
import { el, emptyCard } from './dom.js';

const plainObject = (d) => (d && typeof d === 'object' && !Array.isArray(d) ? d : null);

/**
 * @param {HTMLElement} root
 * @param {object} o
 * @param {(payload:any)=>any} [o.accept] the data to keep from a payload, or a falsy value to reject it
 * @param {(body:HTMLElement, data:any)=>void} o.render draws accepted data into the (emptied) body
 * @param {(data:any)=>void} [o.onDraw] runs before every draw, with data or null (toolbar state)
 * @param {string} [o.emptyText] shown before the first request has started
 * @returns {{show:Function, hide:Function, update:Function, redraw:Function, data:any, head:HTMLElement, sub:HTMLElement}}
 */
export function pollView(root, {
  path, ms, fetchJson, accept = plainObject, render, onDraw, title, sub, errorText, emptyText = '',
  headClass = 'toolbar', subClass = 'sub', bodyClass, cardClass = 'card',
}) {
  let data = null, visible = false, loading = false, failed = false, gen = 0, timer = 0;

  const head = el('div', headClass);
  const subEl = el('span', subClass, sub);
  head.append(el('h2', 'view-title', title), subEl);
  const body = el('div', bodyClass);
  root.append(head, body);

  function schedule() {
    clearTimeout(timer); timer = 0;
    if (!visible) return;
    timer = setTimeout(() => { timer = 0; refetch(); }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  async function refetch() {
    if (!visible) return;
    const my = ++gen;
    let d = null;
    try { d = await fetchJson(path); } catch { d = null; }
    if (my !== gen || !visible) return;
    const next = accept(d);
    if (next) { data = next; failed = false; }
    else if (!data) failed = true;
    loading = false;
    draw();
    schedule();
  }

  function draw() {
    onDraw?.(data);
    body.replaceChildren();
    if (!data) {
      body.append(emptyCard(failed ? errorText : loading ? 'Loading…' : emptyText, cardClass));
      return;
    }
    render(body, data);
  }

  return {
    show() {
      visible = true;
      root.hidden = false;
      if (!data) { loading = true; failed = false; }
      draw();
      refetch();
    },
    hide() {
      visible = false;
      root.hidden = true;
      gen++;
      clearTimeout(timer); timer = 0;
    },
    update() { /* polled while visible; no extra refetch needed */ },
    redraw: draw,
    get data() { return data; },
    head,
    sub: subEl,
  };
}
