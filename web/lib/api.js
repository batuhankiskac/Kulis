// api.js - the one way server data enters the page: every GET and every SSE payload passes the Curtain tables below.
// Invariants (for the AI maintainer):
//  - Fail closed. Under Curtain a path or event kind that is not in the tables gives null, and so does a payload that is
//    not an object. A new endpoint is therefore invisible under Curtain until someone decides here what it may show.
//  - "nameFree" is a claim about the real payload (docs/PROTOCOL.md): it holds no project, session, file, branch or
//    note name and no text from a transcript, a config file or an error. Check it before adding a path.
//  - Same-origin GET only. No error text ever leaves this module: a failed request is a status and null.

const nameFree = (d) => d;
/** Not shown under Curtain at all: the request is not even sent. */
const HIDDEN = null;

/** The mask per endpoint path (without the query) and per SSE event type. */
export function maskTables(curtain) {
  return {
    paths: {
      '/api/activity': curtain.maskActivity,
      '/api/archive': curtain.maskArchive,
      '/api/budget': curtain.maskBudget,
      '/api/commits': curtain.maskCommits,
      '/api/health': curtain.maskHealth,
      '/api/hotspots': curtain.maskHotspots,
      '/api/limits': nameFree, // provider, plan and window labels, figures, fixed notes
      '/api/models': curtain.maskModels,
      '/api/pricing': curtain.maskPricing,
      '/api/projects': curtain.maskProjects,
      '/api/provider-status': nameFree, // the providers' public status pages
      '/api/replay': curtain.maskReplay,
      '/api/runs': curtain.maskRuns,
      '/api/search': HIDDEN,
      '/api/session': curtain.maskDetail,
      '/api/stats': curtain.maskStats,
      '/api/summary': curtain.maskSummary,
      '/api/tests': curtain.maskTests,
      '/api/today': curtain.maskToday,
      '/api/tools': curtain.maskTools,
      '/api/trends': nameFree, // days, figures and model names
      '/api/vault': HIDDEN,
      '/api/vault/file': HIDDEN,
      '/api/vault/index': HIDDEN,
      '/api/vault/note': HIDDEN,
      '/api/vault/search': HIDDEN,
      '/api/vault/sessions': HIDDEN,
      '/api/waiting': curtain.maskWaiting,
      '/api/waste': curtain.maskWaste,
    },
    events: {
      // Only what the page reads: the snapshot's own conflict list names files.
      hello: ({ apiVersion, snapshot }) => ({
        apiVersion,
        snapshot: snapshot && { demo: snapshot.demo, sessions: (snapshot.sessions ?? []).map(curtain.maskSession), health: curtain.maskHealth(snapshot.health) },
      }),
      patch: (d) => ({ sessions: (d.sessions ?? []).map(curtain.maskSession) }),
      stats: curtain.maskStats,
      health: curtain.maskHealth,
      limits: nameFree,
      notify: curtain.maskToast,
      vault: nameFree, // {rev}
    },
  };
}

/**
 * @param {object} o
 * @param {ReturnType<import('./curtain.js').createCurtain>} o.curtain
 */
export function createApi({ curtain }) {
  const { paths, events } = maskTables(curtain);
  const maskOf = (table, key) => (Object.hasOwn(table, key) ? table[key] : HIDDEN);
  const pathOf = (url) => String(url).split('?')[0];

  function shown(mask, data) {
    if (!curtain.active()) return data;
    if (!mask || !data || typeof data !== 'object' || Array.isArray(data)) return null;
    try { return mask(data) ?? null; } catch { return null; }
  }

  /** GET -> {status, data}: status 0 when there was no usable answer, data null on any failure. */
  async function request(url) {
    const mask = maskOf(paths, pathOf(url));
    if (!mask && curtain.active()) return { status: 0, data: null };
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!r.ok) return { status: r.status, data: null };
      const data = await r.json();
      return { status: r.status, data: shown(mask, data) }; // asked again here: Curtain may have come on meanwhile
    } catch { return { status: 0, data: null }; }
  }

  return {
    request,
    /** GET -> the payload, or null on any failure. */
    getJson: async (url) => (await request(url)).data,
    /** The payload of an SSE message as the page may show it, or null. */
    event: (type, data) => shown(maskOf(events, type), data),
  };
}
