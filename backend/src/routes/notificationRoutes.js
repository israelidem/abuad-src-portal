/**
 * Notification routes — the in-app bell plus Web Push registration.
 *
 * Every handler is scoped to req.user.id. A notification belongs to
 * exactly one person, so there is no "look it up then check ownership"
 * step: ownership is part of the query.
 */

import express from 'express';

import { prisma } from '../lib/prisma.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { requireAuth } from '../middleware/auth.js';
import { notificationLimiter } from '../middleware/rateLimiter.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { cacheFor } from '../middleware/httpCache.js';

import { env } from '../config/env.js';
import { pushEnabled } from '../services/pushService.js';
import {
  pushSubscribeSchema,
  pushUnsubscribeSchema,
  listNotificationsQuerySchema,
} from '../validators/notificationSchemas.js';

const router = express.Router();

/**
 * GET /api/notifications/vapid-public-key
 * The client needs this to call pushManager.subscribe(). It's a public
 * key by design — safe to hand out, and only to signed-in users anyway.
 *
 * CACHING: 24 hours, `public`, and therefore edge-cacheable.
 *
 * This is a build-time constant returned from an unauthenticated endpoint with an
 * identical body for every caller, which makes it one of only three genuinely
 * shareable responses in the API. A day is safe because the key pair is stable by
 * necessity — regenerating it silently invalidates every existing browser
 * subscription (render.yaml:66-70), so it is not a value that changes casually.
 *
 * The `enabled` flag in the body moves if push is switched off, and a day of
 * staleness there is harmless: the subscribe call would simply fail and the UI
 * already handles that.
 */
router.get(
  '/vapid-public-key',
  cacheFor(86_400, { scope: 'public', staleSeconds: 86_400 }),
  asyncHandler(async (_req, res) => {
    res.json({ publicKey: env.vapid.publicKey ?? null, enabled: pushEnabled });
  })
);

/** GET /api/notifications — the bell dropdown. */
router.get(
  '/',
  requireAuth,
  // After requireAuth so the limiter keys on the account, not the campus
  // NAT the student happens to be behind.
  notificationLimiter,
  validateQuery(listNotificationsQuerySchema),

  asyncHandler(async (req, res) => {
    const { page, limit, unreadOnly } = req.query;
    const where = { userId: req.user.id, ...(unreadOnly ? { isRead: false } : {}) };
    const skip = (page - 1) * limit;

    const [total, unreadCount, notifications] = await Promise.all([
      prisma.notification.count({ where }),
      prisma.notification.count({ where: { userId: req.user.id, isRead: false } }),
      prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);

    res.json({
      notifications,
      unreadCount,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
        hasNext: skip + notifications.length < total,
        hasPrev: page > 1,
      },
    });
  })
);

/** PATCH /api/notifications/read-all — clears the badge in one call. */
router.patch(
  '/read-all',
  requireAuth,
  notificationLimiter,
  asyncHandler(async (req, res) => {

    const { count } = await prisma.notification.updateMany({
      where: { userId: req.user.id, isRead: false },
      data: { isRead: true },
    });

    res.json({ message: 'All notifications marked as read.', count });
  })
);

/** PATCH /api/notifications/:id/read */
router.patch(
  '/:id/read',
  requireAuth,
  notificationLimiter,
  asyncHandler(async (req, res) => {

    // userId in the where clause means another user's ID simply matches
    // nothing — no separate ownership check, and no way to probe for the
    // existence of someone else's notification.
    const { count } = await prisma.notification.updateMany({
      where: { id: req.params.id, userId: req.user.id },
      data: { isRead: true },
    });

    if (!count) throw new ApiError(404, 'Notification not found.');

    res.json({ message: 'Marked as read.' });
  })
);

/**
 * DELETE /api/notifications — clear the caller's notifications.
 *
 * The bell could mark everything read but never empty itself, so a user who had
 * accumulated months of notifications had no way to get back to a clean list;
 * "mark all read" only changed their styling.
 *
 * Two deliberate decisions:
 *
 *   - **Delete, not soft-delete.** A notification is a copy of something that
 *     already exists elsewhere — the ticket, the comment, the announcement it
 *     points at are all still there. There is nothing to preserve for an audit
 *     and no appeal to support, which makes a `deleted_at` column pure cost.
 *
 *   - **`?unreadToo=true` is required to remove unread ones.** The default
 *     clears only what the user has already seen. An unread notification is
 *     something they have not looked at yet, and a single mis-tap on "clear"
 *     silently destroying it is the kind of small data loss that erodes trust in
 *     the feature. The UI asks, and the API defaults to the safe half.
 *
 * `userId` is in the WHERE rather than checked separately, matching every other
 * handler in this file: another user's rows simply do not match.
 */
router.delete(
  '/',
  requireAuth,
  notificationLimiter,
  asyncHandler(async (req, res) => {
    const includeUnread = req.query.unreadToo === 'true';

    const { count } = await prisma.notification.deleteMany({
      where: {
        userId: req.user.id,
        ...(includeUnread ? {} : { isRead: true }),
      },
    });

    const remaining = await prisma.notification.count({ where: { userId: req.user.id } });

    res.json({
      cleared: count,
      remaining,
      // Named so the client can report what actually happened rather than
      // assuming, and so "clear" followed by "3 left" is explicable.
      clearedUnread: includeUnread,
      message: includeUnread
        ? `Cleared ${count} notification${count === 1 ? '' : 's'}.`
        : `Cleared ${count} read notification${count === 1 ? '' : 's'}.`,
    });
  })
);

// ------------------------------------------------------------
// Web Push subscriptions
// ------------------------------------------------------------

/**
 * POST /api/notifications/subscribe
 *
 * Upsert on endpoint: browsers hand back the same endpoint for the same
 * device, and re-subscribing (new install, refreshed permission) must not
 * accumulate duplicate rows that each fire their own notification.
 */
router.post(
  '/subscribe',
  requireAuth,
  notificationLimiter,
  validateBody(pushSubscribeSchema),

  asyncHandler(async (req, res) => {
    if (!pushEnabled) {
      throw new ApiError(503, 'Push notifications are not configured on this server.');
    }

    const { endpoint, keys } = req.body;

    const subscription = await prisma.pushSubscription.upsert({
      where: { endpoint },
      // A shared device can pass the same endpoint to a different account,
      // so userId is refreshed on conflict — otherwise the previous owner
      // would keep receiving this browser's notifications.
      update: {
        userId: req.user.id,
        p256dh: keys.p256dh,
        auth: keys.auth,
        userAgent: req.get('user-agent') ?? null,
      },
      create: {
        userId: req.user.id,
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        userAgent: req.get('user-agent') ?? null,
      },
    });

    res.status(201).json({ message: 'Subscribed.', id: subscription.id });
  })
);

/** DELETE /api/notifications/subscribe — turn push off for this device. */
router.delete(
  '/subscribe',
  requireAuth,
  validateBody(pushUnsubscribeSchema),
  asyncHandler(async (req, res) => {
    await prisma.pushSubscription.deleteMany({
      where: { endpoint: req.body.endpoint, userId: req.user.id },
    });

    // Idempotent: unsubscribing something already gone is still success.
    res.json({ message: 'Unsubscribed.' });
  })
);

export default router;
