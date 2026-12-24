// views/health.js - adapter health, indexing progress, 'Needs pricing' panel.
// Invariant: shows adapter state only (never file paths); text via textContent; read-only.
import { providerTable, incidentList } from './models.js';
import { fmtAgo, fmtTokens, fmtDuration, hColor } from '../lib/format.js';
import { claudeAuthText } from '../lib/limits.js';
import { el, table } from '../lib/dom.js';

const STATE_HELP = {
  ok: 'Reading normally.',
  absent: 'Agent directory not found on this machine. Nothing to read.',
  'unknown-format': 'Files found, but the format is not understood. Falling back to file activity only.',
  degraded: 'The adapter failed and is backing off. Other adapters are unaffected.',
};

const LIVE_STATE = {
  ok: 'reading live', off: 'off', idle: 'waiting for the first poll', 'no-credentials': 'no usable login (cached/estimated numbers are used)', backoff: 'backing off after an error',
};

/** Live-limit poller status per provider ({state,lastOkAt,failures,kind?}); never contains credentials. Null when the server sends none. */
function liveCard(live) {
  if (!live || typeof live !== 'object') return null;
  const c = el('div', 'card');
  for (const id of Object.keys(live)) {
    const x = live[id] ?? {};
    const r = el('div', 'row');
    const bits = [LIVE_STATE[x.state] ?? String(x.state ?? 'unknown')];
    if (Number.isFinite(x.lastOkAt)) bits.push(`last ok ${fmtAgo(x.lastOkAt)}`);
    if (x.failures > 0) bits.push(`${x.failures} failure${x.failures === 1 ? '' : 's'}${x.kind ? ` (${x.kind})` : ''}`);
    r.append(el('b', '', id), el('span', `sub live-${x.state ?? 'unknown'}`, ` ${bits.join(' · ')}`));
    c.append(r);
  }
  return c.childElementCount ? c : null;
}

const SETUP_STATE = { ok: 'ok', missing: 'missing', 'optional-missing': 'optional-missing' };

/** Setup rows ({id,label,state,detail,hint}) from health.setup; plain DOM, a lamp class per state. Null when there are none. */
function setupCard(setup) {
  const rows = Array.isArray(setup?.rows) ? setup.rows : [];
  if (!rows.length) return null;
  const c = el('div', 'card setup-card');
  for (const r of rows) {
    const st = SETUP_STATE[r?.state] ? r.state : 'missing';
    const line = el('div', `row setup-row setup-${SETUP_STATE[st]}`);
    line.append(el('i', `lamp lamp-${SETUP_STATE[st]}`), el('b', '', String(r?.label ?? r?.id ?? '')), el('span', 'sub', ` ${String(r?.detail ?? '')}`));
    if (st !== 'ok' && r?.hint) line.append(el('div', 'note', String(r.hint)));
    c.append(line);
  }
  c.append(el('div', 'note', 'Read from files only: Kulis never runs the setup scripts or the helper tools.'));
  return c;
}

