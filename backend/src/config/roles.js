/**
 * Role hierarchy — the single source of truth for "who outranks whom".
 *
 * WHY THIS FILE EXISTS
 * ------------------------------------------------------------
 * Before this, the same role list was spelled out by hand in at least
 * seven places: middleware/auth.js, middleware/maintenance.js,
 * services/ticketService.js (twice), services/moderationService.js,
 * routes/announcementRoutes.js and two zod enums in routes/adminRoutes.js.
 *
 * Adding SUPER_ADMIN in migration 04 required finding all of them, and the
 * comments in those files record that at least one was missed (is_staff()
 * in SQL), which left the highest-privilege role with fewer permissions
 * than the role below it. ticketService.js had even warned about exactly
 * this — "keep this as the single definition, a second copy is how a new
 * role gets missed in one place" — and the copies accumulated anyway.
 *
 * A missed check for DEV is not a cosmetic bug, it is an authorisation
 * hole. So the hierarchy is declared once, here, and everything else in
 * this file is *derived* from ROLE_RANK. Adding a role is one line.
 *
 * THE DEV ROLE
 * ------------------------------------------------------------
 * DEV is the maintainer's account. The rule is deliberately simple:
 *
 *   DEV has every permission SUPER_ADMIN has, and one extra property that
 *   SUPER_ADMIN does not — it cannot be deactivated, demoted or deleted by
 *   a super admin.
 *
 * Permissions are inherited by rank (see `atLeast`), so DEV cannot be
 * accidentally omitted from a permission list. The protection is enforced
 * by PROTECTED_ROLES / canManageAccount below.
 */

/**
 * Ordered by privilege. The number is used only for comparisons; the gaps
 * leave room to insert a role between two existing ones without
 * renumbering.
 *
 * DEV outranks SUPER_ADMIN. That is not a courtesy — it is what makes DEV
 * usable as a recovery account, because a role that could be managed by
 * the accounts it exists to rescue is not a backstop. The two share every
 * permission; the rank difference governs what can be done *to* them, not
 * what they can do.
 */
export const ROLE_RANK = Object.freeze({
  STUDENT: 0,
  REP: 20,
  ADMIN: 40,
  SUPER_ADMIN: 60,
  DEV: 80,
});

const isKnownRole = (role) =>
  typeof role === 'string' && Object.prototype.hasOwnProperty.call(ROLE_RANK, role);

/** Every role, lowest privilege first. Drives the zod enums. */
export const ALL_ROLES = Object.freeze(
  Object.keys(ROLE_RANK).sort((a, b) => ROLE_RANK[a] - ROLE_RANK[b])
);

/**
 * Alias of ALL_ROLES.
 *
 * Both names are in use across the codebase and the test suite. Kept as
 * the same frozen array rather than a copy so they cannot drift.
 */
export const ROLES = ALL_ROLES;

const atLeast = (role) =>
  Object.freeze(ALL_ROLES.filter((r) => ROLE_RANK[r] >= ROLE_RANK[role]));

/** REP and above — anyone who can act on other people's tickets. */
export const STAFF_ROLES = atLeast('REP');

/** ADMIN and above — moderation, flagging, de-anonymisation. */
export const ADMIN_ROLES = atLeast('ADMIN');

/**
 * SUPER_ADMIN and above — portal settings, maintenance mode, the audit
 * trail, manual account creation.
 *
 * DEV is included because the requirement is that DEV can do everything a
 * super admin can. This constant is what requireSuperAdmin uses, so DEV
 * gains those routes through the authorisation layer itself rather than by
 * unhiding UI.
 */
export const SUPER_ADMIN_ROLES = atLeast('SUPER_ADMIN');

/**
 * DEV and above — the Developer Tools console and every `/api/dev` endpoint.
 *
 * This is the one list in this file that a SUPER_ADMIN is *not* in, and that
 * is the whole point of it. Every other constant here answers "can this
 * account run the council's portal"; this one answers "is this account the
 * maintainer of the software". The two are deliberately different questions:
 * the DEV console reads the environment manifest, the raw audit stream, the
 * database record viewer and the emergency controls, and a council admin
 * being able to reach those would make "grant the Developer permission"
 * meaningless.
 *
 * Written as `atLeast('DEV')` rather than the literal `['DEV']` for the same
 * reason as every other list in this file: if a role is ever inserted above
 * DEV it inherits the console automatically instead of silently ending up
 * with fewer permissions than the role beneath it — the exact mistake
 * migration 04 made with SUPER_ADMIN.
 *
 * Consumed by requireDev in middleware/auth.js. Nothing else should test
 * `role === 'DEV'` to make an authorisation decision.
 */
export const DEV_ROLES = atLeast('DEV');

/**
 * Roles that account management cannot touch from a lower rank.
 *
 * The API refuses to change the role of, deactivate, or delete an account
 * in this set unless the actor is of equal or higher rank — see
 * canManageAccount below and assertCanManage in routes/adminRoutes.js.
 * Granting or removing DEV is a deliberate database action, documented in
 * prisma/sql/12_dev_role_and_comment_lifecycle.sql.
 *
 * The threat this closes is not a rogue developer; it is the ordinary case
 * where the council's admins lock themselves out, or where a compromised
 * SUPER_ADMIN session tries to remove the one account that could undo the
 * damage. Leaving DEV manageable from the same screen that caused the
 * problem removes the only path back.
 *
 * Note that demotion is protected as well as deactivation. Protecting only
 * deactivation would be theatre: demote the DEV to STUDENT first and the
 * deactivation is then permitted.
 */
export const PROTECTED_ROLES = Object.freeze(['DEV']);

