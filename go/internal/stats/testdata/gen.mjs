// Cross-check generator: feeds a deterministic pseudo-random op sequence into the JS createStats and writes the
// ops and every view's output, so the Go port (crosscheck_test.go) can replay the same ops and compare.
// Run from the repository top folder: node go/internal/stats/testdata/gen.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStats } from '../../../../src/core/stats.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const H = 3_600_000;
const D = 24 * H;
const NOW = Date.UTC(2025, 5, 15, 10, 17, 0);

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeOps(seed, n) {
  const rnd = mulberry32(seed);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const harnesses = ['claude', 'codex', 'omp', 'vibe'];
  const providers = ['anthropic', 'openai', 'nim', 'other'];
  const models = ['opus', 'sonnet', 'gpt-x', 'big', 'small', 'm|pipe', 'ünï-model', 'other'];
  const projects = ['alpha', 'beta', 'gamma', '', 'other', 'delta'];
  const pkeys = [null, null, 'alpha#000001', 'beta#000002', 'Ab#000003', 'aB#000004', 'other', 'z_last#5'];
  const branches = [undefined, 'main', 'feat', 'other', 'Feat'];
  const errs = [['error', 429, 'rate limited'], [undefined, 530, 'HTML error page (status 530)'], ['error', undefined, 'request timed out'], ['error', 503, 'server overloaded'], ['aborted', undefined, undefined]];
  const ops = [];
  const keys = [];
  for (let i = 0; i < n; i++) {
    const r = rnd();
    if (r < 0.1) {
      const id = 's' + Math.floor(rnd() * 40);
      const st = rnd() < 0.1 ? null : NOW - Math.floor(rnd() * 35 * D) + (rnd() < 0.03 ? 5 * D : 0);
      const la = st === null ? (rnd() < 0.5 ? null : NOW - Math.floor(rnd() * 3 * D)) : st + Math.floor(rnd() * 6 * H);
      const parent = rnd() < 0.4 ? 's' + Math.floor(rnd() * 40) : null;
      ops.push({ op: 'session', s: { id, harness: pick(harnesses), parentId: parent === id ? null : parent, startedAt: st, lastActivityAt: la, project: rnd() < 0.2 ? null : pick(projects) } });
      continue;
    }
    if (r < 0.11) { ops.push({ op: 'forget', id: 's' + Math.floor(rnd() * 40) }); continue; }
    const u = {};
    const rk = rnd();
    if (rk < 0.15 && keys.length) u.key = pick(keys);
    else if (rk < 0.18) { /* anonymous */ } else { u.key = 'k' + i; keys.push(u.key); }
    const daysAgo = rnd() < 0.03 ? -2 : Math.floor(Math.pow(rnd(), 1.5) * 40);
    u.ts = NOW - daysAgo * D - Math.floor(rnd() * D);
    u.harness = pick(harnesses);
    u.provider = pick(providers);
    u.model = pick(models);
    u.project = pick(projects);
    u.sessionId = rnd() < 0.1 ? null : 's' + Math.floor(rnd() * 40);
    u.tokens = { in: Math.floor(rnd() * 5000), out: Math.floor(rnd() * 2000), cacheRead: rnd() < 0.5 ? 0 : Math.floor(rnd() * 90000), cacheWrite: rnd() < 0.7 ? 0 : Math.floor(rnd() * 3000) };
    u.apiEquivalentUsd = rnd() < 0.2 ? null : Math.round(rnd() * 1e6) / 1e7;
    u.billedUsd = rnd() < 0.5 ? null : Math.round(rnd() * 1e5) / 1e7;
    u.cacheSavedUsd = rnd() < 0.4 ? null : Math.round(rnd() * 1e5) / 1e7;
    const sb = rnd();
    if (sb < 0.5) { u.speedBasis = 'measured'; u.durationMs = 200 + Math.floor(rnd() * 30000); u.ttftMs = Math.floor(rnd() * 3000); }
    else if (sb < 0.75) { u.speedBasis = 'estimated'; u.durationMs = 200 + Math.floor(rnd() * 30000); }
    if (rnd() < 0.12) { const e = pick(errs); if (e[0] !== undefined) u.stopReason = e[0]; if (e[1] !== undefined) u.errorStatus = e[1]; if (e[2] !== undefined) u.errorText = e[2]; }
    const pk = pick(pkeys);
    if (pk) { u.projectKey = pk; if (rnd() < 0.8) u.projectName = pk.split('#')[0]; const b = pick(branches); if (b !== undefined) u.branch = b; }
    ops.push({ op: 'add', u });
  }
  return ops;
}

const views = (s, at) => ({
  compute: s.compute(at),
  compare: { today: s.compare('today', at), d7: s.compare('d7', at), d30: s.compare('d30', at), bogus: s.compare('bogus', at) },
  providerHealth: { d7: s.providerHealth('d7', at), d30: s.providerHealth('d30', at) },
  projects: { today: s.projects('today', at), '7d': s.projects('7d', at), '30d': s.projects('30d', at), all: s.projects('all', at) },
  activity: { a28: s.activity(28, at), a7s: s.activity('7', at), anull: s.activity(null, at), a200: s.activity(' 200 ', at) },
  daily: { d30: s.daily(30, at), d5: s.daily(5, at), d90s: s.daily('90', at) },
  exportArchive: s.exportArchive(at),
});

function apply(s, ops) {
  for (const o of ops) {
    if (o.op === 'add') s.addUsage(o.u);
    else if (o.op === 'session') s.upsertSession(o.s);
    else if (o.op === 'forget') s.forgetSession(o.id);
  }
}
const rt = (x) => JSON.parse(JSON.stringify(x));

const opsA = makeOps(12345, 1500);
const opsB = makeOps(777, 200);
const a = createStats({ now: () => NOW, tzOffsetMin: 120 });
apply(a, opsA);
const outA = rt(views(a, NOW));
const arch = rt(a.exportArchive(NOW));
// B: another offset loads A's archive (shift), then adds a few live ops.
const b = createStats({ now: () => NOW, tzOffsetMin: -300 });
b.loadArchive(arch);
apply(b, opsB);
const outB = rt(views(b, NOW + 3 * D));
// C: same offset, archive + replay of the last 300 A ops (archive vs live choice per day).
const c = createStats({ now: () => NOW, tzOffsetMin: 120 });
c.loadArchive(arch);
apply(c, opsA.slice(-300));
const outC = rt(views(c, NOW));

fs.writeFileSync(path.join(here, 'crosscheck-ops.json'), JSON.stringify({ now: NOW, opsA, opsB }));
fs.writeFileSync(path.join(here, 'crosscheck-expected.json'), JSON.stringify({ A: outA, B: outB, C: outC }));
console.log('wrote', opsA.length + opsB.length, 'ops');
