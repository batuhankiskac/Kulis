// Lane L2 acceptance tests (A11): history.json keeps v:1 and gains the optional keys net and alerts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHistory } from '../src/core/history.js';
import { kulisStateDir } from '../src/adapters/safe.js';

const NOW = Date.UTC(2026, 0, 20, 12, 0, 0);
const withHome = (fn) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-histext-'));
  try { return fn(home); } finally { fs.rmSync(home, { recursive: true, force: true }); }
};

test('A11 load on a fresh home returns all four keys as null plus savedAt', () => withHome((home) => {
  assert.deepEqual(createHistory({ home, now: () => NOW }).load(), { stats: null, limits: null, net: null, alerts: null, budget: null, prices: null, limitSamples: null, sessions: null, savedAt: null });
}));

test('A11 save writes v:1 with net and alerts; load returns them', { skip: process.platform === 'win32' && 'POSIX modes' }, () => withHome((home) => {
  const h = createHistory({ home, now: () => NOW });
  const net = { openrouter: { fetchedAt: 1, entries: { 'a/b': { in: 1, out: 2 } } } };
  const alerts = { instances: { 'claude:five_hour:1': 85 } };
  assert.equal(h.save({ stats: { days: {} }, limits: { claude: {} }, net, alerts }), true);
  const raw = JSON.parse(fs.readFileSync(h.path, 'utf8'));
  assert.equal(raw.v, 1);
  assert.deepEqual(raw.net, net);
  assert.deepEqual(raw.alerts, alerts);
  assert.equal(fs.statSync(h.path).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(kulisStateDir(home)), ['history.json'], 'atomic: no temp file left');
  assert.deepEqual(createHistory({ home }).load(), { stats: { days: {} }, limits: { claude: {} }, net, alerts, budget: null, prices: null, limitSamples: null, sessions: null, savedAt: NOW });
  // unchanged content is skipped; a change to only net or only alerts is written
  assert.equal(h.save({ stats: { days: {} }, limits: { claude: {} }, net, alerts }), false);
  assert.equal(h.save({ stats: { days: {} }, limits: { claude: {} }, net: { x: 1 }, alerts }), true);
  assert.equal(h.save({ stats: { days: {} }, limits: { claude: {} }, net: { x: 1 }, alerts: { y: 2 } }), true);
  const back = createHistory({ home }).load();
  assert.deepEqual(back.net, { x: 1 });
  assert.deepEqual(back.alerts, { y: 2 });
}));

test('A11 an old v:1 file without the new keys loads with net:null and alerts:null and is not moved aside', () => withHome((home) => {
  const h = createHistory({ home, now: () => NOW });
  assert.equal(h.save({ stats: { days: { d: 1 } }, limits: { claude: { z: 1 } } }), true);
  // strip any new keys so the file looks exactly like one written before they existed
  const raw = JSON.parse(fs.readFileSync(h.path, 'utf8'));
  delete raw.net;
  delete raw.alerts;
  fs.writeFileSync(h.path, JSON.stringify(raw), { mode: 0o600 });
  const before = fs.readFileSync(h.path, 'utf8');
  const back = createHistory({ home }).load();
  assert.deepEqual(back.stats, { days: { d: 1 } });
  assert.deepEqual(back.limits, { claude: { z: 1 } });
  assert.equal(back.net, null);
  assert.equal(back.alerts, null);
  assert.equal(raw.v, 1);
  assert.deepEqual(fs.readdirSync(kulisStateDir(home)), ['history.json'], 'not renamed or backed up');
  assert.equal(fs.readFileSync(h.path, 'utf8'), before, 'not rewritten by load');
}));

test('A11 save without the optional keys still works and keeps v:1', () => withHome((home) => {
  const h = createHistory({ home, now: () => NOW });
  assert.equal(h.save({ stats: {}, limits: {} }), true);
  const raw = JSON.parse(fs.readFileSync(h.path, 'utf8'));
  assert.equal(raw.v, 1);
  const back = createHistory({ home }).load();
  assert.equal(back.net, null);
  assert.equal(back.alerts, null);
}));

test('A11 history.js stays the only writer: only history.json exists under ~/.config/kulis', () => withHome((home) => {
  const h = createHistory({ home, now: () => NOW });
  h.save({ stats: {}, limits: {}, net: { a: 1 }, alerts: { b: 1 } });
  assert.deepEqual(fs.readdirSync(path.join(home, '.config')), ['kulis']);
  assert.deepEqual(fs.readdirSync(kulisStateDir(home)), ['history.json']);
}));

test('A11 garbage or unknown-version files load as empty, including the new keys', () => withHome((home) => {
  const h = createHistory({ home, now: () => NOW });
  h.save({ stats: {}, limits: {}, net: { a: 1 }, alerts: { b: 1 } });
  fs.writeFileSync(h.path, '{"v":2,"net":{"a":1}}');
  const back = createHistory({ home }).load();
  assert.equal(back.stats, null);
  assert.equal(back.net, null);
  assert.equal(back.alerts, null);
  fs.writeFileSync(h.path, 'garbage');
  assert.equal(createHistory({ home }).load().net, null);
}));