/** Alias of PROTECTED_ROLES — both names are in use at call sites. */
export const UNMANAGEABLE_ROLES = PROTECTED_ROLES;

/**
 * Roles shown with a verification badge in the UI.
 *
 * REP and above: the badge answers "is this person actually the SRC?", and
 * the reason it exists is impersonation — a student posting advice under a
 * name that reads like an official one. STUDENT is deliberately absent; a
 * badge everyone has communicates nothing.
 */
export const VERIFIED_ROLES = STAFF_ROLES;

/** Rank of a role string or a profile. -1 for unknown/absent. */
const rankOf = (role) => (isKnownRole(role) ? ROLE_RANK[role] : -1);
const rank = (user) => rankOf(typeof user === 'string' ? user : user?.role);

/** True when `user` holds `role` or better. Accepts a profile or a role string. */
export const hasRole = (user, role) =>
  isKnownRole(role) && rank(user) >= ROLE_RANK[role];

/** REP and above. */
export const isStaffRole = (user) => hasRole(user, 'REP');

/** ADMIN and above. */
export const isAdminRole = (user) => hasRole(user, 'ADMIN');

/** SUPER_ADMIN and above (i.e. SUPER_ADMIN or DEV). */
export const isSuperAdminRole = (user) => hasRole(user, 'SUPER_ADMIN');

/** DEV only. Not a permission check — see the predicates above for those. */
export const isDevRole = (user) =>
  (typeof user === 'string' ? user : user?.role) === 'DEV';

/**
 * Whether an account holds the Developer permission, i.e. may reach the DEV
 * Command Center and the `/api/dev` surface.
 *
 * Distinct from `isDevRole` on purpose. `isDevRole` asks "is this account
 * literally the DEV role", which is the question the account-protection
 * rules need. This asks "does this account have developer *permission*",
 * which is a rank question and therefore survives a future role being added
 * above DEV.
 *
 * A SUPER_ADMIN is false here, deliberately and by requirement.
 */
export const hasDevAccess = (user) => hasRole(user, 'DEV');

/** True when `role` is one the portal protects from lower-ranked admins. */
export const isProtectedRole = (role) =>
  PROTECTED_ROLES.includes(typeof role === 'string' ? role : role?.role);

/** Alias of isProtectedRole, accepting a profile or a role string. */
export const isUnmanageableRole = isProtectedRole;

/** True when `actor` outranks `target` strictly. */
export const outranks = (actor, target) => rank(actor) > rank(target);

/** "SUPER_ADMIN" -> "super admin", for user-facing refusal messages. */
const humanise = (role) => String(role).replace(/_/g, ' ').toLowerCase();

/**
 * Whether `actor` may perform an account-management action on `target`.
 *
 * Covers role changes, activation/deactivation and deletion — every
 * endpoint that mutates somebody else's account must route through this,
 * because a rule enforced in only one of them is not enforced at all.
 *
 * Returns a reason string on refusal rather than a bare false, so the API
 * can explain itself and the same wording appears wherever the check runs.
 *
 * The rules, in order of precedence:
 *
 *  1. Nobody manages their own account through the admin endpoints. Not a
 *     privilege question — it is how the last admin locks themselves out.
 *
 *  2. A protected role (DEV) can only be managed by an account of equal or
 *     higher rank. In practice that means only a DEV may act on a DEV, and
 *     a SUPER_ADMIN may not — which is the special rule for this role.
 *     Expressed as rank rather than "is the actor a DEV" so that it still
 *     holds if a higher role is added later.
 *
 *  3. Otherwise the actor must outrank the target, or be equal.
 *     Equal-rank is allowed because that is the existing behaviour for
 *     SUPER_ADMIN (one super admin can demote another, with the
 *     last-super-admin floor as the backstop) and removing it would change
 *     an unrelated, working rule.
 */
export const canManageAccount = (actor, target) => {
  if (!actor || !target) return { allowed: false, reason: 'Account not found.' };

  if (actor.id === target.id) {
    return {
      allowed: false,
      reason: 'You cannot change your own role or status here.',
    };
  }

  const actorRank = rank(actor);
  const targetRank = rank(target);

  if (isProtectedRole(target.role) && actorRank < targetRank) {
    /*
     * Deliberately specific. A vague "permission denied" here would send
     * a super admin looking for a bug in their own permissions, when the
     * refusal is intentional and permanent.
     */
    return {
      allowed: false,
      reason: 'The developer account is protected and cannot be modified.',
    };
  }

  if (actorRank < targetRank) {
    return {
      allowed: false,
      reason: `Only a ${humanise(target.role)} can modify another ${humanise(target.role)}.`,
    };
  }

  return { allowed: true, reason: null };
};

/**
 * Whether `actor` may grant `role` to somebody.
 *
 * Separate from canManageAccount because the two ask different questions:
 * that one is about the *target*, this is about the *privilege being
 * handed out*. An ADMIN passes the first check against a STUDENT but must
 * not be able to promote that student to SUPER_ADMIN.
 *
 * The rule: you cannot grant a role you do not hold. That single line
 * closes both the existing "admin promotes themselves a deputy" path and
 * the new "super admin mints a DEV to act on their behalf" one — the
 * latter matters because a DEV created by a super admin would be an
 * account they control that they are then forbidden from managing.
 */
export const canGrantRole = (actor, role) => {
  if (!isKnownRole(role)) return { allowed: false, reason: 'Unknown role.' };

  if (ROLE_RANK[role] > rank(actor)) {
    return {
      allowed: false,
      reason:
        role === 'DEV'
          ? 'Only a developer account can grant the developer role.'
          : `Only a ${humanise(role)} can grant ${humanise(role)}.`,
    };
  }

  return { allowed: true, reason: null };
};
