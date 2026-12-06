// A24 demo coverage of the new features. Spec-only: createDemo's added interface plus black-box checks of a demo app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createDemo, DEMO_LIVE_CAP } from '../src/demo.js';
import { createInsights } from '../src/core/insights.js';
import { startApp } from '../src/app.js';

const NOW = Date.UTC(2026, 0, 10, 12, 0, 0);
const mk = (o = {}) => createDemo({ seed: 42, now: () => NOW, emit: () => {}, ...o });
const get = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    let b = '';
    res.on('data', (d) => (b += d));
    res.on('end', () => resolve({ status: res.statusCode, body: b }));
  }).on('error', reject);
});
const json = async (port, p) => JSON.parse((await get(port, p)).body);

test('A24 limits(at) has live, cached and estimated windows with source, ageMs and planning', () => {
  const d = mk();
  const lim = d.limits(NOW);
  const text = JSON.stringify(lim);
  const wins = [];
  const walk = (v) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { if ('source' in v && 'usedPct' in v) wins.push(v); Object.values(v).forEach(walk); } };
  walk(lim);
  assert.ok(wins.length >= 3, 'several windows');
  const sources = new Set(wins.map((w) => w.source));
  for (const s of ['live', 'cached', 'estimated']) assert.ok(sources.has(s), `source ${s} present`);
  for (const w of wins) {
    assert.ok(['live', 'cached', 'estimated'].includes(w.source));
    assert.ok(w.ageMs === null || typeof w.ageMs === 'number');
    assert.ok(w.planning && typeof w.planning === 'object' && 'remainingPct' in w.planning);
    assert.ok(Number.isFinite(w.usedPct) && w.usedPct >= 0 && w.usedPct <= 100);
    if (w.source === 'estimated') assert.equal(w.estimated, true);
  }
  assert.doesNotThrow(() => JSON.parse(text));
  assert.deepEqual(d.limits(NOW), mk().limits(NOW), 'deterministic');
});

test('A24 providerStatus(at) includes at least one incident', () => {
  const st = mk().providerStatus(NOW);
  const all = Object.values(st).flatMap((p) => p.incidents ?? []);
  assert.ok(all.length >= 1);
  for (const i of all) assert.ok(i.name && 'status' in i && 'impact' in i && 'updatedAt' in i);
  for (const p of Object.values(st)) assert.ok(['none', 'minor', 'major', 'critical', 'maintenance'].includes(p.indicator));
});

test('A24 openrouterPrices() prices exactly one fictional model with finite per-1M in/out', () => {
  const p = mk().openrouterPrices();
  const ids = Object.keys(p);
  assert.equal(ids.length, 1);
  assert.ok(Number.isFinite(p[ids[0]].in) && p[ids[0]].in >= 0);
  assert.ok(Number.isFinite(p[ids[0]].out) && p[ids[0]].out >= 0);
});

test('A24 projectOf(cwd) returns {key,name,root:null} without touching the filesystem', () => {
  const d = mk();
  const a = d.projectOf('/work/fictional-app');
  assert.equal(a.root, null);
  assert.equal(typeof a.key, 'string');
  assert.ok(a.key.length > 0);
  assert.equal(typeof a.name, 'string');
  assert.deepEqual(d.projectOf('/work/fictional-app'), a, 'stable');
  assert.notEqual(d.projectOf('/work/other-app').key, a.key);
});

test('A24 history() and live events carry tool.files, tool.sig and branch, producing a conflict pair and a stuck session', () => {
  const d = mk();
  const hist = d.history();
  const tools = hist.filter((e) => e.type === 'tool');
  assert.ok(tools.some((e) => Array.isArray(e.tool?.files) && e.tool.files.length > 0 && e.tool.files.every((f) => path.isAbsolute(f))));
  assert.ok(tools.some((e) => typeof e.tool?.sig === 'string' && e.tool.sig.length > 0));
  assert.ok(hist.some((e) => typeof e.branch === 'string' && e.branch));
  const hay = JSON.stringify(hist);
  assert.ok(!hay.includes('/Use' + 'rs/'));

  let T = NOW;
  const alerts = [];
  const ins = createInsights({ now: () => T, alert: (k, t, b) => { alerts.push(k); return { key: k, title: t, body: b, kind: 'alert' }; } });
  const sids = new Set();
  let conflictSeen = false;
  let stuckSeen = false;
  const feed = (e) => { ins.observe(e); if (e.sessionId) sids.add(e.sessionId); };
  const live = [];
  const demo = createDemo({ seed: 42, now: () => T, emit: (e) => live.push(...e) });
  demo.history().forEach(feed);
  demo.start(); demo.stop();
  live.splice(0).forEach(feed);
  const check = () => {
    if (ins.conflicts(T).length) conflictSeen = true;
    for (const s of sids) if (ins.stuck(s)) stuckSeen = true;
  };
  check();
  for (let i = 0; i < 1500 && !(conflictSeen && stuckSeen); i++) {
    T += 1200; demo.step(); live.splice(0).forEach(feed); check();
  }
  assert.ok(conflictSeen, 'one conflict pair appears');
  assert.ok(stuckSeen, 'one stuck session appears');
  assert.ok(demo.liveCount() <= DEMO_LIVE_CAP);
});

