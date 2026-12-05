// AC18 docs presence and required sections.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => { assert.ok(existsSync(join(repo, f)), `${f} exists`); return readFileSync(join(repo, f), 'utf8'); };
const headings = (t) => [...t.matchAll(/^#{1,4}\s+(.+)$/gm)].map((m) => m[1].toLowerCase());
const hasHeading = (t, re) => headings(t).some((h) => re.test(h));

test('AC18 README has the required sections', () => {
  const t = read('README.md');
  assert.ok(t.length > 1500, 'README is substantial');
  assert.match(t, /kulis/i);
  assert.ok(hasHeading(t, /quick\s*start|getting started/), 'quickstart');
  assert.ok(hasHeading(t, /config/), 'config');
  assert.ok(hasHeading(t, /pricing/), 'pricing');
  assert.ok(hasHeading(t, /privacy/), 'privacy');
  assert.ok(hasHeading(t, /adapter/), 'adapter authoring');
  assert.match(t, /npm start/);
  assert.match(t, /npm run demo/);
  assert.match(t, /4317/);
  assert.match(t, /^\s*\|.*\|\s*$\n^\s*\|[\s:|-]*-[\s:|-]*\|/m, 'config table');
  for (const flag of ['--port', '--idle-ms', '--finish-ms', '--no-notify', '--demo', '--show-paths']) assert.ok(t.includes(flag), flag);
  assert.match(t, /no (outbound )?network|never (makes|sends)|no telemetry/i);
  assert.match(t, /pricing\.json/);
  assert.match(t, /read-only|readonly|never (write|modif)/i);
  assert.match(t, /```[a-z]*\n[\s\S]*?detect[\s\S]*?discover[\s\S]*?parse[\s\S]*?```/, 'minimal adapter code block');
});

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
});

test('AC18 LICENSE is MIT', () => {
  const t = read('LICENSE');
  assert.match(t, /MIT License/);
  assert.match(t, /Permission is hereby granted, free of charge/);
  assert.match(t, /Copyright \(c\) \d{4}/);
});

test('AC18 package.json wires start, demo and test', { skip: !existsSync(join(repo, 'package.json')) && 'package.json not present yet (integration file)' }, () => {
  const p = JSON.parse(read('package.json'));
  assert.equal(p.type, 'module');
  assert.match(p.scripts.start, /bin\/kulis\.js/);
  assert.match(p.scripts.demo, /--demo/);
  assert.match(p.scripts.test, /node --test/);
  assert.ok(!p.dependencies || Object.keys(p.dependencies).length === 0, 'zero runtime deps');
  assert.match(p.engines?.node ?? '', /24/);
  assert.ok(existsSync(join(repo, 'bin/kulis.js')));
});
