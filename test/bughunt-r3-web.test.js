import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEventLog } from '../web/lib/score.js';
import { modelBars } from '../web/views/weekly.js';

test('X2: keyed same-ms same-text events stay distinct; snapshot (keyed) and timeline dedupe', () => {
  const log = createEventLog();
  log.add('a', [{ ts: 1e12, type: 'tool', text: 'Read a.js', key: 'k1' }, { ts: 1e12, type: 'tool', text: 'Read a.js', key: 'k2' }]);
  assert.equal(log.get('a').length, 2);
  log.add('a', [{ ts: 1e12, type: 'tool', text: 'Read a.js', key: 'k1' }, { ts: 1e12, type: 'tool', text: 'Read a.js', key: 'k2' }]);
  assert.equal(log.get('a').length, 2, 'the same events again');
  // legacy unkeyed snapshot item then keyed twin: still one dot
  const l2 = createEventLog();
  l2.add('a', [{ ts: 5, type: 'tool', text: 'T' }]);
  l2.add('a', [{ ts: 5, type: 'tool', text: 'T', key: 'k' }]);
  assert.equal(l2.get('a').length, 1);
});

test('X3: top-model bars use one measure, an unpriced model does not shrink a priced one', () => {
  const [a, b] = modelBars([{ name: 'a', usd: 12, tokens: 1e6 }, { name: 'b', usd: 0, tokens: 5e6 }], 250);
  assert.equal(b, 250);
  assert.equal(a, 50);
});
