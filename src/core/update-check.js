/**
 * core/update-check.js - a passive "new version available" notice (no download, no auto-update).
 *
 * Maintainer notes:
 *  - The releases API URL is NOT hard-coded: tracked files must not contain the repository owner (repo-guard
 *    forbids the OS username). The URL comes from the KULIS_RELEASES_URL env var, e.g.
 *    https://api.github.com/repos/<owner>/Kulis/releases/latest . Unset -> the feature is off.
 *  - All I/O goes through the injected fetchJson (core/net.js: https + host allowlist, timeout, no redirects).
 *    Callers construct this only when network features are on (never in --demo / KULIS_NET=0).
 *  - Silent on every failure; a garbage payload is ignored and the previous value stays.
 *  - Only the tag (as a version string) and an https://github.com/ release page URL ever leave this module.
 */

const DAY_MS = 24 * 3600 * 1000;
const SEMVER = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]{1,40}))?(?:\+[0-9A-Za-z.-]{1,40})?$/;

/** Parse "v1.2.3[-pre]" -> {core:[1,2,3], pre} or null. */
export function parseSemver(s) {
  const m = typeof s === 'string' ? SEMVER.exec(s.trim()) : null;
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null } : null;
}

/** semver compare of two version strings; null when either is not valid semver. A prerelease sorts below its release. */
export function compareSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] < y.core[i] ? -1 : 1;
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** Only an https://github.com/ release page is ever offered as a link. */
function safeUrl(u) {
  try {
    const p = new URL(String(u));
    return p.protocol === 'https:' && p.hostname === 'github.com' && !p.username && !p.password ? p.href : null;
  } catch { return null; }
}

export function createUpdateCheck({ fetchJson, current, url, now = Date.now } = {}) {
  let value = null; // {latest, url}
  let lastTry = -Infinity;
  let inflight = null;

  async function doFetch() {
    try {
      const r = await fetchJson(url, {});
      const j = r && r.ok ? r.json : null;
      if (!j || typeof j !== 'object' || j.draft === true || j.prerelease === true) return;
      const tag = typeof j.tag_name === 'string' ? j.tag_name.trim().replace(/^v/i, '') : '';
      const link = safeUrl(j.html_url);
      if (!parseSemver(tag) || !link) return;
      value = { latest: tag, url: link };
    } catch { /* silent */ }
  }

  /** Fetch at most once per 24 h (a stepped-back clock retries). */
  async function maybeFetch() {
    if (typeof url !== 'string' || !url || typeof fetchJson !== 'function') return;
    if (inflight) return inflight;
    const t = now();
    if (lastTry <= t && t - lastTry < DAY_MS) return;
    lastTry = t;
    inflight = doFetch().finally(() => { inflight = null; });
    return inflight;
  }

  /** {current, latest, url, newer}; latest/url are null until a valid release was seen. */
  function get() {
    const cmp = value ? compareSemver(value.latest, current) : null;
    return { current: String(current ?? ''), latest: value?.latest ?? null, url: value?.url ?? null, newer: cmp === 1 };
  }

  return { maybeFetch, get };
}
