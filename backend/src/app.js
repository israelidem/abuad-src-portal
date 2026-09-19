/**
 * The Express application, assembled but not listening.
 *
 * ## Why this is separate from server.js
 *
 * `server.js` used to do both jobs: build the app and start it. That made the
 * app impossible to obtain without also starting a listener, an event-loop
 * sampler, a ~2s regex warm-up and four process-level signal handlers — so
 * anything that merely wanted to *inspect* the app had to boot the server.
 *
 * Two things need that separation, and both are part of the Cloudflare
 * migration:
 *
 *   1. **Response compatibility testing.** Phase 3.2 replays a recorded corpus
 *      of requests against the current API and the Hono port and diffs the
 *      responses. Doing that in-process, against an imported app, is faster and
 *      more deterministic than binding a port — and it means the corpus can be
 *      checked in CI without a running service.
 *
 *   2. **The Hono port itself.** Phase 10 rewrites the HTTP layer while keeping
 *      the routers. The seam between "how requests arrive" and "what handles
 *      them" is exactly this file boundary, and having it drawn before the
 *      rewrite starts is what makes the rewrite a substitution rather than a
 *      reorganisation.
 *
 * ## What deliberately stays in server.js
 *
 * Everything with a process-wide side effect: `listen`, the signal handlers, the
 * event-loop sampler, the moderation warm-up, `prisma.$disconnect` on shutdown.
 * Importing this module must be free of those, or the separation buys nothing.
 *
 * The one exception is `env.js`, imported first here as it was there, because it
 * loads `.env` as an import side effect and everything below reads
 * `process.env` through it.
 *
 * ## What did not change
 *
 * The middleware order, the CORS predicate, the body limits, the mount prefixes,
 * the two root routes and the terminal error handlers are byte-for-byte what
 * they were. This is a move, not a rewrite: `server.js` still calls
 * `app.listen()` unconditionally, so there is no environment in which the
 * production entry point silently fails to bind.
 */

// env.js loads .env (relative to the backend folder) as a side effect of
// being imported, so it must come before anything that reads process.env.
import { env } from './config/env.js';

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';

import { prisma } from './lib/prisma.js';
import { requestContext } from './middleware/requestContext.js';
import { apiLimiter } from './middleware/rateLimiter.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { maintenanceGuard } from './middleware/maintenance.js';
import authRoutes from './routes/authRoutes.js';
import ticketRoutes from './routes/ticketRoutes.js';
import departmentRoutes from './routes/departmentRoutes.js';
import notificationRoutes from './routes/notificationRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import announcementRoutes from './routes/announcementRoutes.js';
import uploadRoutes from './routes/uploadRoutes.js';
import attachmentRoutes from './routes/attachmentRoutes.js';
import feedbackRoutes from './routes/feedbackRoutes.js';
import clientErrorRoutes from './routes/clientErrorRoutes.js';
import devRoutes from './routes/dev/index.js';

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

// Payloads are small: images upload directly to object storage rather than
// being inlined as base64.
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

/*
 * Attachment delivery.
 *
 * Mounted separately from /api/uploads because it is the read side of storage and
 * has different properties: `optionalAuth` rather than `requireAuth` (a public
 * ticket's image is readable by a signed-out visitor), no upload rate limiter, and
 * a body that is image bytes rather than JSON.
 *
 * It sits under /api so it inherits apiLimiter — an unauthenticated image endpoint
 * with no rate limit is a bandwidth amplifier — and maintenanceGuard, which is
 * read-transparent so images keep loading during maintenance.
 */
app.use('/api/attachments', attachmentRoutes);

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

export default app;
