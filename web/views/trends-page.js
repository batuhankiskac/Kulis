// views/trends-page.js - the Trends section: the trend charts, and under them the usage totals and the session archive.
import { createTrendsView } from './trends.js';
import { createStatsView } from './stats.js';
import { el } from '../lib/dom.js';

export function createTrendsPage(root, { fetchJson, invalidate }) {
  const part = (id) => { const d = el('div'); d.id = id; root.append(d); return d; };
  const trends = createTrendsView(part('trends-part'), { fetchJson });
  const stats = createStatsView(part('stats-part'), { fetchJson });

  // One-shot (page entry / SSE connect), never on a timer: feeds the cache-savings line of the totals.
  let models30 = null;
  async function refreshModels30() { const m = await fetchJson('/api/models?window=30d'); if (m) { models30 = m; invalidate(); } }

  return {
    show() { refreshModels30(); trends.show(); stats.show(); },
    hide() { trends.hide(); stats.hide(); },
    update(state) { stats.update(state.stats, models30); },
    resync() { refreshModels30(); },
  };
}
