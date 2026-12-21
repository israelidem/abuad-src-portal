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
import { securityLog, logger } from '../lib/logger.js';
import { STAFF_ROLES, ADMIN_ROLES, SUPER_ADMIN_ROLES, DEV_ROLES } from '../config/roles.js';
import { env } from '../config/env.js';
import { verifySupabaseToken } from '../lib/supabaseJwt.js';

/**
 * The project's JWKS endpoint and expected issuer, derived from SUPABASE_URL.
 *
 * Derived rather than configured, because both are a fixed function of the project
 * URL and two more environment variables would be two more things to get subtly
 * wrong — an issuer with a trailing slash rejects every token, and the failure
 * looks like a signing problem rather than a typo.
 */
const projectBase = () => env.supabase.url.replace(/\/$/, '');
const jwksUrl = () => `${projectBase()}/auth/v1/.well-known/jwks.json`;
const issuer = () => `${projectBase()}/auth/v1`;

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
 *
 * ## Local verification (Phase 5)
 *
 * `env.supabase.jwtMode` decides how the token is checked:
 *
 *   off     getUser() only — the original behaviour.
 *   shadow  verify locally AND call getUser(); compare; log disagreements;
 *           trust getUser(). Default.
 *   local   verify locally; getUser() is not called.
 *
 * The 200 ms only actually disappears in `local`. `shadow` exists because a
 * verifier that wrongly accepts a token is a total authentication bypass that
 * fails silently, and the only way to earn confidence in one is to run it against
 * real traffic while something else is still making the decision.
 *
 * The profile lookup stays mandatory in every mode. `is_active` and `role` live in
 * `profiles`, not in the token, and a valid signature says nothing about a student
 * deactivated thirty seconds ago.
 */
const elapsedMs = (startedAt) => Number(process.hrtime.bigint() - startedAt) / 1e6;

/**
 * Resolve a session and attach safe timing diagnostics to the request.
 * Timings contain no token, email, matric number or profile data.
 */
