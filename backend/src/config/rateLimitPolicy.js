/**
 * The 11 rate limiters, as data.
 *
 * Phase 7 of the Cloudflare migration.
 *
 * ## Why this file exists
 *
 * `middleware/rateLimiter.js` declares the limiters by calling `rateLimit()` from
 * `express-rate-limit`, which couples the *policy* (what the limits are) to the
 * *mechanism* (an Express middleware with an in-process Map). The policy has to
 * survive the Workers port; the mechanism cannot, because there is no process to
 * hold the Map.
 *
 * Separating them means the numbers are declared once and consumed twice — by the
 * Express middleware today and by the Durable Object tomorrow — so a limit cannot
 * silently differ between the two deployments during a phased cutover. That is the
 * failure this file is written to prevent: a student throttled at 20 comments on
 * one path and 100 on the other, depending on which backend served them.
 *
 * ## Why the native Cloudflare binding cannot be used
 *
 * Cloudflare's rate-limiting binding supports periods of **10 or 60 seconds
 * only**, and its counters are per-location, eventually consistent, and documented
 * as "not to be used as an accurate accounting system".
 *
 * Every window below is 5 minutes, 10 minutes, 15 minutes or 1 hour. None of them
 * is expressible. So a Durable Object is *required* to preserve the existing
 * semantics, not merely preferred — which is the justification the brief asks for
 * before a Durable Object is introduced.
 *
 * ## Keying
 *
 * `identity` keys on the authenticated user, falling back to a token hash, then to
 * an IP bucket. `ip` keys on the address alone. The distinction matters more here
 * than it looks: ABUAD students browse from campus WiFi behind a handful of NATs,
 * so an IP bucket is really a "few thousand students" bucket, and using one for
 * anything a student does routinely would throttle a whole hall for one person's
 * activity. See the reasoning in middleware/rateLimiter.js:10-15.
 *
 * The three `ip`-keyed limiters are the ones where that trade is deliberate:
 * signup, email check and crash reports all happen before there is a session to
 * key on.
 */

/**
 * @typedef {object} LimiterPolicy
 * @property {string} name      stable identifier, used in logs and as the DO key prefix
 * @property {number} windowMs
 * @property {number} limit
 * @property {'identity'|'ip'} keyBy
 * @property {string} message   shown to the throttled caller
 * @property {string} why       why these numbers, for whoever changes them next
 */

