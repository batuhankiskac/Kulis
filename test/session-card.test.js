// Session drawer: summary card facts, subagent cost tree and vault notes the session edited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInsights } from '../src/core/insights.js';
import { vaultRel, descendants, mergeFiles } from '../src/core/session-facts.js';
import { costTree, summaryModel, stuckLine, vaultLinks, shortName, descendantCount } from '../web/lib/drawer.js';
import { startApp } from '../src/app.js';
import { makeFakeHome, claudeToolUse, claudeUser } from './fixtures/make.js';

const NOW = 1_800_000_000_000;
const edit = (sid, file, ts, name = 'Edit') => ({ sessionId: sid, ts, type: 'tool', harness: 'claude', tool: { name, files: [file] } });
const call = (sid, ts, sig, name = 'Bash') => ({ sessionId: sid, ts, type: 'tool', harness: 'claude', tool: { name, sig } });

test('insights.files: edits per path, duplicates of the same (path, ts) counted once, bounded per session', () => {
  const ins = createInsights({ now: () => NOW });
  ins.observe(edit('a', '/srv/p/x.js', NOW - 3000));
  ins.observe(edit('a', '/srv/p/x.js', NOW - 3000)); // streaming duplicate
  ins.observe(edit('a', '/srv/p/x.js', NOW - 2000));
  ins.observe(edit('a', '/srv/p/y.js', NOW - 1000));
  const f = ins.files('a');
  assert.deepEqual(f.files.map((x) => [x.path, x.edits]), [['/srv/p/x.js', 2], ['/srv/p/y.js', 1]]);
  assert.equal(f.dropped, 0);
  assert.deepEqual(ins.files('nobody'), { files: [], dropped: 0 });
  for (let i = 0; i < 130; i++) ins.observe(edit('b', `/srv/p/f${i}.js`, NOW - 200000 + i));
  const g = ins.files('b');
  assert.equal(g.files.length, 100);
  assert.equal(g.dropped, 30);
  assert.ok(!g.files.some((x) => x.path === '/srv/p/f0.js'), 'least recently edited dropped first');
});

test('insights.lastStuck: the episode survives its clearing and names the tool; burn has no tool', () => {
  const ins = createInsights({ now: () => NOW });
  for (let i = 0; i < 5; i++) ins.observe(call('a', NOW - 60000 + i * 1000, 'same'));
  let ep = ins.lastStuck('a');
  assert.equal(ep.reason, 'repeat');
  assert.equal(ep.tool, 'Bash');
  assert.equal(ep.active, true);
  assert.equal(ep.until, NOW - 60000 + 4000);
  ins.observe(edit('a', '/srv/p/x.js', NOW - 50000)); // progress clears the live flag
  assert.equal(ins.stuck('a'), null);
  ep = ins.lastStuck('a');
  assert.equal(ep.active, false);
  assert.equal(ep.episodes, 1);
  assert.equal(ins.lastStuck('nobody'), null);
});

test('session-facts: vaultRel keeps only Markdown notes inside the root, never dot folders or traversal', () => {
  assert.equal(vaultRel('/srv/vault/Ideas/a.md', '/srv/vault'), 'Ideas/a.md');
  assert.equal(vaultRel('/srv/vault/a.markdown', '/srv/vault/'), 'a.markdown');
  assert.equal(vaultRel('/srv/vault/a.js', '/srv/vault'), null);
  assert.equal(vaultRel('/srv/vaultx/a.md', '/srv/vault'), null);
  assert.equal(vaultRel('/srv/vault/.obsidian/x.md', '/srv/vault'), null);
  assert.equal(vaultRel('/srv/vault/../etc/x.md', '/srv/vault'), null);
  assert.equal(vaultRel(null, '/srv/vault'), null);
  assert.equal(vaultRel('C:\\v\\n\\a.md', 'C:\\v'), 'n/a.md');
});