const resolveSession = async (token, req = null) => {
  const startedAt = process.hrtime.bigint();
  const performance = {
    cacheHit: false,
    mode: env.supabase.jwtMode,
    localVerifyMs: 0,
    remoteAuthMs: 0,
    profileQueryMs: 0,
  };
  const cached = getCachedSession(token);
  if (cached) {
    performance.cacheHit = true;
    performance.totalMs = Number(elapsedMs(startedAt).toFixed(1));
    if (req) req.authPerformance = performance;
    return cached;
  }

  const mode = env.supabase.jwtMode;

  /*
   * Local verification first when enabled, because in `local` mode it is the only
   * check and in `shadow` mode its result is needed for the comparison.
   */
  let localResult = null;
  if (mode !== 'off') {
    const verifyStartedAt = process.hrtime.bigint();
    localResult = await verifySupabaseToken(token, {
      jwksUrl: jwksUrl(),
      issuer: issuer(),
      hmacSecret: env.supabase.jwtSecret || null,
    });
    performance.localVerifyMs = Number(elapsedMs(verifyStartedAt).toFixed(1));
  }

  let authUser;

  if (mode === 'local') {
    /*
     * A transient failure — JWKS unreachable — falls back to the Auth server
     * rather than rejecting. Conflating "Supabase is having an incident" with
     * "this token is forged" would sign every student out during an outage, which
     * is a worse outcome than paying the round trip for a few minutes.
     */
    if (!localResult.ok && localResult.transient) {
      logger.warn('auth.local_verify_transient', { reason: localResult.reason });
      const remoteStartedAt = process.hrtime.bigint();
      const { data, error } = await supabaseAdmin.auth.getUser(token);
      performance.remoteAuthMs += elapsedMs(remoteStartedAt);
      if (error || !data?.user) throw new ApiError(401, 'Invalid or expired session.');
      authUser = data.user;
    } else if (!localResult.ok) {
      throw new ApiError(401, 'Invalid or expired session.');
    } else {
      /*
       * A claims-derived user object rather than the one getUser() returns.
       *
       * It carries what the codebase actually reads — `id` and `email` — and
       * nothing else, so a caller that starts depending on a field only the Auth
       * server provides fails in development rather than surprising production
       * after the switch to `local`.
       */
      authUser = {
        id: localResult.claims.sub,
        email: localResult.claims.email ?? null,
        _source: 'local-jwt',
      };
    }
  } else {
    const remoteStartedAt = process.hrtime.bigint();
    const { data, error } = await supabaseAdmin.auth.getUser(token);
    performance.remoteAuthMs += elapsedMs(remoteStartedAt);
    if (error || !data?.user) {
      /*
       * Shadow mode reports the disagreement in this direction too. Local
       * accepting a token that Supabase rejects is the dangerous case — a revoked
       * session, a rotated key, or a bug — and it must be visible before anyone
       * considers switching to `local`.
       */
      if (mode === 'shadow' && localResult?.ok) {
        logger.error('auth.shadow_disagreement', {
          direction: 'local_accepted_remote_rejected',
          reason: error?.message ?? 'no user returned',
          sub: localResult.claims.sub,
        });
      }
      throw new ApiError(401, 'Invalid or expired session.');
    }

    authUser = data.user;

    if (mode === 'shadow') {
      if (!localResult.ok && !localResult.transient) {
        // Local rejecting a token Supabase accepts is the safe direction — it would
        // cause a spurious 401 rather than a bypass — but it still means the
        // verifier is not ready.
        logger.warn('auth.shadow_disagreement', {
          direction: 'local_rejected_remote_accepted',
          reason: localResult.reason,
          userId: data.user.id,
        });
      } else if (localResult.ok && localResult.claims.sub !== data.user.id) {
        // Both accepted but disagree about WHO. The worst possible outcome, and
        // the one a naive comparison of booleans would miss entirely.
        logger.error('auth.shadow_disagreement', {
          direction: 'subject_mismatch',
          localSub: localResult.claims.sub,
          remoteSub: data.user.id,
        });
      }
    }
  }

  const profileStartedAt = process.hrtime.bigint();
  const profile = await prisma.profile.findUnique({
    where: { id: authUser.id },
  });
  performance.profileQueryMs = Number(elapsedMs(profileStartedAt).toFixed(1));

  if (!profile) throw new ApiError(401, 'Profile not found.');

  // Checked before caching so a deactivated account is never stored, and
  // after the lookup so the message stays specific.
  if (!profile.isActive) throw new ApiError(403, 'This account has been deactivated.');

  cacheSession(token, profile, authUser);
  performance.totalMs = Number(elapsedMs(startedAt).toFixed(1));
  if (req) req.authPerformance = performance;
  return { profile, authUser };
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

    const { profile, authUser } = await resolveSession(token, req);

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
 *
 * The returned middleware is deliberately NAMED, and the name carries the roles.
 *
 * A bare arrow returned from a factory is anonymous, which has two costs that
 * only show up when something is wrong. An Express error stack reports it as
 * `<anonymous>`, so a 403 raised here is indistinguishable from any other
 * middleware in the chain. And a structural test cannot identify which guard is
 * mounted on a route — `tests/routeGuards.test.mjs` walks the router stack to
 * assert that every mutating endpoint sits behind an authentication guard, and it
 * can only do that if the guards are identifiable.
 *
 * `requireStaff` therefore reports as `requireRole[REP,ADMIN,SUPER_ADMIN,DEV]`,
 * which is also the clearest possible answer to "what does this route actually
 * allow" when read in a stack trace.
 */
export const requireRole = (...roles) => {
  const guard = (req, _res, next) => {
    if (!req.user) return next(new ApiError(401, 'Authentication required.'));
    if (!roles.includes(req.user.role)) {
      return next(new ApiError(403, 'You do not have permission to perform this action.'));
    }
    next();
  };

  Object.defineProperty(guard, 'name', { value: `requireRole[${roles.join(',')}]` });
  return guard;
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
    const { profile, authUser } = await resolveSession(token, req);

    req.user = profile;
    req.authUser = authUser;
    next();
  } catch {
    next(); // never block a public route on auth failure
  }
};
