/**
 * Tool 34 — Emergency Controls.
 *
 * The only section of the console where every action affects every user
 * immediately. Three switches, each with a typed confirmation the *server*
 * enforces, each audited before it takes effect.
 *
 * WHY THESE THREE AND NOT MORE
 * ------------------------------------------------------------
 * The temptation with an emergency panel is to put everything on it. That makes
 * it a second admin screen with worse guardrails, and it means two code paths
 * enforcing the rules that keep an administrator from locking the portal — the
 * "don't restrict signup domains with an empty allow-list" check, the
 * last-super-admin floor, the domain validation. adminRoutes.js enforces those
 * once and it should stay once.
 *
 * So this panel carries only what is genuinely needed *during* an incident, when
 * the ordinary screen may be the thing that is broken:
 *
 *   1. Maintenance mode — stop students writing while a migration runs.
 *   2. Registration — stop account creation during an abuse wave.
 *   3. Revoke cached sessions — force every session to re-verify after a
 *      compromise or a role change that must take effect now.
 *
 * Everything else stays on the super-admin Portal Settings screen.
 *
 * WHY TYPED CONFIRMATION, SERVER-SIDE
 * ------------------------------------------------------------
 * A confirmation dialog stops a mis-click. It does nothing about a copy-pasted
 * curl, a script, or a stolen session — and those are precisely the threats an
 * emergency panel has to survive, because it is the highest-value surface in the
 * portal. The phrase names the action, so a body captured from one endpoint
 * cannot trigger another, and each endpoint below checks it before doing
 * anything.
 */

import express from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../middleware/errorHandler.js';
import { validateBody } from '../../middleware/validate.js';
import { adminWriteLimiter } from '../../middleware/rateLimiter.js';
import { prisma } from '../../lib/prisma.js';
import { recordAudit, changes } from '../../services/auditService.js';
import { getSettings, updateSettings } from '../../services/settingsService.js';
import { invalidateAllSessions, authCacheStats } from '../../services/authCache.js';
import { assertTypedConfirmation } from '../../services/devGuards.js';
import { SUPER_ADMIN_ROLES } from '../../config/roles.js';

const router = express.Router();

/** The exact phrases. Declared once so the GET can publish them and the POSTs can check them. */
const PHRASES = Object.freeze({
  maintenanceOn: 'ENABLE MAINTENANCE',
  maintenanceOff: 'DISABLE MAINTENANCE',
  signupsOff: 'CLOSE REGISTRATION',
  signupsOn: 'OPEN REGISTRATION',
  revokeSessions: 'REVOKE ALL SESSIONS',
});

/**
 * GET /api/dev/emergency
 *
 * Current state, the exact confirmation phrase each action needs, and — for each
 * one — a plain statement of who is affected.
 *
 * The consequences are served from the API rather than written into the UI so
 * that the wording cannot drift from the behaviour. If maintenance mode's effect
 * on staff changes, this is where it changes.
 */
