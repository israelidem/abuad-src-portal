/**
 * Client crash reports.
 *
 * WHY THIS EXISTS
 * ------------------------------------------------------------
 * The error boundary told users "This has been logged" and then only called
 * `console.error`. Nothing was logged anywhere a maintainer could read it, so a
 * blank page on a student's phone left no trace at all — and the DEV console's
 * Global Error Log, which does exist, only ever saw server-side 5xx responses.
 *
 * This closes that gap: a render crash posts here, lands in the same in-process
 * ring the Global Error Log reads, and shows up beside the server errors with a
 * `client` label.
 *
 * WHY IT IS NOT UNDER /api/dev
 * ------------------------------------------------------------
 * The crashes worth seeing are the ones happening to students, and a student
 * cannot reach `/api/dev`. The report has to be accepted from any visitor,
 * including one who is not signed in — a crash on the login page is exactly the
 * kind that would otherwise never be reported. Reading the reports stays
 * DEV-only, which is the half that matters.
 *
 * TREATING THE BODY AS HOSTILE
 * ------------------------------------------------------------
 * Everything here is user-supplied. It is accepted anyway because a crash report
 * is worth having, but it is contained rather than trusted:
 *
 *   - Rate-limited by IP at 20 per 10 minutes, because a component that throws
 *     on every render would otherwise report continuously. The ring buffer is
 *     capped at 200 entries regardless, so the worst case is a developer seeing
 *     one browser's loop instead of other people's errors — annoying, bounded,
 *     and self-clearing.
 *   - Every field is length-capped by Zod before it reaches the buffer, and
 *     capped again by the telemetry service.
 *   - Stored with `source: 'client'` so nobody mistakes a claim for evidence.
 *   - Nothing is written to the database. A crash report is diagnostic noise
 *     with a short useful life, not a record worth keeping.
 *
 * `optionalAuth` rather than `requireAuth`: if there is a session we attribute
 * the report, and if there is not we still take it.
 */

import express from 'express';
import { z } from 'zod';

import { asyncHandler } from '../middleware/errorHandler.js';
import { validateBody } from '../middleware/validate.js';
import { optionalAuth } from '../middleware/auth.js';
import { clientErrorLimiter } from '../middleware/rateLimiter.js';
import { recordError } from '../services/devTelemetry.js';
import { logger } from '../lib/logger.js';

const router = express.Router();

const reportSchema = z.object({
  /** `error.message`. The only genuinely required field. */
  message: z.string().trim().min(1).max(500),
  name: z.string().trim().max(120).optional(),
  /** JS stack. Truncated to 12 frames by the telemetry service. */
  stack: z.string().max(4_000).optional(),
  /** React's component stack, which is usually more useful than the JS one. */
  componentStack: z.string().max(4_000).optional(),
  /** Route the crash happened on. Path only — see the note below. */
  path: z.string().max(300).optional(),
  appVersion: z.string().max(80).optional(),
  userAgent: z.string().max(300).optional(),
});

router.post(
  '/',
  clientErrorLimiter,
  optionalAuth,
  validateBody(reportSchema),
  asyncHandler(async (req, res) => {
    const { message, name, stack, componentStack, path, appVersion, userAgent } = req.body;

    /*
     * The path is stripped of its query string here as well as in the client.
     * Same rule as middleware/requestContext.js: a query string on a portal
     * route can carry a student's search term, and a crash report is not a
     * reason to start keeping those.
     */
    const cleanPath = String(path ?? '').split('?')[0] || null;

    recordError({
      source: 'client',
      requestId: req.id,
      method: 'BROWSER',
      path: cleanPath,
      // Not an HTTP status. 0 keeps it out of the 5xx status filters while
      // remaining a number, which every consumer already expects.
      status: 0,
      name: name || 'ClientError',
      message,
      stack: stack ?? null,
      userId: req.user?.id ?? null,
      role: req.user?.role ?? null,
      context: {
        ...(componentStack ? { componentStack } : {}),
        ...(appVersion ? { appVersion } : {}),
        // The server can read the real header, so the client's claim is only a
        // fallback for the case where a proxy stripped it.
        userAgent: req.headers['user-agent'] ?? userAgent ?? 'unknown',
      },
    });

    // Also logged, so a crash is visible in the log drain even after the
    // process restarts and the ring is empty.
    logger.warn('client.error', {
      requestId: req.id,
      path: cleanPath,
      name: name || 'ClientError',
      message,
      userId: req.user?.id,
      appVersion,
    });

    /*
     * 202, not 200: the report is accepted for processing and nothing about the
     * response should encourage the client to wait on it or retry. The error
     * boundary fires this and forgets it.
     */
    res.status(202).json({ accepted: true });
  })
);

export default router;
