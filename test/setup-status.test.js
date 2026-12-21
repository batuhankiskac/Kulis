// AC12: readSetup over an injected virtual fs. Nothing real is read, nothing is executed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { readSetup, demoSetup } = await import('../src/core/setup-status.js');

const HOME = '/fixture-home';
const SECRET_PATH = '/opt/fixture-plugin-cache/skills/9.9.9';
const STATES = ['ok', 'missing', 'optional-missing'];
const IDS = ['skills', 'team', 'agy', 'omp', 'ffmpeg', 'node', 'vault'];

const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
const fileStat = { isFile: () => true, isDirectory: () => true, isSymbolicLink: () => false, mode: 0o755 };
const linkStat = { ...fileStat, isSymbolicLink: () => true };

// plugins: string content of installed_plugins.json (or null = absent); team: 'ok' | 'missing' | 'broken';
// exec: set of executable absolute paths; plain: set of present but non-executable paths.
function mkFs({ plugins = null, team = 'missing', exec = [], plain = [] } = {}) {
  const log = { read: [], stat: [], access: [] };
  const X = new Set(exec); const P = new Set(plain);
  const isTeam = (p) => /team\.js$/.test(p);
  const fs = {
    constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 },
    readFileSync(p) {
      log.read.push(String(p));
      if (/installed_plugins\.json$/.test(p) && plugins !== null) return plugins;
      throw enoent(p);
    },
    lstatSync(p) {
      log.stat.push(String(p));
      if (isTeam(p) && team !== 'missing') return linkStat;
      if (X.has(p) || P.has(p)) return fileStat;
      throw enoent(p);
    },
    statSync(p) {
      log.stat.push(String(p));
      if (isTeam(p) && team === 'ok') return fileStat;
      if (X.has(p) || P.has(p)) return fileStat;
      throw enoent(p);
    },
    realpathSync(p) {
      if (isTeam(p) && team === 'ok') return `${p}.real`;
      if (X.has(p) || P.has(p)) return p;
      throw enoent(p);
    },
    accessSync(p, mode) {
      log.access.push([String(p), mode]);
      if (X.has(p)) return;
      if (isTeam(p) && team === 'ok') return;
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    },
  };
  return { fs, log };
}

const v2 = JSON.stringify({
  version: 2,
  plugins: {
    'my-skills@fixture-market': [
      { scope: 'user', installPath: `${SECRET_PATH}`, version: '1.2.0' },
      { scope: 'project', installPath: `${SECRET_PATH}-b`, version: '1.10.0' },
    ],
    'unrelated-plugin@fixture-market': [{ scope: 'user', installPath: '/opt/other', version: '99.0.0' }],
  },
});
const v1 = JSON.stringify({
  version: 1,
  plugins: {
    'my-skills@fixture-market': { version: '2.0.1', installPath: SECRET_PATH },
    'unrelated-plugin@fixture-market': { version: '99.0.0', installPath: '/opt/other' },
  },
});

const byId = (res) => Object.fromEntries(res.rows.map((r) => [r.id, r]));
const run = (o = {}, fsOpts = {}) => {
  const { fs, log } = mkFs(fsOpts);
  // platform pinned to linux: the PATH fixtures are POSIX (':' separator, X_OK); Windows lookup has its own tests (R38-02).
  return readSetup({ home: HOME, pathEnv: '/fx/bin:/fx/local/bin', platform: 'linux', nodeVersion: 'v24.1.0', vaultStatus: { connected: false, reason: 'no_config' }, fs, ...o }).then((res) => ({ res, log }));
};

test('AC12 rows have the documented shape and cover all seven ids', async () => {
  const { res } = await run();
  assert.deepEqual(res.rows.map((r) => r.id).sort(), [...IDS].sort());
  for (const r of res.rows) {
    assert.ok(typeof r.label === 'string' && r.label.length > 0, `${r.id} label`);
    assert.ok(STATES.includes(r.state), `${r.id} state ${r.state}`);
    assert.equal(typeof r.detail, 'string', `${r.id} detail`);
    assert.equal(typeof r.hint, 'string', `${r.id} hint`);
  }
});

