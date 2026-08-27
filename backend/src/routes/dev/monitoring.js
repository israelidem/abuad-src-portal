/**
 * Monitoring and diagnostics endpoints.
 *
 * Tools 1 (System Health), 2 (System Metrics), 3 (Global Error Logs),
 * 4 (API Request Inspector), 5 (API Tester catalog), 20 (Dependency Health),
 * 21 (Performance Profiler), 25 (Real-Time Connection Monitor) and
 * 33 (Request / Trace ID Search).
 *
 * They are grouped because they all read the same two sources — this process's
 * telemetry rings and a handful of cheap probes — and splitting them across
 * nine files would spread one concern thinly rather than separating concerns.
 *
 * Every endpoint here is a read except `POST /errors/clear`, which destroys
 * diagnostic evidence and is therefore treated as a mutation: typed
 * confirmation, and an audit row.
 */

import express from 'express';
import { z } from 'zod';

import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../middleware/errorHandler.js';
import { validateBody } from '../../middleware/validate.js';
import { adminWriteLimiter } from '../../middleware/rateLimiter.js';
import { recordAudit, auditChanges } from '../../services/auditService.js';
import {
  listRequests,
  listErrors,
  routePerformance,
  trafficSummary,
  traceById,
  eventLoopLag,
  clearTelemetry,
} from '../../services/devTelemetry.js';
import {
  processMetrics,
  dependencyHealth,
  deploymentReport,
} from '../../services/devEnvironment.js';
import { getSettings } from '../../services/settingsService.js';
import { authCacheStats } from '../../services/authCache.js';
import { _wordCacheState } from '../../services/moderationService.js';
import { pushEnabled } from '../../services/pushService.js';
import { isCloudinaryConfigured } from '../../config/env.js';
import { assertTypedConfirmation, safeJson } from '../../services/devGuards.js';
import { DEV_TOOLS } from '../../config/devTools.js';

const router = express.Router();

// ------------------------------------------------------------
// Tool 1 — System Health Dashboard
// ------------------------------------------------------------

/**
 * GET /api/dev/health
 *
 * Deliberately distinct from the public `GET /health` at the server root. That
 * one exists for the keep-alive workflow and must stay a single cheap query
 * answerable in milliseconds — anything richer would either slow the ping or
 * leak internals to an unauthenticated caller.
 *
 * This one answers the question a maintainer has: which specific subsystem is
 * unhappy. Each check is independent, so one failure produces one red card
 * rather than an unusable page.
 */
router.get(
  '/health',
  asyncHandler(async (_req, res) => {
    const check = async (name, critical, fn) => {
      const startedAt = process.hrtime.bigint();
      try {
        const detail = await fn();
        return {
          name,
          critical,
          status: detail?.status ?? 'ok',
          ms: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6),
          ...detail,
        };
      } catch (error) {
        return {
          name,
          critical,
          status: 'error',
          ms: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6),
          reason: String(error?.message ?? 'Unknown error').split('\n')[0],
        };
      }
    };

    const checks = await Promise.all([
      check('API process', true, async () => ({
        detail: `Up for ${Math.round(process.uptime())}s on Node ${process.version}.`,
      })),

      check('Database', true, async () => {
        await prisma.$queryRaw`SELECT 1`;
        return { detail: 'Query round trip succeeded.' };
      }),

      check('App settings', true, async () => {
        // `fresh: true` on purpose: the cached copy proves nothing about
        // whether the read still works, and a broken settings read is the
        // failure that makes the portal silently serve defaults.
        const settings = await getSettings({ fresh: true });
        return {
          detail: 'Settings row read from the database.',
          maintenanceMode: settings.maintenanceMode,
          status: settings.maintenanceMode ? 'degraded' : 'ok',
        };
      }),

      check('Attachment storage', false, async () =>
        isCloudinaryConfigured()
          ? { detail: 'Cloudinary credentials are present. Tool 20 tests reachability.' }
          : {
              status: 'not-configured',
              detail: 'Uploads return 503. Existing attachments are unaffected.',
            }
      ),

      check('Web Push', false, async () =>
        pushEnabled
          ? { detail: 'VAPID keys are configured.' }
          : {
              status: 'not-configured',
              detail: 'Push delivery is a no-op. In-app notifications still work.',
            }
      ),

      check('Moderation filter', false, async () => {
        const cache = _wordCacheState();
        return {
          detail: cache.cached
            ? `Admin word list cached (${cache.size} terms).`
            : 'Admin word list not yet loaded; it compiles on the next comment.',
        };
      }),

      check('Session cache', false, async () => {
        const stats = authCacheStats();
        return { detail: `${stats.size} resolved session(s), ${stats.ttlMs}ms TTL.` };
      }),
    ]);

    const lag = eventLoopLag();
    const criticalFailures = checks.filter((c) => c.critical && c.status === 'error');

    res.json({
      status: criticalFailures.length
        ? 'down'
        : checks.some((c) => c.status === 'degraded')
          ? 'degraded'
          : 'ok',
      checks,
      criticalFailures: criticalFailures.map((c) => c.name),
      eventLoop: lag,
      traffic: trafficSummary(),
      note: 'Reports the instance that served this request. On a multi-instance deployment, refresh to sample another.',
      generatedAt: new Date().toISOString(),
    });
  })
);

