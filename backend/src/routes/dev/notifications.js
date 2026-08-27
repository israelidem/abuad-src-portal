/**
 * Notification tooling.
 *
 * Tools 11 (Notification Inspector), 12 (Push Notification Tester) and
 * 13 (Notification Queue Manager).
 *
 * The inspector is a read. The other two send real notifications to real people
 * and delete real rows, so both are audited and both require confirmation — the
 * tester a dialog, the pruner a typed phrase.
 *
 * WHAT "QUEUE" MEANS IN THIS PORTAL
 * ------------------------------------------------------------
 * There is no message broker. `services/pushService.js` writes the in-app
 * notification row and then fires Web Push inline, deliberately not awaited, so
 * a dead browser endpoint cannot turn a rep's status change into a 500. That
 * design has no queue to drain, and a "queue manager" that displayed a depth of
 * zero forever would be a dashboard reporting a fiction.
 *
 * So tool 13 manages the state that actually accumulates and actually causes
 * problems: the unread backlog, and push subscriptions that can never receive
 * anything again. Both are named as such in the response rather than dressed up
 * as a queue.
 */

import express from 'express';
import { z } from 'zod';

import { prisma } from '../../lib/prisma.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../middleware/errorHandler.js';
import { validateBody } from '../../middleware/validate.js';
import { adminWriteLimiter } from '../../middleware/rateLimiter.js';
import { recordAudit } from '../../services/auditService.js';
import { sendToUser, pushEnabled } from '../../services/pushService.js';
import {
  assertTypedConfirmation,
  paginate,
  pagination,
  safeJson,
  fingerprint,
} from '../../services/devGuards.js';

const router = express.Router();

// ------------------------------------------------------------
// Tool 11 — Notification Inspector
// ------------------------------------------------------------

/**
 * GET /api/dev/notifications?userId=&type=&isRead=&page=&limit=
 *
 * Titles and metadata, not bodies. A notification body quotes ticket content,
 * which on an anonymous report is the report itself — the same reasoning that
 * keeps comment bodies out of the bulk record viewer.
 */
router.get(
  '/notifications',
  asyncHandler(async (req, res) => {
    const { page, limit, skip, take } = paginate(req.query, { defaultLimit: 50, maxLimit: 200 });

    const isRead =
      req.query.isRead === 'true' ? true : req.query.isRead === 'false' ? false : undefined;

    const where = {
      ...(req.query.userId ? { userId: req.query.userId } : {}),
      ...(req.query.type ? { type: req.query.type } : {}),
      ...(isRead === undefined ? {} : { isRead }),
    };

    const [notifications, total, byType] = await Promise.all([
      prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        select: {
          id: true,
          userId: true,
          type: true,
          title: true,
          link: true,
          isRead: true,
          createdAt: true,
          user: { select: { id: true, fullName: true, role: true, isActive: true } },
        },
      }),
      prisma.notification.count({ where }),
      prisma.notification.groupBy({ by: ['type'], _count: true, where }),
    ]);

    res.json({
      notifications: safeJson(notifications),
      pagination: pagination(page, limit, total),
      byType: Object.fromEntries(byType.map((row) => [row.type, row._count])),
      note: 'Bodies are omitted: a notification body quotes ticket content, which on an anonymous report is the report itself.',
    });
  })
);

// ------------------------------------------------------------
// Tool 12 — Push Notification Tester
// ------------------------------------------------------------

/**
 * GET /api/dev/notifications/push-state
 *
 * Whether push can work at all, and which devices the caller has registered.
 *
 * Answered before the send form is offered, because "the test notification
 * never arrived" has three completely different causes — VAPID keys absent, no
 * subscription for this browser, or a delivery failure — and only the third is
 * interesting. The first two are visible here without sending anything.
 */
