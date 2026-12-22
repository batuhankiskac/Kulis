// Hygiene of the browser code: no HTML-injection API and no request that leaves the local server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const web = join(import.meta.dirname, '..', 'web');
const files = readdirSync(web, { recursive: true }).map(String).filter((f) => f.endsWith('.js'));
const code = (f) => readFileSync(join(web, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

test('web modules exist and use no HTML-injection API beyond the escaped search snippet', () => {
  assert.ok(files.length > 10, `found ${files.length} modules`);
  // The one exception: search snippets, which highlight() escapes before it adds <mark>.
  const hits = files.flatMap((f) => code(f).split('\n').filter((l) => /innerHTML|outerHTML|insertAdjacentHTML|document\.write\b/.test(l)));
  assert.equal(hits.length, 1, hits.join('\n'));
  assert.match(hits[0], /innerHTML = highlight\(/);
});

test('web modules open no socket and never fetch an absolute URL', () => {
  assert.deepEqual(files.filter((f) => /\bnew\s+WebSocket\b|XMLHttpRequest|sendBeacon|fetch\(\s*['"`](https?:)?\/\//.test(code(f))), []);
});