test('session-facts: descendants is bounded and cycle safe; mergeFiles sums and marks subagent edits', () => {
  const t = { r: { children: ['a', 'b'] }, a: { children: ['c', 'r'] }, b: { children: [] }, c: { children: ['a'] } };
  assert.deepEqual(descendants('r', (id) => t[id]), ['a', 'b', 'c']);
  assert.deepEqual(descendants('r', (id) => t[id], 2), ['a', 'b']);
  const m = mergeFiles({ files: [{ path: '/x', edits: 2, lastTs: 1 }], dropped: 1 }, [{ files: [{ path: '/x', edits: 3, lastTs: 5 }, { path: '/y', edits: 1, lastTs: 2 }], dropped: 0 }, null]);
  assert.deepEqual(m.files, [{ path: '/x', edits: 5, sub: 3, lastTs: 5 }, { path: '/y', edits: 1, sub: 1, lastTs: 2 }]);
  assert.equal(m.dropped, 1);
});

const tree = {
  r: { id: 'r', title: 'Root', status: 'running', startedAt: NOW - 600000, lastActivityAt: NOW, children: ['a', 'b'], cost: { apiEquivalentUsd: 1 } },
  a: { id: 'a', model: 'claude-opus-4-5', status: 'finished', children: ['a1'], cost: { apiEquivalentUsd: 2 } },
  a1: { id: 'a1', title: 'Grandchild', status: 'finished', children: [], cost: { apiEquivalentUsd: 5 } },
  b: { id: 'b', title: 'Cheap', status: 'finished', children: ['missing'], cost: { apiEquivalentUsd: 2 } },
};
const get = (id) => tree[id];

test('drawer costTree: own cost, subtree total and share; children sorted by subtree total; depth-first order', () => {
  const t = costTree('r', get);
  assert.equal(t.total, 10);
  assert.deepEqual(t.rows.map((r) => [r.id, r.depth, r.own, r.total]), [['r', 0, 1, 10], ['a', 1, 2, 7], ['a1', 2, 5, 5], ['b', 1, 2, 2]]);
  assert.equal(t.rows[1].share, 0.7);
  assert.equal(t.rows[1].label, 'opus-4-5');
  assert.equal(costTree('b', get), null, 'unknown children only: no tree');
  assert.equal(costTree('a1', get), null);
  const zero = { z: { id: 'z', children: ['y'] }, y: { id: 'y', children: ['z'] } };
  const tz = costTree('z', (id) => zero[id]);
  assert.equal(tz.rows.length, 2, 'cycle stops');
  assert.equal(tz.rows[0].share, null, 'no share when nothing was spent');
  const wide = { w: { id: 'w', children: Array.from({ length: 300 }, (_, i) => `k${i}`) } };
  const tw = costTree('w', (id) => wide[id] ?? { id, children: [] });
  assert.equal(tw.rows.length, 200);
  assert.equal(tw.hidden, 101);
  assert.equal(descendantCount('r', get), 3);
});

test('drawer summary: running reads "so far", finished reads as totals; files short names; pending files', () => {
  const run = summaryModel(tree.r, { files: [{ path: '~/proj/src/app.js', edits: 3, sub: 1 }], filesMore: 2 }, get, NOW);
  assert.equal(run.title, 'So far');
  assert.deepEqual(run.stats.map((s) => s.value), ['10m', '$10.00', '3', '3']);
  assert.match(run.stats[0].label, /so far/);
  assert.match(run.stats[1].label, /so far.*subagents/);
  assert.deepEqual(run.files, [{ name: 'app.js', edits: 3, sub: 1 }]);
  const fin = summaryModel({ ...tree.b, startedAt: NOW - 7_200_000, lastActivityAt: NOW - 3_600_000, children: [] }, null, get, NOW);
  assert.equal(fin.title, 'Summary');
  assert.equal(fin.stats[0].value, '1h');
  assert.equal(fin.stats[0].label, 'run time');
  assert.equal(fin.stats[2].value, '…', 'files not loaded yet');
  assert.equal(fin.files, null);
  assert.equal(summaryModel(null, null, get, NOW), null);
  assert.equal(shortName('~/a/b/c.md'), 'c.md');
});

test('drawer stuckLine: live, past episode and never stuck', () => {
  const s = { status: 'running', stuck: { reason: 'error', since: NOW - 120000 } };
  assert.match(stuckLine(s, null, NOW), /^Stuck now: hitting the same error.*2m/);
  const past = { stuckLast: { reason: 'repeat', since: NOW - 3_600_000, until: NOW - 3_000_000, tool: 'Bash', active: false, episodes: 2 } };
  const line = stuckLine({ status: 'finished' }, past, NOW);
  assert.match(line, /^Got stuck 1h ago for 10m: repeating the same tool call \(Bash\) \(2 episodes in total\)\.$/);
  assert.equal(stuckLine({ status: 'finished' }, { stuckLast: null }, NOW), '');
  assert.match(stuckLine({ status: 'running' }, { stuckLast: { reason: 'burn', since: NOW - 60000, until: NOW, tool: null, active: true, episodes: 1 } }, NOW), /^Stuck now: burning/);
});

