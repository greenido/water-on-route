const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { OverpassStats, LATENCY_WINDOW } = require('../server/overpassStats');

test('a fresh counter reports nothing rather than zeros it does not know', () => {
  const stats = new OverpassStats({ now: () => 0 });
  const snap = stats.snapshot();
  assert.equal(snap.requests, 0);
  assert.equal(snap.cacheHitRate, null);
  assert.deepEqual(snap.upstream, { misses: 0, avgMs: null, p50Ms: null, p95Ms: null, maxMs: null, window: 0 });
});

test('the hit rate counts every cached answer against the misses', () => {
  const stats = new OverpassStats();
  stats.record({ cache: 'HIT', status: 200, ms: 1 });
  stats.record({ cache: 'HIT', status: 200, ms: 1 });
  stats.record({ cache: 'DISK', status: 200, ms: 3 });
  stats.record({ cache: 'MISS', status: 200, ms: 9000 });
  // Refused before any cache (bad bbox, rate limit): not part of the rate.
  stats.record({ cache: null, status: 400, ms: 0 });

  const snap = stats.snapshot();
  assert.equal(snap.requests, 5);
  assert.deepEqual(snap.byCache, { HIT: 2, DISK: 1, MISS: 1, NONE: 1 });
  assert.deepEqual(snap.byStatus, { 200: 4, 400: 1 });
  assert.equal(snap.cacheHitRate, 0.75);
});

test('upstream timing comes from misses only', () => {
  const stats = new OverpassStats();
  for (const ms of [1000, 2000, 3000, 4000, 30000]) stats.record({ cache: 'MISS', status: 200, ms });
  stats.record({ cache: 'HIT', status: 200, ms: 2 });
  assert.deepEqual(stats.snapshot().upstream, { misses: 5, avgMs: 8000, p50Ms: 3000, p95Ms: 30000, maxMs: 30000, window: 5 });
});

test('the percentile window is bounded, the totals are not', () => {
  const stats = new OverpassStats();
  for (let i = 0; i < LATENCY_WINDOW + 50; i++) stats.record({ cache: 'MISS', status: 200, ms: i });
  const { upstream } = stats.snapshot();
  assert.equal(upstream.window, LATENCY_WINDOW);
  assert.equal(upstream.misses, LATENCY_WINDOW + 50);
  assert.equal(upstream.maxMs, LATENCY_WINDOW + 49);
});

test('the middleware records the response as it finishes', () => {
  let clock = 100;
  const stats = new OverpassStats({ now: () => clock });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers: {},
    getHeader(name) { return this.headers[name]; }
  });
  let nextCalled = false;
  stats.middleware()({}, res, () => { nextCalled = true; });
  assert.ok(nextCalled);
  assert.equal(stats.snapshot().requests, 0, 'nothing until the response finishes');

  clock = 1600;
  res.headers['X-Cache'] = 'MISS';
  res.emit('finish');
  const snap = stats.snapshot();
  assert.equal(snap.requests, 1);
  assert.equal(snap.upstream.avgMs, 1500);
});
