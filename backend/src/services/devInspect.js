/**
 * Read-only inspection for the DEV Command Center.
 *
 * Three tools share this module because they share one hard problem: showing a
 * developer real rows from a live database without turning a diagnostic screen
 * into a bulk export of student data or a back door around the portal's
 * existing privacy controls.
 *
 *   - Database Record Viewer (tool 15)
 *   - Permission Inspector (tool 7)
 *   - User Impersonation / View-As (tool 6)
 *
 * THE RULE THE RECORD VIEWER FOLLOWS
 * ------------------------------------------------------------
 * No SQL, and no column names, are ever accepted from the client. The obvious
 * implementation of "browse any table" is a `?table=` parameter interpolated
 * into a query, and that is an arbitrary-read primitive with a friendly UI on
 * top of it. Instead every readable table is declared below with an explicit
 * column allow-list, and the query is built through Prisma from that
 * declaration. A column that is not named here cannot be selected, sorted or
 * searched by any request, however it is constructed.
 *
 * WHAT IS DELIBERATELY NOT READABLE
 * ------------------------------------------------------------
 *   - `tickets.author_id`. This is the link that makes an anonymous report
 *     anonymous. The portal already has exactly one way to break that — POST
 *     /api/admin/tickets/:id/reveal, which demands a written reason and writes
 *     an audit row — and a table browser that showed the column would be a
 *     silent, unaudited alternative to it. Preserving that control matters
 *     more than the convenience.
 *
 *   - `profiles.matric_number` in bulk. A matric number identifies a real
 *     student and, combined with the point above, is the other half of
 *     de-anonymisation. It remains visible in the single-account inspector,
 *     which is a targeted lookup of one named person — the same exposure
 *     admins already have in User Management — but a screen that pages
 *     through every matric number in the university is a different thing.
 *
 *   - Push subscription keys and endpoints. A Web Push endpoint is a live
 *     capability URL for somebody's device.
 *
 * Nothing here is a substitute for the allow-list: `safeJson` in devGuards.js
 * redacts credential-shaped keys on the way out as a second line of defence,
 * but the first line is that the query never asks for them.
 */

import { prisma } from '../lib/prisma.js';
import { ApiError } from '../utils/ApiError.js';
import { paginate, pagination, safeJson, fingerprint } from './devGuards.js';
import {
  ALL_ROLES,
  ROLE_RANK,
  STAFF_ROLES,
  ADMIN_ROLES,
  SUPER_ADMIN_ROLES,
  DEV_ROLES,
} from '../config/roles.js';

// ------------------------------------------------------------
// Database Record Viewer — the allow-list
// ------------------------------------------------------------

/**
 * Every table the record viewer can read, and exactly which columns.
 *
 * `model`      the Prisma delegate name.
 * `columns`    the only fields that will ever be selected.
 * `searchable` text columns the `?search=` box may match against. Kept
 *              separate from `columns` because searching a column is a
 *              stronger capability than displaying it: it turns the viewer
 *              into a lookup tool. Ids are searchable, free text mostly is
 *              not.
 * `orderBy`    default sort. Newest-first wherever a timestamp exists, since
 *              "what happened recently" is the question being asked.
 * `note`       shown in the UI when a column is deliberately absent, so the
 *              omission reads as a decision rather than an oversight.
 */
