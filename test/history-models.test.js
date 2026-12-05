// History compatibility for the optional stats.models section. Synthetic data, temp homes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStats } from '../src/core/stats.js';
import { createHistory, historyPath } from '../src/core/history.js';
import { kulisStateDir } from '../src/adapters/safe.js';

const NOW = Date.UTC(2025, 5, 15, 12, 0, 0);
const D = 86_400_000;
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kulis-hm-'));

test('an old v:1 file without models loads, saves and round-trips', () => {
  const home = tmpHome();
  try {
    fs.mkdirSync(kulisStateDir(home), { recursive: true });
    const old = { v: 1, savedAt: 1, stats: { days: { '2025-06-10': { claude: { calls: 3, tokens: 300, roots: 1, agents: 1, buckets: [[10, 'anthropic', 'm', 'p', 100, 10, 0, 0, 1, 0, 3]] } } }, records: {} }, limits: null };
    fs.writeFileSync(historyPath(home), JSON.stringify(old));
    const h = createHistory({ home, now: () => 5 });
    const loaded = h.load();
    assert.equal(h.status().state, 'ok');
    const st = createStats({ now: () => NOW, tzOffsetMin: 0 });
    st.loadArchive(loaded.stats);
    assert.equal(st.compute(NOW).windows.d30.calls, 3);
    assert.deepEqual(st.compare('d30', NOW), []);
    assert.equal(h.save({ stats: st.exportArchive(NOW), limits: null }), true);
    const back = JSON.parse(fs.readFileSync(historyPath(home), 'utf8'));
    assert.equal(back.v, 1);
    assert.equal(back.stats.days['2025-06-10'].claude.calls, 3);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('v !== 1 is still rejected as unknown version and never overwritten blindly', () => {
  const home = tmpHome();
  try {
    fs.mkdirSync(kulisStateDir(home), { recursive: true });
    fs.writeFileSync(historyPath(home), JSON.stringify({ v: 2, stats: { models: {} } }));
    const h = createHistory({ home, now: () => 7 });
    assert.deepEqual(h.load().stats, null);
    assert.equal(h.status().reason, 'unknown version');
    h.save({ stats: { days: {}, records: {} }, limits: null });
    assert.ok(fs.readdirSync(kulisStateDir(home)).some((f) => f.startsWith('history.json.bad-')));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('400 populated days stay far below the size cap and hold no paths or prompts', () => {
  const st = createStats({ now: () => NOW, tzOffsetMin: 0 });
  let n = 0;
  for (let d = 0; d < 400; d++) {
    for (let m = 0; m < 24; m++) {
      st.addUsage({
        key: `k${n++}`, ts: NOW - d * D - 3_600_000 - m * 1000, harness: m % 2 ? 'omp' : 'claude', provider: `prov${m % 6}`, model: `model-${m}`, project: '/home/secret/project-x',
        tokens: { in: 1000 + m, out: 100 + m, cacheRead: 500, cacheWrite: 10 }, durationMs: 1000 + 37 * m + d, ttftMs: 100 + 11 * m, speedBasis: 'measured',
        cacheSavedUsd: 0.01 * m, apiEquivalentUsd: 0.1, billedUsd: 0,
        ...(m % 5 === 0 ? { stopReason: 'error', errorStatus: [429, 530, 503][m % 3], errorText: '<html>/home/secret/project-x leaked prompt</html>' } : {}),
      });
    }
  }
  const arch = st.exportArchive(NOW);
  const models = JSON.stringify(arch.models);
  assert.ok(models.length < 8 * 1024 * 1024, `models section is ${models.length} bytes`);
  assert.ok(!models.includes('/home/secret'));
  assert.ok(!models.includes('project-x'));
  assert.ok(!models.includes('<'));
  assert.ok(!models.includes('prompt'));
});
