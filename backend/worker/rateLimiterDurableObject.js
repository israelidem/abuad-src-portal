/**
 * Rate limiting as a Durable Object.
 *
 * Phase 7 of the Cloudflare migration.
 *
 * ## Why a Durable Object, justified rather than assumed
 *
 * The brief says to use Durable Objects only if the project genuinely requires
 * strongly consistent distributed coordination, and to document why. It does, and
 * the reason is specific rather than architectural taste.
 *
 * Cloudflare's native rate-limiting binding supports periods of **10 or 60 seconds
 * only**. Every limiter this portal uses has a window of 5 minutes, 10 minutes, 15
 * minutes or 1 hour (see config/rateLimitPolicy.js). Not one of them is
 * expressible. The binding is also per-location and eventually consistent, and its
 * own documentation says it is "not to be used as an accurate accounting system" —
 * which is acceptable for a flood shield and not for "10 sign-in attempts per 15
 * minutes".
 *
 * The alternatives were considered and are worse:
 *
 *   KV                Writes cost $5.00/million beyond the 1M included. At ~4.5M
 *                     API requests/month each touching a limiter, that is
 *                     $17-40/month — more than the entire rest of the
 *                     architecture. Also eventually consistent, so two concurrent
 *                     requests can both read "9 attempts" and both be allowed.
 *   D1                Single-threaded per database. Putting a write on the hot path
 *                     of every request would serialise the whole API behind it.
 *   In-process Map    What exists today. There is no process in a Worker, and the
 *                     current implementation only works because the deployment is
 *                     a single instance — which RATE_LIMITS.md:82-91 states
 *                     explicitly as a caveat.
 *
 * A Durable Object gives a single-threaded, strongly consistent counter per key,
 * which is exactly what a rate limiter is. Cost at 10,000 students is under a
 * dollar a month (see 18.3 of the audit).
 *
 * ## Cost control: not every request reaches here
 *
 * A DO request is billed. Routing all ~4.5M monthly API requests through one would
 * be affordable but wasteful, so the design is layered:
 *
 *   1. A WAF rate-limiting rule sheds volumetric floods before a Worker runs at
 *      all. Costs nothing per request.
 *   2. The native binding, with a 60s period, absorbs runaway clients cheaply.
 *   3. This Durable Object enforces the 11 purpose-specific budgets — the ones
 *      whose windows the binding cannot express.
 *
 * ## Sharding
 *
 * One DO instance per `(limiter, identity)` pair, addressed by
 * `idFromName(counterKey(...))`. That is deliberate rather than a single global
 * counter object: a single instance would serialise every rate-limit check in the
 * portal through one thread, turning the limiter into the bottleneck it exists to
 * prevent. Per-key instances are independent and scale with the key space.
 *
 * ## Hibernation and duration billing
 *
 * `check()` reads storage, writes storage and returns. No alarms, no WebSockets, no
 * pending I/O — so the object is eligible for hibernation immediately afterwards
 * and duration is billed only for the milliseconds the handler runs. An
 * implementation that kept an alarm to expire counters would be billed for wall
 * time instead, which is why expiry is computed on read rather than scheduled.
 */

import { applyFixedWindow, LIMITERS, counterKey } from '../src/config/rateLimitPolicy.js';

/**
 * The Durable Object class.
 *
 * Uses the SQLite-backed storage API (`ctx.storage.sql`) rather than the key-value
 * one. Two reasons: SQLite-backed objects are the only ones included in the free
 * tier's duration allowance, and a single row per key with a TTL sweep is cheaper
 * to reason about than a KV entry per key with no way to enumerate.
 */
export class RateLimiter {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;

    /*
     * Created on every construction rather than once at deploy.
     *
     * A Durable Object's storage outlives the isolate but the isolate may be
     * recreated at any time, and there is no migration hook that runs before the
     * first request. `IF NOT EXISTS` on construction is the documented pattern and
     * costs nothing after the first time.
     */
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS counters (
        key          TEXT PRIMARY KEY,
        count        INTEGER NOT NULL,
        window_start INTEGER NOT NULL
      )
    `);
  }

  /**
   * Records a hit and reports whether it is allowed.
   *
   * @param key     the counter key, `limiterName:identity`
   * @param policy  `{ windowMs, limit }`
   * @param now     injectable clock, for tests
   */
  async check(key, policy, now = Date.now()) {
    const rows = this.ctx.storage.sql
      .exec('SELECT count, window_start FROM counters WHERE key = ?', key)
      .toArray();

    const state = rows.length > 0
      ? { count: Number(rows[0].count), windowStart: Number(rows[0].window_start) }
      : null;

    const result = applyFixedWindow(state, now, policy);

    this.ctx.storage.sql.exec(
      `INSERT INTO counters (key, count, window_start) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET count = excluded.count, window_start = excluded.window_start`,
      key,
      result.next.count,
      result.next.windowStart
    );

    return {
      allowed: result.allowed,
      remaining: result.remaining,
      retryAfterSeconds: result.retryAfterSeconds,
      resetAt: result.resetAt,
    };
  }

  /**
   * Removes rows whose window closed long ago.
   *
   * Called opportunistically from `check`, not on a schedule. A DO with an alarm is
   * billed for wall-clock duration; one that sweeps a handful of rows while it is
   * already awake is billed for microseconds. The threshold is deliberately much
   * longer than the longest window (1 hour) so a sweep can never delete a live
   * counter.
   */
  async sweep(now = Date.now(), olderThanMs = 6 * 60 * 60 * 1000) {
    const cutoff = now - olderThanMs;
    this.ctx.storage.sql.exec('DELETE FROM counters WHERE window_start < ?', cutoff);
  }

  /** Diagnostics. Reports counts, never identities. */
  async stats() {
    const [row] = this.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM counters').toArray();
    return { counters: Number(row?.n ?? 0) };
  }

  /**
   * The Worker-facing entry point.
   *
   * Durable Objects are addressed over HTTP even from a Worker in the same
   * account, so this unwraps a JSON body into a method call. Kept minimal: the
   * interesting logic is `applyFixedWindow`, which is pure and tested directly.
   */
  async fetch(request) {
    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'invalid body' }, { status: 400 });
    }

    const { limiter, identity, action = 'check' } = body ?? {};

    if (action === 'stats') {
      return Response.json(await this.stats());
    }

    const policy = LIMITERS[limiter];
    if (!policy) {
      /*
       * An unknown limiter FAILS CLOSED rather than allowing the request.
       *
       * The alternative — treat an unrecognised name as unlimited — means a typo in
       * a limiter name silently removes a rate limit, and the symptom is nothing at
       * all until someone abuses the endpoint. A 400 surfaces it on the first
       * request in development.
       */
      return Response.json({ error: `unknown limiter: ${limiter}` }, { status: 400 });
    }

    if (typeof identity !== 'string' || !identity) {
      return Response.json({ error: 'missing identity' }, { status: 400 });
    }

    const result = await this.check(counterKey(policy.name, identity), policy);

    // 1-in-1000 sweep. Frequent enough that storage cannot grow without bound,
    // rare enough that it is not on the hot path.
    if (Math.random() < 0.001) await this.sweep();

    return Response.json(result);
  }
}