test('A24 determinism holds for the new fields (same seed, same events)', () => {
  assert.deepEqual(mk().history(), mk().history());
  assert.notDeepEqual(mk({ seed: 7 }).history(), mk().history());
  assert.deepEqual(mk().providerStatus(NOW), mk().providerStatus(NOW));
});

test('A24 core/demo and demo modules use no fs, os or env', () => {
  for (const f of ['../src/demo.js', '../src/core/demo.js']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(src, /from\s+['"](?:node:)?(?:fs|os|child_process|http|https|net)(?:\/promises)?['"]/, f);
    assert.doesNotMatch(src, /\bprocess\.env\b/, f);
    assert.doesNotMatch(src, /\bfetch\s*\(/, f);
    assert.doesNotMatch(src, /\bhomedir\b/, f);
  }
});

test('A24 demo app: every new feature has synthetic data over the API and no home dir is created', { timeout: 60_000 }, async () => {
  const home = path.join(os.tmpdir(), `kulis-demofeat-${process.pid}`);
  const app = await startApp({ home, port: 0, demo: true, notify: false });
  try {
    const lim = await json(app.port, '/api/limits');
    const wins = lim.providers.flatMap((p) => p.windows ?? []);
    const sources = new Set(wins.map((w) => w.source));
    for (const s of ['live', 'cached', 'estimated']) assert.ok(sources.has(s), `limits show ${s}`);
    assert.ok(wins.every((w) => w.planning && 'ageMs' in w));

    const projects = await json(app.port, '/api/projects?range=all');
    assert.ok(projects.projects.length >= 2);
    assert.ok(projects.projects.some((p) => (p.branches ?? []).length >= 1));
    assert.ok(projects.projects.some((p) => p.usd === null), 'an unpriced project is null, not 0');
    assert.ok(projects.projects.every((p) => p.usd === null || p.usd > 0 || p.tokens === 0 || p.usd >= 0));

    const stats = await get(app.port, '/api/stats');
    assert.match(stats.body, /openrouter/, 'an openrouter-priced model appears');

    const ps = await json(app.port, '/api/provider-status');
    assert.ok(Object.values(ps).some((p) => (p.incidents ?? []).length >= 1));

    const health = await json(app.port, '/api/health');
    assert.deepEqual(health.network, { live: false, prices: false, status: false });

    let hits = 0;
    for (const q of ['the', 'fix', 'test', 'add', 'src', 'edit']) { hits += (await json(app.port, `/api/search?q=${q}`)).results?.length ?? 0; if (hits) break; }
    assert.ok(hits > 0, 'search finds synthetic hits');

    const to = Date.now();
    const rp = await json(app.port, `/api/replay?from=${to - 3_600_000}&to=${to}&step=60000`);
    assert.ok(rp.frames.length > 0, 'replay has frames');
    assert.ok(rp.frames.some((f) => f.agents.length > 0));

    const deadline = Date.now() + 20_000;
    let snap;
    do { snap = await json(app.port, '/api/snapshot'); if ((snap.conflicts ?? []).length && snap.sessions.some((s) => s.stuck)) break; await new Promise((r) => setTimeout(r, 200)); } while (Date.now() < deadline);
    assert.ok((snap.conflicts ?? []).length >= 1, 'a conflict pair in the snapshot');
    const stuck = snap.sessions.find((s) => s.stuck);
    assert.ok(stuck && stuck.stuck.reason && typeof stuck.stuck.since === 'number', 'a stuck session');
    assert.ok(!fs.existsSync(home));
  } finally {
    await app.close();
  }
});