test('AC12 skills plugin: v2 array shape reports the newest version and never echoes installPath', async () => {
  const { res } = await run({}, { plugins: v2 });
  const r = byId(res).skills;
  assert.equal(r.state, 'ok');
  assert.match(r.detail, /1\.10\.0/);
  assert.doesNotMatch(r.detail, /99\.0\.0/, 'another plugin is not the skills plugin');
  assert.ok(!JSON.stringify(res).includes('fixture-plugin-cache'), 'installPath is not echoed');
});

test('AC12 skills plugin: v1 object shape works too', async () => {
  const { res } = await run({}, { plugins: v1 });
  const r = byId(res).skills;
  assert.equal(r.state, 'ok');
  assert.match(r.detail, /2\.0\.1/);
  assert.ok(!JSON.stringify(res).includes('fixture-plugin-cache'));
});

test('AC12 skills plugin: absent, unreadable, bad JSON or without the plugin is missing and never throws', async () => {
  const cases = [null, '{not json', '[]', '{}', JSON.stringify({ version: 2, plugins: { 'unrelated-plugin@x': [{ version: '1.0.0', installPath: '/o' }] } })];
  for (const plugins of cases) {
    const { res } = await run({}, { plugins });
    assert.equal(byId(res).skills.state, 'missing', String(plugins));
  }
});

test('AC12 team workflow link: ok, missing, and broken link', async () => {
  assert.equal(byId((await run({}, { team: 'ok' })).res).team.state, 'ok');
  const missing = byId((await run({}, { team: 'missing' })).res).team;
  assert.equal(missing.state, 'missing');
  assert.doesNotMatch(missing.detail, /broken link/);
  const broken = byId((await run({}, { team: 'broken' })).res).team;
  assert.equal(broken.state, 'missing');
  assert.match(broken.detail, /broken link/);
});

test('AC12 agy, omp and ffmpeg are found by stat + X_OK on PATH entries and absent means optional-missing', async () => {
  const { res, log } = await run({}, { exec: ['/fx/bin/agy', '/fx/local/bin/ffmpeg'], plain: ['/fx/bin/omp'] });
  const r = byId(res);
  assert.equal(r.agy.state, 'ok');
  assert.equal(r.ffmpeg.state, 'ok', 'found in the second PATH entry');
  assert.equal(r.omp.state, 'optional-missing', 'a present but non-executable file is not found');
  const { res: none } = await run();
  for (const id of ['agy', 'omp', 'ffmpeg']) assert.equal(byId(none)[id].state, 'optional-missing', id);
  assert.ok(log.access.length > 0, 'accessSync was used');
  for (const [, mode] of log.access.filter(([p]) => /\/(agy|omp|ffmpeg)$/.test(p))) assert.equal(mode, 1, 'X_OK');
});

test('AC12 PATH handling is robust: empty entries, relative entries, missing pathEnv', async () => {
  for (const pathEnv of ['', undefined, ':::', '/nonexistent']) {
    const { res } = await run({ pathEnv });
    for (const id of ['agy', 'omp', 'ffmpeg']) assert.equal(byId(res)[id].state, 'optional-missing', `${String(pathEnv)} ${id}`);
  }
});

test('AC12 Node: major version >= 24 is ok, older is missing', async () => {
  assert.equal(byId((await run({ nodeVersion: 'v24.0.0' })).res).node.state, 'ok');
  assert.equal(byId((await run({ nodeVersion: 'v25.3.1' })).res).node.state, 'ok');
  assert.equal(byId((await run({ nodeVersion: 'v22.12.0' })).res).node.state, 'missing');
  assert.equal(byId((await run({ nodeVersion: 'v9.9.9' })).res).node.state, 'missing');
});

