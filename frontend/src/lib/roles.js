/**
 * Role hierarchy for the client — a deliberate mirror of
 * backend/src/config/roles.js.
 *
 * WHY THIS FILE EXISTS
 * ------------------------------------------------------------
 * The backend used to spell its role lists out by hand in seven places.
 * Adding SUPER_ADMIN in migration 04 meant finding all seven, one was
 * missed, and the highest-privilege role ended up with fewer permissions
 * than the role below it. config/roles.js was written to make that class of
 * bug impossible there.
 *
 * The client had exactly the same disease and it went unnoticed for longer,
 * because a missing role in the API is a 403 and a missing role here is a
 * blank screen. `AuthContext` derived `isStaff` / `isAdmin` / `isSuperAdmin`
 * from hand-written `role === '...'` comparisons that never mentioned DEV,
 * so a DEV account was authorised by every endpoint and locked out of every
 * admin route by its own navigation. That is a privilege *inversion*, and
 * the fact that it was only in the UI made it worse rather than better: the
 * account that exists to recover the portal could not open the pages it
 * exists to use.
 *
 * So the hierarchy is declared once, here, and every client-side role
 * question derives from it. Adding a role is one line, in both files.
 *
 * THIS IS NOT AUTHORISATION. The server decides. Everything here exists to
 * avoid rendering controls that would fail, and to avoid hiding controls
 * that would work.
 */

/**
 * Ordered by privilege. Must match ROLE_RANK in backend/src/config/roles.js.
 *
 * DEV outranks SUPER_ADMIN. The two share every permission; the rank
 * difference governs what can be done *to* them, not what they can do.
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

/** Every role, lowest privilege first. */
export const ALL_ROLES = Object.freeze(
  Object.keys(ROLE_RANK).sort((a, b) => ROLE_RANK[a] - ROLE_RANK[b])
);

const atLeast = (role) =>
  Object.freeze(ALL_ROLES.filter((r) => ROLE_RANK[r] >= ROLE_RANK[role]));

/** REP and above. */
export const STAFF_ROLES = atLeast('REP');

/** ADMIN and above. */
export const ADMIN_ROLES = atLeast('ADMIN');

/** SUPER_ADMIN and above — i.e. SUPER_ADMIN or DEV. */
export const SUPER_ADMIN_ROLES = atLeast('SUPER_ADMIN');

/**
 * DEV and above — the DEV Command Center.
 *
 * Mirrors DEV_ROLES in backend/src/config/roles.js, and is the one list here
 * that a SUPER_ADMIN is *not* in. Every other constant in this file follows
 * "higher rank inherits everything"; this one deliberately does not, because it
 * answers a different question — not "may this account run the portal" but "is
 * this account the maintainer of the software".
 *
 * The console reads the environment manifest, the raw request and error
 * telemetry, a database record viewer and the emergency controls. A council
 * admin reaching those would make granting the Developer permission
 * meaningless.
 *
 * As with everything else in this file: THIS IS NOT AUTHORISATION. `requireDev`
 * on the server decides, and it refuses a SUPER_ADMIN with a 403 whatever the
 * client believes. This exists so the console is not linked for accounts that
 * would only reach a 403, and — just as importantly — so it *is* linked for the
 * account that can use it. The bug this file's header describes was a DEV
 * account authorised by every endpoint and locked out by its own navigation.
 */
export const DEV_ROLES = atLeast('DEV');

/**
 * Roles that account management cannot touch from a lower rank.
 *
 * Mirrors PROTECTED_ROLES on the server. Used to render a DEV's row as a
 * read-only label instead of a role dropdown and a deactivate button.
 */
export const PROTECTED_ROLES = Object.freeze(['DEV']);

/**
 * Roles shown with a verification badge.
 *
 * REP and above: the badge answers "is this person actually the SRC?", and
 * the reason it exists is impersonation. STUDENT is deliberately absent; a
 * badge everyone has communicates nothing.
 */
export const VERIFIED_ROLES = STAFF_ROLES;

/** Rank of a role string or a profile. -1 for unknown/absent. */
const rankOf = (role) => (isKnownRole(role) ? ROLE_RANK[role] : -1);
const rank = (user) => rankOf(typeof user === 'string' ? user : user?.role);

/** True when `user` holds `role` or better. Accepts a profile or a role string. */
export const hasRole = (user, role) => isKnownRole(role) && rank(user) >= ROLE_RANK[role];

export const isStaffRole = (user) => hasRole(user, 'REP');
export const isAdminRole = (user) => hasRole(user, 'ADMIN');
export const isSuperAdminRole = (user) => hasRole(user, 'SUPER_ADMIN');

/** DEV only. Not a permission check — use the predicates above for those. */
export const isDevRole = (user) => (typeof user === 'string' ? user : user?.role) === 'DEV';

/**
 * Whether an account holds the Developer permission.
 *
 * Mirrors `hasDevAccess` on the server. Distinct from `isDevRole`: that one asks
 * "is this literally the DEV role", which is what the account-protection rules
 * need, while this is a rank question and so survives a role being added above
 * DEV. They give the same answer today; they would not if the hierarchy grew.
 */
export const hasDevAccess = (user) => hasRole(user, 'DEV');

/** True when `role` is protected from lower-ranked admins. */
export const isProtectedRole = (role) =>
  PROTECTED_ROLES.includes(typeof role === 'string' ? role : role?.role);

/**
 * Whether `actor` may perform an account-management action on `target`.
 *
 * Mirrors canManageAccount on the server, minus the refusal messages: the
 * API produces those, and duplicating them here would mean two sets of
 * wording to keep in step. Used only to decide whether to render a control.
 *
 * The rules, in order of precedence, are the server's:
 *   1. Nobody manages their own account here.
 *   2. A protected role (DEV) needs an actor of equal or higher rank, so
 *      only a DEV may act on a DEV.
 *   3. Otherwise the actor must outrank the target, or be equal.
 */
export const canManageAccount = (actor, target) => {
  if (!actor || !target) return false;
  if (actor.id === target.id) return false;

  const actorRank = rank(actor);
  const targetRank = rank(target);

  if (isProtectedRole(target.role) && actorRank < targetRank) return false;

  return actorRank >= targetRank;
};

/**
 * Whether `actor` may grant `role`.
 *
 * Mirrors canGrantRole: you cannot grant a role you do not hold. Drives
 * which options in the role dropdown are selectable, so a super admin is
 * not offered DEV and an admin is not offered SUPER_ADMIN.
 */
export const canGrantRole = (actor, role) =>
  isKnownRole(role) && ROLE_RANK[role] <= rank(actor);

/** Display label for a role. */
export const ROLE_LABELS = Object.freeze({
  STUDENT: 'Student',
  REP: 'SRC Rep',
  ADMIN: 'Admin',
  SUPER_ADMIN: 'Super Admin',
  DEV: 'Developer',
});

/** "SUPER_ADMIN" -> "Super Admin", falling back for an unknown role. */
export const roleLabel = (role) =>
  ROLE_LABELS[role] ?? String(role ?? '').replace(/_/g, ' ');