test('drawer vaultLinks: Brain hash format, names without extension, bad entries skipped', () => {
  const l = vaultLinks({ vaultNotes: [{ path: 'Ideas/My note #1.md', edits: 2 }, { path: '' }, null, { path: 'Top.md', edits: 1 }] });
  assert.deepEqual(l, [
    { href: '#brain/Ideas%2FMy%20note%20%231.md', name: 'My note #1', folder: 'Ideas', edits: 2 },
    { href: '#brain/Top.md', name: 'Top', folder: '', edits: 1 },
  ]);
  assert.deepEqual(vaultLinks(null), []);
});

test('nav parses the drawer vault link back to the vault-relative path', async () => {
  const { parseHash } = await import('../web/lib/nav.js');
  const [l] = vaultLinks({ vaultNotes: [{ path: 'Ideas/My note #1.md', edits: 1 }] });
  assert.deepEqual(parseHash(l.href), { view: 'brain', arg: 'Ideas/My note #1.md' });
});

const getJson = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (res) => {
    let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b }));
  }).on('error', reject);
});

test('integration: /api/session carries shortened files, the stuck episode and vault notes as relative paths', { timeout: 30000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'kulis-card-'));
  const vroot = join(base, 'vault');
  mkdirSync(join(vroot, 'Ideas'), { recursive: true });
  writeFileSync(join(vroot, 'Ideas', 'plan.md'), '# Plan\n');
  writeFileSync(join(vroot, 'other.md'), '# Other\n');
  const root = realpathSync(vroot);
  const sid = 'cccccccc-1111-4222-8333-444444444444';
  const t0 = Date.now() - 120000;
  const lines = [
    claudeUser({ sid, ts: t0, cwd: '/srv/proj' }),
    claudeToolUse({ sid, toolId: 't1', id: 'm1', ts: t0 + 1000, cwd: '/srv/proj', input: { file_path: '/srv/proj/src/deep/app.js', old_string: 'a', new_string: 'b' } }),
    claudeToolUse({ sid, toolId: 't2', id: 'm2', ts: t0 + 2000, cwd: '/srv/proj', input: { file_path: '/srv/proj/src/deep/app.js', old_string: 'b', new_string: 'c' } }),
    claudeToolUse({ sid, toolId: 't3', id: 'm3', ts: t0 + 3000, cwd: '/srv/proj', name: 'Write', input: { file_path: join(root, 'Ideas', 'plan.md'), content: 'x' } }),
    claudeToolUse({ sid, toolId: 't4', id: 'm4', ts: t0 + 4000, cwd: '/srv/proj', name: 'Write', input: { file_path: join(root, 'missing.md'), content: 'x' } }),
  ];
  const { home, cleanup } = await makeFakeHome({ claude: { files: { [`projects/-srv-proj/${sid}.jsonl`]: lines } } });
  const app = await startApp({ home, port: 0, notify: false, vaultPath: root, vaultConfigPath: join(home, 'none.json') });
  try {
    let d = null;
    for (let i = 0; i < 40; i++) {
      const r = await getJson(app.port, `/api/session?id=${sid}`);
      if (r.status === 200) { d = JSON.parse(r.body); if (d.files?.length >= 2 && d.filesMore >= 1) break; }
      await new Promise((res) => setTimeout(res, 250));
    }
    assert.ok(d, 'session detail served');
    const byPath = Object.fromEntries(d.files.map((f) => [f.path, f.edits]));
    assert.equal(byPath['app.js'], 2, JSON.stringify(d.files));
    assert.equal(byPath['plan.md'], 1);
    assert.equal(byPath['missing.md'], undefined, 'a note outside the visible vault index (hidden or gone) is not named');
    assert.equal(d.filesMore, 1, 'it is only counted');
    assert.equal(d.stuckLast, null);
    assert.deepEqual(d.vaultNotes, [{ path: 'Ideas/plan.md', edits: 1 }], 'only notes present in the vault index');
    const mine = JSON.stringify([d.files, d.vaultNotes, d.stuckLast]);
    assert.ok(!mine.includes('vault/') && !mine.includes('/srv/'), 'no absolute path in the drawer fields');
  } finally {
    await app.close();
    await cleanup();
    rmSync(base, { recursive: true, force: true });
  }
});

