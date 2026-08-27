/**
 * ABUAD SRC Portal — API entry point.
 */

// env.js loads .env (relative to the backend folder) as a side effect of
// being imported, so it must come before anything that reads process.env.
import { env } from './src/config/env.js';

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';

import { prisma } from './src/lib/prisma.js';
import { logger } from './src/lib/logger.js';
import { requestContext } from './src/middleware/requestContext.js';
import { apiLimiter } from './src/middleware/rateLimiter.js';
import { errorHandler, notFoundHandler } from './src/middleware/errorHandler.js';
import authRoutes from './src/routes/authRoutes.js';
import ticketRoutes from './src/routes/ticketRoutes.js';
import departmentRoutes from './src/routes/departmentRoutes.js';
import notificationRoutes from './src/routes/notificationRoutes.js';
import adminRoutes from './src/routes/adminRoutes.js';
import announcementRoutes from './src/routes/announcementRoutes.js';
import uploadRoutes from './src/routes/uploadRoutes.js';
import feedbackRoutes from './src/routes/feedbackRoutes.js';
import clientErrorRoutes from './src/routes/clientErrorRoutes.js';
import devRoutes from './src/routes/dev/index.js';
import { maintenanceGuard } from './src/middleware/maintenance.js';
import { warmPatternCache } from './src/lib/textModeration.js';
import { BUILTIN_WORDLIST } from './src/config/moderationWordlist.js';
import { startEventLoopSampler } from './src/services/devTelemetry.js';

const app = express();

// Render/Vercel/Fly sit behind a proxy — required for correct client IPs,
// which rate limiting depends on.
app.set('trust proxy', 1);

app.use(helmet());
app.use(compression());

// First in the chain: everything downstream — including CORS rejections and
// body-parser failures — should be attributable to a request id.
app.use(requestContext);

// CORS locked to an explicit allowlist (was previously wide open).
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow same-origin / curl / mobile webviews (no Origin header)
      if (!origin) return callback(null, true);
      if (env.cors.origins.includes(origin)) return callback(null, true);
      return callback(new Error(`Origin not allowed by CORS: ${origin}`));
    },
    credentials: true,
  })
);

// Payloads are small now that images go to Supabase Storage
// instead of being inlined as base64.
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

/** Health check — also the keep-alive target that stops Supabase/Render idling. */
app.get('/health', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', db: 'connected', timestamp: new Date().toISOString() });
  } catch (error) {
    // Health checks are excluded from the access log, so an unreachable
    // database would otherwise fail silently — the one case where this
    // endpoint most needs to leave a trace.
    req.log.error('health.db_unreachable', { err: error });
    res.status(503).json({ status: 'degraded', db: 'unreachable' });
  }
});

app.get('/', (_req, res) => {
  res.json({ name: 'ABUAD SRC Portal API', version: '2.0.0', status: 'running' });
});

app.use('/api', apiLimiter);

// Ahead of the routers so every mutating endpoint is covered without
// each one remembering the check. Reads and staff always pass through.
app.use('/api', maintenanceGuard);

app.use('/api/auth', authRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/departments', departmentRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/announcements', announcementRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/admin', adminRoutes);

/*
 * Browser crash reports.
 *
 * Deliberately not under /api/dev: the crashes worth seeing are the ones
 * happening to students, and a student cannot reach that prefix. Writing a
 * report is open to any visitor (rate-limited by IP, everything length-capped);
 * reading them stays DEV-only through the Global Error Log.
 */
app.use('/api/client-errors', clientErrorRoutes);

/*
 * Developer Tools.
 *
 * Mounted last among the API routers, which is cosmetic, and behind its own
 * authorisation boundary, which is not: routes/dev/index.js applies
 * `requireAuth, requireDev` with `router.use` before any handler, so every
 * endpoint under this prefix is DEV-only structurally rather than by each
 * handler remembering a middleware. See the header of that file for why the
 * guard is mounted once instead of repeated sixty times.
 *
 * Note what this prefix inherits from the lines above: `apiLimiter`, so the
 * console cannot be used to bypass rate limiting, and `maintenanceGuard`,
 * which DEV passes because DEV is staff — a maintainer must be able to use the
 * emergency controls to turn maintenance mode *off*.
 */
app.use('/api/dev', devRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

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