// ------------------------------------------------------------
// Tool 2 — System Metrics
// ------------------------------------------------------------

router.get(
  '/metrics',
  asyncHandler(async (_req, res) => {
    /*
     * Row counts are the one part of this that touches the database, and they
     * are exact `count()` calls rather than the planner's estimates used by
     * the database diagnostics tool. The difference is deliberate: this is a
     * small fixed set of tables somebody reads a number off, where being
     * approximately right is worse than being slightly slower.
     */
    const [users, tickets, comments, notifications, subscriptions, auditRows] =
      await Promise.all([
        prisma.profile.count(),
        prisma.ticket.count(),
        prisma.ticketComment.count(),
        prisma.notification.count(),
        prisma.pushSubscription.count(),
        prisma.auditLog.count(),
      ]);

    res.json({
      process: processMetrics(),
      eventLoop: eventLoopLag(),
      traffic: trafficSummary(),
      caches: {
        authSessions: authCacheStats(),
        moderationWords: _wordCacheState(),
      },
      data: { users, tickets, comments, notifications, pushSubscriptions: subscriptions, auditRows },
      note: 'Counters are per-process and reset on restart. This is instrumentation, not a time-series database.',
      generatedAt: new Date().toISOString(),
    });
  })
);

// ------------------------------------------------------------
// Tool 3 — Global Error Logs
// ------------------------------------------------------------

router.get(
  '/errors',
  asyncHandler(async (req, res) => {
    res.json({
      ...listErrors({
        status: req.query.status,
        pathContains: req.query.path,
        requestId: req.query.requestId,
        search: req.query.search,
        source: req.query.source,
        limit: req.query.limit,
      }),
      note: 'The real error message and stack, which production responses deliberately replace with a generic message. Per-process, last 200, cleared on restart.',
    });
  })
);

const clearSchema = z.object({
  target: z.enum(['errors', 'requests', 'routes', 'all']).default('errors'),
  confirm: z.string(),
});

/**
 * POST /api/dev/errors/clear
 *
 * Typed confirmation for something that deletes no portal data at all, which
 * looks excessive until you consider what it does delete: the only record of a
 * failure that somebody may be halfway through diagnosing. Evidence is worth a
 * deliberate action, and it is audited for the same reason.
 */
router.post(
  '/errors/clear',
  adminWriteLimiter,
  validateBody(clearSchema),
  asyncHandler(async (req, res) => {
    assertTypedConfirmation(req.body.confirm, 'CLEAR', 'clear the diagnostic buffers');

    const before = { ...trafficSummary().buffers };
    const result = clearTelemetry(req.body.target);

    await recordAudit(req, 'dev.telemetry_cleared', 'DevTelemetry', req.body.target, {
      target: result.target,
      entriesCleared: result.cleared,
      buffersBefore: before,
    });

    res.json({ ...result, buffers: trafficSummary().buffers });
  })
);

// ------------------------------------------------------------
// Tool 4 — API Request Inspector
// ------------------------------------------------------------

router.get(
  '/requests',
  asyncHandler(async (req, res) => {
    res.json({
      ...listRequests({
        method: req.query.method,
        status: req.query.status,
        statusClass: req.query.statusClass,
        pathContains: req.query.path,
        requestId: req.query.requestId,
        userId: req.query.userId,
        minDurationMs: req.query.minDurationMs,
        limit: req.query.limit,
      }),
      note: 'Request and response bodies are never recorded, and query strings are stripped — a search term is a student\u2019s private input.',
    });
  })
);

