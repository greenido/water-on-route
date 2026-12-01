/**
 * One gate in front of Overpass for the whole server.
 *
 * Overpass hands out a couple of query slots per IP address, and every rider
 * reaches it through this server's one address. The browser caps itself at two
 * requests per search, but three riders each searching water, refill and coffee
 * could still put eighteen queries in flight from here, and most came back 429.
 *
 * So upstream queries run at most `maxConcurrent` at a time, server-wide, and
 * the rest wait their turn. A request for a key that is already being fetched
 * does not queue at all: it waits for that answer. Everyone asks for the same
 * fixed grid squares, so riders loading the same event route share one query.
 *
 * Waiting counts against the request's time budget. One that has waited so
 * long there is no point asking any more is refused as busy, which the browser
 * retries, rather than started late and cut off.
 */

/** err.code when the gate turns a request away. The proxy answers it with 503. */
const GATE_BUSY = 'OVERPASS_GATE_BUSY';

const busyError = (message) => Object.assign(new Error(message), { code: GATE_BUSY });

class OverpassGate {
  /**
   * @param {object} [options]
   * @param {number} [options.maxConcurrent] upstream queries in flight at once
   * @param {number} [options.maxQueue] queries allowed to wait; past it, refuse
   * @param {number} [options.minBudgetMs] refuse a query left with less than this
   * @param {() => number} [options.now]
   */
  constructor({ maxConcurrent = 2, maxQueue = 100, minBudgetMs = 5000, now = Date.now } = {}) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.maxQueue = Math.max(0, maxQueue);
    this.minBudgetMs = minBudgetMs;
    this.now = now;
    this.active = 0;
    this.waiting = [];
    this.inFlight = new Map();
    this.coalesced = 0;
    this.refused = 0;
  }

  /**
   * Run fn for key, or join the run already going for it.
   *
   * @template T
   * @param {string} key
   * @param {number} budgetMs time the caller has, from now
   * @param {(remainingMs: number) => Promise<T>} fn the upstream query, given
   *   what is left of the budget once it gets a slot
   * @returns {Promise<T>}
   * @throws an error with code GATE_BUSY when the queue is full or the budget
   *   ran out while waiting
   */
  run(key, budgetMs, fn) {
    const running = this.inFlight.get(key);
    if (running) {
      this.coalesced++;
      return running;
    }
    const promise = this.#schedule(budgetMs, fn).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, promise);
    return promise;
  }

  async #schedule(budgetMs, fn) {
    const deadline = this.now() + budgetMs;
    if (this.active >= this.maxConcurrent) {
      if (this.waiting.length >= this.maxQueue) {
        this.refused++;
        throw busyError('Too many Overpass queries waiting');
      }
      await new Promise((resolve) => this.waiting.push(resolve));
    } else {
      this.active++;
    }
    // The slot is ours from here: it was taken above, or handed over by #release.
    try {
      const remainingMs = deadline - this.now();
      if (remainingMs < this.minBudgetMs) {
        this.refused++;
        throw busyError('Waited too long for an Overpass slot');
      }
      return await fn(remainingMs);
    } finally {
      this.#release();
    }
  }

  #release() {
    const next = this.waiting.shift();
    // Hand the slot straight to the next in line, so a new arrival cannot jump it.
    if (next) next();
    else this.active--;
  }

  stats() {
    return {
      active: this.active,
      waiting: this.waiting.length,
      inFlight: this.inFlight.size,
      coalesced: this.coalesced,
      refused: this.refused
    };
  }
}

module.exports = { OverpassGate, GATE_BUSY };