export const READABLE_MODELS = {
  profiles: {
    label: 'Profiles',
    model: 'profile',
    columns: [
      'id',
      'email',
      'fullName',
      'faculty',
      'department',
      'role',
      'isActive',
      'emailVerifiedDomain',
      'srcDepartmentId',
      'createdAt',
      'updatedAt',
    ],
    searchable: ['id', 'email', 'fullName'],
    orderBy: { createdAt: 'desc' },
    note: 'Matric numbers are not listed here. Use the User Account Inspector for a single named account.',
  },

  tickets: {
    label: 'Tickets',
    model: 'ticket',
    columns: [
      'id',
      'ticketNumber',
      'isAnonymous',
      'faculty',
      'category',
      'urgency',
      'status',
      'departmentId',
      'assignedToId',
      'locationText',
      'dueAt',
      'resolvedAt',
      'closedAt',
      'upvoteCount',
      'commentCount',
      'isPublic',
      'isFlagged',
      'flagReason',
      'createdAt',
      'updatedAt',
    ],
    searchable: ['id', 'ticketNumber'],
    orderBy: { createdAt: 'desc' },
    note: 'author_id and description are omitted: the first is the anonymity link, the second is the report text. Use the Report Inspector for one ticket.',
  },

  ticket_comments: {
    label: 'Comments',
    model: 'ticketComment',
    columns: [
      'id',
      'ticketId',
      'isInternal',
      'isEdited',
      'moderationStatus',
      'moderationCategories',
      'moderationSeverity',
      'isHidden',
      'moderatedById',
      'moderatedAt',
      'flaggedAt',
      'deletedAt',
      'deletedById',
      'createdAt',
      'updatedAt',
    ],
    searchable: ['id', 'ticketId'],
    orderBy: { createdAt: 'desc' },
    note: 'Comment bodies are omitted. They are student speech and, on an anonymous ticket, attributable content.',
  },

  ticket_events: {
    label: 'Ticket events',
    model: 'ticketEvent',
    columns: ['id', 'ticketId', 'actorId', 'type', 'fromValue', 'toValue', 'createdAt'],
    searchable: ['id', 'ticketId', 'actorId'],
    orderBy: { createdAt: 'desc' },
    note: null,
  },

  ticket_attachments: {
    label: 'Attachments',
    model: 'ticketAttachment',
    columns: ['id', 'ticketId', 'storagePath', 'thumbPath', 'mimeType', 'sizeBytes', 'createdAt'],
    searchable: ['id', 'ticketId'],
    orderBy: { createdAt: 'desc' },
    note: null,
  },

  ticket_votes: {
    label: 'Votes',
    model: 'ticketVote',
    columns: ['id', 'ticketId', 'userId', 'createdAt'],
    searchable: ['ticketId', 'userId'],
    orderBy: { createdAt: 'desc' },
    note: null,
  },

  ticket_ratings: {
    label: 'Ticket ratings',
    model: 'ticketRating',
    columns: ['id', 'ticketId', 'userId', 'score', 'createdAt'],
    searchable: ['ticketId', 'userId'],
    orderBy: { createdAt: 'desc' },
    note: 'The free-text comment is omitted; it is written to SRC reps, not about the system.',
  },

  departments: {
    label: 'Departments',
    model: 'department',
    columns: ['id', 'name', 'slug', 'description', 'category', 'isActive', 'createdAt'],
    searchable: ['id', 'name', 'slug'],
    orderBy: { name: 'asc' },
    note: null,
  },

  notifications: {
    label: 'Notifications',
    model: 'notification',
    columns: ['id', 'userId', 'type', 'title', 'link', 'isRead', 'createdAt'],
    searchable: ['id', 'userId', 'type'],
    orderBy: { createdAt: 'desc' },
    note: 'The body is omitted: it quotes ticket content.',
  },

  push_subscriptions: {
    label: 'Push subscriptions',
    model: 'pushSubscription',
    columns: ['id', 'userId', 'userAgent', 'createdAt'],
    searchable: ['id', 'userId'],
    orderBy: { createdAt: 'desc' },
    note: 'The endpoint and encryption keys are never returned — an endpoint is a live capability URL for that device.',
  },

  announcements: {
    label: 'Announcements',
    model: 'announcement',
    columns: ['id', 'authorId', 'title', 'isPinned', 'publishedAt', 'createdAt', 'updatedAt'],
    searchable: ['id', 'title'],
    orderBy: { createdAt: 'desc' },
    note: null,
  },

  polls: {
    label: 'Polls',
    model: 'poll',
    columns: ['id', 'announcementId', 'question', 'closesAt', 'isActive', 'createdAt'],
    searchable: ['id', 'question'],
    orderBy: { createdAt: 'desc' },
    note: null,
  },

  poll_options: {
    label: 'Poll options',
    model: 'pollOption',
    columns: ['id', 'pollId', 'label', 'voteCount', 'position'],
    searchable: ['id', 'pollId'],
    orderBy: { position: 'asc' },
    note: null,
  },

  poll_votes: {
    label: 'Poll votes',
    model: 'pollVote',
    columns: ['id', 'pollId', 'optionId', 'userId', 'createdAt'],
    searchable: ['pollId', 'userId'],
    orderBy: { createdAt: 'desc' },
    note: null,
  },

  moderation_words: {
    label: 'Moderation words',
    model: 'moderationWord',
    columns: [
      'id',
      'term',
      'category',
      'severity',
      'isEnabled',
      'notes',
      'createdById',
      'createdAt',
      'updatedAt',
    ],
    searchable: ['id', 'term', 'category'],
    orderBy: { createdAt: 'desc' },
    note: null,
  },

  moderation_actions: {
    label: 'Moderation actions',
    model: 'moderationAction',
    columns: [
      'id',
      'commentId',
      'actorId',
      'actorRole',
      'action',
      'fromStatus',
      'toStatus',
      'createdAt',
    ],
    searchable: ['id', 'commentId', 'actorId', 'action'],
    orderBy: { createdAt: 'desc' },
    note: 'The moderator\u2019s written reason is omitted; read it through the moderation queue where it has context.',
  },

  audit_logs: {
    label: 'Audit log',
    model: 'auditLog',
    columns: ['id', 'actorId', 'action', 'entityType', 'entityId', 'ipAddress', 'createdAt'],
    searchable: ['id', 'actorId', 'action', 'entityType', 'entityId'],
    orderBy: { createdAt: 'desc' },
    note: 'Metadata is omitted here because reveal entries name a student. The Audit Log Explorer shows it with the surrounding context.',
  },

  portal_feedback: {
    label: 'Portal feedback',
    model: 'portalFeedback',
    columns: [
      'id',
      'userId',
      'category',
      'subject',
      'status',
      'pageUrl',
      'appVersion',
      'resolvedById',
      'resolvedAt',
      'createdAt',
      'updatedAt',
    ],
    searchable: ['id', 'userId', 'subject', 'status'],
    orderBy: { createdAt: 'desc' },
    note: null,
  },

  portal_ratings: {
    label: 'Portal ratings',
    model: 'portalRating',
    columns: ['id', 'userId', 'stars', 'promptRound', 'appVersion', 'dismissed', 'createdAt'],
    searchable: ['id', 'userId'],
    orderBy: { createdAt: 'desc' },
    note: 'The written reason is omitted; the Feedback & ratings review screen shows it.',
  },

  saved_views: {
    label: 'Saved views',
    model: 'savedView',
    columns: ['id', 'userId', 'name', 'createdAt'],
    searchable: ['id', 'userId', 'name'],
    orderBy: { createdAt: 'desc' },
    note: null,
  },

  app_settings: {
    label: 'App settings',
    model: 'appSettings',
    columns: [
      'id',
      'portalName',
      'supportEmail',
      'restrictSignupDomains',
      'allowSubdomains',
      'maintenanceMode',
      'allowStudentSignups',
      'requireMatricNumber',
      'allowAnonymousTickets',
      'maxAttachmentsPerTicket',
      'updatedById',
      'updatedAt',
    ],
    searchable: [],
    orderBy: { id: 'asc' },
    note: 'The domain allow/block lists are omitted: publishing them hands out the exact shape of an acceptable account.',
  },

  feature_flags: {
    label: 'Feature flags',
    model: 'featureFlag',
    columns: [
      'key',
      'description',
      'isEnabled',
      'rolloutPercentage',
      'createdById',
      'updatedById',
      'createdAt',
      'updatedAt',
    ],
    searchable: ['key', 'description'],
    orderBy: { key: 'asc' },
    note: 'Needs prisma/sql/13_dev_tools.sql.',
  },

  dev_test_data_marks: {
    label: 'Test data marks',
    model: 'devTestDataMark',
    columns: ['id', 'batch', 'entityType', 'entityId', 'createdById', 'createdAt'],
    searchable: ['batch', 'entityType', 'entityId'],
    orderBy: { createdAt: 'desc' },
    note: 'Needs prisma/sql/13_dev_tools.sql.',
  },
};