// ------------------------------------------------------------
// Tool 5 — API Tester (catalog only)
// ------------------------------------------------------------

/**
 * GET /api/dev/api-catalog
 *
 * The endpoints the tester offers as presets.
 *
 * WHY THERE IS NO SERVER-SIDE REQUEST EXECUTOR
 * ------------------------------------------------------------
 * The natural design for an API tester is `POST /api/dev/api-test` with a URL
 * in the body, and the server performs the request. That endpoint is a
 * server-side request forger: it takes a caller-supplied URL and fetches it
 * from inside the deployment's network, where the metadata service, the
 * database and anything else on the private network are reachable. Restricting
 * it to "our own paths" turns into a URL-parsing problem, and URL parsing is a
 * category of bug, not a solution.
 *
 * So the tester issues requests from the browser with the developer's own
 * session token. Nothing is gained by proxying — the caller already holds a
 * token with exactly these privileges — and the SSRF surface never exists. The
 * server's only contribution is this catalog, which is static data.
 */
router.get(
  '/api-catalog',
  asyncHandler(async (_req, res) => {
    /*
     * Assembled from the tool registry rather than typed out again, so the
     * catalog cannot drift from the endpoints that actually exist. Non-dev
     * endpoints worth testing are listed explicitly, because they are the ones
     * a developer is usually reproducing a bug against.
     */
    const devEndpoints = DEV_TOOLS.flatMap((tool) =>
      tool.endpoints.map((endpoint) => {
        const [method, ...rest] = endpoint.split(' ');
        return {
          group: 'Developer Tools',
          method,
          path: rest.join(' '),
          label: tool.name,
          kind: tool.kind,
        };
      })
    );

    const portalEndpoints = [
      { group: 'Auth', method: 'GET', path: '/api/auth/me', label: 'Current profile' },
      { group: 'Tickets', method: 'GET', path: '/api/tickets', label: 'Ticket list' },
      { group: 'Tickets', method: 'GET', path: '/api/tickets/stats', label: 'Ticket stats' },
      { group: 'Tickets', method: 'GET', path: '/api/tickets/:id', label: 'One ticket' },
      { group: 'Tickets', method: 'GET', path: '/api/tickets/:id/timeline', label: 'Ticket timeline' },
      { group: 'Tickets', method: 'GET', path: '/api/tickets/:id/comments', label: 'Comments' },
      { group: 'Departments', method: 'GET', path: '/api/departments', label: 'Departments' },
      { group: 'Announcements', method: 'GET', path: '/api/announcements', label: 'Announcements' },
      { group: 'Notifications', method: 'GET', path: '/api/notifications', label: 'My notifications' },
      { group: 'Admin', method: 'GET', path: '/api/admin/maintenance', label: 'Public settings (no token)' },
      { group: 'Admin', method: 'GET', path: '/api/admin/analytics', label: 'Analytics' },
      { group: 'Admin', method: 'GET', path: '/api/admin/users', label: 'User list' },
      { group: 'Admin', method: 'GET', path: '/api/admin/settings', label: 'Portal settings' },
      { group: 'Admin', method: 'GET', path: '/api/admin/audit', label: 'Audit trail' },
      { group: 'Feedback', method: 'GET', path: '/api/feedback', label: 'Portal feedback queue' },
      { group: 'Health', method: 'GET', path: '/health', label: 'Public health check' },
    ];

    res.json({
      endpoints: [...portalEndpoints, ...devEndpoints],
      execution: {
        location: 'browser',
        why: 'Requests are issued by your browser with your own session token. A server-side fetcher taking a caller-supplied URL would be a server-side request forgery hole, so one deliberately does not exist.',
        rules: [
          'GET requests run immediately.',
          'Anything that is not a GET requires an explicit confirmation, because it will really change data.',
          'Your own permissions apply. The tester cannot reach anything your account cannot.',
        ],
      },
    });
  })
);

// ------------------------------------------------------------
// Tool 20 — Dependency Health Monitor
// ------------------------------------------------------------

router.get(
  '/dependencies',
  asyncHandler(async (_req, res) => {
    const [health, deployment] = await Promise.all([dependencyHealth(), deploymentReport()]);

    res.json({
      ...health,
      // Installed versions alongside live reachability: "is it reachable" and
      // "which version am I talking to it with" are asked together, and
      // splitting them across two screens means opening both every time.
      installed: deployment.dependencies,
      note: 'Each check is a real network call, so this page is intentionally slower than the rest of the console.',
    });
  })
);

