/**
 * Maintenance mode.
 *
 * When on, every write is refused for everyone except the DEV role, which
 * owns the toggle and must be able to disable it. The frontend renders a
 * full-screen maintenance notice to non-DEV users; this middleware is the
 * matching server-side enforcement so the wall cannot be bypassed with a
 * direct API call.
 *
 * Mounted before the routers, so it covers every mutating endpoint without
 * each one having to remember the check. `ALWAYS_ALLOWED` keeps auth and the
 * settings endpoint open so recovery is always possible.
 */

import { getSettings } from '../services/settingsService.js';
import { optionalAuth } from './auth.js';

const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

/**
 * Only the DEV role keeps full access while maintenance mode is on.
 *
 * The frontend renders a full maintenance screen to everyone else, and this
 * guard is the matching server-side enforcement so the wall cannot be bypassed
 * with a direct API call. DEV is the role that owns the emergency toggle, so it
 * must retain access to disable it — and `ALWAYS_ALLOWED` keeps the auth and
 * settings endpoints open regardless, so recovery is always possible and the
 * control panel cannot lock itself out.
 */
const EXEMPT_ROLES = new Set(['DEV']);

/**
 * Paths that must keep working even for students, or maintenance mode
 * becomes a lockout: without these, a signed-out student can't sign in to
 * read anything, and a super admin can't reach the toggle to turn it off.
 */
const ALWAYS_ALLOWED = [/^\/api\/auth\//, /^\/api\/admin\/settings/];

export const maintenanceGuard = async (req, res, next) => {
  if (!WRITE_METHODS.has(req.method)) return next();
  if (ALWAYS_ALLOWED.some((pattern) => pattern.test(req.path))) return next();

  try {
    const { maintenanceMode, maintenanceMessage } = await getSettings();
    if (!maintenanceMode) return next();

    // This guard is mounted ahead of the routers, so requireAuth hasn't
    // run yet and req.user is empty. Resolve the role here instead —
    // but only now that maintenance is confirmed on, so the extra token
    // lookup isn't paid on every write during normal operation.
    // optionalAuth never rejects; it just leaves req.user unset.
    if (!req.user) {
      await new Promise((resolve) => optionalAuth(req, res, resolve));
    }

    if (req.user && EXEMPT_ROLES.has(req.user.role)) return next();

    return res.status(503).json({
      error:
        maintenanceMessage ||
        'The portal is temporarily down for maintenance. Please try again shortly.',
      maintenanceMode: true,
    });
  } catch {
    // Never let a settings failure block writes.
    next();
  }
};