/** @type {Record<string, LimiterPolicy>} */
export const LIMITERS = {
  api: {
    name: 'api',
    windowMs: 15 * 60 * 1000,
    limit: 600,
    keyBy: 'identity',
    message: 'Too many requests. Please slow down and try again shortly.',
    why:
      'A backstop, not the real defence. 600/15min is ~40/min sustained, far above ' +
      'a genuinely busy student (dashboard, list, detail view and notification ' +
      'polls add up) and low enough to blunt a scripted flood. Keyed by session so ' +
      'campus NAT does not turn it into a shared quota.',
  },

  auth: {
    name: 'auth',
    windowMs: 15 * 60 * 1000,
    limit: 10,
    keyBy: 'ip',
    message: 'Too many attempts. Please wait a few minutes before trying again.',
    why:
      'Signup, where there is no session to key on. IP-keyed and therefore shared ' +
      'across a NAT, which is why Turnstile rather than a lower limit is the right ' +
      'answer to credential stuffing here.',
  },

  'auth.delete-account': {
    name: 'auth.delete-account',
    windowMs: 60 * 60 * 1000,
    limit: 3,
    keyBy: 'identity',
    message: 'Too many account deletion attempts. Please try again later.',
    why:
      'Account deletion is rare and irreversible. Three attempts per hour is a ' +
      'small safety budget for retries while bounding repeated destructive calls.',
  },

  'auth.check-email': {
    name: 'auth.check-email',
    windowMs: 15 * 60 * 1000,
    limit: 40,
    keyBy: 'ip',
    message: 'Too many checks. Please wait a few minutes.',
    why:
      'Bounds email enumeration. Higher than the signup limit because the signup ' +
      'form calls it on blur, so a student correcting a typo legitimately hits it ' +
      'several times.',
  },

  'ticket.create': {
    name: 'ticket.create',
    windowMs: 60 * 60 * 1000,
    limit: 15,
    keyBy: 'identity',
    message: 'You have submitted several reports recently. Please wait before submitting another.',
    why:
      '15/hour matches a genuine reporting burst during a campus incident — one ' +
      'student filing several related complaints — while making a spam run visible.',
  },

  interaction: {
    name: 'interaction',
    windowMs: 5 * 60 * 1000,
    limit: 60,
    keyBy: 'identity',
    message: 'Too many actions. Please wait a moment.',
    why: 'Votes, ratings and reopens. Cheap operations, so the limit is generous.',
  },

  'comment.create': {
    name: 'comment.create',
    windowMs: 5 * 60 * 1000,
    limit: 20,
    keyBy: 'identity',
    message: 'You are commenting very quickly. Please wait a moment.',
    why:
      '20 per 5 minutes = 4/min. Worth noting because LOAD_TESTING.md derives a ' +
      'demand of ~833 comments/sec from "10 comments/min", which this limit makes ' +
      'impossible — the real ceiling is ~333/sec, below the measured ~470/sec ' +
      'moderation throughput.',
  },

  notification: {
    name: 'notification',
    windowMs: 5 * 60 * 1000,
    limit: 150,
    keyBy: 'identity',
    message: 'Too many notification requests. Please wait a moment.',
    why:
      'The bell polls once a minute per tab, so a student with several tabs open ' +
      'legitimately generates a lot. 150/5min accommodates that. The way to reduce ' +
      'this traffic is the shared store in the frontend, not a lower limit.',
  },

  upload: {
    name: 'upload',
    windowMs: 15 * 60 * 1000,
    limit: 30,
    keyBy: 'identity',
    message: 'Too many uploads. Please wait a few minutes.',
    why:
      'The strictest authenticated budget, and correctly so: each authorisation is ' +
      'a licence to write up to 5 MB into object storage.',
  },

  'feedback.create': {
    name: 'feedback.create',
    windowMs: 60 * 60 * 1000,
    limit: 10,
    keyBy: 'identity',
    message: 'You have sent a lot of feedback recently. Please try again later.',
    why:
      'Mirrors the daily database-counted cap in the handler, which survives a ' +
      'deploy where this does not.',
  },

  'admin.write': {
    name: 'admin.write',
    windowMs: 5 * 60 * 1000,
    limit: 100,
    keyBy: 'identity',
    message: 'Too many administrative changes. Please wait a moment.',
    why:
      'Not about distrusting admins: it caps the blast radius of a stolen ' +
      'privileged session and stops a looping script rewriting portal-wide config ' +
      'hundreds of times.',
  },

  'client.error': {
    name: 'client.error',
    windowMs: 10 * 60 * 1000,
    limit: 20,
    keyBy: 'ip',
    message: 'Too many error reports.',
    why:
      'Crash reports arrive from signed-out visitors, so IP-keyed. The frontend ' +
      'already caps itself at 3 per mounted boundary; this bounds a hostile client.',
  },
};

/** Every policy, for iteration. */
export const ALL_LIMITERS = Object.values(LIMITERS);

/**
 * Fixed-window counting, extracted as a pure function.
 *
 * ## Why fixed rather than sliding
 *
 * A sliding window is more accurate and was rejected. `express-rate-limit`'s
 * MemoryStore uses a fixed window anchored to the first request for a key, and the
 * point of this exercise is that a student sees the *same* behaviour whichever
 * backend serves them during a phased cutover. Changing the algorithm at the same
 * time as changing the platform would make any difference in throttling
 * impossible to attribute.
 *
 * The known cost of a fixed window is boundary bursting: up to 2x the limit across
 * two adjacent windows. That is already true of the current implementation, so it
 * is a property being preserved rather than introduced. A sliding window is a
 * later, separate change with its own before-and-after.
 *
 * @param state   `{ count, windowStart }` or null for a first request
 * @param now     epoch ms
 * @param policy  the limiter
 * @returns `{ allowed, remaining, retryAfterSeconds, next }`
 */
export const applyFixedWindow = (state, now, { windowMs, limit }) => {
  const expired = !state || now - state.windowStart >= windowMs;

  const windowStart = expired ? now : state.windowStart;
  const count = (expired ? 0 : state.count) + 1;

  const allowed = count <= limit;
  const resetAt = windowStart + windowMs;

  return {
    allowed,
    /*
     * Never negative. A blocked request still increments the counter — that is how
     * `express-rate-limit` behaves and it is the property that makes a sustained
     * flood keep the window open rather than letting the attacker back in every
     * `windowMs` — but reporting "-14 remaining" in a header would be nonsense.
     */
    remaining: Math.max(0, limit - count),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((resetAt - now) / 1000)),
    resetAt,
    next: { count, windowStart },
  };
};

/**
 * The storage key for one caller against one limiter.
 *
 * Namespaced by limiter so exhausting the comment budget does not affect the
 * upload budget — they are separate policies and must be separate counters.
 */
export const counterKey = (limiterName, identityKey) => `${limiterName}:${identityKey}`;
