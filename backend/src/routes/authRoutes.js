/**
 * Authentication routes.
 *
 * Signup runs through this API (rather than straight from the browser
 * to Supabase) specifically so the email-domain policy can be enforced.
 *
 * Login, password reset and session refresh stay on the client via
 * supabase-js — there's no policy to apply and Supabase handles them
 * better than we would.
 */

import express from 'express';
import { supabaseAdmin } from '../lib/supabase.js';
import { prisma } from '../lib/prisma.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { requireAuth } from '../middleware/auth.js';
import { authLimiter, emailCheckLimiter, accountDeletionLimiter } from '../middleware/rateLimiter.js';

import { validateBody } from '../middleware/validate.js';
import { checkEmailDomain, isApprovedDomain } from '../services/domainPolicy.js';
import { getSettings } from '../services/settingsService.js';
import { checkSignupAllowed } from '../services/registrationPolicy.js';
import { invalidateUser } from '../services/authCache.js';
import {
  signupSchema,
  updateProfileSchema,
  checkEmailSchema,
  resendVerificationSchema,
  deleteAccountSchema,
} from '../validators/authSchemas.js';
import { recordAudit } from '../services/auditService.js';

const router = express.Router();

/**
 * POST /api/auth/check-email
 * Lets the signup form warn about a disallowed domain before the
 * user fills in the rest of the form.
 */
router.post(
  '/check-email',
  // Not the strict authLimiter: the signup form calls this while the user
  // is still typing, so a 10/15min budget shared across a campus NAT would
  // break the form for everyone. emailCheckLimiter is still IP-keyed to
  // stop the endpoint being farmed for "which emails are registered".
  emailCheckLimiter,
  validateBody(checkEmailSchema),

  asyncHandler(async (req, res) => {
    const { allowed, reason } = await checkEmailDomain(req.body.email);
    res.json({ allowed, reason: reason ?? null });
  })
);

/**
 * POST /api/auth/signup
 * Creates the auth user. The `on_auth_user_created` trigger creates
 * the matching profile row in the same transaction.
 */
router.post(
  '/signup',
  authLimiter,
  validateBody(signupSchema),
  asyncHandler(async (req, res) => {
    const { email, password, fullName, matricNumber, faculty, department } = req.body;

    // Registration switch. Checked here, before any Supabase work, because
    // this route holds the service-role key and is therefore the only path
    // that can mint an account — the browser cannot create one directly
    // (anon has no INSERT on profiles, see 06_security_hardening.sql).
    //
    // Read fresh: a stale cache entry could keep registration open for up
    // to the cache TTL after an admin closes it, and "closed" is exactly
    // the kind of decision that should take effect immediately.
    //
    // Note this gates account *creation* only. Login, password reset and
    // every existing account are untouched, so closing signups can never
    // lock out current students or staff.
    //
    // Read once and reused for the matric-number rule below: two separate
    // fresh reads could disagree if an admin saved between them, and would
    // double the settings latency on every signup for no benefit.
    const settings = await getSettings({ fresh: true });

    const signup = checkSignupAllowed(settings);
    if (!signup.allowed) throw new ApiError(403, signup.reason);

    const { allowed, reason } = await checkEmailDomain(email);
    if (!allowed) throw new ApiError(403, reason);

    /**
     * Matric number, required only if the admin says so.
     *
     * Checked here rather than in the Zod schema because the requirement
     * is a runtime setting, not a property of the request shape — a schema
     * built at import time cannot know what the admin chose this morning.
     *
     * Ordered before the Supabase Auth call for the same reason as the
     * duplicate check below: rejecting afterwards would leave an orphaned
     * auth user, and the student's corrected second attempt would then be
     * refused with "email already registered".
     */
    if (settings.requireMatricNumber && !matricNumber) {
      throw new ApiError(400, 'A matriculation number is required to register.');
    }

    // Check matric number before creating the auth user, so a duplicate
    // doesn't leave an orphaned account behind.
    if (matricNumber) {
      const clash = await prisma.profile.findUnique({ where: { matricNumber } });
      if (clash) throw new ApiError(409, 'That matric number is already registered.');
    }

    /**
     * Email confirmation, or not, depending on the portal setting.
     *
     * `email_confirm: true` tells Supabase to mark the address confirmed
     * without sending anything. That is the default and it is what the portal
     * has always done — students here register with personal addresses rather
     * than institutional ones, so there is no domain to trust and no mail
     * sender configured.
     *
     * With `requireEmailVerification` on, the account is created unconfirmed
     * and Supabase's own sign-in check keeps it out until the address is
     * proven. Read from the same fresh settings object as the switches above,
     * so a change takes effect on the next registration rather than after a
     * cache TTL.
     *
     * ## What this flag does NOT do
     *
     * It does not send the email. `admin.createUser` never sends one, by
     * design — it is the admin API. Delivery needs two things this codebase
     * cannot do or verify:
     *
     *   1. Supabase's project-level "Confirm email" setting enabled, and
     *   2. custom SMTP configured in the Supabase dashboard, because the
     *      built-in mailer is rate-limited to a handful of messages an hour and
     *      is documented as unsuitable for production.
     *
     * Both are dashboard actions. `MAIL_SENDER_READY` is the operator's
     * assertion that they have been done, and PATCH /api/admin/settings refuses
     * to turn this setting on without it — see the guard there for why a single
     * UI click must not be able to lock out every future registration.
     *
     * POST /api/auth/resend-verification re-triggers the mail once a sender
     * exists.
     */
    const requireVerification = settings.requireEmailVerification === true;

    const { data, error } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: !requireVerification,
      user_metadata: {
        full_name: fullName,
        matric_number: matricNumber || null,
        faculty: faculty || null,
      },
    });

    if (error) {
      if (/already registered|already been registered/i.test(error.message)) {
        throw new ApiError(409, 'An account with this email already exists.');
      }
      throw new ApiError(400, error.message);
    }

    // Fill in fields the trigger doesn't cover
    const approved = await isApprovedDomain(email);
    await prisma.profile.update({
      where: { id: data.user.id },
      data: {
        department: department || null,
        emailVerifiedDomain: approved,
      },
    }).catch(() => {}); // trigger already created the row; non-fatal

    /*
     * The response shape differs, because the next screen differs. A student
     * who can sign in immediately and one who must go and find an email need
     * different instructions, and getting that wrong reads as a failed
     * registration. `verificationRequired` lets the frontend pick without
     * having to know the setting.
     */
    if (requireVerification) {
      /*
       * Fired but not awaited, and failure is swallowed.
       *
       * The account exists and is valid at this point. If the resend call fails
       * — no sender configured, rate limited, Supabase hiccup — the right
       * outcome is still a 201 with "check your email", because the student can
       * ask for another one from the sign-in screen. Turning a mail failure
       * into a failed signup would strand an account that was already created,
       * and the student's second attempt would be refused as a duplicate.
       */
      supabaseAdmin.auth
        .resend({ type: 'signup', email })
        .then(({ error: resendError }) => {
          if (resendError) {
            req.log.warn('auth.verification_mail_failed', {
              userId: data.user.id,
              // The message, not the address: a log line is the wrong place for
              // a student's email.
              message: resendError.message,
            });
          }
        })
        .catch((err) => {
          req.log.warn('auth.verification_mail_failed', {
            userId: data.user.id,
            message: err.message,
          });
        });

      return res.status(201).json({
        message:
          'Account created. Check your email for a verification link, then sign in.',
        userId: data.user.id,
        verificationRequired: true,
      });
    }

    res.status(201).json({
      message: 'Account created successfully. You can now sign in.',
      userId: data.user.id,
      verificationRequired: false,
    });
  })
);

