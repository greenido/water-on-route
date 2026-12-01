/**
 * How the Overpass proxy is doing, for the admin page.
 *
 * Counted from outside the handler, as each response finishes: its X-Cache
 * header says where the answer came from, and its status and duration say how
 * it went. A miss's duration is what a rider waited for Overpass, queue
 * included, which is the number that shows whether the caches and fallbacks
 * are earning their keep.
 *
 * In memory only, so it restarts with the machine. It records no boxes, kinds
 * or addresses: nothing about who asked or for where.
 */

/** Durations kept for the percentiles: enough to be steady, small enough to sort. */
const LATENCY_WINDOW = 500;

class OverpassStats {
  /** @param {{now?: () => number}} [options] */
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.startedAt = now();
    this.byCache = {};
    this.byStatus = {};
    this.requests = 0;
    this.missDurations = [];
    this.missTotalMs = 0;
    this.missCount = 0;
    this.missMaxMs = 0;
  }

  /**
   * @param {{cache: string|null, status: number, ms: number}} outcome
   *   cache is the X-Cache header (HIT, DISK, MISS, ...), or null when the
   *   request was refused before reaching a cache
   */
  record({ cache, status, ms }) {
    this.requests++;
    const where = cache || 'NONE';
    this.byCache[where] = (this.byCache[where] || 0) + 1;
    this.byStatus[status] = (this.byStatus[status] || 0) + 1;
    if (where !== 'MISS') return;
    this.missCount++;
    this.missTotalMs += ms;
    if (ms > this.missMaxMs) this.missMaxMs = ms;
    this.missDurations.push(ms);
    if (this.missDurations.length > LATENCY_WINDOW) this.missDurations.shift();
  }

  /** Express middleware for the proxy route: records each response as it finishes. */
  middleware() {
    return (_req, res, next) => {
      const started = this.now();
      res.on('finish', () => {
        this.record({ cache: res.getHeader('X-Cache') || null, status: res.statusCode, ms: this.now() - started });
      });
      next();
    };
  }

  snapshot() {
    const sorted = [...this.missDurations].sort((a, b) => a - b);
    const percentile = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);
    const answered = Object.entries(this.byCache)
      .filter(([where]) => where !== 'NONE')
      .reduce((sum, [, n]) => sum + n, 0);
    const fromCache = answered - (this.byCache.MISS || 0);
    return {
      since: new Date(this.startedAt).toISOString(),
      requests: this.requests,
      byCache: { ...this.byCache },
      byStatus: { ...this.byStatus },
      cacheHitRate: answered ? fromCache / answered : null,
      upstream: {
        misses: this.missCount,
        avgMs: this.missCount ? Math.round(this.missTotalMs / this.missCount) : null,
        p50Ms: percentile(0.5),
        p95Ms: percentile(0.95),
        maxMs: this.missCount ? this.missMaxMs : null,
        window: sorted.length
      }
    };
  }
}

module.exports = { OverpassStats, LATENCY_WINDOW };
