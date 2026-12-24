// AC17 unit tests for web/lib/format.js plus static structure checks of web/ (no outbound refs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { pageHtml } from './fixtures/page.js';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const { fmtUsd, fmtTokens, fmtDuration, fmtAgo } = await import('../web/lib/format.js');

test('AC17 fmtUsd formats money and never throws', () => {
  assert.equal(typeof fmtUsd(0), 'string');
  assert.match(fmtUsd(0), /\$\s?0/);
  assert.match(fmtUsd(1.5), /\$\s?1\.5/);
  assert.match(fmtUsd(1234.5), /\$\s?1[, ]?234/);
  assert.match(fmtUsd(0.0042), /\$\s?0\.00?4|<\s?\$?0\.01|0\.004/);
  for (const bad of [undefined, null, NaN, Infinity, 'x']) assert.equal(typeof fmtUsd(bad), 'string');
  assert.notEqual(fmtUsd(2), fmtUsd(3));
});

test('AC17 fmtTokens abbreviates by magnitude', () => {
  assert.equal(fmtTokens(0), '0');
  assert.equal(fmtTokens(999), '999');
  assert.match(fmtTokens(1500), /1\.5\s?k/i);
  assert.match(fmtTokens(2_000_000), /^2(\.0)?\s?m$/i);
  assert.match(fmtTokens(3_200_000_000), /3\.2\s?(b|g)/i);
  for (const bad of [undefined, null, NaN]) assert.equal(typeof fmtTokens(bad), 'string');
  assert.ok(fmtTokens(1_000_000).length <= fmtTokens(1_000_000_000_000).length + 4);
});

test('AC17 fmtDuration formats ms into units', () => {
  assert.match(fmtDuration(0), /0\s?s/);
  assert.match(fmtDuration(5_000), /5\s?s/);
  assert.match(fmtDuration(65_000), /1\s?m.*5\s?s|1:05/);
  assert.match(fmtDuration(3_600_000), /1\s?h/);
  assert.match(fmtDuration(2 * 3_600_000 + 30 * 60_000), /2\s?h.*30\s?m|2:30/);
  for (const bad of [undefined, null, NaN, -5]) assert.equal(typeof fmtDuration(bad), 'string');
});

test('AC17 fmtAgo is relative and tolerates a fixed clock', () => {
  const now = 1_700_000_000_000;
  assert.match(fmtAgo(now - 3_000, now), /now|just|3\s?s/i);
  assert.match(fmtAgo(now - 120_000, now), /2\s?m/);
  assert.match(fmtAgo(now - 3 * 3_600_000, now), /3\s?h/);
  assert.match(fmtAgo(now - 2 * 86_400_000, now), /2\s?d/);
  for (const bad of [undefined, null, NaN]) assert.equal(typeof fmtAgo(bad, now), 'string');
});

const webFiles = ['index.html', 'styles.css', 'app.js', 'views/score.js', 'views/sessions.js', 'views/stats.js', 'views/records.js', 'views/health.js', 'lib/charts.js', 'lib/format.js', 'lib/toast.js', 'lib/sound.js', 'lib/attention.js', 'lib/limits.js', 'lib/timeline.js', 'views/limits.js', 'views/timeline.js', 'views/weekly.js'];

test('AC17 all web files exist', () => {
  for (const f of webFiles) assert.ok(existsSync(join(repo, 'web', f)), `web/${f}`);
});

test('AC17 web assets reference no remote origins (no-network guarantee)', () => {
  for (const f of webFiles) {
    const src = readFileSync(join(repo, 'web', f), 'utf8');
    const urls = [...src.matchAll(/https?:\/\/[^\s'")>]+/g)].map((m) => m[0]).filter((u) => !/^https?:\/\/(www\.w3\.org|127\.0\.0\.1|localhost)/.test(u));
    assert.deepEqual(urls, [], `web/${f} has remote URLs`);
    assert.doesNotMatch(src, /\bfetch\(\s*['"`]https?:/);
  }
});

test('AC17 sound is off by default and persisted', async () => {
  const { createSound } = await import('../web/lib/sound.js');
  const m = new Map();
  const storage = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
  assert.equal(createSound(storage).enabled(), false);
  createSound(storage).set(true);
  assert.equal(createSound(storage).enabled(), true, 'the choice outlives the page');
  createSound(storage).set(false);
  assert.equal(createSound(storage).enabled(), false);
  assert.equal(createSound({ getItem() { throw new Error('blocked'); } }).enabled(), false);
});

test('AC17 index.html hosts the score canvas and loads app module', () => {
  const html = pageHtml();
  assert.match(html, /<canvas/i);
  assert.match(html, /app\.js/);
  assert.match(html, /styles\.css/);
});

test('learnHarnesses: what the server sends wins; missing or bad values keep what is known', async () => {
  const { learnHarnesses, hLabel, hColor, HARNESS } = await import('../web/lib/format.js');
  const before = { ...HARNESS.vibe };
  try {
    learnHarnesses([{ id: 'vibe', label: 'Server name', color: '#123456' }]);
    assert.deepEqual([hLabel('vibe'), hColor('vibe')], ['Server name', '#123456']);
    learnHarnesses([{ id: 'vibe', color: 'red' }]);
    assert.deepEqual([hLabel('vibe'), hColor('vibe')], ['Server name', '#123456']);
  } finally { HARNESS.vibe = before; }
});