/** The catalog, as the UI lists it. Never includes the raw column allow-list logic. */
export const listModels = () =>
  Object.entries(READABLE_MODELS).map(([key, def]) => ({
    key,
    label: def.label,
    columns: def.columns,
    searchable: def.searchable,
    note: def.note,
  }));

/**
 * Reads one page of one allow-listed table.
 *
 * Every input is checked against the declaration rather than sanitised:
 * `orderBy` must name an allow-listed column, `search` is applied only to
 * declared searchable columns, and the select is built from `columns`. There
 * is no path by which a caller-supplied string reaches the query as an
 * identifier.
 */
export const readRecords = async ({ model, page, limit, search, orderBy, direction }) => {
  const def = READABLE_MODELS[model];
  if (!def) {
    throw new ApiError(
      404,
      'Unknown table. Only tables on the server-side allow-list can be read here.'
    );
  }

  const delegate = prisma[def.model];
  if (!delegate) {
    // Would mean the allow-list names a model the Prisma client does not
    // have — a code bug, not a caller mistake, so it is worth a distinct 500.
    throw new ApiError(500, `Table "${model}" is declared but not available in this build.`);
  }

  const { skip, take, page: safePage, limit: safeLimit } = paginate(
    { page, limit },
    { defaultLimit: 25, maxLimit: 100 }
  );

  const select = Object.fromEntries(def.columns.map((column) => [column, true]));

  const trimmed = typeof search === 'string' ? search.trim() : '';
  const where =
    trimmed && def.searchable.length
      ? {
          OR: def.searchable.map((column) => ({
            [column]: { contains: trimmed, mode: 'insensitive' },
          })),
        }
      : {};

  // Sorting is a declared column or the table's default. An unrecognised
  // value is ignored rather than rejected: a stale bookmark should still
  // render the table.
  const sortColumn = def.columns.includes(orderBy) ? orderBy : null;
  const sort = sortColumn
    ? { [sortColumn]: direction === 'asc' ? 'asc' : 'desc' }
    : def.orderBy;

  const [rows, total] = await Promise.all([
    delegate.findMany({ where, select, orderBy: sort, skip, take }),
    delegate.count({ where }),
  ]);

  return {
    model,
    label: def.label,
    columns: def.columns,
    searchable: def.searchable,
    note: def.note,
    // safeJson handles the BigInt columns (sizeBytes is int4, but a future
    // int8 would otherwise throw) and re-checks key names.
    rows: safeJson(rows),
    pagination: pagination(safePage, safeLimit, total),
  };
};

