// update.js - pure model for the top-bar "Update vX.Y.Z" link (no DOM, tested from Node).
// Invariant: any input may be missing or malformed; the link is shown only when the server says newer === true AND
// the release URL is a plain https page on github.com. Text is returned as plain data for textContent.
export function updateNotice(health) {
  const u = health && typeof health === 'object' ? health.update : null;
  if (!u || typeof u !== 'object' || u.newer !== true) return { show: false, text: '', href: '' };
  const latest = typeof u.latest === 'string' ? u.latest.replace(/^v/i, '') : '';
  if (!/^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,40})?$/.test(latest)) return { show: false, text: '', href: '' };
  let href = '';
  try {
    const p = new URL(String(u.url));
    if (p.protocol === 'https:' && p.hostname === 'github.com' && !p.username && !p.password) href = p.href;
  } catch { /* no link */ }
  if (!href) return { show: false, text: '', href: '' };
  return { show: true, text: `Update v${latest}`, href };
}
