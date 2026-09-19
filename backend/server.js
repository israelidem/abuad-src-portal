/**
 * ABUAD SRC Portal — API entry point.
 *
 * Everything with a process-wide side effect lives here: binding a port, the
 * signal handlers, the event-loop sampler, the moderation warm-up, and the
 * database disconnect on shutdown.
 *
 * The application itself is built in src/app.js and imported. That split exists
 * so the app can be obtained without starting any of the above — needed by the
 * response-compatibility harness, and by the Hono port, which replaces the HTTP
 * layer while keeping the routers. See the header of src/app.js.
 *
 * `app.listen()` below is unconditional, deliberately. A "only listen when run
 * as the main module" guard is the idiomatic way to make an entry point
 * importable, and it was rejected: if that detection is ever wrong on the
 * deployment platform, the API starts and never binds, which is an outage caused
 * by a convenience. Importing src/app.js is the supported way to get the app.
 */

// env.js loads .env (relative to the backend folder) as a side effect of
// being imported, so it must come before anything that reads process.env.
import { env } from './src/config/env.js';

import app from './src/app.js';
import { prisma } from './src/lib/prisma.js';
import { logger } from './src/lib/logger.js';
import { warmPatternCache } from './src/lib/textModeration.js';
import { BUILTIN_WORDLIST } from './src/config/moderationWordlist.js';
import { startEventLoopSampler } from './src/services/devTelemetry.js';

const server = app.listen(env.port, () => {
  logger.info('server.started', { port: env.port, env: env.nodeEnv });

  /*
   * Start sampling event-loop lag for the DEV Command Center's metrics and
   * performance tools.
   *
   * After listen() for the same reason as the pattern warm-up below, though the
   * cost here is a single unref'd timer rather than seconds of CPU. The timer is
   * unref'd inside the sampler so it can never be the reason a container refuses
   * to exit on SIGTERM — a diagnostic must not outlive the thing it diagnoses.
   */
  startEventLoopSampler();

  /**
   * Pre-compile the moderation patterns.
   *
   * Deliberately AFTER listen() and deliberately not awaited: the health
   * check must be answerable immediately. Render treats a slow first
   * response as a failed deploy, so blocking boot on ~2s of regex
   * compilation would trade a comment-latency problem for a deploy problem.
   *
   * Measured effect (scripts/verify-warmup.mjs, separate processes):
   *   without warm-up   first comment 4782ms
   *   with warm-up      first comment  163ms   (29x), boot cost 1965ms
   *
   * Built-ins only. Admin terms live in the database and getActiveTerms()
   * compiles them on first use — a handful of extra terms is a few hundred
   * ms once, and fetching them here would add a DB round-trip to boot on a
   * path that must not fail if the database is briefly unreachable.
   */
  warmPatternCache(BUILTIN_WORDLIST)
    .then(({ compiled, skipped, ms }) => {
      logger.info('moderation.patterns_warmed', {
        compiled,
        skipped,
        ms: Math.round(ms),
      });
      // skipped > 0 means a term could not be compiled into a valid regex.
      // Those terms are silently not enforced, so say so loudly.
      if (skipped > 0) {
        logger.warn('moderation.patterns_skipped', {
          skipped,
          hint: 'These terms are NOT being enforced. See _badTerms() in textModeration.js.',
        });
      }
    })
    .catch((error) => {
      // Never fatal: a failed warm-up costs latency, not correctness — the
      // patterns will compile lazily on the first comment as before.
      logger.warn('moderation.warm_failed', {
        reason: error?.message?.split('\n')[0],
      });
    });
});

const shutdown = async (signal) => {
  logger.info('server.shutdown', { signal });
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
};

// Without these, an unhandled rejection prints a bare stack to stderr with
// no context and, on newer Node, takes the process down — which on Render
// reads as an unexplained restart. Logging first makes it diagnosable.
process.on('unhandledRejection', (reason) => {
  logger.error('process.unhandled_rejection', {
    err: reason instanceof Error ? reason : new Error(String(reason)),
  });
});

process.on('uncaughtException', (error) => {
  logger.error('process.uncaught_exception', { err: error });
  // The process state is now unknown, so exit and let the platform restart
  // us rather than serving requests from a corrupted runtime.
  shutdown('uncaughtException');
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export default app;