/**
 * POST /api/auth/resend-verification
 *
 * Re-sends the signup confirmation mail.
 *
 * ## Why this is unauthenticated, and why that is safe
 *
 * The caller cannot sign in — that is the situation it exists for — so there is
 * no token to present. What it accepts is an email address, and what it does
 * with one is ask Supabase to re-send a mail it has already sent once.
 *
 * The abuse it must not enable is mail amplification: an attacker pointing it
 * at somebody else's address repeatedly. Three things bound that.
 *
 *   1. `authLimiter` — 10 per 15 minutes per IP, the same budget as signup.
 *   2. Supabase applies its own per-address resend interval, so a flood is
 *      refused at the source rather than relayed.
 *   3. The response is identical whether or not the address exists. An account
 *      that is already confirmed, or was never registered, gets the same 202
 *      as one awaiting verification — otherwise this becomes the account
 *      enumeration oracle that POST /api/auth/check-email is rate-limited to
 *      avoid being.
 *
 * Returns 202 rather than 200: the request has been accepted, and whether a
 * mail arrives is not something this endpoint can honestly claim to know.
 */
router.post(
  '/resend-verification',
  authLimiter,
  validateBody(resendVerificationSchema),
  asyncHandler(async (req, res) => {
    const email = req.body.email.trim().toLowerCase();

    const settings = await getSettings({ fresh: true });

    /*
     * Nothing to resend when verification is off — every account is
     * auto-confirmed. Answered with the same 202 rather than an error, because
     * a different response here would tell an unauthenticated caller how the
     * portal is configured.
     */
    if (settings.requireEmailVerification === true) {
      const { error } = await supabaseAdmin.auth
        .resend({ type: 'signup', email })
        .catch((err) => ({ error: err }));

      if (error) {
        // Logged, not returned. The caller learns nothing either way.
        req.log.warn('auth.resend_failed', { message: error.message });
      }
    }

    res.status(202).json({
      message:
        'If that address is awaiting verification, a new link is on its way. Check your inbox and spam folder.',
    });
  })
);

/**
 * GET /api/auth/me
 * Returns the signed-in user's profile — the source of truth for
 * role and identity. Replaces the old hardcoded faculty/matric values.
 */
router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({ profile: req.user });
  })
);

/**
 * PATCH /api/auth/me
 * Persists profile edits. Previously this only fired an alert().
 */