router.get(
  '/emergency',
  asyncHandler(async (_req, res) => {
    const settings = await getSettings({ fresh: true });

    const [activeUsers, staff, recoveryAccounts] = await Promise.all([
      prisma.profile.count({ where: { isActive: true } }),
      prisma.profile.count({ where: { isActive: true, role: { in: ['REP', 'ADMIN', 'SUPER_ADMIN', 'DEV'] } } }),
      // The last-super-admin floor exists because a portal with nobody able to
      // restore access is unrecoverable. Reported here so the number is visible
      // before anything is switched, not after.
      prisma.profile.count({ where: { isActive: true, role: { in: [...SUPER_ADMIN_ROLES] } } }),
    ]);

    res.json({
      state: {
        maintenanceMode: settings.maintenanceMode,
        maintenanceMessage: settings.maintenanceMessage,
        allowStudentSignups: settings.allowStudentSignups,
        signupClosedMessage: settings.signupClosedMessage,
        cachedSessions: authCacheStats(),
      },
      population: {
        activeAccounts: activeUsers,
        staffAccounts: staff,
        accountsAbleToRestoreAccess: recoveryAccounts,
      },
      controls: [
        {
          key: 'maintenance',
          label: settings.maintenanceMode ? 'Turn maintenance mode off' : 'Turn maintenance mode on',
          phrase: settings.maintenanceMode ? PHRASES.maintenanceOff : PHRASES.maintenanceOn,
          currentlyOn: settings.maintenanceMode,
           affects: `Every student (${activeUsers - staff} accounts). SRC reps keep working.`,
          consequence:
            'Students can read the portal but every write — new reports, comments, votes, ratings — is refused with 503. Reads stay open deliberately: a read-only portal during a migration is far more useful than a wall.',
          reversible: 'Immediately, by turning it off. Nothing is lost.',
          propagationSeconds: 10,
          propagationNote:
            'Other API instances read settings through a 10-second cache, so the change reaches all of them within about 10 seconds.',
        },
        {
          key: 'signups',
          label: settings.allowStudentSignups === false ? 'Reopen registration' : 'Close registration',
          phrase: settings.allowStudentSignups === false ? PHRASES.signupsOn : PHRASES.signupsOff,
          currentlyOn: settings.allowStudentSignups !== false,
          affects: 'People who do not yet have an account.',
          consequence:
            'POST /api/auth/signup returns 403 and the registration page says so. Sign-in and every existing account are untouched, so this cannot lock anybody out.',
          reversible: 'Immediately.',
          propagationSeconds: 10,
          propagationNote: 'Same 10-second settings cache as maintenance mode.',
        },
        {
          key: 'revoke-sessions',
          label: 'Revoke every cached session',
          phrase: PHRASES.revokeSessions,
          currentlyOn: null,
          affects: `${authCacheStats().size} cached session(s) on this instance.`,
          consequence:
            'Every signed-in user\u2019s next request re-verifies its token against Supabase and re-reads the profile. Nobody is signed out — a valid token stays valid — but a demoted or deactivated account loses its remaining privileges instantly rather than within the 6-second TTL.',
          reversible:
            'Nothing to reverse. The only cost is one extra token verification and profile read per active user.',
          propagationSeconds: 0,
          propagationNote:
            'Clears this instance only. Other instances hold entries for at most 6 seconds, so the effect is portal-wide within that window.',
          limitation:
            'This does not invalidate Supabase refresh tokens. To end a session outright, deactivate the account — which is an audited admin action, not an emergency switch.',
        },
      ],
      note: 'Every action here requires typing the exact phrase shown. The check is server-side, so it also applies to requests made outside this console.',
    });
  })
);

const maintenanceSchema = z.object({
  enabled: z.boolean(),
  // Null clears any custom wording so the built-in message applies again — the
  // same nullable convention config/settingsRegistry.js uses.
  message: z.string().trim().max(300).nullable().optional(),
  confirm: z.string(),
});

/**
 * POST /api/dev/emergency/maintenance
 *
 * Direction-specific phrases: turning maintenance *on* stops every student
 * writing, and turning it *off* republishes a portal somebody may have taken
 * down mid-migration. Neither should be confirmable with a body captured from
 * the other, so `ENABLE MAINTENANCE` and `DISABLE MAINTENANCE` are distinct.
 */
router.post(
  '/emergency/maintenance',
  adminWriteLimiter,
  validateBody(maintenanceSchema),
  asyncHandler(async (req, res) => {
    const { enabled, message } = req.body;

    assertTypedConfirmation(
      req.body.confirm,
      enabled ? PHRASES.maintenanceOn : PHRASES.maintenanceOff,
      enabled ? 'stop every student from submitting' : 'reopen the portal for submissions'
    );

    const before = await getSettings({ fresh: true });

    const patch = {
      maintenanceMode: enabled,
      ...(message === undefined ? {} : { maintenanceMessage: message }),
    };

    /*
     * Audited before the write. An emergency switch that takes effect and then
     * fails to record who threw it is the single worst outcome for an audit
     * trail, because the effect is portal-wide and immediately visible while the
     * cause is not.
     */
    await recordAudit(req, 'dev.emergency_maintenance', 'AppSettings', '1', {
      ...changes(before, patch),
      via: 'dev-emergency-controls',
    });

    const settings = await updateSettings(patch, req.user.id);

    res.json({
      maintenanceMode: settings.maintenanceMode,
      maintenanceMessage: settings.maintenanceMessage,
      effect: enabled
         ? 'Students can read but not submit. SRC reps are unaffected. The banner appears on every page, including the sign-in screen.'
        : 'Submissions are open again.',
      note: 'Other instances pick this up within about 10 seconds, via the settings cache TTL.',
    });
  })
);

