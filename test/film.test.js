// Pure tests for the session film model: merge, order, context carry, cumulative cost, unpriced handling.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFilm } from '../web/lib/film.js';

test('film: null or empty detail yields null', () => {
  assert.equal(buildFilm(null), null);
  assert.equal(buildFilm({}), null);
  assert.equal(buildFilm({ timeline: [], usage: [] }), null);
  assert.equal(buildFilm({ timeline: [{ ts: 'x', text: 'bad' }], usage: [{ ts: NaN }] }), null);
});

test('film: merges calls and events in time order, clips text and carries context forward', () => {
  const detail = {
    timeline: [
      { ts: 1000, type: 'user', text: 'start' },
      { ts: 3000, type: 'tool', text: 'x'.repeat(250) },
      { ts: 'bad', type: 'tool', text: 'ignored' },
    ],
    usage: [
      { ts: 2000, model: 'claude-sonnet-4-5-20250929', provider: 'anthropic', tokens: { in: 100, out: 20, cacheRead: 300, cacheWrite: 50 }, apiEquivalentUsd: 0.25 },
      { ts: 4000, model: 'mystery-model', provider: 'other', tokens: { in: 500, out: 10, cacheRead: 0, cacheWrite: 0 }, apiEquivalentUsd: null },
      { ts: 5000, tokens: { in: 100, out: 5, cacheRead: 0, cacheWrite: 0 }, apiEquivalentUsd: 0.1 },
    ],
  };
  const film = buildFilm(detail);
  assert.equal(film.frames.length, 5);
  assert.deepEqual(film.frames.map((f) => f.kind), ['event', 'call', 'event', 'call', 'call']);
  assert.equal(film.firstTs, 1000);
  assert.equal(film.lastTs, 5000);
  assert.equal(film.callCount, 3);
  assert.equal(film.eventCount, 2);
  assert.equal(film.peakContext, 500);
  assert.equal(film.unpricedCalls, 1);
  assert.equal(film.totalUsd, 0.35);

  const [, call1, event2, call3, call4] = film.frames;
  assert.equal(call1.type, 'call');
  assert.equal(call1.text, '');
  assert.equal(call1.model, 'claude-sonnet-4-5-20250929');
  assert.equal(call1.provider, 'anthropic');
  assert.equal(call1.in, 100);
  assert.equal(call1.out, 20);
  assert.equal(call1.cacheRead, 300);
  assert.equal(call1.cacheWrite, 50);
  assert.equal(call1.contextTokens, 450);
  assert.equal(call1.apiUsd, 0.25);
  assert.equal(call1.cumUsd, 0.25);
  assert.equal(call1.unpriced, false);

  assert.equal(event2.text.length, 200);
  assert.match(event2.text, /…$/);
  assert.equal(event2.type, 'tool');
  assert.equal(event2.contextTokens, 450);
  assert.equal(event2.cumUsd, 0.25);
  assert.equal(event2.apiUsd, null);

  assert.equal(call3.contextTokens, 500);
  assert.equal(call3.apiUsd, null);
  assert.equal(call3.unpriced, true);
  assert.equal(call3.cumUsd, 0.25, 'one unpriced call does not erase the priced cumulative');
  assert.equal(call4.contextTokens, 100);
  assert.equal(call4.cumUsd, 0.35);
  assert.equal(call4.unpriced, false);
});

test('film: all unpriced calls report totalUsd null and null cumulative until a priced call', () => {
  const film = buildFilm({ usage: [
    { ts: 1, tokens: { in: 10 }, apiEquivalentUsd: null },
    { ts: 2, tokens: { in: 20 }, apiEquivalentUsd: undefined },
    { ts: 3, tokens: { in: 30 }, apiEquivalentUsd: -1 },
  ] });
  assert.equal(film.totalUsd, null);
  assert.equal(film.unpricedCalls, 3);
  assert.equal(film.peakContext, 30);
  assert.ok(film.frames.every((f) => f.unpriced === true && f.apiUsd === null && f.cumUsd === 0));

  const mixed = buildFilm({ timeline: [{ ts: 1, type: 'user', text: 'before' }], usage: [
    { ts: 2, tokens: { in: 10 }, apiEquivalentUsd: 0.5 },
    { ts: 3, tokens: { in: 20 }, apiEquivalentUsd: null },
  ] });
  assert.equal(mixed.frames[0].cumUsd, 0, 'cumulative starts at 0');
  assert.equal(mixed.frames[1].cumUsd, 0.5);
  assert.equal(mixed.frames[2].cumUsd, 0.5);
  assert.equal(mixed.totalUsd, 0.5);
});

test('film: calls sort before events at the same timestamp; missing tokens stay null and zeroed safely', () => {
  const film = buildFilm({
    timeline: [{ ts: 100, type: 'tool', text: 'after' }],
    usage: [{ ts: 100, tokens: null, apiEquivalentUsd: 0 }],
  });
  assert.deepEqual(film.frames.map((f) => f.kind), ['call', 'event']);
  const call = film.frames[0];
  assert.equal(call.contextTokens, null);
  assert.equal(call.in, 0);
  assert.equal(call.out, 0);
  assert.equal(call.apiUsd, 0);
  assert.equal(call.cumUsd, 0);
  assert.equal(film.frames[1].contextTokens, null);
  assert.equal(film.totalUsd, 0);
  assert.equal(film.peakContext, null);
});

test('film: event-only detail has no cost or context; huge payload is bounded to the last 1200 frames', () => {
  const ev = buildFilm({ timeline: [{ ts: 5, type: 'user', text: 'hi' }] });
  assert.equal(ev.totalUsd, null);
  assert.equal(ev.peakContext, null);
  assert.equal(ev.callCount, 0);
  assert.equal(ev.eventCount, 1);
  const many = { timeline: Array.from({ length: 1300 }, (_, i) => ({ ts: i, type: 'tool', text: 't' })) };
  const film = buildFilm(many);
  assert.equal(film.frames.length, 1200);
  assert.equal(film.frames[0].ts, 100);
  assert.equal(film.frames[film.frames.length - 1].ts, 1299);
  assert.equal(film.eventCount, 1300);
});