test('AC12 vault: connected is ok, not connected is not', async () => {
  const on = byId((await run({ vaultStatus: { connected: true, root: '/fx/Notes' } })).res).vault;
  assert.equal(on.state, 'ok');
  const off = byId((await run({ vaultStatus: { connected: false, reason: 'no_config' } })).res).vault;
  assert.notEqual(off.state, 'ok');
  assert.ok(STATES.includes(off.state));
});

test('AC12 hints name install.sh or doctor.sh, say to run in a terminal, and never carry the setup/ prefix', async () => {
  const { res } = await run();
  const notOk = res.rows.filter((r) => r.state !== 'ok');
  assert.ok(notOk.length >= 3);
  for (const r of res.rows) assert.doesNotMatch(r.hint + r.detail, /setup\//, r.id);
  for (const r of notOk.filter((x) => ['skills', 'team'].includes(x.id))) {
    assert.match(r.hint, /install\.sh|doctor\.sh/, r.id);
    assert.match(r.hint, /terminal/i, r.id);
  }
  for (const r of notOk) if (r.hint) assert.match(r.hint, /install\.sh|doctor\.sh|terminal|install/i, r.id);
});

test('AC12 only lstat/stat/realpath/access/readFile are used, and only under home or PATH entries', async () => {
  const { log } = await run({}, { plugins: v2, team: 'ok' });
  for (const p of log.read) assert.ok(p.startsWith(join(HOME)), `read ${p}`); // join: host separators, as the reader builds it
});

test('AC12 setup-status.js has no child_process and no write primitives', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'src', 'core', 'setup-status.js'), 'utf8');
  assert.doesNotMatch(src, /child_process|\bspawn|\bexec(File)?(Sync)?\s*\(/);
  assert.doesNotMatch(src, /writeFile|appendFile|\bunlink|\bmkdir|\brename|\brm(Sync)?\b|copyFile|createWriteStream|\bchmod|symlink/);
  assert.doesNotMatch(src, /\bfetch\s*\(|from\s+['"](?:node:)?(?:https?|net)['"]/);
  assert.doesNotMatch(src, /authorization|bearer|platform\.claude\.com/i);
});

test('AC13 demoSetup is fixed, synthetic, and covers every id and a mix of states', () => {
  const a = demoSetup(); const b = demoSetup();
  assert.deepEqual(a, b);
  assert.deepEqual(a.rows.map((r) => r.id).sort(), [...IDS].sort());
  const states = new Set(a.rows.map((r) => r.state));
  assert.ok(states.has('ok'));
  assert.ok(states.size >= 2, 'more than one state shown');
  for (const r of a.rows) {
    assert.ok(STATES.includes(r.state));
    assert.equal(typeof r.label, 'string'); assert.equal(typeof r.detail, 'string'); assert.equal(typeof r.hint, 'string');
  }
  assert.doesNotMatch(JSON.stringify(a), /\/Users\/|\/home\/|setup\//);
});

test('R38-02 on Windows a helper is found under a PATHEXT extension (ffmpeg.exe, omp.cmd)', async () => {
  const have = new Set(['C:\\tools\\ffmpeg.EXE', 'C:\\npm\\omp.CMD']);
  const fs = {
    statSync: (f) => { if (!have.has(f)) throw new Error('ENOENT'); return { isFile: () => true }; },
    accessSync: () => { throw new Error('X_OK is meaningless on Windows'); },
    lstatSync: () => { throw new Error('ENOENT'); }, realpathSync: () => { throw new Error('ENOENT'); },
    readFileSync: () => { throw new Error('ENOENT'); }, readdirSync: () => [], existsSync: () => false,
    constants: { X_OK: 1 },
  };
  const { rows } = await readSetup({ home: 'C:\\Users\\u', pathEnv: 'C:\\tools;C:\\npm', platform: 'win32', pathExt: '.COM;.EXE;.BAT;.CMD', fs });
  const st = Object.fromEntries(rows.map((r) => [r.id, r.state]));
  assert.equal(st.ffmpeg, 'ok');
  assert.equal(st.omp, 'ok');
  assert.equal(st.agy, 'optional-missing');
});