test('drawer cards render through textContent only, link into Brain and close the drawer on click', async () => {
  const mk = (tag) => {
    const n = { tag, children: [], style: {}, dataset: {}, textContent: '', className: '', listeners: {},
      append(...x) { this.children.push(...x); }, addEventListener(k, f) { this.listeners[k] = f; }, setAttribute() {} };
    return n;
  };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { createElement: mk, createElementNS: (_, t) => mk(t), createTextNode: (t) => ({ textContent: t }) };
  try {
    const { summaryCard, costTreeCard, vaultCard } = await import('../web/views/drawer-cards.js');
    const text = (n) => [n.textContent, ...(n.children ?? []).map(text)].join(' ');
    const sum = summaryCard(tree.r, { files: [{ path: '~/proj/src/app.js', edits: 3, sub: 0 }], filesMore: 0, stuckLast: null }, get, NOW);
    assert.match(text(sum), /So far.*10m.*\$10\.00.*app\.js.*×3/s);
    const picked = [];
    const ct = costTreeCard(tree.r, get, (id) => picked.push(id));
    assert.match(text(ct), /Cost by subagent.*Grandchild.*\$5\.00.*50%/s);
    const btn = ct.children.find((r) => r.children?.[0]?.tag === 'button').children[0];
    btn.listeners.click();
    assert.deepEqual(picked, ['a']);
    let closed = 0;
    const vc = vaultCard({ vaultNotes: [{ path: 'Ideas/plan.md', edits: 1 }] }, () => closed++);
    const a = vc.children[1].children[0].children[0];
    assert.equal(a.tag, 'a');
    assert.equal(a.href, '#brain/Ideas%2Fplan.md');
    assert.equal(a.textContent, 'plan');
    a.listeners.click();
    assert.equal(closed, 1);
    assert.equal(vaultCard({ vaultNotes: [] }), null);
    assert.equal(costTreeCard(tree.a1, get, () => {}), null);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'document', saved); else delete globalThis.document;
  }
});

test('R27-01 files not listed (only a count) are not reported as "no file edits"', async () => {
  const mk = (tag) => ({ tag, children: [], style: {}, dataset: {}, textContent: '', className: '', listeners: {},
    append(...x) { this.children.push(...x); }, addEventListener(k, f) { this.listeners[k] = f; }, setAttribute() {} });
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { createElement: mk, createElementNS: (_, t) => mk(t), createTextNode: (t) => ({ textContent: t }) };
  try {
    const { summaryCard } = await import('../web/views/drawer-cards.js');
    const text = (n) => [n.textContent, ...(n.children ?? []).map(text)].join(' ');
    const sum = summaryCard(tree.r, { files: [], filesMore: 2, stuckLast: null }, get, NOW);
    assert.doesNotMatch(text(sum), /No file edits/);
    assert.match(text(sum), /2 files edited/);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'document', saved); else delete globalThis.document;
  }
});