// ------------------------------------------------------------
// Permission Inspector
// ------------------------------------------------------------

/**
 * The capability matrix, derived from the same role lists the middleware uses.
 *
 * `requires` names a *list*, not a role, and the list is imported rather than
 * retyped. That is the whole point: if `ADMIN_ROLES` changes, this screen
 * changes with it. A hand-written matrix would be a fourth copy of the role
 * hierarchy, which is the class of bug config/roles.js was written to end.
 *
 * `enforcedBy` follows the convention set by settingsRegistry.js: a claim
 * about a permission that names no enforcing file is unverifiable, and a
 * permission screen that is wrong is worse than none.
 */
const CAPABILITIES = [
  {
    id: 'board.read',
    label: 'Read the public issue board',
    requires: 'PUBLIC',
    enforcedBy: 'routes/ticketRoutes.js (optionalAuth)',
  },
  {
    id: 'ticket.track',
    label: 'Track a ticket by its number without an account',
    requires: 'PUBLIC',
    enforcedBy: 'routes/ticketRoutes.js',
  },
  {
    id: 'ticket.create',
    label: 'Submit a report',
    requires: 'AUTH',
    enforcedBy: 'routes/ticketRoutes.js (requireAuth)',
  },
  {
    id: 'ticket.vote',
    label: 'Upvote a report',
    requires: 'AUTH',
    enforcedBy: 'routes/ticketRoutes.js (requireAuth)',
  },
  {
    id: 'comment.create',
    label: 'Comment on a report',
    requires: 'AUTH',
    enforcedBy: 'routes/ticketRoutes.js (requireAuth)',
  },
  {
    id: 'feedback.submit',
    label: 'Report a fault in the portal itself',
    requires: 'AUTH',
    enforcedBy: 'routes/feedbackRoutes.js (requireAuth)',
  },
  {
    id: 'ticket.status',
    label: "Change another person's ticket status",
    requires: 'STAFF',
    enforcedBy: 'routes/ticketRoutes.js (requireStaff)',
  },
  {
    id: 'ticket.assign',
    label: 'Assign a ticket',
    requires: 'STAFF',
    enforcedBy: 'routes/ticketRoutes.js (requireStaff)',
  },
  {
    id: 'comment.internal',
     label: 'Read and write SRC rep-only internal notes',
    requires: 'STAFF',
    enforcedBy: 'services/ticketService.js',
  },
  {
    id: 'analytics.read',
    label: 'Read portal analytics',
    requires: 'STAFF',
    enforcedBy: 'routes/adminRoutes.js (requireStaff)',
  },
  {
    id: 'feedback.review',
    label: 'Review portal bug reports and ratings',
    requires: 'STAFF',
    enforcedBy: 'routes/feedbackRoutes.js (requireStaff)',
  },
  {
    id: 'users.list',
    label: 'List user accounts',
    requires: 'ADMIN',
    enforcedBy: 'routes/adminRoutes.js (requireAdmin)',
  },
  {
    id: 'users.role',
    label: 'Change an account\u2019s role',
    requires: 'ADMIN',
    enforcedBy: 'routes/adminRoutes.js + config/roles.js canGrantRole',
  },
  {
    id: 'moderation.queue',
    label: 'Work the moderation queue',
    requires: 'ADMIN',
    enforcedBy: 'routes/adminRoutes.js (requireAdmin)',
  },
  {
    id: 'ticket.reveal',
    label: 'Reveal an anonymous author (audited, reason required)',
    requires: 'ADMIN',
    enforcedBy: 'routes/adminRoutes.js POST /tickets/:id/reveal',
  },
  {
    id: 'departments.manage',
    label: 'Create and retire departments',
    requires: 'ADMIN',
    enforcedBy: 'routes/departmentRoutes.js (requireAdmin)',
  },
  {
    id: 'settings.write',
    label: 'Change portal settings and maintenance mode',
    requires: 'SUPER_ADMIN',
    enforcedBy: 'routes/adminRoutes.js (requireSuperAdmin)',
  },
  {
    id: 'users.create',
    label: 'Create an account manually',
    requires: 'SUPER_ADMIN',
    enforcedBy: 'routes/adminRoutes.js (requireSuperAdmin)',
  },
  {
    id: 'audit.read',
    label: 'Read the audit trail',
    requires: 'SUPER_ADMIN',
    enforcedBy: 'routes/adminRoutes.js (requireSuperAdmin)',
  },
  {
    id: 'dev.console',
    label: 'Open the DEV Command Center',
    requires: 'DEV',
    enforcedBy: 'middleware/auth.js requireDev + routes/dev/index.js',
  },
  {
    id: 'dev.emergency',
    label: 'Use the emergency controls',
    requires: 'DEV',
    enforcedBy: 'routes/dev/emergency.js (typed confirmation, audited)',
  },
  {
    id: 'dev.records',
    label: 'Browse database records through the allow-list',
    requires: 'DEV',
    enforcedBy: 'services/devInspect.js READABLE_MODELS',
  },
];