// ------------------------------------------------------------
// Tool 21 — Performance Profiler
// ------------------------------------------------------------

router.get(
  '/performance',
  asyncHandler(async (req, res) => {
    const slowest = listRequests({ minDurationMs: 500, limit: 50 });

    res.json({
      routes: routePerformance({ limit: req.query.limit }),
      slowestRequests: slowest.entries,
      eventLoop: eventLoopLag(),
      traffic: trafficSummary(),
      thresholds: {
        slowRequestMs: 1_000,
        note: 'The access log flags anything at or above 1000ms as slow. This list starts at 500ms so a trend is visible before it crosses that line.',
      },
      note: 'Percentiles come from the last 200 samples per route in this process. Routes are normalised — /api/tickets/:id is one bucket, not one per ticket.',
    });
  })
);

const probeSchema = z.object({
  iterations: z.coerce.number().int().min(1).max(20).default(5),
});

/**
 * POST /api/dev/performance/probe
 *
 * Times the three round trips that dominate every request, on demand.
 *
 * A POST rather than a GET despite writing nothing: it deliberately performs
 * real work, several times, and a GET invites a browser or a monitor to repeat
 * it. The distinction is about side effects on load, not on data.
 *
 * These are the same measurements scripts/measure-latency.mjs takes, moved
 * where they can be taken from the deployed instance rather than from a
 * developer's laptop — which was the flaw in the original numbers, since they
 * were dominated by distance to the Supabase region.
 */
router.post(
  '/performance/probe',
  adminWriteLimiter,
  validateBody(probeSchema),
  asyncHandler(async (req, res) => {
    const { iterations } = req.body;

    const time = async (fn) => {
      const samples = [];
      for (let i = 0; i < iterations; i += 1) {
        const startedAt = process.hrtime.bigint();
        // Sequential on purpose: running them in parallel measures the
        // connection pool's concurrency rather than one round trip's latency.
        // eslint-disable-next-line no-await-in-loop
        await fn();
        samples.push(Number(process.hrtime.bigint() - startedAt) / 1e6);
      }
      const sorted = [...samples].sort((a, b) => a - b);
      return {
        iterations,
        minMs: Math.round(sorted[0] * 10) / 10,
        medianMs: Math.round(sorted[Math.floor(sorted.length / 2)] * 10) / 10,
        maxMs: Math.round(sorted[sorted.length - 1] * 10) / 10,
      };
    };

    const probes = {
      databaseRoundTrip: {
        detail: 'SELECT 1 through the pooled connection. The floor for any request that touches data.',
        ...(await time(() => prisma.$queryRaw`SELECT 1`)),
      },
      profileLookup: {
        detail: 'One indexed profile read — the query requireAuth performs on a cache miss.',
        ...(await time(() =>
          prisma.profile.findUnique({ where: { id: req.user.id }, select: { id: true } })
        )),
      },
      settingsRead: {
        detail: 'Uncached settings read. Paid on every mutating request when the cache is cold.',
        ...(await time(() => getSettings({ fresh: true }))),
      },
      ticketListPage: {
        detail: 'One page of the ticket board, the heaviest read a student triggers.',
        ...(await time(() =>
          prisma.ticket.findMany({
            where: { isPublic: true },
            orderBy: { createdAt: 'desc' },
            take: 20,
            select: { id: true, ticketNumber: true, status: true },
          })
        )),
      },
    };

    res.json({
      probes,
      note: 'Measured from this instance, which is the number that matters — the same probes run from a laptop are dominated by distance to the database region.',
    });
  })
);

// ------------------------------------------------------------
// Tool 25 — Real-Time Connection Monitor
// ------------------------------------------------------------

/**
 * GET /api/dev/connections
 *
 * WHAT "REAL-TIME CONNECTIONS" MEANS HERE
 * ------------------------------------------------------------
 * The portal does not hold sockets open. Notifications arrive by polling the
 * bell and by Web Push, which is a fire-and-forget HTTP call to the browser
 * vendor — there is no persistent connection to count, and inventing a number
 * for one would be a dashboard that reports fiction.
 *
 * What does exist, and what actually breaks, is the database connection pool
 * and the live round trip from a client. So this reports the pool honestly and
 * says so; the client half — measured latency, online/offline transitions — is
 * gathered in the browser by the matching console screen, because only the
 * browser can measure its own link.
 */
