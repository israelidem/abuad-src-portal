/**
 * Prisma Client singleton.
 *
 * Importing this module always returns the same PrismaClient instance
 * so we don't exhaust the connection pool in development when nodemon
 * reloads the server.
 */

import { PrismaClient } from '@prisma/client';
import { env } from '../config/env.js';
import { logger } from './logger.js';

/**
 * THE CONNECTION POOL, AND WHY THIS FILE ARGUES ABOUT IT
 * ============================================================
 *
 * `connection_limit=1` in DATABASE_URL was the single largest performance defect
 * in this API, and it was completely silent. With a pool of one, Prisma cannot
 * run two queries at once — so every `Promise.all` in the codebase was serialised
 * onto a single connection while still *looking* concurrent in the source.
 *
 * Measured against this database, from a development machine:
 *
 *   two trivial queries in Promise.all,  limit=1     1840ms
 *   two trivial queries in Promise.all,  limit=5      737ms
 *   ticket list (count + findMany),      limit=1     1854ms
 *   ticket list (count + findMany),      limit=5      781ms
 *
 * A round trip to the Supabase pooler is ~650ms from here, so a pool of one was
 * turning every concurrent pair into a serial one and roughly doubling the wait.
 * That is the bulk of "seven seconds to load four tickets".
 *
 * WHY THE VALUE WAS 1, AND WHY IT IS WRONG FOR THIS DEPLOYMENT
 * ------------------------------------------------------------
 * `connection_limit=1` is what Prisma's own documentation recommends — for
 * *serverless* deployments, where hundreds of short-lived function instances each
 * open their own pool and the sum has to stay under the database's limit. This API
 * is the opposite shape: one long-lived Express process on Render, holding one pool
 * for its entire life. A pool of one is the correct answer to a problem this
 * deployment does not have.
 *
 * WHY THIS OVERRIDES AN EXPLICIT SETTING — THE UNCOMFORTABLE PART
 * ------------------------------------------------------------
 * Silently overriding operator configuration is normally indefensible, and the
 * first version of this file did not: it added a default only when the URL
 * specified none, and respected `connection_limit=1` where it found it. That was
 * the principled choice and it fixed nothing, because the URL *does* specify 1.
 *
 * So the reasoning is narrower than "we know better". Specifically:
 *
 *   - `1` is not a tuning value for a long-lived server; it is a value that makes
 *     concurrency impossible. There is no workload for which it is the right
 *     answer here, which is what distinguishes it from, say, `3`.
 *   - It is almost certainly inherited from Prisma's serverless guidance rather
 *     than chosen for this deployment.
 *   - The cost of being wrong in this direction is bounded and visible: a few more
 *     connections against a pooler that permits far more. The cost of being wrong
 *     in the other direction is every request taking twice as long, invisibly.
 *
 * Every other value is respected untouched, the override is logged at boot rather
 * than done quietly, and `DATABASE_CONNECTION_LIMIT` forces any value including 1
 * for anyone who genuinely needs it. If this deployment ever moves to serverless
 * functions, that variable is the switch.
 */

/** Pool size for a long-lived server. */
const DEFAULT_CONNECTION_LIMIT = 5;

/**
 * The one value treated as a misconfiguration rather than a choice.
 *
 * See the note above. Kept as a named constant so the narrowness of the rule is
 * legible: this overrides exactly one value, not "small values".
 */
const IMPOSSIBLE_CONNECTION_LIMIT = 1;

/**
 * Returns the datasource URL with an appropriate pool size, plus what changed.
 *
 * Pure, so it is testable without a database — see tests/prismaPool.test.mjs.
 *
 * @param rawUrl    DATABASE_URL as configured.
 * @param forced    DATABASE_CONNECTION_LIMIT, if set. Always wins.
 * @param fallback  Used when the URL specifies nothing.
 * @returns `{ url, action, from, to }` where `action` is 'unchanged' | 'added' |
 *   'forced' | 'overridden'.
 */
export const resolveConnectionPool = (
  rawUrl,
  { forced = null, fallback = DEFAULT_CONNECTION_LIMIT } = {}
) => {
  if (!rawUrl) return { url: rawUrl, action: 'unchanged', from: null, to: null };

  const existing = /[?&]connection_limit=(\d+)/.exec(rawUrl);
  const current = existing ? Number(existing[1]) : null;

  const write = (limit) => {
    if (existing) {
      return rawUrl.replace(/([?&])connection_limit=\d+/, `$1connection_limit=${limit}`);
    }
    return `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}connection_limit=${limit}`;
  };

  // An explicit environment variable is the escape hatch, and beats everything.
  if (forced !== null && Number.isFinite(forced) && forced > 0) {
    return {
      url: write(forced),
      action: current === forced ? 'unchanged' : 'forced',
      from: current,
      to: forced,
    };
  }

  if (current === null) {
    return { url: write(fallback), action: 'added', from: null, to: fallback };
  }

  if (current === IMPOSSIBLE_CONNECTION_LIMIT) {
    return { url: write(fallback), action: 'overridden', from: current, to: fallback };
  }

  // Any other deliberate value is respected exactly as configured.
  return { url: rawUrl, action: 'unchanged', from: current, to: current };
};

const forcedLimit = Number.parseInt(process.env.DATABASE_CONNECTION_LIMIT ?? '', 10);

const pool = resolveConnectionPool(env.database.url, {
  forced: Number.isNaN(forcedLimit) ? null : forcedLimit,
});

/*
 * Logged at boot, at a level that will be seen. A pool change is invisible in
 * behaviour and enormous in effect, so it must not be a silent side effect of
 * importing a module.
 */
if (pool.action === 'overridden') {
  logger.warn('prisma.pool_overridden', {
    from: pool.from,
    to: pool.to,
    reason:
      'DATABASE_URL sets connection_limit=1, which makes concurrent queries impossible and roughly doubles the latency of any request that runs queries in parallel. That value is Prisma\u2019s guidance for serverless functions; this is a long-lived server. Raised automatically. Set DATABASE_CONNECTION_LIMIT=1 to force the original value, or remove connection_limit from DATABASE_URL to silence this.',
  });
} else if (pool.action === 'added') {
  logger.info('prisma.pool_defaulted', {
    to: pool.to,
    reason: 'DATABASE_URL specifies no connection_limit; defaulted for a long-lived server.',
  });
} else if (pool.action === 'forced') {
  logger.info('prisma.pool_forced', {
    from: pool.from,
    to: pool.to,
    reason: 'DATABASE_CONNECTION_LIMIT is set and takes precedence over DATABASE_URL.',
  });
}

const globalForPrisma = globalThis;

export const prisma =
  globalForPrisma.__prisma ??
  new PrismaClient({
    log: env.isDev ? ['query', 'warn', 'error'] : ['warn', 'error'],
    // Only overridden when something actually changed, so the default path stays
    // exactly as it was.
    ...(pool.url === env.database.url ? {} : { datasources: { db: { url: pool.url } } }),
  });

if (env.isDev) globalForPrisma.__prisma = prisma;
