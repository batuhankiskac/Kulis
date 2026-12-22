// AC18 docs presence and required sections.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => { assert.ok(existsSync(join(repo, f)), `${f} exists`); return readFileSync(join(repo, f), 'utf8'); };

test('AC18 docs/ADAPTERS.md documents the adapter contract', () => {
  const t = read('docs/ADAPTERS.md');
  for (const w of ['detect', 'discover', 'parse', 'absent', 'degraded']) assert.match(t, new RegExp(w), w);
  assert.match(t, /antigravity|agy/i);
  assert.match(t, /TODO/);
  assert.match(t, /guardTable|assertReadable/);
});

test('AC18 docs/PROTOCOL.md documents SSE protocol v1', () => {
  const t = read('docs/PROTOCOL.md');
  for (const w of ['/api/events', '/api/snapshot', '/api/stats', '/api/health', '/api/pricing', 'apiVersion', 'hello', 'patch', 'stats', 'notify', 'health', 'seq', 'heartbeat']) assert.ok(t.includes(w), w);
  assert.match(t, /405/);
  assert.match(t, /403/);
  // A26: every new endpoint and field is documented.
  for (const w of ['/api/projects', '/api/search', '/api/replay', '/api/provider-status', 'conflicts', 'stuck', 'planning', 'ageMs', 'source', 'projectedFullAt', 'truncated', 'frames', 'live', 'network', 'net', 'alerts', 'claudeAuth', 'tokenState', 'write_failed']) assert.ok(t.includes(w), `PROTOCOL.md mentions ${w}`);
  assert.match(t, /openrouter/i);
});

test('A26 docs/ADAPTERS.md documents tool.files, tool.sig, tool_error and branch', () => {
  const t = read('docs/ADAPTERS.md');
  for (const w of ['tool.files', 'tool.sig', 'tool_error', 'branch']) assert.ok(t.includes(w), w);
});

test('AC18 LICENSE is MIT', () => {
  const t = read('LICENSE');
  assert.match(t, /MIT License/);
  assert.match(t, /Permission is hereby granted, free of charge/);
  assert.match(t, /Copyright \(c\) \d{4}/);
});

test('docs cover Brain, Setup status, Pipeline progress and the sections', () => {
  const t = read('README.md');
  for (const w of ['**Brain.**', '**Setup status.**', '**Pipeline progress.**', '**Sections.**']) assert.ok(t.includes(w), `README feature ${w}`);
  // Configuration: the --vault flag and the vault.json keys.
  const cfg = t.slice(t.search(/^##\s+Configuration/m), t.search(/^##\s+Pricing/m));
  for (const w of ['--vault <path>', 'vault.json', '"path"', 'hidePrivate']) assert.ok(cfg.includes(w), `config mentions ${w}`);
  // Privacy: every new read, the courtesy filter and the caps.
  const priv = t.slice(t.search(/^##\s+Privacy/m), t.search(/^##\s+Architecture/m));
  for (const w of ['notes vault', 'installed_plugins.json', 'team.js', 'PATH', 'journal.jsonl', 'phase titles', 'courtesy filter', 'not a security boundary', '1 MB', '8 MB', '20,000', 'never imported or run']) assert.ok(priv.toLowerCase().includes(w.toLowerCase()), `privacy mentions ${w}`);
});

test('PROTOCOL.md documents the setup and vault endpoints, the vault SSE event, progress and the out() exception', () => {
  const t = read('docs/PROTOCOL.md');
  for (const w of ['/api/setup', '/api/vault', '/api/vault/index', '/api/vault/note', '/api/vault/file', '`vault`', '{rev}', 'progress', 'subagents', 'No `out()` redaction', 'no-store', 'default-src \'none\'', '413']) assert.ok(t.includes(w), `PROTOCOL.md mentions ${w}`);
  assert.match(t, /no percentage/i);
});

test('ADAPTERS.md documents the plan sources', () => {
  const t = read('docs/ADAPTERS.md');
  for (const w of ['mcp__ccd_turn__update_plan', 'mcp__ccd_turn__wrap_up', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'journal.jsonl', 'meta.phases', 'never imported', 'Codex and oh-my-pi emit no plans']) assert.ok(t.includes(w), `ADAPTERS.md mentions ${w}`);
});

// ---- AC21 (spec-derived checks, phrasing-tolerant) -------------------------------------------------------
test('AC21 README features cover Brain, Setup status, Pipeline progress and the sections', () => {
  const t = read('README.md');
  for (const w of [/\bBrain\b/, /setup status/i, /pipeline progress/i, /\bsections\b/i]) assert.match(t, w, String(w));
});

test('AC21 README configuration table covers vault.json (path, hidePrivate) and --vault', () => {
  const t = read('README.md');
  const rows = t.split('\n').filter((l) => /^\s*\|/.test(l));
  assert.ok(rows.some((l) => l.includes('vault.json')), 'a table row for vault.json');
  assert.ok(rows.some((l) => l.includes('--vault')), 'a table row for --vault');
  const vrow = rows.filter((l) => /vault/.test(l)).join('\n');
  assert.match(vrow, /hidePrivate/);
  assert.match(vrow, /\bpath\b/);
});

test('AC21 README privacy section covers the vault, plugin list, team link, PATH stat, journal and script meta', () => {
  const t = read('README.md');
  const priv = t.slice(t.search(/^#{1,4}\s+.*privacy/im));
  for (const w of ['installed_plugins.json', 'team.js', 'PATH', 'hidePrivate']) assert.ok(priv.includes(w), `privacy mentions ${w}`);
  assert.match(priv, /vault/i);
  assert.match(priv, /journal/i);
  assert.match(priv, /phase titles?/i);
  assert.match(priv, /courtesy/i);
  assert.match(priv, /not a security boundary|no security boundary|isn't a security boundary/i);
  assert.match(priv, /\bstat\b/i, 'the PATH lookup is a stat, not an execution');
  assert.match(priv, /1 ?MB/i);
  assert.match(priv, /8 ?MB/i);
  assert.match(priv, /20,?000/);
});

test('AC21 PROTOCOL.md documents the five endpoints, the vault SSE event, progress and the out() exception', () => {
  const t = read('docs/PROTOCOL.md');
  for (const w of ['/api/setup', '/api/vault', '/api/vault/index', '/api/vault/note', '/api/vault/file']) assert.ok(t.includes(w), w);
  assert.match(t, /SSE[^\n]*vault|vault[^\n]*SSE|event[^\n]*vault/i);
  assert.match(t, /\{\s*rev\s*\}/);
  assert.match(t, /\bprogress\b/);
  assert.match(t, /out\(\)/);
  assert.match(t, /no-?store/i);
});

test('AC21 ADAPTERS.md documents every plan source and that Codex and omp emit no plan', () => {
  const t = read('docs/ADAPTERS.md');
  for (const w of ['update_plan', 'wrap_up', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'journal.jsonl']) assert.ok(t.includes(w), w);
  assert.match(t, /\bmeta\b/i);
  assert.match(t, /codex[\s\S]{0,300}(no plan|emit no|not emit|never emit)/i);
  assert.match(t, /omp|oh-my-pi/i);
});
