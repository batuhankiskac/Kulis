// Pure model tests for the mini HUD plus static checks on its page/assets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hudModel } from '../web/lib/hud.js';

const T0 = 1_700_000_000_000;

test('hudModel tolerates missing and malformed summaries', () => {
  for (const bad of [undefined, null, {}, 'nope', 42, { limits: 'x', attention: null, active: 7 }]) {
    const m = hudModel(bad);
    assert.equal(m.running, 0);
    assert.equal(m.waiting, 0);
    assert.equal(m.todayUsd, null);
    assert.equal(m.todayText, '—');
    assert.equal(m.worst, null);
    assert.deepEqual(m.attention, []);
    assert.deepEqual(m.active, []);
    assert.deepEqual(m.limits, []);
  }
});

test('hudModel formats today cost and counts', () => {
  const m = hudModel({ running: 3, waiting: 1.9, today: { apiEquivalentUsd: 1.236, billedUsd: 0, tokens: 10 } }, T0);
  assert.equal(m.running, 3);
  assert.equal(m.waiting, 1);
  assert.equal(m.todayUsd, 1.236);
  assert.equal(m.todayText, '$1.24');
  assert.equal(hudModel({ today: { apiEquivalentUsd: 0 } }).todayText, '$0.00');
  assert.equal(hudModel({ today: { apiEquivalentUsd: -5 } }).todayText, '$0.00');
});

test('hudModel marks unpriced today as unpriced, never zero', () => {
  const m = hudModel({ today: { apiEquivalentUsd: null, billedUsd: null, tokens: 12 } }, T0);
  assert.equal(m.todayUsd, null);
  assert.equal(m.todayText, 'unpriced');
});

test('hudModel rounds percentages and assigns limit levels', () => {
  const limits = [
    { id: 'claude', label: 'Claude · 5h', usedPct: 79.6, estimated: false, resetsAt: T0 + 2 * 3600_000 },
    { id: 'codex', label: 'Codex · weekly', usedPct: 95.2, estimated: true },
    { id: 'x', usedPct: 84.4 },
    { label: 'malformed', usedPct: 'oops' },
    null,
  ];
  const m = hudModel({ limits }, T0);
  assert.equal(m.limits.length, 3);
  const [a, b, c] = m.limits;
  assert.equal(a.label, 'Claude · 5h');
  assert.equal(a.usedPct, 80);
  assert.equal(a.level, 'ok', 'the level follows the reading (79.6), not the rounded figure');
  assert.equal(a.estimated, false);
  assert.match(a.text, /^80%/);
  assert.match(a.text, /resets in 2h/);
  assert.equal(b.usedPct, 95);
  assert.equal(b.level, 'crit');
  assert.equal(b.estimated, true);
  assert.equal(c.label, 'x');
  assert.equal(c.usedPct, 84);
  assert.equal(c.level, 'warn');
});

test('hudModel picks the fullest valid limit as worst and drops worst without readings', () => {
  const now = T0;
  const m = hudModel({
    limits: [
      { label: 'A', usedPct: 40 },
      { label: 'B', usedPct: 96, resetsAt: now + 60_000 },
      { label: 'C', usedPct: 90 },
    ],
  }, now);
  assert.deepEqual(m.worst, { label: 'B', usedPct: 96, pctText: '96%', estimated: false, level: 'crit', resetsAt: now + 60_000 });
  assert.equal(hudModel({ limits: [{ label: 'A', usedPct: null }] }).worst, null);
  assert.equal(hudModel({ limits: [] }).worst, null);
  assert.equal(hudModel({ limits: [{ label: 'Low', usedPct: 20 }] }).worst.level, 'ok');
  assert.equal(hudModel({ limits: [{ label: 'Edge', usedPct: 80 }] }).worst.level, 'warn');
  assert.equal(hudModel({ limits: [{ label: 'Edge', usedPct: 95 }] }).worst.level, 'crit');
});

test('hudModel maps attention kinds and falls back for unknown ones', () => {
  const m = hudModel({
    attention: [
      { id: 's1', label: 'repo-one', kind: 'input' },
      { id: 's2', label: 'repo-two', kind: 'permission' },
      { id: 's3', label: 'repo-three', kind: 'stalled' },
      { id: 's4', kind: 'mystery' },
      null,
    ],
  });
  assert.deepEqual(m.attention.map((a) => a.kindText), ['waiting for you', 'needs approval', 'gone quiet', 'needs you']);
  assert.equal(m.attention[0].id, 's1');
  assert.equal(m.attention[0].label, 'repo-one');
  assert.equal(m.attention[3].label, 's4');
});

test('hudModel maps active agents and tolerates missing fields', () => {
  const m = hudModel({
    active: [
      { id: 'a1', harness: 'claude', label: 'project-x', status: 'running' },
      { id: 'a2', harness: 'omp' },
      { harness: 'codex', label: 'no id', status: 'waiting' },
      null,
      'bad',
    ],
  });
  assert.equal(m.active.length, 3);
  assert.deepEqual(m.active[0], { id: 'a1', harness: 'claude', label: 'project-x', status: 'running' });
  assert.equal(m.active[1].label, 'oh-my-pi');
  assert.equal(m.active[1].status, 'active');
  assert.equal(m.active[2].id, '');
  assert.equal(m.active[2].label, 'no id');
  assert.deepEqual(hudModel({}).active, []);
});

test('hud page references only local assets and has no inline script or style', () => {
  const html = readFileSync(new URL('../web/hud.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /https?:\/\/|(?<![\w-])\/\/(?![\w-])/i);
  assert.doesNotMatch(html, /<style[\s>]/i);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.match(html, /<link[^>]+rel="stylesheet"[^>]+href="hud\.css"/);
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][0], /type="module"/);
  assert.match(scripts[0][0], /src="hud\.js"/);
  assert.equal(scripts[0][1].trim(), '');
  for (const id of ['hud-today', 'hud-running', 'hud-waiting', 'hud-worst', 'hud-attention', 'hud-active']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
});

test('hud assets stay free of inline HTML sinks and external URLs', () => {
  const js = readFileSync(new URL('../web/hud.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../web/hud.css', import.meta.url), 'utf8');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(js + css, /https?:\/\//i);
  assert.match(css, /rgba\(16,\s*13,\s*22,\s*\.92\)/);
  assert.match(css, /html,\s*body\s*\{[^}]*background:\s*transparent/);
});

test('hudModel writes money and percentages like the rest of the UI', () => {
  assert.equal(hudModel({ today: { apiEquivalentUsd: 0.00001 } }).todayText, '<$0.0001');
  assert.equal(hudModel({ today: { apiEquivalentUsd: 1234.5 } }).todayText, '$1,234.50');
  assert.equal(hudModel({ limits: [{ label: 'A', usedPct: 99.6 }] }).worst.pctText, '>99%');
});
