// "New version available" notice: semver compare, no fetch in demo / KULIS_NET=0 / without KULIS_RELEASES_URL,
// garbage payloads ignored, and the top-bar link model hidden unless newer. Injected fetchImpl only; no real network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUpdateCheck, compareSemver, parseSemver } from '../src/core/update-check.js';
import { startApp } from '../src/app.js';
import { updateNotice } from '../web/lib/update.js';
import pkg from '../package.json' with { type: 'json' };

const URL_ = 'https://api.github.com/repos/example/Kulis/releases/latest';
const REL = (o = {}) => ({ tag_name: 'v9.9.9', html_url: 'https://github.com/example/Kulis/releases/tag/v9.9.9', ...o });
const okFetch = (payload, calls = []) => async (url, init) => { calls.push(String(url)); return new Response(JSON.stringify(payload), { status: 200 }); };
const wrap = (fetchImpl) => async (url, o = {}) => (await import('../src/core/net.js')).fetchJson(url, { ...o, fetchImpl });

test('semver: numeric compare, v prefix, prerelease below release, invalid -> null', () => {
  assert.equal(compareSemver('0.10.0', '0.9.0'), 1);
  assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('0.2.0', '0.4.0'), -1);
  assert.equal(compareSemver('1.0.0-rc.1', '1.0.0'), -1);
  assert.equal(compareSemver('1.0', '1.0.0'), null);
  assert.equal(compareSemver('latest', '1.0.0'), null);
  assert.equal(parseSemver(undefined), null);
});

test('newer release is exposed; same/older is not newer', async () => {
  const mk = (tag, current) => createUpdateCheck({ fetchJson: wrap(okFetch(REL({ tag_name: tag }))), current, url: URL_ });
  const a = mk('v0.4.0', '0.2.0'); await a.maybeFetch();
  assert.deepEqual(a.get(), { current: '0.2.0', latest: '0.4.0', url: 'https://github.com/example/Kulis/releases/tag/v9.9.9', newer: true });
  const b = mk('v0.2.0', '0.2.0'); await b.maybeFetch();
  assert.equal(b.get().newer, false);
  const c = mk('v0.1.0', '0.2.0'); await c.maybeFetch();
  assert.equal(c.get().newer, false);
});

test('garbage payloads, drafts, prereleases and foreign links are ignored', async () => {
  for (const payload of [null, [], 'x', {}, REL({ tag_name: 'banana' }), REL({ tag_name: 5 }), REL({ html_url: 'https://evil.example/x' }), REL({ html_url: 'javascript:alert(1)' }), REL({ draft: true }), REL({ prerelease: true })]) {
    const u = createUpdateCheck({ fetchJson: wrap(okFetch(payload)), current: '0.2.0', url: URL_ });
    await u.maybeFetch();
    assert.deepEqual(u.get(), { current: '0.2.0', latest: null, url: null, newer: false }, JSON.stringify(payload));
  }
  const bad = createUpdateCheck({ fetchJson: wrap(async () => { throw new Error('boom'); }), current: '0.2.0', url: URL_ });
  await bad.maybeFetch();
  assert.equal(bad.get().newer, false);
});

test('at most one fetch per 24 h; no url means no fetch; non-allowlisted host is blocked', async () => {
  let t = 1_000_000;
  const calls = [];
  const u = createUpdateCheck({ fetchJson: wrap(okFetch(REL(), calls)), current: '0.2.0', url: URL_, now: () => t });
  await u.maybeFetch(); await u.maybeFetch();
  t += 23 * 3600_000; await u.maybeFetch();
  assert.equal(calls.length, 1);
  t += 2 * 3600_000; await u.maybeFetch();
  assert.equal(calls.length, 2);
  const none = createUpdateCheck({ fetchJson: wrap(okFetch(REL(), calls)), current: '0.2.0', url: '' });
  await none.maybeFetch();
  assert.equal(calls.length, 2);
  const other = createUpdateCheck({ fetchJson: wrap(okFetch(REL(), calls)), current: '0.2.0', url: 'https://evil.example/r' });
  await other.maybeFetch();
  assert.equal(calls.length, 2);
  assert.equal(other.get().newer, false);
});

async function runApp(extra) {
  const home = mkdtempSync(join(tmpdir(), 'kulis-upd-'));
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('api.github.com')) return new Response(JSON.stringify(REL()), { status: 200 });
    return new Response(JSON.stringify({ status: { indicator: 'none', description: 'ok' }, incidents: [], data: [] }), { status: 200 });
  };
  const app = await startApp({ home, port: 0, notify: false, fetchImpl, ...extra });
  await new Promise((r) => setTimeout(r, 400));
  const res = await fetch(`http://127.0.0.1:${app.port}/api/health`);
  const health = await res.json();
  await app.close();
  rmSync(home, { recursive: true, force: true });
  return { calls: calls.filter((c) => c.includes('api.github.com')), health };
}

test('app: URL set -> one fetch and health.update.newer; KULIS_NET=0, demo and unset URL -> no fetch', async () => {
  const on = await runApp({ env: { KULIS_RELEASES_URL: URL_ } });
  assert.equal(on.calls.length, 1);
  assert.equal(on.health.update.newer, true);
  assert.equal(on.health.update.current, pkg.version);
  const off = await runApp({ env: { KULIS_RELEASES_URL: URL_, KULIS_NET: '0' } });
  assert.equal(off.calls.length, 0);
  assert.equal(off.health.update.newer, false);
  const demo = await runApp({ demo: true, env: { KULIS_RELEASES_URL: URL_ } });
  assert.equal(demo.calls.length, 0);
  const unset = await runApp({ env: {} });
  assert.equal(unset.calls.length, 0);
  assert.equal(unset.health.update.newer, false);
});

test('web: top-bar link model is hidden unless newer with a github.com release page', () => {
  const good = { update: { newer: true, latest: '0.4.0', url: 'https://github.com/example/Kulis/releases/tag/v0.4.0' } };
  assert.deepEqual(updateNotice(good), { show: true, text: 'Update v0.4.0', href: good.update.url });
  for (const h of [null, {}, { update: null }, { update: { ...good.update, newer: false } }, { update: { ...good.update, newer: 'true' } },
    { update: { ...good.update, url: 'https://evil.example/x' } }, { update: { ...good.update, url: 'javascript:alert(1)' } },
    { update: { ...good.update, latest: '<img>' } }, { update: { ...good.update, latest: 4 } }]) {
    assert.equal(updateNotice(h).show, false, JSON.stringify(h));
  }
});

test('web: index.html link is hidden by default, opens in a new tab with noopener; app.js uses textContent', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const tag = html.match(/<a[^>]*id="top-update"[^>]*>/)[0];
  assert.match(tag, /\bhidden\b/);
  assert.match(tag, /target="_blank"/);
  assert.match(tag, /rel="noopener/);
  const js = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(js, /a\.textContent = n\.text/);
});