/** Role lists, keyed by the name `requires` uses. */
const REQUIREMENT_ROLES = {
  PUBLIC: ALL_ROLES,
  AUTH: ALL_ROLES,
  STAFF: STAFF_ROLES,
  ADMIN: ADMIN_ROLES,
  SUPER_ADMIN: SUPER_ADMIN_ROLES,
  DEV: DEV_ROLES,
};

/**
 * Whether a role satisfies a requirement.
 *
 * PUBLIC and AUTH both resolve to "every role", because every signed-in
 * account holds them — the difference between them is whether a *session* is
 * needed, which is a property of the request, not of the role. The matrix
 * reports that distinction in the `requires` column rather than pretending a
 * role can fail it.
 */
const roleSatisfies = (role, requirement) =>
  (REQUIREMENT_ROLES[requirement] ?? []).includes(role);

export const permissionMatrix = () => ({
  roles: ALL_ROLES.map((role) => ({ role, rank: ROLE_RANK[role] })),
  capabilities: CAPABILITIES.map((capability) => ({
    ...capability,
    // Ordered lowest-rank-first so the matrix reads as a staircase and a
    // gap — a lower role holding something a higher one does not — is
    // immediately visible. That inversion is the exact bug config/roles.js
    // exists to prevent, so the screen is arranged to expose it.
    grantedTo: ALL_ROLES.filter((role) => roleSatisfies(role, capability.requires)),
  })),
  notes: [
    'Derived from the same role lists middleware/auth.js uses. This screen cannot disagree with the API.',
    'PUBLIC and AUTH are held by every role; the difference is whether a session is required, not which role.',
    'DEV is the only requirement a SUPER_ADMIN does not satisfy, deliberately.',
  ],
});