export function createHealthView(root) {
  const body = el('div');
  root.append(body);
  return {
    update({ health, pricing, providers, status }) {
      body.replaceChildren();
      if (!health) return;
      const top = el('div', 'card');
      top.append(el('h3', '', `Kulis ${health.version ?? ''}${health.demo ? ' · demo mode' : ''}`));
      const pr = Math.max(0, Math.min(1, health.progress ?? 1));
      if (pr < 1) { top.append(el('div', '', `Indexing history… ${Math.min(99, Math.floor(pr * 100))}%`)); const p = el('div', 'progress'); const i = el('i'); i.style.width = pr * 100 + '%'; p.append(i); top.append(p); }
      // uptimeMs is as of the last health frame (only re-sent on a change): advance it by the time since then.
      else top.append(el('div', 'sub', `Index ready · up for ${fmtDuration(health.uptimeMs + (Number.isFinite(health.receivedAt) ? Math.max(0, Date.now() - health.receivedAt) : 0))} · ${health.showPaths ? 'showing full paths' : 'paths hidden (project names only)'}`));
      body.append(top);
      if (health.history?.state === 'unusable') {
        const hc = el('div', 'card');
        hc.append(el('h3', '', health.history.savingFailed ? 'History file could not be saved' : 'History file could not be read'));
        const h = health.history;
        hc.append(el('div', 'note', `Reason: ${h.reason ?? 'unknown'}. ${h.savingFailed ? 'Days older than the rescan window are not being kept; check the state folder is writable and has space.' : h.savingDisabled ? 'Saving history is disabled for this run.' : h.movedTo ? `The old file was kept as ${h.movedTo} next to the new one.` : 'The old file is kept aside before the first save, never overwritten.'}`));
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

      const setup = setupCard(health.setup);
      if (setup) { body.append(el('div', 'section-title', 'Setup')); body.append(setup); }

      const live = liveCard(health.live);
      if (live) {
        body.append(el('div', 'section-title', 'Live limit readings'));
        // Claude login note (renewed / could not be saved / expired); health.claudeAuth never carries a token.
        const auth = claudeAuthText(health.claudeAuth);
        if (auth) live.append(el('div', `note${health.claudeAuth?.warning ? ' warn' : ''}`, auth));
        body.append(live);
      }

      body.append(el('div', 'section-title', 'Provider errors (last 7 days)'));
      const pe = el('div', 'card');
      pe.append(providerTable(providers ?? health.providerHealth, Date.now(), status));
      const inc = incidentList(status); if (inc) pe.append(inc);
      if (health.network) pe.append(el('div', 'sub', `Network: live limits ${health.network.live ? 'on' : 'off'} · price auto-fill ${health.network.prices ? 'on' : 'off'} · status pages ${health.network.status ? 'on' : 'off'}. Status pages are only asked during an error spike.`));
      pe.append(el('div', 'note', 'Failed calls per provider. Error text is shortened and redacted; raw response bodies are never shown.'));
      body.append(pe);

      body.append(el('div', 'section-title', 'Needs pricing'));
      const np = el('div', 'card');
      const un = pricing?.unpriced ?? [];
      if (!un.length) np.append(el('div', 'empty', 'Every model seen so far has a price. Nothing to do.'));
      else {
        np.append(el('div', 'note', 'These models are not in pricing.json, so their cost shows as "unpriced" (never as $0). Add them to ~/.config/kulis/pricing.json.'));
        const trs = un.map((u) => { const tr = el('tr'); tr.append(el('td', 'mono', u.model ?? '?'), el('td', '', u.provider ?? '?'), el('td', 'num', typeof u.tokens === 'object' ? fmtTokens((u.tokens.in ?? 0) + (u.tokens.out ?? 0) + (u.tokens.cacheRead ?? 0) + (u.tokens.cacheWrite ?? 0)) : fmtTokens(u.tokens))); return tr; });
        np.append(table('tbl', ['Model', 'Provider', 'Tokens'], trs));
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

const PRICING_MS = 15000;

/** The Health section: the view above plus the data only it shows. Pricing polls while it is showing; the rest is fetched on entry and on health events. */
export function createHealthPage(root, { fetchJson, invalidate }) {
  const view = createHealthView(root);
  let pricing = null, providers = null, status = null, visible = false, timer = null;
  async function refreshPricing() { const p = await fetchJson('/api/pricing'); if (p) { pricing = p; invalidate(); } }
  async function refreshProviders() {
    const h = await fetchJson('/api/health'); if (h && Array.isArray(h.providerHealth)) { providers = h.providerHealth; invalidate(); }
    const st = await fetchJson('/api/provider-status'); if (st && typeof st === 'object') { status = st; invalidate(); } // best-effort: absent on older servers
  }
  return {
    show() {
      visible = true;
      timer ??= setInterval(() => { if (!document.hidden) refreshPricing(); }, PRICING_MS);
      refreshProviders();
    },
    hide() { visible = false; clearInterval(timer); timer = null; },
    update(state) { view.update({ health: state.health, pricing, providers, status }); },
    resync() { refreshPricing(); },
    onEvent(type) { if (type === 'health' && visible) { refreshPricing(); refreshProviders(); } },
  };
}
