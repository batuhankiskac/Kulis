// views/activity-page.js - the Activity section: the hour-of-day heat map, and under it the records and the streak.
import { createHeatmapView } from './heatmap.js';
import { createRecordsView } from './records.js';
import { el } from '../lib/dom.js';

export function createActivityPage(root, { fetchJson }) {
  const part = (id) => { const d = el('div'); d.id = id; root.append(d); return d; };
  const heatmap = createHeatmapView(part('heatmap-part'), { fetchJson });
  const records = createRecordsView(part('records-part'));
  return {
    show() { heatmap.show(); },
    hide() { heatmap.hide(); },
    update(state) { records.update(state.stats); },
  };
}
