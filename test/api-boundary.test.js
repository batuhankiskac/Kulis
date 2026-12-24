// The Curtain data boundary (web/lib/api.js): every request of the web code is in the mask table, an unlisted one gives
// nothing, and what used to get past the masks (Score history, budget warnings, the HUD, error texts) no longer does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createApi, maskTables } from '../web/lib/api.js';
import { createCurtain } from '../web/lib/curtain.js';
import { createScore } from '../web/views/score.js';

const WEB = join(import.meta.dirname, '..', 'web');
const files = readdirSync(WEB, { recursive: true }).map((f) => String(f).replaceAll('\\', '/')).filter((f) => f.endsWith('.js'));
const code = (f) => readFileSync(join(WEB, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const on = () => { const c = createCurtain(); c.setActive(true); return c; };
const tick = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

/** Runs fn with globalThis.fetch answering from a {path: payload} map; returns the URLs asked for. */
async function withServer(answers, fn) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(url); const body = answers[String(url).split('?')[0]]; return { ok: body !== undefined, status: body === undefined ? 404 : 200, json: async () => body }; };
  try { await fn(); } finally { if (saved) Object.defineProperty(globalThis, 'fetch', saved); else delete globalThis.fetch; }
  return urls;
}

test('every /api/ path the web code names is in the mask table, and the table names no other', () => {
  const listed = Object.keys(maskTables(createCurtain()).paths).sort();
  const used = new Set();
  for (const f of files.filter((x) => x !== 'lib/api.js')) for (const m of code(f).matchAll(/['"`](\/api\/[a-z/-]+)/g)) used.add(m[1]);
  used.delete('/api/events'); // the stream: its messages have their own table
  assert.deepEqual([...used].sort(), listed);
});

test('only lib/api.js fetches, and the one event stream goes through its event table', () => {
  assert.deepEqual(files.filter((f) => /\bfetch\s*\(/.test(code(f))), ['lib/api.js']);
  assert.deepEqual(files.filter((f) => /new EventSource/.test(code(f))), ['app.js']);
  const app = code('app.js');
  assert.match(app, /const d = event\(m\.type, m\.data\);/);
  assert.equal(app.match(/m\.data\b/g).length, 1, 'the raw payload is read nowhere else');
  const listed = Object.keys(maskTables(createCurtain()).events);
  const handled = [...app.slice(app.indexOf('es.onmessage')).matchAll(/case '([a-z]+)':/g)].map((m) => m[1]);
  assert.deepEqual(handled.sort(), listed.sort());
});

test('under Curtain an unlisted path, an unlisted event and a malformed payload give null; without it they pass', async () => {
  const body = { secret: 'secret-proj' };
  const urls = await withServer({ '/api/new-thing': body, '/api/stats': [body], '/api/search': { results: [] }, '/api/vault/note': { body: 'secret' } }, async () => {
    const api = createApi({ curtain: on() });
    for (const p of ['/api/new-thing', '/api/new-thing?x=1', '/api/search?q=ab', '/api/vault/note?path=a.md', '/api/toString', '/api/stats']) assert.equal(await api.getJson(p), null, p);
    for (const t of ['new-kind', 'toString', 'constructor']) assert.equal(api.event(t, body), null, t);
    assert.equal(api.event('stats', 'secret'), null);
    assert.deepEqual(await createApi({ curtain: createCurtain() }).getJson('/api/new-thing'), body);
    assert.equal(createApi({ curtain: createCurtain() }).event('new-kind', body), body);
  });
  assert.deepEqual(urls, ['/api/stats', '/api/new-thing'], 'what may not be shown is not even requested');
});

test('a failed request gives its status and no error text', async () => {
  await withServer({}, async () => {
    assert.deepEqual(await createApi({ curtain: on() }).request('/api/session?id=gone'), { status: 404, data: null });
    globalThis.fetch = async () => { throw new Error('secret-host refused'); };
    assert.deepEqual(await createApi({ curtain: on() }).request('/api/session?id=x'), { status: 0, data: null });
  });
});

test('Curtain coming on while a request is in flight still masks its answer', async () => {
  await withServer({ '/api/waste': { rows: { byProject: [{ name: 'secret-proj' }] } } }, async () => {
    const c = createCurtain();
    const p = createApi({ curtain: c }).getJson('/api/waste');
    c.setActive(true);
    assert.equal((await p).rows.byProject[0].name, 'Project 1');
  });
});

test('leak: the Score history of a session shows no tool text under Curtain', async () => {
  const NOW = 1_800_000_000_000;
  const el = (tag) => ({ tag, children: [], style: {}, classList: { toggle() {} }, setAttribute() {}, append(...c) { this.children.push(...c); }, replaceChildren() {}, addEventListener() {} });
  const ctx = new Proxy({}, { get: (t, k) => (k in t ? t[k] : k === 'measureText' ? (s) => ({ width: String(s).length * 6 }) : () => {}), set: (t, k, v) => { t[k] = v; return true; } });
  const ls = {};
  const canvas = { width: 900, height: 400, clientWidth: 900, clientHeight: 400, style: {}, ownerDocument: { createElement: el }, getContext: () => ctx, getBoundingClientRect: () => ({ left: 0, top: 0 }), addEventListener: (t, f) => { ls[t] = f; }, removeEventListener() {} };
  const tip = el('div');
  await withServer({ '/api/session': { timeline: [{ ts: NOW - 60_000, type: 'tool', text: 'Bash deploy secret-host.example', key: 'k1' }] } }, async () => {
    const score = createScore({ canvas, tip, fetchJson: createApi({ curtain: on() }).getJson, reducedMotion: true, raf: null, clockNow: () => NOW });
    score.setSessions(new Map([['s1', { id: 's1', harness: 'claude', status: 'running', startedAt: NOW - 120_000, lastActivityAt: NOW - 1000, parentId: null, attention: null, activity: [], children: [] }]]));
    score.start();
    await tick();
    const note = score.layout.notes.find((n) => n.ev.ts === NOW - 60_000);
    assert.ok(note, 'the history is on the score');
    ls.mousemove({ clientX: note.x, clientY: note.y });
    assert.equal(tip.hidden, false);
    assert.doesNotMatch(tip.textContent + JSON.stringify(score.layout.notes.map((n) => n.ev)), /secret|deploy|Bash/);
    score.stop();
  });
});

test('leak: budget config warnings name no project under Curtain', async () => {
  const warnings = ['project "secret-proj" budget must be a finite number > 0; ignored', 'project "a "quoted" secret" budget must be a finite number > 0; ignored', 'project "secret cut off', 'warnPct must be a finite number in 1..1000; using 80', { odd: 'secret' }];
  await withServer({ '/api/budget': { projects: [{ name: 'secret-proj' }], warnings } }, async () => {
    const d = await createApi({ curtain: on() }).getJson('/api/budget');
    assert.doesNotMatch(JSON.stringify(d), /secret/);
    assert.equal(d.warnings[0], 'project "Project 1" budget must be a finite number > 0; ignored', 'the same alias as the project row');
    assert.equal(d.warnings[3], warnings[3], 'a warning about a setting stays readable');
  });
});

test('leak: the HUD masks its labels, and follows the switch of the main page', async () => {
  const nodes = new Map();
  const node = () => ({ dataset: {}, style: {}, kids: [], text: '', append(...c) { this.kids.push(...c); }, set textContent(v) { this.text = v; this.kids = []; }, get textContent() { return this.text + this.kids.map((k) => k.textContent).join(' '); } });
  const store = new Map([['kulis.curtain', '1']]);
  const listeners = {};
  const keys = ['document', 'window', 'setInterval'];
  const saved = keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  globalThis.document = { getElementById: (id) => nodes.get(id) ?? nodes.set(id, node()).get(id), createElement: node };
  globalThis.window = { localStorage: { getItem: (k) => store.get(k) ?? null, setItem() {} }, addEventListener: (t, f) => { listeners[t] = f; } };
  globalThis.setInterval = () => 1;
  try {
    await withServer({ '/api/summary': { running: 1, waiting: 1, attention: [{ id: 's1', label: 'Claude Code · secret title', kind: 'input' }], active: [{ id: 's2', harness: 'claude', label: 'Claude Code · secret-proj', status: 'running' }], limits: [] } }, async () => {
      await import('../web/hud.js');
      await tick();
      const text = () => nodes.get('hud-attention').textContent + nodes.get('hud-active').textContent;
      assert.match(text(), /Agent 1.*waiting for you.*Agent 2.*running/);
      assert.doesNotMatch(text(), /secret/);
      store.set('kulis.curtain', '0'); listeners.storage(); await tick();
      assert.match(text(), /secret title/, 'Curtain off: the labels are back');
      store.set('kulis.curtain', '1'); listeners.storage(); await tick();
      assert.doesNotMatch(text(), /secret/);
    });
  } finally { for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } }
});

test('leak: error texts, config texts and conflict paths are masked in health, models, pricing, replay and the archive', async () => {
  const providerHealth = [{ provider: 'p', errors: 1, lastErrorText: 'secret error' }, { provider: 'q', lastErrorText: null }];
  const health = { version: '1', adapters: [{ id: 'a', state: 'ok', reason: 'fine' }, { id: 'b', state: 'degraded', reason: 'open /x/secret-file' }], providerHealth, history: { state: 'unusable', movedTo: 'history.json.bad-1' } };
  await withServer({
    '/api/health': health, '/api/models': { rows: [{ model: 'm' }], providers: providerHealth },
    '/api/pricing': { models: [], unpriced: [{ model: 'm' }], warnings: ["override ignored: stat '/x/secret'"] },
    '/api/replay': { frames: [{ t: 1, agents: [{ sid: 's', cat: 'edit' }], conflicts: [{ a: 's', b: 'r', path: 'secret.js' }] }] },
    '/api/archive': { days: 30, sessions: [{ h: 'x', project: 'secret-proj', tokens: 3 }] },
  }, async () => {
    const api = createApi({ curtain: on() });
    const got = {};
    for (const p of ['health', 'models', 'pricing', 'replay', 'archive']) got[p] = await api.getJson(`/api/${p}`);
    got.pushed = api.event('health', health);
    assert.doesNotMatch(JSON.stringify(got), /secret/);
    assert.equal(got.health.providerHealth[0].lastErrorText, '[hidden]');
    assert.equal(got.health.providerHealth[1].lastErrorText, null);
    assert.equal(got.health.adapters[0].reason, 'fine');
    assert.equal(got.health.history.movedTo, 'history.json.bad-1');
    assert.deepEqual(got.replay.frames[0].agents, [{ sid: 's', cat: 'edit' }]);
    assert.equal(got.archive.sessions[0].project, 'Project 1');
    assert.equal(got.archive.sessions[0].tokens, 3);
  });
});

test('SSE hello, patch, stats and notify arrive masked; removals and ids survive', () => {
  const api = createApi({ curtain: on() });
  const s = { id: 's1', title: 'secret title', project: 'secret-proj', activity: [{ ts: 1, type: 'tool', text: 'Read secret.js' }] };
  const hello = api.event('hello', { apiVersion: 1, snapshot: { demo: true, sessions: [s], conflicts: [{ a: 's1', b: 's2', path: 'secret.js' }], health: { providerHealth: [{ lastErrorText: 'secret' }] } } });
  const patch = api.event('patch', { sessions: [s, { id: 's2', removed: true }] });
  const stats = api.event('stats', { by: { project: [{ name: 'secret-proj' }] } });
  const note = api.event('notify', { id: 's1', kind: 'permission', title: 'Needs approval', body: 'secret title - Bash' });
  assert.doesNotMatch(JSON.stringify([hello, patch, stats, note]), /secret/);
  assert.equal(hello.snapshot.demo, true);
  assert.equal(hello.snapshot.sessions[0].id, 's1');
  assert.deepEqual(patch.sessions[1], { id: 's2', removed: true });
  assert.equal(note.id, 's1');
  assert.deepEqual(api.event('vault', { rev: 3 }), { rev: 3 });
});
