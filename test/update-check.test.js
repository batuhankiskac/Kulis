// "New version available" notice: semver compare, no fetch in demo / KULIS_NET=0 / without KULIS_RELEASES_URL,
// garbage payloads ignored, and the top-bar link model hidden unless newer. Injected fetchImpl only; no real network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { updateNotice } from '../web/lib/update.js';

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