router.get(
  '/notifications/push-state',
  asyncHandler(async (req, res) => {
    const [own, total, users] = await Promise.all([
      prisma.pushSubscription.findMany({
        where: { userId: req.user.id },
        select: { id: true, endpoint: true, userAgent: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.pushSubscription.count(),
      prisma.pushSubscription.groupBy({ by: ['userId'], _count: true }),
    ]);

    const devices = await Promise.all(
      own.map(async (sub) => ({
        id: sub.id,
        userAgent: sub.userAgent,
        // Comparable, not recoverable — an endpoint is a live capability URL
        // for that device. See devGuards.fingerprint.
        endpointFingerprint: await fingerprint(sub.endpoint),
        createdAt: sub.createdAt,
      }))
    );

    res.json({
      configured: pushEnabled,
      reason: pushEnabled
        ? null
        : 'VAPID keys are not configured, so push delivery is a no-op. In-app notifications are unaffected. Generate a pair with: npx web-push generate-vapid-keys',
      yourDevices: safeJson(devices),
      totals: { subscriptions: total, usersWithSubscriptions: users.length },
      note: 'A test sends a genuine notification to a genuine device. It defaults to your own account.',
    });
  })
);

const pushTestSchema = z.object({
  // Defaults to the caller. Sending to someone else is possible but must be
  // asked for explicitly — see the confirmation rule below.
  userId: z.string().uuid().optional(),
  title: z.string().trim().min(1).max(80).default('DEV Command Center test'),
  body: z.string().trim().min(1).max(200).default('If you can read this, Web Push is working.'),
  // Only required when targeting another account.
  confirm: z.string().optional(),
  // Whether to also write the in-app notification row. Off by default: the
  // thing being tested is push, and leaving a row in somebody's bell every
  // time you check delivery is noise.
  alsoCreateInApp: z.boolean().default(false),
});

/**
 * POST /api/dev/notifications/push-test
 *
 * Sends a real push and reports the per-subscription result.
 *
 * TARGETING SOMEONE ELSE
 * ------------------------------------------------------------
 * A notification arriving on a student's phone at 2am because a developer was
 * testing is a real cost borne by a real person. So the default target is the
 * caller, and any other target requires the typed phrase `SEND TO USER`.
 * Confirmation in the dialog alone would not be enough: the API is what has to
 * refuse, or the rule only holds for people using the UI.
 */
router.post(
  '/notifications/push-test',
  adminWriteLimiter,
  validateBody(pushTestSchema),
  asyncHandler(async (req, res) => {
    const { userId, title, body, confirm, alsoCreateInApp } = req.body;

    const targetId = userId ?? req.user.id;
    const targetingSomeoneElse = targetId !== req.user.id;

    if (targetingSomeoneElse) {
      assertTypedConfirmation(
        confirm,
        'SEND TO USER',
        'send a real notification to another person\u2019s device'
      );
    }

    if (!pushEnabled) {
      throw new ApiError(
        503,
        'Web Push is not configured on this server, so there is nothing to test. Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY.'
      );
    }

    const target = await prisma.profile.findUnique({
      where: { id: targetId },
      select: { id: true, fullName: true, role: true, isActive: true },
    });
    if (!target) throw new ApiError(404, 'Account not found.');

    const subscriptions = await prisma.pushSubscription.count({ where: { userId: targetId } });
    if (subscriptions === 0) {
      throw new ApiError(
        409,
        targetingSomeoneElse
          ? 'That account has no registered devices, so there is nothing to send to.'
          : 'This browser has no push subscription. Enable notifications in your profile first, then try again.'
      );
    }

    /*
     * Audited before sending. If the send fails, the record that somebody
     * attempted it survives — which is the ordering every mutating tool here
     * uses, for the reason set out in devGuards.js.
     */
    await recordAudit(req, 'dev.push_test', 'Profile', targetId, {
      targetRole: target.role,
      subscriptions,
      toSelf: !targetingSomeoneElse,
      alsoCreateInApp,
    });

    let notificationId = null;
    if (alsoCreateInApp) {
      const row = await prisma.notification.create({
        data: {
          userId: targetId,
          type: 'ANNOUNCEMENT',
          title,
          body,
          link: '/dev/push-tester',
        },
        select: { id: true },
      });
      notificationId = row.id;
    }

    // sendToUser prunes subscriptions the browser reports as permanently gone
    // (404/410), so a failed count here may legitimately shrink the device
    // list — which is itself a useful diagnostic and is reported below.
    const result = await sendToUser(targetId, { title, body, link: '/dev/push-tester' });

    const remaining = await prisma.pushSubscription.count({ where: { userId: targetId } });

    res.json({
      target: { id: target.id, name: target.fullName, role: target.role },
      sent: result.sent,
      failed: result.failed,
      /*
       * Per-device outcome, including the push service's own status code.
       *
       * This is the difference between a usable tester and a useless one. The
       * reported symptom — "it shows in the app but never on my device" — is
       * indistinguishable from success if all you have is a count, because a
       * push service returning 201 means *it accepted the message*, not that
       * anything was displayed. Naming the host and the status lets you tell
       * "FCM took it and the phone is dozing" from "Mozilla rejected it".
       */
      results: result.results,
      subscriptionsBefore: subscriptions,
      subscriptionsAfter: remaining,
      pruned: subscriptions - remaining,
      inAppNotificationId: notificationId,
      delivery: {
        urgency: 'high',
        ttlSeconds: 3600,
        note: 'Sent with high urgency so the push service does not hold it until the device next wakes, which is the usual reason an accepted push never appears.',
      },
      /*
       * The checklist, served from the API so it stays with the code that knows
       * what was actually attempted. Every item here is something the server
       * cannot verify and the person holding the device can.
       */
      ifNothingArrives: [
        'A 201 or 202 above means the push service accepted the message. Anything after that is between the service, the operating system and the browser — the server cannot see it.',
        'Check the operating system: Windows Focus Assist, Android Do Not Disturb and iOS Focus all suppress notifications silently.',
        'Check that notifications are allowed for this site in the browser\u2019s own settings, not only in the portal. Revoking permission there leaves the subscription valid on the server.',
        'Check which device the subscription belongs to. The user agent column shows what registered it — a subscription made on a phone will not produce a notification on a laptop.',
        'On iOS, Web Push only works when the site has been added to the Home Screen and opened from there. Safari tabs receive nothing.',
        'A battery saver on Android can defer delivery even at high urgency.',
      ],
      note:
        subscriptions - remaining > 0
          ? 'Some subscriptions were removed: the browser reported them as permanently gone (404/410), which happens after the PWA is uninstalled or site data is cleared.'
          : 'Delivery is best-effort. A "sent" count means the push service accepted the message, not that the device displayed it.',
    });
  })
);

// ------------------------------------------------------------
// Tool 13 — Notification Queue Manager
// ------------------------------------------------------------

/**
 * GET /api/dev/notifications/queue
 *
 * The backlog and the dead weight, with the honest note about there being no
 * broker.
 */
router.get(
  '/notifications/queue',
  asyncHandler(async (_req, res) => {
    const now = Date.now();
    const weekAgo = new Date(now - 7 * 86_400_000);
    const monthAgo = new Date(now - 30 * 86_400_000);

    const [
      unread,
      unreadByType,
      oldestUnread,
      unreadOlderThanWeek,
      total,
      readOlderThanMonth,
      subscriptions,
      ownerless,
      inactiveOwner,
      usersWithSubscriptions,
      recipientsWithoutDevices,
    ] = await Promise.all([
      prisma.notification.count({ where: { isRead: false } }),
      prisma.notification.groupBy({ by: ['type'], _count: true, where: { isRead: false } }),
      prisma.notification.findFirst({
        where: { isRead: false },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true, type: true },
      }),
      prisma.notification.count({ where: { isRead: false, createdAt: { lt: weekAgo } } }),
      prisma.notification.count(),
      prisma.notification.count({ where: { isRead: true, createdAt: { lt: monthAgo } } }),
      prisma.pushSubscription.count(),
      // A subscription whose profile is gone. Should be impossible — the FK
      // cascades — so a non-zero count means somebody deleted rows directly.
      prisma.$queryRaw`
        SELECT COUNT(*)::int AS count
        FROM public.push_subscriptions s
        LEFT JOIN public.profiles p ON p.id = s.user_id
        WHERE p.id IS NULL
      `,
      prisma.pushSubscription.count({ where: { user: { isActive: false } } }),
      prisma.pushSubscription.groupBy({ by: ['userId'], _count: true }),
      // Accounts with unread notifications but no device: they will only ever
      // see them by opening the portal, which explains "I never got told".
      prisma.$queryRaw`
        SELECT COUNT(DISTINCT n.user_id)::int AS count
        FROM public.notifications n
        WHERE n.is_read = false
          AND NOT EXISTS (
            SELECT 1 FROM public.push_subscriptions s WHERE s.user_id = n.user_id
          )
      `,
    ]);

    res.json({
      model: {
        broker: false,
        detail:
          'Notifications are written to the database and pushed inline by services/pushService.js — there is no queue to drain. What follows is the state that does accumulate: the unread backlog, and subscriptions that can never receive again.',
      },
      backlog: {
        unread,
        total,
        byType: Object.fromEntries(unreadByType.map((row) => [row.type, row._count])),
        oldestUnreadAt: oldestUnread?.createdAt ?? null,
        oldestUnreadType: oldestUnread?.type ?? null,
        unreadOlderThanSevenDays: unreadOlderThanWeek,
        readOlderThanThirtyDays: readOlderThanMonth,
        recipientsWithUnreadAndNoDevice: recipientsWithoutDevices[0]?.count ?? 0,
      },
      delivery: {
        pushConfigured: pushEnabled,
        subscriptions,
        usersWithSubscriptions: usersWithSubscriptions.length,
        prunable: {
          ownerless: ownerless[0]?.count ?? 0,
          inactiveOwner,
        },
      },
      prune: {
        targets: [
          {
            key: 'ownerless',
            label: 'Subscriptions with no profile',
            count: ownerless[0]?.count ?? 0,
            why: 'The owning profile no longer exists, so nothing can ever be delivered. Should be zero — the foreign key cascades — so a non-zero count means rows were deleted directly.',
          },
          {
            key: 'inactiveOwner',
            label: 'Subscriptions owned by deactivated accounts',
            count: inactiveOwner,
            why: 'A deactivated account is refused at requireAuth, so pushing to its devices notifies somebody who cannot sign in. Removing them is reversible: the device re-subscribes on next sign-in.',
          },
        ],
        note: 'Read notifications are pruned by Safe Data Cleanup, not here, because that is a retention decision rather than a delivery one.',
      },
      generatedAt: new Date().toISOString(),
    });
  })
);

const pruneSchema = z.object({
  targets: z.array(z.enum(['ownerless', 'inactiveOwner'])).min(1),
  confirm: z.string(),
});

/**
 * POST /api/dev/notifications/queue/prune
 *
 * Deletes undeliverable push subscriptions.
 *
 * Typed confirmation because it deletes rows, even though the rows are provably
 * useless and the loss is recoverable — a device re-subscribes on its next
 * sign-in. The bar is set by what the action *is*, not by how bad the outcome
 * would be, so that the console has one consistent rule rather than a
 * per-endpoint judgement about how much damage is acceptable.
 */
router.post(
  '/notifications/queue/prune',
  adminWriteLimiter,
  validateBody(pruneSchema),
  asyncHandler(async (req, res) => {
    assertTypedConfirmation(req.body.confirm, 'PRUNE', 'delete undeliverable push subscriptions');

    const results = [];

    if (req.body.targets.includes('ownerless')) {
      const removed = await prisma.$executeRaw`
        DELETE FROM public.push_subscriptions s
        WHERE NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = s.user_id)
      `;
      results.push({ target: 'ownerless', removed });
    }

    if (req.body.targets.includes('inactiveOwner')) {
      const { count } = await prisma.pushSubscription.deleteMany({
        where: { user: { isActive: false } },
      });
      results.push({ target: 'inactiveOwner', removed: count });
    }

    const totalRemoved = results.reduce((sum, row) => sum + row.removed, 0);

    await recordAudit(req, 'dev.push_subscriptions_pruned', 'PushSubscription', null, {
      targets: req.body.targets,
      results,
      totalRemoved,
    });

    res.json({
      results,
      totalRemoved,
      remaining: await prisma.pushSubscription.count(),
      note: 'Devices whose owners sign in again will re-subscribe automatically.',
    });
  })
);

export default router;