// ------------------------------------------------------------
// User Impersonation / View-As
// ------------------------------------------------------------

/**
 * Computes what one account can see and do — without becoming it.
 *
 * WHY THERE IS NO TOKEN
 * ------------------------------------------------------------
 * The usual "impersonate" feature mints a session for the target user. That is
 * the wrong shape here for two reasons that are not stylistic:
 *
 *   1. It grants. A DEV switching into a SUPER_ADMIN's session would be
 *      indistinguishable, to every downstream check, from that super admin —
 *      including for account management, where the portal deliberately gives
 *      DEV and SUPER_ADMIN different powers. "Impersonation must not silently
 *      grant broader privileges" is only true if no privilege is transferred
 *      at all.
 *
 *   2. It is unattributable. Actions taken inside a minted session are
 *      recorded against the impersonated account, so the audit trail
 *      confidently names the wrong person.
 *
 * So this returns a *description*: the target's role, the capabilities that
 * role satisfies, what the navigation would show them, and counts of the data
 * they would actually be able to reach. Every question "why can't this student
 * see their ticket" is asked for is answerable from that, and none of it
 * requires the ability to act as them.
 *
 * Each call is audited by the route, because reading a named person's account
 * state is a privacy-relevant act even when it is read-only.
 */
export const viewAsSummary = async (userId) => {
  const target = await prisma.profile.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      fullName: true,
      role: true,
      isActive: true,
      faculty: true,
      department: true,
      srcDepartmentId: true,
      emailVerifiedDomain: true,
      createdAt: true,
    },
  });

  if (!target) throw new ApiError(404, 'Account not found.');

  const matrix = permissionMatrix();

  const [ownTickets, assignedTickets, unreadNotifications, votes, comments, devices] =
    await Promise.all([
      prisma.ticket.count({ where: { authorId: target.id } }),
      prisma.ticket.count({ where: { assignedToId: target.id } }),
      prisma.notification.count({ where: { userId: target.id, isRead: false } }),
      prisma.ticketVote.count({ where: { userId: target.id } }),
      prisma.ticketComment.count({ where: { authorId: target.id, deletedAt: null } }),
      prisma.pushSubscription.count({ where: { userId: target.id } }),
    ]);

  /**
   * The board as this account would see it.
   *
   * Recomputed from the same predicate the ticket list uses rather than
   * described in prose, because "the student says they can't see it" is
   * usually a visibility-rule question and a paraphrase of the rule is not
   * evidence. Staff see everything; a student sees public tickets plus their
   * own.
   */
  const isStaff = STAFF_ROLES.includes(target.role);
  const visibleTickets = await prisma.ticket.count({
    where: isStaff ? {} : { OR: [{ isPublic: true }, { authorId: target.id }] },
  });

  return {
    target,
    /*
     * Stated explicitly in the payload, not just in the docs. The UI renders
     * it as a banner, so nobody can mistake this screen for a session.
     */
    mode: 'read-only',
    disclaimer:
      'No session or token is issued for this account. Everything below is computed server-side from that account\u2019s role and rows. You cannot act as this user from here.',
    effectiveRole: target.role,
    rank: ROLE_RANK[target.role] ?? null,
    // Inactive accounts are refused at requireAuth before any role check, so
    // a deactivated super admin can do nothing at all — which is exactly the
    // confusion this flag exists to clear up.
    blockedBy: target.isActive ? null : 'Account is deactivated: every authenticated request is refused with 403.',
    capabilities: matrix.capabilities.map((capability) => ({
      id: capability.id,
      label: capability.label,
      requires: capability.requires,
      granted: capability.grantedTo.includes(target.role),
      enforcedBy: capability.enforcedBy,
    })),
    navigation: {
      dashboard: true,
      report: target.isActive,
      admin: isStaff,
      moderation: ADMIN_ROLES.includes(target.role),
      portalSettings: SUPER_ADMIN_ROLES.includes(target.role),
      devConsole: DEV_ROLES.includes(target.role),
    },
    reach: {
      ownTickets,
      assignedTickets,
      visibleTicketsOnBoard: visibleTickets,
      unreadNotifications,
      votes,
      comments,
      registeredDevices: devices,
    },
  };
};

