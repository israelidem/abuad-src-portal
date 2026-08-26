/**
 * Authentication & authorisation middleware.
 *
 * This is the fix for the single biggest flaw in the old codebase:
 * every route was public, and "admin mode" was a React useState.
 * Roles now come from the database and are verified on every request.
 */

import { supabaseAdmin } from '../lib/supabase.js';
import { prisma } from '../lib/prisma.js';
import { ApiError } from '../utils/ApiError.js';
import { getCachedSession, cacheSession } from '../services/authCache.js';
import { securityLog } from '../lib/logger.js';
import { STAFF_ROLES, ADMIN_ROLES, SUPER_ADMIN_ROLES, DEV_ROLES } from '../config/roles.js';

/**
 * Resolves a bearer token to a profile.
 *
 * Both steps are remote calls — token verification is HTTPS to Supabase
 * Auth (~200ms) and the profile lookup is SQL (~600ms from Lagos, measured
 * with scripts/measure-latency.mjs). Paid on every request, that dominated
 * response time for pages that make several calls, which is why the result
 * is cached for a few seconds. See services/authCache.js for why that is
 * safe and what invalidates it.
 *
 * Only successful resolutions are cached. Failures fall through to the full
 * check every time, so this can never make a bad token look valid.
 */
const resolveSession = async (token) => {
  const cached = getCachedSession(token);
  if (cached) return cached;

  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data?.user) throw new ApiError(401, 'Invalid or expired session.');

  const profile = await prisma.profile.findUnique({
    where: { id: data.user.id },
  });

  if (!profile) throw new ApiError(401, 'Profile not found.');

  // Checked before caching so a deactivated account is never stored, and
  // after the lookup so the message stays specific.
  if (!profile.isActive) throw new ApiError(403, 'This account has been deactivated.');

  cacheSession(token, profile, data.user);
  return { profile, authUser: data.user };
};

/**
 * Verifies the Supabase JWT and attaches `req.user` (the profile row).
 * Rejects deactivated accounts.
 */
export const requireAuth = async (req, _res, next) => {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;

    if (!token) throw new ApiError(401, 'Authentication required.');

    const { profile, authUser } = await resolveSession(token);

    req.user = profile;
    req.authUser = authUser;
    next();
  } catch (err) {
    next(err);
  }
};

/**
 * Restricts a route to specific roles.
 * Usage: router.patch('/:id', requireAuth, requireRole('REP', 'ADMIN'), handler)
 */
export const requireRole =
  (...roles) =>
  (req, _res, next) => {
    if (!req.user) return next(new ApiError(401, 'Authentication required.'));
    if (!roles.includes(req.user.role)) {
      return next(new ApiError(403, 'You do not have permission to perform this action.'));
    }
    next();
  };

/*
 * The role lists come from config/roles.js rather than being spelled out
 * here, so that adding a role is one edit, not seven.
 *
 * SUPER_ADMIN is included everywhere ADMIN is, and DEV everywhere
 * SUPER_ADMIN is — a higher role must never end up with fewer permissions
 * than the one below it, which is exactly what happens when a hand-written
 * list somewhere is missed. Deriving all three from one rank declaration
 * means adding DEV could not leave a route behind.
 *
 * requireSuperAdmin therefore admits DEV. That is the authorisation layer,
 * not the UI: every settings, maintenance-mode, audit-trail and
 * account-creation route already sits behind this middleware, so DEV gains
 * them server-side and a crafted request from a lesser role still 403s.
 */
export const requireStaff = requireRole(...STAFF_ROLES);
export const requireAdmin = requireRole(...ADMIN_ROLES);
export const requireSuperAdmin = requireRole(...SUPER_ADMIN_ROLES);

/**
 * Restricts a route to accounts holding the Developer permission.
 *
 * This is the authorisation boundary for the entire DEV Command Center. It
 * is the one guard in this file that a SUPER_ADMIN does **not** pass, which
 * is a deliberate inversion of the "higher rank inherits everything" rule
 * that governs the three guards above.
 *
 * The reason: `requireSuperAdmin` answers "may this account run the
 * council's portal". `requireDev` answers "is this account the maintainer of
 * the software". The DEV console exposes the environment manifest, the raw
 * request/error telemetry, a database record viewer, the emergency controls
 * and the unfiltered audit stream. Letting the accounts the portal is
 * administered *by* reach those would make granting the Developer permission
 * meaningless, so DEV_ROLES is the only list in config/roles.js that stops
 * short of including SUPER_ADMIN.
 *
 * Three properties matter and are asserted in tests/devTools.test.mjs:
 *
 *   1. It is applied at the *router* level in routes/dev/index.js, so a
 *      handler added later cannot be reachable by forgetting a middleware.
 *      This is the difference between "every DEV endpoint is guarded" as a
 *      claim and as a structural fact.
 *
 *   2. It rejects with the same generic 403 as every other role guard. A
 *      distinct message ("developer only") would confirm to a probing
 *      account that the surface exists and what it is.
 *
 *   3. A rejection is recorded as a security event. An ADMIN or SUPER_ADMIN
 *      hitting /api/dev is not a typo — the UI never links there for them —
 *      so it is the strongest available signal that either a session has
 *      been taken over or someone is enumerating the API by hand.
 */
export const requireDev = (req, _res, next) => {
  if (!req.user) return next(new ApiError(401, 'Authentication required.'));

  if (!DEV_ROLES.includes(req.user.role)) {
    securityLog('dev_console_denied', {
      requestId: req.id,
      method: req.method,
      path: req.originalUrl?.split('?')[0],
      userId: req.user.id,
      role: req.user.role,
    });

    // Deliberately the same wording every other guard uses.
    return next(new ApiError(403, 'You do not have permission to perform this action.'));
  }

  next();
};

/**
 * Attaches `req.user` when a valid token is present, but never rejects.
 * Used by public endpoints that show extra data to signed-in users
 * (e.g. the public issue board showing "you voted").
 */
export const optionalAuth = async (req, _res, next) => {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return next();

    // Shares the cache with requireAuth: the public board and the
    // authenticated pages send the same token, so one page load resolves
    // the session once regardless of which middleware runs.
    const { profile, authUser } = await resolveSession(token);

    req.user = profile;
    req.authUser = authUser;
    next();
  } catch {
    next(); // never block a public route on auth failure
  }
};