const signupSchema = z.object({
  enabled: z.boolean(),
  message: z.string().trim().max(300).nullable().optional(),
  confirm: z.string(),
});

router.post(
  '/emergency/signups',
  adminWriteLimiter,
  validateBody(signupSchema),
  asyncHandler(async (req, res) => {
    const { enabled, message } = req.body;

    assertTypedConfirmation(
      req.body.confirm,
      enabled ? PHRASES.signupsOn : PHRASES.signupsOff,
      enabled ? 'reopen public registration' : 'stop anyone from creating an account'
    );

    const before = await getSettings({ fresh: true });

    const patch = {
      allowStudentSignups: enabled,
      ...(message === undefined ? {} : { signupClosedMessage: message }),
    };

    await recordAudit(req, 'dev.emergency_signups', 'AppSettings', '1', {
      ...changes(before, patch),
      via: 'dev-emergency-controls',
    });

    const settings = await updateSettings(patch, req.user.id);

    res.json({
      allowStudentSignups: settings.allowStudentSignups,
      signupClosedMessage: settings.signupClosedMessage,
      effect: enabled
        ? 'New accounts can be created again.'
        : 'Registration is refused with 403. Existing accounts and sign-in are unaffected, so nobody is locked out. A super admin can still create accounts manually.',
      note: 'Other instances pick this up within about 10 seconds.',
    });
  })
);

const revokeSchema = z.object({ confirm: z.string() });

/**
 * POST /api/dev/emergency/revoke-sessions
 *
 * Clears the resolved-session cache for every user on this instance.
 *
 * WHAT THIS IS AND IS NOT
 * ------------------------------------------------------------
 * It is not a sign-out. `services/authCache.js` caches the *result* of verifying
 * a token for six seconds; clearing it makes the next request do the full check
 * again. A valid token remains valid, which is why the response says so
 * explicitly — an operator who believes they have signed everyone out and has
 * not is worse off than one who knows exactly what happened.
 *
 * What it is for: forcing authorisation state to be re-read immediately. Role
 * changes and deactivations already call `invalidateUser`, so this is the
 * blunt instrument for the case where you do not know which accounts are
 * affected — after restoring a database, or when a privileged session is
 * suspected compromised.
 *
 * The honest way to end a session is to deactivate the account, which
 * `resolveSession` refuses at 403 on the very next request. That is an audited
 * admin action and stays where it is.
 */
router.post(
  '/emergency/revoke-sessions',
  adminWriteLimiter,
  validateBody(revokeSchema),
  asyncHandler(async (req, res) => {
    assertTypedConfirmation(
      req.body.confirm,
      PHRASES.revokeSessions,
      'force every session to re-verify'
    );

    const before = authCacheStats();

    await recordAudit(req, 'dev.emergency_sessions_revoked', 'AuthCache', null, {
      cachedSessionsCleared: before.size,
      ttlMs: before.ttlMs,
      via: 'dev-emergency-controls',
    });

    invalidateAllSessions();

    res.json({
      cleared: before.size,
      after: authCacheStats(),
      effect:
        'Every signed-in user\u2019s next request re-verifies its token and re-reads its profile. Nobody is signed out.',
      limitation:
        'Supabase refresh tokens are untouched. To end a session outright, deactivate the account — the next request is then refused with 403.',
    });
  })
);

export default router;