test('R49-02/R51-01: a private note edited through a symlinked vault spelling is never named (no I/O, no cap)', { timeout: 30000 }, async () => {
  const { symlinkSync } = await import('node:fs');
  const base = mkdtempSync(join(tmpdir(), 'kulis-card-sym-'));
  const vreal = join(base, 'cloud', 'Vault');
  mkdirSync(vreal, { recursive: true });
  writeFileSync(join(vreal, 'diary-secret.md'), '---\nprivate: true\n---\nx\n');
  writeFileSync(join(vreal, 'plan.md'), '# Plan\n');
  symlinkSync(vreal, join(base, 'Beyin'));
  const root = realpathSync(vreal);
  const link = join(base, 'Beyin');
  const sid = 'dddddddd-1111-4222-8333-444444444444';
  const t0 = Date.now() - 120000;
  const lines = [
    claudeUser({ sid, ts: t0, cwd: '/srv/proj' }),
    claudeToolUse({ sid, toolId: 't1', id: 'm1', ts: t0 + 1000, cwd: '/srv/proj', name: 'Write', input: { file_path: join(link, 'diary-secret.md'), content: 'x' } }),
    claudeToolUse({ sid, toolId: 't2', id: 'm2', ts: t0 + 2000, cwd: '/srv/proj', name: 'Write', input: { file_path: join(link, 'plan.md'), content: 'x' } }),
    claudeToolUse({ sid, toolId: 't3', id: 'm3', ts: t0 + 3000, cwd: '/srv/proj', input: { file_path: '/srv/proj/a.js', old_string: 'a', new_string: 'b' } }),
  ];
  const { home, cleanup } = await makeFakeHome({ claude: { files: { [`projects/-srv-proj/${sid}.jsonl`]: lines } } });
  writeFileSync(join(base, 'vault.json'), JSON.stringify({ path: link, hidePrivate: true }));
  const app = await startApp({ home, port: 0, notify: false, vaultConfigPath: join(base, 'vault.json') });
  try {
    let d = null;
    for (let i = 0; i < 40; i++) {
      const r = await getJson(app.port, `/api/session?id=${sid}`);
      if (r.status === 200) { d = JSON.parse(r.body); if ((d.files?.length ?? 0) + (d.filesMore ?? 0) >= 3) break; }
      await new Promise((res) => setTimeout(res, 250));
    }
    assert.ok(d, 'session detail served');
    assert.ok(!JSON.stringify(d.files).includes('diary-secret'), 'private note not named: ' + JSON.stringify(d.files));
    assert.ok(JSON.stringify(d.files).includes('plan.md'), 'a public note is still listed as a file');
  } finally {
    await app.close();
    await cleanup();
    rmSync(base, { recursive: true, force: true });
  }
});

