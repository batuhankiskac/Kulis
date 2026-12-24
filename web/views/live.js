// views/live.js - the Live section: the Score canvas with its toolbar and tooltip. It animates only while it is showing.
import { createScore } from './score.js';
import { el } from '../lib/dom.js';

export function createLiveView(root, { fetchJson, select }) {
  const wrap = el('div', 'score-wrap');
  wrap.id = 'score-wrap';
  const bar = el('div', 'score-bar');
  bar.id = 'score-bar';
  const canvas = el('canvas');
  canvas.id = 'score';
  canvas.setAttribute('aria-label', 'Score of the running agents: one line per agent, one note per tool call');
  const tip = el('div', 'tooltip');
  tip.id = 'score-tip';
  tip.hidden = true;
  wrap.append(bar, canvas, tip);
  root.append(wrap);

  const score = createScore({ canvas, tip, bar, fetchJson, onSelect: select });
  return {
    show() { score.resize(); score.start(); },
    hide() { score.stop(); },
    resync(state) { score.setSessions(state.sessions, { reset: true }); },
    onEvent(type, data, state) {
      if (type !== 'patch') return;
      score.setSessions(state.sessions);
      score.noteChanged((data.sessions ?? []).filter((s) => s && s.removed !== true));
    },
  };
}
