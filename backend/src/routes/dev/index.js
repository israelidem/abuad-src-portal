/**
 * DEV Command Center — router mount point and the single authorisation
 * boundary for every developer tool.
 *
 * WHY THE GUARD IS HERE AND NOT ON EACH ROUTE
 * ------------------------------------------------------------
 * `router.use(requireAuth, requireDev)` runs before every handler mounted
 * below, including handlers added in future. That is a deliberate structural
 * choice rather than a stylistic one.
 *
 * The alternative — repeating `requireAuth, requireDev` on each of the sixty
 * or so endpoints — has a specific failure mode, and this codebase has already
 * lived through it: the audit that produced config/roles.js found a role list
 * written out in seven places with one of them missed, and the note in
 * adminRoutes.js observes that "a rule enforced in only one endpoint is not
 * enforced at all". With sixty endpoints across nine files, forgetting one is
 * not a hypothetical, and the one that gets forgotten is by definition the one
 * nobody is looking at.
 *
 * Mounting the guard once converts "every DEV endpoint is protected" from a
 * claim that has to be re-verified after each change into a property of the
 * router. tests/devTools.test.mjs asserts it by walking the mounted stack, so
 * a sub-router that somehow bypassed this would fail the suite rather than ship
 * quietly.
 *
 * WHAT PASSING THIS GUARD MEANS
 * ------------------------------------------------------------
 * `requireDev` admits DEV and nothing else. A SUPER_ADMIN is refused, which is
 * the one place in the portal where the rank hierarchy does not apply — see the
 * comment on DEV_ROLES in config/roles.js for why. Rejections are recorded as
 * security events, because an admin account reaching for /api/dev has no
 * innocent explanation: the UI never links there for them.
 *
 * ORDER OF THE MIDDLEWARE
 * ------------------------------------------------------------
 * `requireAuth` first, so an anonymous request gets 401 rather than 403 — the
 * distinction matters to a client deciding whether to prompt for sign-in. Then
 * `requireDev`. Then, and only then, the sub-routers.
 *
 * Note what is *not* here: no separate rate limiter for reads. The app-wide
 * `apiLimiter` in server.js already covers these paths, and mutating tools
 * carry `adminWriteLimiter` individually — reused rather than reinvented,
 * because a second budget for the same class of action is one more number to
 * keep in step.
 */

import express from 'express';

import { requireAuth, requireDev } from '../../middleware/auth.js';
import { noCache } from '../../middleware/httpCache.js';

import overviewRoutes from './overview.js';
import monitoringRoutes from './monitoring.js';
import userRoutes from './users.js';
import reportRoutes from './reports.js';
import notificationRoutes from './notifications.js';
import databaseRoutes from './database.js';
import configurationRoutes from './configuration.js';
import dataToolRoutes from './dataTools.js';
import emergencyRoutes from './emergency.js';

const router = express.Router();

/*
 * The boundary. Everything below this line is DEV-only, structurally.
 *
 * Applied with `router.use` and no path, so it cannot be sidestepped by a
 * sub-router declaring an unusual prefix.
 */
router.use(requireAuth, requireDev);

/*
 * Nothing under this prefix may be cached, by anyone, ever.
 *
 * Mounted at the router level for the same reason the guard above is: so a handler
 * added later inherits it rather than having to remember it.
 *
 * The DEV console reports live state that a developer is about to act on — the
 * error ring, connection counts, feature-flag values, whether maintenance mode is
 * on. A cached response here is not a stale read, it is a *wrong answer to an
 * operational question*, and the decision made from it can be destructive: reading
 * a 30-second-old "maintenance: off" before running an emergency toggle is how a
 * maintainer turns maintenance on twice and off never.
 *
 * `no-store` rather than `no-cache`: several of these responses contain data from
 * every account in the portal, and `no-cache` still permits writing to disk.
 *
 * Note that `noCache` was exported from middleware/httpCache.js and had no callers
 * until this line — the audit found it as dead code. It was written for exactly
 * this purpose and never wired in.
 */
router.use(noCache);

/**
 * Confirms the caller holds the Developer permission.
 *
 * Exists so the client can verify access without guessing from a 403 on a
 * data-bearing endpoint, and so a reviewer can prove the boundary works with
 * one curl per role. Returns nothing sensitive by design — only the identity
 * of the caller, which they already know.
 */
router.get('/whoami', (req, res) => {
  res.json({
    id: req.user.id,
    role: req.user.role,
    hasDevAccess: true,
    requestId: req.id,
    note: 'If you can read this, requireDev admitted you. Every other /api/dev endpoint sits behind the same guard.',
  });
});

router.use(overviewRoutes);
router.use(monitoringRoutes);
router.use(userRoutes);
router.use(reportRoutes);
router.use(notificationRoutes);
router.use(databaseRoutes);
router.use(configurationRoutes);
router.use(dataToolRoutes);
router.use(emergencyRoutes);

export default router;
