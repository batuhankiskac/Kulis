// views/health.js - adapter health, indexing progress, 'Needs pricing' panel.
// Invariant: shows adapter state only (never file paths); text via textContent; read-only.
import { el } from '../lib/charts.js';
import { providerTable } from './models.js';
import { fmtAgo, fmtTokens, fmtDuration, hColor } from '../lib/format.js';

const STATE_HELP = {
  ok: 'Reading normally.',
  absent: 'Agent directory not found on this machine. Nothing to read.',
  'unknown-format': 'Files found, but the format is not understood. Falling back to file activity only.',
  degraded: 'The adapter failed and is backing off. Other adapters are unaffected.',
};

export function createHealthView(root) {
  const body = el('div');
  root.append(body);
  return {
    update({ health, pricing, providers }) {
      body.replaceChildren();
      if (!health) return;
      const top = el('div', 'card');
      top.append(el('h3', '', `Kulis ${health.version ?? ''}${health.demo ? ' · demo mode' : ''}`));
      const pr = Math.max(0, Math.min(1, health.progress ?? 1));
      if (pr < 1) { top.append(el('div', '', `Indexing history… ${Math.round(pr * 100)}%`)); const p = el('div', 'progress'); const i = el('i'); i.style.width = pr * 100 + '%'; p.append(i); top.append(p); }
      else top.append(el('div', 'sub', `Index ready · up for ${fmtDuration(health.uptimeMs)} · ${health.showPaths ? 'showing full paths' : 'paths hidden (project names only)'}`));
      body.append(top);
      if (health.history?.state === 'unusable') {
        const hc = el('div', 'card');
        hc.append(el('h3', '', 'History file could not be read'));
        const h = health.history;
        hc.append(el('div', 'note', `Reason: ${h.reason ?? 'unknown'}. ${h.savingDisabled ? 'Saving history is disabled for this run.' : h.movedTo ? `The old file was kept as ${h.movedTo} next to the new one.` : 'The old file is kept aside before the first save, never overwritten.'}`));
        body.append(hc);
      }

      body.append(el('div', 'section-title', 'Adapters'));
      const g = el('div', 'grid g3');
      // Harnesses that are not installed here would bury the ones that are: list them in one line below the grid.
      const absent = (health.adapters ?? []).filter((a) => a.state === 'absent');
      for (const a of (health.adapters ?? []).filter((x) => x.state !== 'absent')) {
        const c = el('div', 'card hcard');
        c.style.setProperty('--hc', hColor(a.id));
        const h = el('h3', '', a.label ?? a.id); h.append(el('span', `state ${a.state}`, a.state));
        c.append(h);
        c.append(el('div', 'big', String(a.sessions ?? 0)), el('div', 'sub', 'sessions seen'));
        c.append(el('div', 'note', a.reason || STATE_HELP[a.state] || ''));
        const meta = [];
        if (a.confidence) meta.push(`parser: ${a.confidence}`);
        if (a.badLines) meta.push(`${a.badLines} unrecognised lines skipped`);
        if (a.lastScanAt) meta.push(`scanned ${fmtAgo(a.lastScanAt)}`);
        if (a.since) meta.push(`degraded since ${fmtAgo(a.since)}`);
        if (meta.length) c.append(el('div', 'sub', meta.join(' · ')));
        g.append(c);
      }
      body.append(g);
      if (absent.length) body.append(el('div', 'note', `Also supported, not found on this machine: ${absent.map((a) => a.label ?? a.id).join(', ')}.`));

      body.append(el('div', 'section-title', 'Provider errors (last 7 days)'));
      const pe = el('div', 'card');
      pe.append(providerTable(providers ?? health.providerHealth));
      pe.append(el('div', 'note', 'Failed calls per provider. Error text is shortened and redacted; raw response bodies are never shown.'));
      body.append(pe);

      body.append(el('div', 'section-title', 'Needs pricing'));
      const np = el('div', 'card');
      const un = pricing?.unpriced ?? [];
      if (!un.length) np.append(el('div', 'empty', 'Every model seen so far has a price. Nothing to do.'));
      else {
        np.append(el('div', 'note', 'These models are not in pricing.json, so their cost shows as "unpriced" (never as $0). Add them to ~/.config/kulis/pricing.json.'));
        const t = el('table', 'tbl');
        const hr = el('tr'); for (const x of ['Model', 'Provider', 'Tokens']) hr.append(el('th', '', x));
        t.append(el('thead')); t.firstChild.append(hr);
        const tb = el('tbody');
        for (const u of un) { const tr = el('tr'); tr.append(el('td', 'mono', u.model ?? '?'), el('td', '', u.provider ?? '?'), el('td', 'num', typeof u.tokens === 'object' ? fmtTokens((u.tokens.in ?? 0) + (u.tokens.out ?? 0) + (u.tokens.cacheRead ?? 0) + (u.tokens.cacheWrite ?? 0)) : fmtTokens(u.tokens))); tb.append(tr); }
        t.append(tb); np.append(t);
      }
      body.append(np);
      if (pricing) {
        const pc = el('div', 'card'); pc.style.marginTop = '14px';
        pc.append(el('h3', '', 'Pricing table'));
        pc.append(el('div', 'sub', `${(pricing.models ?? []).length} model rules · bundled table updated ${pricing.updated ?? 'unknown'}. Prices are list prices and may be stale: check them before relying on totals.`));
        for (const w of pricing.warnings ?? []) pc.append(el('div', 'note', `Warning: ${w}`));
        body.append(pc);
      }
    },
  };
}