router.get(
  '/connections',
  asyncHandler(async (_req, res) => {
    const [byState, waiting, longest, settings] = await Promise.all([
      prisma.$queryRaw`
        SELECT state, COUNT(*)::int AS count
        FROM pg_stat_activity
        WHERE datname = current_database()
        GROUP BY state
        ORDER BY 2 DESC
      `,
      prisma.$queryRaw`
        SELECT COUNT(*)::int AS count
        FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event IS NOT NULL
      `,
      prisma.$queryRaw`
        SELECT COALESCE(MAX(EXTRACT(EPOCH FROM (now() - state_change))), 0)::float AS seconds
        FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'idle in transaction'
      `,
      getSettings(),
    ]);

    res.json({
      database: {
        byState: safeJson(byState),
        total: byState.reduce((sum, row) => sum + row.count, 0),
        waiting: waiting[0]?.count ?? 0,
        /*
         * "Idle in transaction" is the pool pathology worth naming. A
         * connection left in that state holds locks and blocks vacuum, and it
         * is what a leaked Prisma transaction looks like from the database
         * side — invisible from the API, obvious here.
         */
        longestIdleInTransactionSeconds: Math.round((longest[0]?.seconds ?? 0) * 10) / 10,
      },
      pushSubscriptions: await prisma.pushSubscription.count(),
      sessionCache: authCacheStats(),
      transport: {
        model: 'polling + Web Push',
        detail:
          'The portal holds no long-lived sockets. The notification bell polls, and push is a one-shot HTTP call to the browser vendor. There is no persistent connection count to report, and this screen does not pretend otherwise.',
      },
      maintenanceMode: settings.maintenanceMode,
      generatedAt: new Date().toISOString(),
    });
  })
);

// ------------------------------------------------------------
// Tool 33 — Request / Trace ID Search
// ------------------------------------------------------------

/**
 * GET /api/dev/trace/:requestId
 *
 * The tool that closes the loop the request id was introduced for.
 *
 * middleware/requestContext.js puts an id on every request and returns it in
 * `X-Request-Id`; the error handler includes it in the JSON body, so a student
 * can read it off an error toast. Until now that id led to a log line and
 * nothing else. This assembles everything recorded under it:
 *
 *   - the access record and any error, from this process's rings
 *   - every audit row written while handling it, from the database
 *
 * The two halves have different lifetimes and the response says so. Losing the
 * in-memory half on restart is the cost of not writing a row per request; the
 * audit rows are permanent, which is why recordAudit stores the id.
 */
router.get(
  '/trace/:requestId',
  asyncHandler(async (req, res) => {
    const { requestId } = req.params;

    // The id is length-capped at 64 by requestContext, so anything longer
    // cannot have been assigned by us and is not worth a query.
    if (!requestId || requestId.length > 64) {
      res.status(400).json({ error: 'That is not a request id this API would have issued.' });
      return;
    }

    const telemetry = traceById(requestId);

    /*
     * Audit rows carry the id inside `metadata`, so this is a JSON path filter
     * rather than a column comparison. Prisma expresses it as an equality on a
     * nested path, which Postgres can answer without a dedicated index — the
     * table is small relative to the tickets table and this is an interactive
     * lookup, not a request-path query.
     */
    const auditRows = await prisma.auditLog.findMany({
      where: { metadata: { path: ['requestId'], equals: requestId } },
      orderBy: { createdAt: 'asc' },
      take: 50,
      include: { actor: { select: { id: true, fullName: true, role: true } } },
    });

    res.json({
      requestId,
      found: telemetry.requests.length > 0 || telemetry.errors.length > 0 || auditRows.length > 0,
      access: telemetry.requests,
      errors: telemetry.errors,
      audit: auditRows.map((row) => ({
        id: row.id,
        action: row.action,
        actor: row.actor,
        target: { type: row.entityType, id: row.entityId },
        changes: auditChanges(row.metadata),
        at: row.createdAt,
      })),
      retention: {
        access: 'In-process ring buffer. Lost on restart, and only the instance that served the request has it.',
        audit: 'Stored in audit_logs. Permanent, and visible from any instance.',
      },
    });
  })
);

export default router;