test('R52-01/02: the drawer fails closed on a truncated vault walk and never waits on a hung vault build', { timeout: 30000 }, async () => {
  const fsm = await import('node:fs');
  const { realFsSubset } = await import('../src/core/vault.js');
  for (const mode of ['truncated', 'hung']) {
    const base = mkdtempSync(join(tmpdir(), 'kulis-card-' + mode + '-'));
    const vreal = join(base, 'Vault');
    mkdirSync(join(vreal, 'a', 'b'), { recursive: true });
    writeFileSync(join(vreal, 'a', 'b', 'Deep-Secret.md'), '---\nprivate: true\n---\nx\n');
    fsm.symlinkSync(vreal, join(base, 'Link'));
    const sid = mode === 'hung' ? 'eeeeeeee-1111-4222-8333-444444444444' : 'ffffffff-1111-4222-8333-444444444444';
    const t0 = Date.now() - 120000;
    const lines = [
      claudeUser({ sid, ts: t0, cwd: '/srv/proj' }),
      claudeToolUse({ sid, toolId: 't1', id: 'm1', ts: t0 + 1000, cwd: '/srv/proj', name: 'Write', input: { file_path: join(base, 'Link', 'a', 'b', 'Deep-Secret.md'), content: 'x' } }),
      claudeToolUse({ sid, toolId: 't2', id: 'm2', ts: t0 + 2000, cwd: '/srv/proj', input: { file_path: '/srv/proj/a.js', old_string: 'a', new_string: 'b' } }),
    ];
    const { home, cleanup } = await makeFakeHome({ claude: { files: { [`projects/-srv-proj/${sid}.jsonl`]: lines } } });
    writeFileSync(join(base, 'vault.json'), JSON.stringify({ path: vreal, hidePrivate: true }));
    const real = realFsSubset;
    const vaultOptions = mode === 'truncated' ? { maxDepth: 1 } : { fs: { ...real, readdir: () => new Promise(() => {}) } };
    const app = await startApp({ home, port: 0, notify: false, vaultConfigPath: join(base, 'vault.json'), vaultOptions });
    try {
      let d = null;
      for (let i = 0; i < 40; i++) {
        const t = Date.now();
        const r = await getJson(app.port, `/api/session?id=${sid}`);
        assert.ok(Date.now() - t < 5000, mode + ': answered without waiting for the vault build');
        if (r.status === 200) { d = JSON.parse(r.body); if ((d.files?.length ?? 0) + (d.filesMore ?? 0) >= 2) break; }
        await new Promise((res) => setTimeout(res, 250));
      }
      assert.ok(d, 'session detail served');
      assert.ok(!JSON.stringify(d.files).toLowerCase().includes('secret'), mode + ': private note not named: ' + JSON.stringify(d.files));
      assert.ok(JSON.stringify(d.files).includes('a.js'), mode + ': other files still listed');
    } finally {
      await app.close();
      await cleanup();
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test('R53-02: with hidePrivate off a truncated vault walk does not hide Markdown files', { timeout: 30000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'kulis-card-open-'));
  const vreal = join(base, 'Vault');
  mkdirSync(join(vreal, 'a', 'b'), { recursive: true });
  writeFileSync(join(vreal, 'a', 'b', 'n.md'), '# n\n');
  const sid = 'abababab-1111-4222-8333-444444444444';
  const t0 = Date.now() - 120000;
  const lines = [
    claudeUser({ sid, ts: t0, cwd: '/srv/proj' }),
    claudeToolUse({ sid, toolId: 't1', id: 'm1', ts: t0 + 1000, cwd: '/srv/proj', name: 'Write', input: { file_path: '/srv/proj/README.md', content: 'x' } }),
    claudeToolUse({ sid, toolId: 't2', id: 'm2', ts: t0 + 2000, cwd: '/srv/proj', input: { file_path: '/srv/proj/a.js', old_string: 'a', new_string: 'b' } }),
  ];
  const { home, cleanup } = await makeFakeHome({ claude: { files: { [`projects/-srv-proj/${sid}.jsonl`]: lines } } });
  writeFileSync(join(base, 'vault.json'), JSON.stringify({ path: vreal, hidePrivate: false }));
  const app = await startApp({ home, port: 0, notify: false, vaultConfigPath: join(base, 'vault.json'), vaultOptions: { maxDepth: 1 } });
  try {
    let d = null;
    for (let i = 0; i < 40; i++) {
      const r = await getJson(app.port, `/api/session?id=${sid}`);
      if (r.status === 200) { d = JSON.parse(r.body); if ((d.files?.length ?? 0) + (d.filesMore ?? 0) >= 2) break; }
      await new Promise((res) => setTimeout(res, 250));
    }
    assert.ok(JSON.stringify(d.files).includes('README.md'), JSON.stringify(d.files));
  } finally {
    await app.close();
    await cleanup();
    rmSync(base, { recursive: true, force: true });
  }
});

test('R54-02: with hidePrivate off a hung vault build neither drops the file list nor hides notes', { timeout: 30000 }, async () => {
  const { realFsSubset } = await import('../src/core/vault.js');
  const base = mkdtempSync(join(tmpdir(), 'kulis-card-openhung-'));
  const vreal = join(base, 'Vault');
  mkdirSync(vreal, { recursive: true });
  const sid = 'cdcdcdcd-1111-4222-8333-444444444444';
  const t0 = Date.now() - 120000;
  const lines = [
    claudeUser({ sid, ts: t0, cwd: '/srv/proj' }),
    claudeToolUse({ sid, toolId: 't1', id: 'm1', ts: t0 + 1000, cwd: '/srv/proj', name: 'Write', input: { file_path: '/srv/proj/README.md', content: 'x' } }),
    claudeToolUse({ sid, toolId: 't2', id: 'm2', ts: t0 + 2000, cwd: '/srv/proj', input: { file_path: '/srv/proj/a.js', old_string: 'a', new_string: 'b' } }),
  ];
  const { home, cleanup } = await makeFakeHome({ claude: { files: { [`projects/-srv-proj/${sid}.jsonl`]: lines } } });
  writeFileSync(join(base, 'vault.json'), JSON.stringify({ path: vreal, hidePrivate: false }));
  const app = await startApp({ home, port: 0, notify: false, vaultConfigPath: join(base, 'vault.json'), vaultOptions: { fs: { ...realFsSubset, readdir: () => new Promise(() => {}) } } });
  try {
    let d = null;
    for (let i = 0; i < 40; i++) {
      const r = await getJson(app.port, `/api/session?id=${sid}`);
      if (r.status === 200) { d = JSON.parse(r.body); if ((d.files?.length ?? 0) >= 2) break; }
      await new Promise((res) => setTimeout(res, 250));
    }
    const names = JSON.stringify(d?.files);
    assert.ok(names.includes('a.js') && names.includes('README.md'), names);
  } finally {
    await app.close();
    await cleanup();
    rmSync(base, { recursive: true, force: true });
  }
});
