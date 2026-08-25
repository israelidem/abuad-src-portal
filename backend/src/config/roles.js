/**
 * Role definitions — the single source of truth for "who outranks whom".
 *
 * Before this file the role lists were written out by hand in seven
 * places: middleware/auth.js, middleware/maintenance.js,
 * services/ticketService.js (twice), services/moderationService.js,
 * routes/announcementRoutes.js and two zod enums in routes/adminRoutes.js.
 *
 * ticketService.js already warned about exactly this — "Keep this as the
 * single definition — a second copy is how a new role gets missed in one
 * place" — and then the copies accumulated anyway. Adding DEV proved the
 * point: seven edits, and a miss in any one of them is a role that is
 * staff on the ticket board but not in the maintenance guard.
 *
 * Everything here is derived from ROLE_RANK, so a new role is one line.
 */

/**
 * Ordered by privilege. The number is used only for comparisons; the gaps
 * leave room to insert a role between two existing ones without
 * renumbering.
 *
 * DEV outranks SUPER_ADMIN. That is not a courtesy — it is what makes DEV
 * usable as a recovery account, because a role that could be managed by
 * the accounts it exists to rescue is not a backstop.
 */
export const ROLE_RANK = Object.freeze({
  STUDENT: 0,
  REP: 20,
  ADMIN: 40,
  SUPER_ADMIN: 60,
  DEV: 80,
});

/** Every role, lowest privilege first. Drives the zod enums. */
export const ALL_ROLES = Object.freeze(
  Object.keys(ROLE_RANK).sort((a, b) => ROLE_RANK[a] - ROLE_RANK[b])
);

const atLeast = (role) =>
  Object.freeze(ALL_ROLES.filter((r) => ROLE_RANK[r] >= ROLE_RANK[role]));

/** REP and above — anyone who can act on other people's tickets. */
export const STAFF_ROLES = atLeast('REP');

/** ADMIN and above — moderation, flagging, de-anonymisation. */
export const ADMIN_ROLES = atLeast('ADMIN');

/** SUPER_ADMIN and above — portal settings, account creation, audit log. */
export const SUPER_ADMIN_ROLES = atLeast('SUPER_ADMIN');

/**
 * Roles that account management cannot touch.
 *
 * The API refuses to change the role of, or deactivate, an account in this
 * set — see assertCanManage in routes/adminRoutes.js. Granting or removing
 * DEV is a deliberate database action, documented in
 * prisma/sql/12_dev_role_and_comment_lifecycle.sql.
 *
 * The threat this closes is not a rogue developer; it is the ordinary case
 * where the council's admins lock themselves out, or where a compromised
 * SUPER_ADMIN session tries to remove the one account that could undo the
 * damage. Leaving DEV manageable from the same screen that caused the
 * problem removes the only path back.
 */
export const UNMANAGEABLE_ROLES = Object.freeze(['DEV']);

/**
 * Roles shown with a verification badge in the UI.
 *
 * REP and above: the badge answers "is this person actually the SRC?", and
 * the reason it exists is impersonation — a student posting advice under a
 * name that reads like an official one. STUDENT is deliberately absent; a
 * badge everyone has communicates nothing.
 */
export const VERIFIED_ROLES = STAFF_ROLES;

const rank = (user) => ROLE_RANK[typeof user === 'string' ? user : user?.role] ?? -1;

/** True when `user` holds `role` or better. Accepts a profile or a role string. */
export const hasRole = (user, role) => rank(user) >= (ROLE_RANK[role] ?? Infinity);

export const isStaffRole = (user) => hasRole(user, 'REP');
export const isAdminRole = (user) => hasRole(user, 'ADMIN');
export const isSuperAdminRole = (user) => hasRole(user, 'SUPER_ADMIN');

/** True when account management must refuse to act on this user. */
export const isUnmanageableRole = (user) =>
  UNMANAGEABLE_ROLES.includes(typeof user === 'string' ? user : user?.role);

/** True when `actor` outranks `target` strictly. */
export const outranks = (actor, target) => rank(actor) > rank(target);