router.patch(
  '/me',
  requireAuth,
  validateBody(updateProfileSchema),
  asyncHandler(async (req, res) => {
    const { fullName, matricNumber, faculty, department, avatarUrl } = req.body;

    if (matricNumber) {
      const clash = await prisma.profile.findUnique({ where: { matricNumber } });
      if (clash && clash.id !== req.user.id) {
        throw new ApiError(409, 'That matric number is already registered.');
      }
    }

    /*
     * Requirement 6's other half: the three identity fields are mandatory
     * at signup, so this endpoint must not be the way they get emptied
     * again. `matricNumber: ''` would otherwise be written as null below
     * and quietly undo the registration requirement.
     *
     * Scoped to fields that currently *hold* a value. Accounts created
     * before this release have NULLs, and the brief requires they keep
     * working — so a legacy profile may still be saved with them blank
     * (and filling one in is a one-way improvement). What is refused is
     * clearing a value that is already there.
     */
    const clearing = [];
    if (matricNumber !== undefined && !matricNumber) clearing.push('matricNumber');
    if (faculty !== undefined && !faculty) clearing.push('faculty');
    if (department !== undefined && !department) clearing.push('department');

    if (clearing.length) {
      // One read, only when something is actually being blanked.
      const current = await prisma.profile.findUnique({
        where: { id: req.user.id },
        select: { matricNumber: true, faculty: true, department: true },
      });

      const LABELS = {
        matricNumber: 'matric number',
        faculty: 'faculty',
        department: 'department',
      };

      const wouldClear = clearing.filter((f) => current?.[f]);
      if (wouldClear.length) {
        throw new ApiError(
          400,
          `Your ${wouldClear
            .map((f) => LABELS[f])
            .join(', ')} cannot be removed. Update it to a new value instead.`
        );
      }
    }


    const updated = await prisma.profile.update({
      where: { id: req.user.id },
      data: {
        ...(fullName     !== undefined && { fullName }),
        ...(matricNumber !== undefined && { matricNumber: matricNumber || null }),
        ...(faculty      !== undefined && { faculty: faculty || null }),
        ...(department   !== undefined && { department: department || null }),
        ...(avatarUrl    !== undefined && { avatarUrl: avatarUrl || null }),
      },
    });

    // After the write, never before: invalidating first leaves a window in
    // which a concurrent request re-reads and re-caches the *old* row, and
    // the stale copy then outlives the change it was meant to clear.
    //
    // Not a privilege change — role is not editable here, see the field
    // allow-list in updateProfileSchema — but without this the user's own
    // edit would appear not to have saved for a few seconds.
    invalidateUser(req.user.id);

    res.json({ profile: updated, message: 'Profile updated.' });
  })
);

/**
 * DELETE /api/auth/me
 *
 * Students may permanently close their own account. Historical tickets,
 * comments and audit rows remain useful, but the profile is converted into a
 * de-identified inactive tombstone before the Supabase auth identity is
 * removed. The auth FK is intentionally removed by migration 16 because a
 * retained tombstone must outlive its auth.users row.
 */
router.delete(
  '/me',
  requireAuth,
  accountDeletionLimiter,
  validateBody(deleteAccountSchema),
  asyncHandler(async (req, res) => {
    if (req.user.role !== 'STUDENT') {
      throw new ApiError(403, 'Only student accounts can be deleted here. Contact an administrator to retire an SRC rep account.');
    }

    const userId = req.user.id;
    const anonymisedEmail = `deleted+${userId}@invalid.local`;

    // Record the action before anonymising the actor. This row remains the
    // minimum trace that the account owner initiated deletion.
    await recordAudit(req, 'account.self_delete_requested', 'Profile', userId, {
      retainedAs: 'Deleted account',
    });

    await prisma.$transaction(async (tx) => {
      // Remove account-owned derivative data. Reports, comments, moderation
      // history, ticket events and audit rows are deliberately retained.
      await tx.ticketVote.deleteMany({ where: { userId } });
      await tx.ticketRating.deleteMany({ where: { userId } });
      await tx.notification.deleteMany({ where: { userId } });
      await tx.pushSubscription.deleteMany({ where: { userId } });
      await tx.pollVote.deleteMany({ where: { userId } });
      await tx.savedView.deleteMany({ where: { userId } });
      await tx.portalRating.deleteMany({ where: { userId } });
      await tx.portalFeedback.updateMany({ where: { userId }, data: { userId: null } });

      await tx.profile.update({
        where: { id: userId },
        data: {
          email: anonymisedEmail,
          fullName: 'Deleted account',
          matricNumber: null,
          faculty: null,
          department: null,
          avatarUrl: null,
          role: 'STUDENT',
          isActive: false,
          emailVerifiedDomain: false,
          srcDepartmentId: null,
        },
      });
    });

    // The inactive profile already blocks API access. Removing the auth row
    // additionally prevents future sign-in and refresh-token recovery.
    const { error } = await supabaseAdmin.auth.admin.deleteUser(userId);
    if (error) {
      req.log.error('auth.delete_user_failed', { userId, message: error.message });
      throw new ApiError(502, 'Your account was deactivated, but final authentication cleanup failed. Contact support.');
    }

    invalidateUser(userId);
    res.json({ message: 'Your account has been permanently deleted.' });
  })
);

export default router;
