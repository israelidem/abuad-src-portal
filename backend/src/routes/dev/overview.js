/**
 * Tool 35 — DEV Command Center, and the registry that drives the console.
 *
 * The overview endpoint is deliberately one call. A dashboard that fans out to
 * nine endpoints on load is nine chances to see a spinner and, on a cold
 * Render instance, nine sequential auth resolutions before anything renders —
 * the exact cost services/authCache.js was written to measure. So the shape
 * here is: one request, several cheap probes in parallel, one payload.
 *
 * Nothing on this screen is expensive. The dependency checks that make real
 * network calls live in tool 20 and are not pulled in here, because a landing
 * page must not take two seconds because Cloudinary is slow.
 */

import express from 'express';

import { asyncHandler } from '../../middleware/errorHandler.js';
import { prisma } from '../../lib/prisma.js';
import { devToolManifest, DEV_TOOLS, validateRegistry, CATEGORIES } from '../../config/devTools.js';
import { trafficSummary, listErrors, eventLoopLag } from '../../services/devTelemetry.js';
import { processMetrics } from '../../services/devEnvironment.js';
import { getSettings } from '../../services/settingsService.js';
import { authCacheStats } from '../../services/authCache.js';
import { safeJson } from '../../services/devGuards.js';

const router = express.Router();

/**
 * GET /api/dev/registry
 *
 * The tool catalog, grouped by category, plus a self-check.
 *
 * `validateRegistry()` is run on every call rather than only in tests. The
 * invariant it enforces — a tool that writes must be marked as auditing and
 * must demand confirmation — is security-relevant, and the most likely way to
 * break it is to add a tool in a hurry. Reporting the problem in the console
 * itself means the person who introduced it sees it immediately, rather than
 * whenever CI next runs.
 */
router.get(
  '/registry',
  asyncHandler(async (_req, res) => {
    const validation = validateRegistry();

    res.json({
      categories: devToolManifest(),
      counts: {
        total: DEV_TOOLS.length,
        byKind: DEV_TOOLS.reduce((acc, tool) => {
          acc[tool.kind] = (acc[tool.kind] ?? 0) + 1;
          return acc;
        }, {}),
        byCategory: CATEGORIES.reduce((acc, category) => {
          acc[category.id] = DEV_TOOLS.filter((t) => t.category === category.id).length;
          return acc;
        }, {}),
      },
      validation,
    });
  })
);

/**
 * GET /api/dev/overview
 *
 * Everything the landing page needs, in one call.
 */
router.get(
  '/overview',
  asyncHandler(async (req, res) => {
    /*
     * Deliberately in parallel and deliberately all cheap.
     *
     * The counts are indexed lookups; the settings read is cached. `Promise.all`
     * is safe here because a failure in any of these means the database is
     * unreachable, which the health tool is the right place to explain — an
     * overview that renders half a page in that situation is more confusing
     * than one that reports the error.
     */
    const [
      settings,
      openTickets,
      overdueTickets,
      flaggedTickets,
      pendingComments,
      newFeedback,
      unreadNotifications,
      activeStaff,
      totalUsers,
    ] = await Promise.all([
      getSettings(),
      prisma.ticket.count({ where: { status: { notIn: ['RESOLVED', 'CLOSED'] } } }),
      prisma.ticket.count({
        where: { dueAt: { lt: new Date() }, status: { notIn: ['RESOLVED', 'CLOSED'] } },
      }),
      prisma.ticket.count({ where: { isFlagged: true } }),
      prisma.ticketComment.count({ where: { moderationStatus: 'PENDING', deletedAt: null } }),
      prisma.portalFeedback.count({ where: { status: 'NEW' } }),
      prisma.notification.count({ where: { isRead: false } }),
      prisma.profile.count({ where: { role: { in: ['REP', 'ADMIN', 'SUPER_ADMIN', 'DEV'] }, isActive: true } }),
      prisma.profile.count(),
    ]);

    const traffic = trafficSummary();
    const recentErrors = listErrors({ limit: 5 });
    const lag = eventLoopLag();
    const metrics = processMetrics();

    /**
     * The banner state, decided server-side.
     *
     * Computed here rather than in the client so the rule is in one place and
     * the console cannot show a green header while the API believes something
     * is wrong. Ordered by severity: a portal in maintenance mode is the most
     * important thing on the screen, because it means students cannot submit.
     */
    const alerts = [];

    if (settings.maintenanceMode) {
      alerts.push({
        level: 'warning',
        title: 'Maintenance mode is on',
        detail:
          'Students can read but cannot submit or comment. SRC reps are unaffected. Turn it off from Emergency Controls.',
        tool: 'emergency',
      });
    }

    if (settings.allowStudentSignups === false) {
      alerts.push({
        level: 'info',
        title: 'Student registration is closed',
        detail: 'New accounts cannot be created. Existing accounts can still sign in.',
        tool: 'emergency',
      });
    }

    if (traffic.byStatusClass['5xx'] > 0) {
      alerts.push({
        level: 'error',
        title: `${traffic.byStatusClass['5xx']} server error(s) since this instance started`,
        detail: 'Open the Global Error Log for the message and stack of each one.',
        tool: 'errors',
      });
    }

    if (lag.p95Ms !== null && lag.p95Ms > 200) {
      alerts.push({
        level: 'warning',
        title: `Event loop lag p95 is ${lag.p95Ms}ms`,
        detail:
          'Something is blocking the loop. Requests will feel slow even when the database is fast. The Performance Profiler breaks it down by route.',
        tool: 'performance',
      });
    }

    if (overdueTickets > 0) {
      alerts.push({
        level: 'info',
        title: `${overdueTickets} report(s) past their SLA due date`,
        detail: 'Operational rather than technical, but it is the number SRC reps will ask about.',
        tool: 'report-inspector',
      });
    }

    const validation = validateRegistry();
    if (!validation.ok) {
      alerts.push({
        level: 'error',
        title: 'The tool registry is inconsistent',
        detail: validation.problems.join('; '),
        tool: 'command-center',
      });
    }

    res.json({
      viewer: { id: req.user.id, role: req.user.role, name: req.user.fullName },
      alerts,
      portal: {
        name: settings.portalName,
        maintenanceMode: settings.maintenanceMode,
        allowStudentSignups: settings.allowStudentSignups,
        allowAnonymousTickets: settings.allowAnonymousTickets,
      },
      workload: {
        openTickets,
        overdueTickets,
        flaggedTickets,
        pendingComments,
        newFeedback,
        unreadNotifications,
        activeStaff,
        totalUsers,
      },
      runtime: {
        uptimeSeconds: metrics.process.uptimeSeconds,
        startedAt: metrics.process.startedAt,
        rssMb: metrics.memory.rssMb,
        eventLoopLagP95Ms: lag.p95Ms,
        node: metrics.process.node,
      },
      traffic,
      recentErrors: safeJson(recentErrors.entries),
      caches: { authSessions: authCacheStats() },
      registry: {
        categories: devToolManifest(),
        total: DEV_TOOLS.length,
        validation,
      },
      generatedAt: new Date().toISOString(),
    });
  })
);

export default router;
