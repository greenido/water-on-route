const test = require('node:test');
const assert = require('node:assert/strict');

const { OverpassGate, GATE_BUSY } = require('../server/overpassGate');

/** A query that finishes when the test says so. */
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setImmediate(r));

test('no more than maxConcurrent queries run at once', async () => {
  const gate = new OverpassGate({ maxConcurrent: 2 });
  const jobs = [deferred(), deferred(), deferred()];
  let running = 0;
  let peak = 0;
  const results = jobs.map((job, i) => gate.run(`k${i}`, 60000, async () => {
    running++;
    peak = Math.max(peak, running);
    try { return await job.promise; } finally { running--; }
  }));

  await tick();
  assert.equal(running, 2, 'the third waits');
  assert.equal(gate.stats().waiting, 1);

  jobs[0].resolve('a');
  await tick();
  assert.equal(running, 2, 'the third takes the freed slot');
  jobs[1].resolve('b');
  jobs[2].resolve('c');
  assert.deepEqual(await Promise.all(results), ['a', 'b', 'c']);
  assert.equal(peak, 2);
  assert.deepEqual(gate.stats(), { active: 0, waiting: 0, inFlight: 0, coalesced: 0, refused: 0 });
});

test('a request for a key already being fetched shares that answer', async () => {
  const gate = new OverpassGate({ maxConcurrent: 2 });
  const job = deferred();
  let calls = 0;
  const fn = async () => { calls++; return job.promise; };

  const first = gate.run('water:1', 60000, fn);
  const second = gate.run('water:1', 60000, fn);
  job.resolve('xml');

  assert.equal(await first, 'xml');
  assert.equal(await second, 'xml');
  assert.equal(calls, 1);
  assert.equal(gate.stats().coalesced, 1);
});

test('a shared failure reaches everyone waiting on it, and the key can be asked again', async () => {
  const gate = new OverpassGate();
  const job = deferred();
  const first = gate.run('k', 60000, () => job.promise);
  const second = gate.run('k', 60000, () => job.promise);
  job.reject(new Error('upstream down'));

  await assert.rejects(first, /upstream down/);
  await assert.rejects(second, /upstream down/);
  assert.equal(await gate.run('k', 60000, async () => 'fresh'), 'fresh');
});

test('a full queue is refused at once as busy', async () => {
  const gate = new OverpassGate({ maxConcurrent: 1, maxQueue: 1 });
  const job = deferred();
  const running = gate.run('a', 60000, () => job.promise);
  const queued = gate.run('b', 60000, async () => 'b');

  await assert.rejects(gate.run('c', 60000, async () => 'c'), (err) => err.code === GATE_BUSY);
  job.resolve('a');
  assert.equal(await running, 'a');
  assert.equal(await queued, 'b');
  assert.equal(gate.stats().refused, 1);
});

test('waiting counts against the budget, and a request left too little is refused', async () => {
  let now = 0;
  const gate = new OverpassGate({ maxConcurrent: 1, minBudgetMs: 5000, now: () => now });
  const job = deferred();
  const running = gate.run('a', 60000, () => job.promise);

  let remainingForB = null;
  const b = gate.run('b', 30000, async (remainingMs) => {
    remainingForB = remainingMs;
    now = 27000; // b's own query takes seven seconds
    return 'b';
  });
  const c = gate.run('c', 30000, async () => 'c');

  now = 20000;
  job.resolve('a');
  await running;
  assert.equal(await b, 'b');
  assert.equal(remainingForB, 10000, 'twenty of its thirty seconds went on waiting');

  // c has 3 s of its 30 left by the time b is done.
  await assert.rejects(c, (err) => err.code === GATE_BUSY);
  assert.equal(gate.stats().active, 0, 'a refused request gives its slot back');
});
