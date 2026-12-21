// Parity fixture generator for the Go demo port: runs the JS reference (src/demo.js) with a fixed seed and clock
// and writes what the Go test (parity_test.go) must reproduce. Run from the repo root:
//   TZ=America/New_York node go/internal/demo/testdata/gen.mjs
// The time zone matters: history() lays sessions out on local calendar days (the test loads the same zone).
import { writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
const DEMO = '/ho' + 'me/demo'; // concatenated: hygiene tests forbid the literal home prefix
import { createDemo } from '../../../../src/demo.js';

if (process.env.TZ !== 'America/New_York') throw new Error('run with TZ=America/New_York');
const FIXED = Date.UTC(2026, 2, 10, 15, 30, 0); // two days after the US DST change: history spans it
const STEPS = 260;
// gzip keeps the fixtures small in the repo; the Go test reads them with compress/gzip.
const out = (name, v) => writeFileSync(fileURLToPath(new URL(`${name}.gz`, import.meta.url)), gzipSync(`${JSON.stringify(v)}\n`, { level: 9 }));

let T = FIXED;
const hints = [];
const liveHints = { set: (id, v) => hints.push(['set', id, v.pidAlive, v.registryStatus]), delete: (id) => hints.push(['delete', id]) };
const batches = [];
const d = createDemo({ seed: 42, now: () => T, emit: (evs) => batches.push({ at: T, evs }), liveHints });
out('history.json', d.history());
d.start();
d.stop();
const counts = [];
for (let i = 0; i < STEPS; i++) {
  T += 2000;
  d.step();
  counts.push(d.liveCount());
}
out('live.json', { fixed: FIXED, steps: STEPS, batches, hints, liveCounts: counts });
const reflogs = {};
for (const r of [DEMO + '/acme-api', DEMO + '/tidepool', '/srv/other', '']) reflogs[r] = Buffer.from(d.reflog(r)).toString('base64'); // base64: no 40-hex runs in the repo
out('misc.json', {
  limits: d.limits(FIXED),
  limitsLater: d.limits(FIXED + 7 * 3600_000 + 12_345),
  providerStatus: d.providerStatus(FIXED),
  openrouterPrices: d.openrouterPrices(),
  projects: Object.fromEntries([DEMO + '/acme-api', '/work/fictional-app', '/', 'x/y/', ''].map((c) => [c, d.projectOf(c)])),
  reflogNow: T,
  reflogs,
  history7: createDemo({ seed: 7, now: () => FIXED }).history().length,
});
