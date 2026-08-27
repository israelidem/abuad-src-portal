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
 * The connection pool this server needs, and how it is decided.
 *
 * WHY THIS IS HERE AT ALL
 * ------------------------------------------------------------
 * `connection_limit=1` in `DATABASE_URL` was costing more than anything else in
 * the API, silently. With a pool of one, Prisma cannot run two queries at once —
 * so every `Promise.all` in the codebase was serialised onto a single connection
 * while still *looking* concurrent in the source. Measured against this database:
 *
 *   two trivial queries, limit=1     1840ms   (two round trips, queued)
 *   two trivial queries, limit=5      737ms   (one round trip, overlapped)
 *   ticket list query,   limit=1     1854ms
 *   ticket list query,   limit=5      781ms
 *
 * A round trip to the pooler is ~650ms from a development machine, so the pool
 * size was turning every concurrent pair into a serial one and doubling the wait.
 * That is the whole of the reported "seven seconds to load four tickets".
 *
 * WHY `connection_limit=1` WAS THERE, AND WHY IT IS WRONG HERE
 * ------------------------------------------------------------
 * It is the value Prisma's own documentation recommends — for *serverless*
 * deployments, where hundreds of short-lived function instances each open their
 * own pool and the sum has to stay under the database's limit. This API is the
 * opposite shape: one long-lived Express process on Render, holding one pool for
 * its whole life. A pool of one is the correct answer to a problem this
 * deployment does not have.
 *
 * WHY THE URL IS AMENDED HERE RATHER THAN JUST DOCUMENTED
 * ------------------------------------------------------------
 * The value lives in an environment variable set on the host, so a code change
 * cannot fix a running deployment on its own — and a comment in a file nobody
 * opens would not have caught this in the first place. Appending a default when
 * the variable does not specify one means a correctly-sized pool is the behaviour
 * you get without configuring anything, which is the right default for a
 * long-running server.
 *
 * An explicit `connection_limit` in the URL always wins. Overriding a deliberate
 * setting would be worse than the problem: somebody sizing the pool down to fit a
 * shared database has a reason, and this must not silently undo it.
 */
const DEFAULT_CONNECTION_LIMIT = 5;

/**
 * Returns the datasource URL, with a pool size if none was specified.
 *
 * Kept as a pure function so it is testable without a database — see
 * tests/prismaPool.test.mjs.
 */
export const withConnectionPool = (rawUrl, { limit = DEFAULT_CONNECTION_LIMIT } = {}) => {
  if (!rawUrl) return rawUrl;

  // An explicit setting is respected, whatever it is.
  if (/[?&]connection_limit=/.test(rawUrl)) return rawUrl;

  const separator = rawUrl.includes('?') ? '&' : '?';
  return `${rawUrl}${separator}connection_limit=${limit}`;
};

const url = withConnectionPool(env.database.url);

/*
 * A pool of one is almost always a mistake in this deployment, and it is
 * invisible: nothing fails, every request is simply twice as slow as it needs to
 * be. Warned about once at boot rather than left to be rediscovered by
 * measurement.
 */
const explicitLimit = /[?&]connection_limit=(\d+)/.exec(url)?.[1];
if (explicitLimit === '1') {
  logger.warn('prisma.single_connection', {
    reason:
      'DATABASE_URL sets connection_limit=1, so concurrent queries are serialised onto one connection. That roughly doubles the latency of any request that runs queries in parallel. A value of 5 is appropriate for a long-lived server; connection_limit=1 is the guidance for serverless functions.',
  });
}

const globalForPrisma = globalThis;

export const prisma =
  globalForPrisma.__prisma ??
  new PrismaClient({
    log: env.isDev ? ['query', 'warn', 'error'] : ['warn', 'error'],
    // Only overridden when we actually changed something, so the default path
    // stays exactly as it was.
    ...(url === env.database.url ? {} : { datasources: { db: { url } } }),
  });

if (env.isDev) globalForPrisma.__prisma = prisma;