/**
 * One account in full, for the User Account Inspector.
 *
 * Deliberately a *targeted* lookup, which is why it may show the matric
 * number the bulk record viewer withholds: this is the same exposure User
 * Management already gives an admin about one named person, rather than a
 * pageable export of the whole university.
 *
 * Push subscriptions are reported as user agent plus a fingerprint of the
 * endpoint. The fingerprint answers the only question a developer actually has
 * — "is this the same device that failed yesterday" — while the endpoint
 * itself, which is a live capability URL, never leaves the server.
 */
export const accountDetail = async (userId) => {
  const profile = await prisma.profile.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      fullName: true,
      matricNumber: true,
      faculty: true,
      department: true,
      avatarUrl: true,
      role: true,
      isActive: true,
      emailVerifiedDomain: true,
      srcDepartmentId: true,
      srcDepartment: { select: { id: true, name: true, slug: true, isActive: true } },
      createdAt: true,
      updatedAt: true,
      _count: {
        select: {
          tickets: true,
          assignedTickets: true,
          comments: true,
          votes: true,
          ratings: true,
          notifications: true,
          pushSubscriptions: true,
          auditLogs: true,
          portalFeedback: true,
          portalRatings: true,
          moderationActions: true,
        },
      },
    },
  });

  if (!profile) throw new ApiError(404, 'Account not found.');

  const [subscriptions, recentAudit, recentTickets, moderationAgainst] = await Promise.all([
    prisma.pushSubscription.findMany({
      where: { userId },
      select: { id: true, endpoint: true, userAgent: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
    prisma.auditLog.findMany({
      where: { actorId: userId },
      select: { id: true, action: true, entityType: true, entityId: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
    prisma.ticket.findMany({
      where: { authorId: userId },
      select: {
        id: true,
        ticketNumber: true,
        status: true,
        category: true,
        isAnonymous: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
    // Comments of theirs the filter or a moderator acted on. The first thing
    // asked when an account complains its comments vanish.
    prisma.ticketComment.count({
      where: { authorId: userId, OR: [{ isHidden: true }, { moderationStatus: 'REJECTED' }] },
    }),
  ]);

  const devices = await Promise.all(
    subscriptions.map(async (sub) => ({
      id: sub.id,
      userAgent: sub.userAgent,
      // See the note above: comparable, not recoverable.
      endpointFingerprint: await fingerprint(sub.endpoint),
      createdAt: sub.createdAt,
    }))
  );

  const { _count, ...rest } = profile;

  return {
    profile: safeJson(rest),
    counts: _count,
    devices: safeJson(devices),
    moderationActionsAgainstTheirComments: moderationAgainst,
    recentAudit: safeJson(recentAudit),
    recentTickets: safeJson(recentTickets),
    notes: [
      'No credential of any kind is stored in the profiles table; authentication lives in Supabase Auth and is not readable here.',
      'Push endpoints are shown as fingerprints. Two identical fingerprints are the same device; the URL itself is never returned.',
    ],
  };
};
