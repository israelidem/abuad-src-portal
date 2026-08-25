/**
 * Ticket business logic.
 *
 * Route handlers stay thin; the rules that must never be bypassed live
 * here. Two of these are security-critical:
 *
 *   serialiseTicket() — strips author identity from anonymous tickets.
 *     `authorId` is always stored (so abuse can be traced by an admin),
 *     which means anonymity is an *API-layer* guarantee. Every response
 *     path must go through this function.
 *
 *   canViewTicket() / canEditTicket() — the old app decided this in React
 *     state, so anyone could flip themselves to admin. Now it's derived
 *     from the database role on every request.
 */

import { prisma } from '../lib/prisma.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../lib/logger.js';
import { isStaffRole, isAdminRole } from '../config/roles.js';

/** Hours to resolve, by urgency. Drives the SLA countdown and overdue flag. */
const SLA_HOURS = {
  HIGH: 24,
  MEDIUM: 72,
  LOW: 168, // one week
};

/**
 * How long a student keeps the ability to delete their own comment.
 *
 * Exported because the route enforces it and the serialiser reports the
 * remaining time from it; two copies of "30 minutes" would eventually
 * disagree and the UI would offer a button the API refuses.
 *
 * Measured from the row's `created_at`, which is a database default — the
 * client never supplies it, so the window cannot be extended by sending a
 * different timestamp.
 */
export const COMMENT_DELETE_WINDOW_MS = 30 * 60 * 1000;

/**
 * Ticket states in which the public comment thread is closed to students.
 *
 * RESOLVED and CLOSED, deliberately by name rather than "not open": the
 * list is tied to specific statuses so that adding a future state
 * (ESCALATED, say) does not silently close discussion on it.
 *
 * REOPENED is *not* here. A reopened ticket is live again, and the whole
 * point of reopening is that the conversation continues.
 */
const COMMENTS_CLOSED_STATUSES = ['RESOLVED', 'CLOSED'];

export const calculateDueDate = (urgency, from = new Date()) => {
  const hours = SLA_HOURS[urgency] ?? SLA_HOURS.MEDIUM;
  return new Date(from.getTime() + hours * 60 * 60 * 1000);
};

/**
 * Staff = anyone who can act on other people's tickets.
 *
 * Exported because routes need the same test when gating staff-only
 * fields on a shared endpoint. Keep this as the single definition — a
 * second copy is how a new role gets missed in one place.
 */
/** Delegates to config/roles.js, which ranks SUPER_ADMIN and DEV above ADMIN. */
export const isStaffUser = isStaffRole;

const isStaff = isStaffUser;

/** Only these transitions are legal. Anything else is a 400. */
const ALLOWED_TRANSITIONS = {
  PENDING: ['IN_PROGRESS', 'RESOLVED', 'CLOSED'],
  IN_PROGRESS: ['RESOLVED', 'CLOSED', 'PENDING'],
  RESOLVED: ['CLOSED', 'REOPENED'],
  CLOSED: ['REOPENED'],
  REOPENED: ['IN_PROGRESS', 'RESOLVED', 'CLOSED'],
};

export const assertValidTransition = (from, to) => {
  if (from === to) {
    throw new ApiError(400, `Ticket is already ${to.toLowerCase().replace('_', ' ')}.`);
  }
  const allowed = ALLOWED_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw new ApiError(
      400,
      `Cannot move a ${from.toLowerCase().replace('_', ' ')} ticket to ${to
        .toLowerCase()
        .replace('_', ' ')}.`
    );
  }
};

/** Author, assignee and staff can see private tickets. Everyone else needs isPublic. */
export const canViewTicket = (ticket, user) => {
  if (ticket.isPublic && !ticket.isFlagged) return true;
  if (!user) return false;
  if (isStaff(user)) return true;
  if (ticket.authorId === user.id) return true;
  if (ticket.assignedToId === user.id) return true;
  return false;
};

/**
 * Students may edit their own ticket only while it's still PENDING —
 * once staff have engaged, the record needs to stay stable.
 * Admins can always edit.
 */
/** ADMIN and above — SUPER_ADMIN and DEV must never have fewer rights than ADMIN. */
const isAdminUser = isAdminRole;

export const canEditTicket = (ticket, user) => {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  if (ticket.authorId !== user.id) return false;
  return ticket.status === 'PENDING';
};

export const canDeleteTicket = (ticket, user) => {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  return ticket.authorId === user.id && ticket.status === 'PENDING';
};

/**
 * Why a student may not comment on this ticket, or null if they may.
 *
 * Returns the message rather than a boolean so the route and the
 * serialiser produce identical wording — the API's 409 body and the
 * notice rendered in place of the comment box are the same string, which
 * is what stops "the button vanished with no explanation".
 *
 * Two distinct rules, in order of precedence:
 *
 *   CLOSED   — nobody comments, staff included. That was the behaviour
 *              before this change and is preserved: a closed ticket is
 *              finished, and reopening is the documented way back in.
 *
 *   RESOLVED — the thread closes for students only. Staff keep the
 *              ability to post, because they still need to attach an
 *              internal note or answer a rating that came in afterwards,
 *              and removing that would be a regression in their workflow
 *              that nothing in the requirement asked for.
 *
 * Deliberately keyed on `status`, not on `resolvedAt` or "is it not
 * pending": the status column is the one thing the transition state
 * machine guarantees is correct.
 */
export const commentClosureReason = (ticket, user) => {
  if (!ticket) return 'Ticket not found.';

  if (ticket.status === 'CLOSED') {
    return 'This report is closed. Reopen it to continue the discussion.';
  }

  if (ticket.status === 'RESOLVED' && !isStaff(user)) {
    return 'This report has been resolved, so comments are now closed. Reopen it if the problem is still there.';
  }

  return null;
};

/**
 * Whether this viewer may post a comment right now.
 *
 * Signed out is a separate case from "the thread is closed" and the UI
 * shows different copy for each, so both are reported.
 */
export const canCommentOnTicket = (ticket, user) =>
  Boolean(user) && commentClosureReason(ticket, user) === null;

/**
 * Milliseconds of deletion window left on a comment, from the server's
 * clock.
 *
 * Follows the pattern established by `editWindowMs` on announcements: the
 * server sends the *remaining duration*, never the deadline. A client that
 * computed `createdAt + 30 minutes` itself would be wrong by however far
 * the device clock has drifted, and would then offer a delete button the
 * API rejects — or hide one that would still have worked.
 *
 * Staff are reported as having an open-ended window (Infinity is not JSON,
 * so `null` means "no limit") because their permission comes from
 * moderation rights, not from recency.
 */
export const commentDeleteWindowRemaining = (comment, viewer, now = Date.now()) => {
  if (!comment || !viewer) return 0;
  if (isStaff(viewer)) return null;
  if (comment.authorId !== viewer.id) return 0;

  const created = new Date(comment.createdAt).getTime();
  if (!Number.isFinite(created)) return 0;

  return Math.max(0, COMMENT_DELETE_WINDOW_MS - (now - created));
};

/**
 * Whether this viewer may delete this comment.
 *
 * The authority for this is the DELETE route, which re-derives it from the
 * database row on every request. This function exists so the UI can render
 * the right control, and is written to give the same answer.
 */
export const canDeleteComment = (comment, viewer, now = Date.now()) => {
  if (!comment || !viewer) return false;
  if (comment.deletedAt) return false;

  // Staff moderation rights are unchanged by this feature: they were able
  // to remove any comment before and still are.
  if (isStaff(viewer)) return true;

  // Students: own comment only, inside the window. Ownership first, so a
  // student can never learn anything about someone else's comment age.
  if (comment.authorId !== viewer.id) return false;

  return commentDeleteWindowRemaining(comment, viewer, now) > 0;
};

/** What Prisma should select for an author, when identity is shown at all. */
export const authorSelect = {
  id: true,
  fullName: true,
  avatarUrl: true,
  role: true,
  department: true,
};

export const ticketInclude = {
  author: { select: authorSelect },
  assignedTo: { select: authorSelect },
  departmentRef: { select: { id: true, name: true, slug: true } },
  attachments: {
    select: { id: true, storagePath: true, thumbPath: true, mimeType: true, sizeBytes: true },
  },
  /**
   * The resolution rating, if one has been left.
   *
   * Included on the ticket read because the client has to know whether to
   * ask for it, and the only trustworthy answer to "has this student
   * already rated?" is the row itself. It was previously never selected,
   * so `ticket.rating` was permanently undefined — which is why the
   * rating form reappeared after every refresh even though the API was
   * correctly refusing the second submission with a 409.
   *
   * `_count` cannot substitute: the score and comment are also needed, to
   * render the rating back on the timeline.
   */
  rating: {
    select: { id: true, score: true, comment: true, userId: true, createdAt: true },
  },
  _count: { select: { comments: true, votes: true } },
};

/**
 * Converts a ticket row into an API response.
 *
 * Anonymity is applied here and nowhere else. Staff see a
 * `hasHiddenAuthor` marker so the UI can label the ticket, but still
 * never receive the identity — only the audit log links the two.
 */
export const serialiseTicket = (ticket, viewer = null, { hasVoted = null } = {}) => {
  if (!ticket) return null;

  const viewerIsStaff = isStaff(viewer);
  const viewerIsAuthor = viewer?.id === ticket.authorId;

  const overdue =
    ticket.dueAt != null &&
    !['RESOLVED', 'CLOSED'].includes(ticket.status) &&
    new Date(ticket.dueAt) < new Date();

  const base = {
    id: ticket.id,
    ticketNumber: ticket.ticketNumber,
    faculty: ticket.faculty,
    category: ticket.category,
    description: ticket.description,
    urgency: ticket.urgency,
    status: ticket.status,

    location: {
      text: ticket.locationText,
      lat: ticket.locationLat ?? null,
      lng: ticket.locationLng ?? null,
    },

    department: ticket.departmentRef ?? null,
    assignedTo: ticket.assignedTo ?? null,

    // Raw foreign keys alongside the nested objects. Without these the
    // client can't pre-select a <select> or tell "unassigned" from
    // "assigned to someone I can't see", so edit forms silently reset
    // to a blank value and then submit that blank as a real change.
    departmentId: ticket.departmentId ?? null,
    assignedToId: ticket.assignedToId ?? null,

    dueAt: ticket.dueAt,
    isOverdue: overdue,
    resolvedAt: ticket.resolvedAt,
    closedAt: ticket.closedAt,

    upvoteCount: ticket._count?.votes ?? ticket.upvoteCount ?? 0,
    commentCount: ticket._count?.comments ?? ticket.commentCount ?? 0,

    isPublic: ticket.isPublic,
    isAnonymous: ticket.isAnonymous,

    attachments: ticket.attachments ?? [],

    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,

    /**
     * Whether the comment thread accepts new posts, and why not.
     *
     * Sent as state rather than left for the client to derive from
     * `status`, because the rule differs by role — a resolved ticket is
     * closed to the reporter and open to staff — and duplicating that in
     * React is how the two drift apart. The API is the authority; this is
     * the same decision it will make when the POST arrives.
     */
    commentsClosed: commentClosureReason(ticket, viewer) !== null,
    commentsClosedReason: commentClosureReason(ticket, viewer),

    // Lets the client render the right controls without duplicating rules
    permissions: {
      canEdit: canEditTicket(ticket, viewer),
      canDelete: canDeleteTicket(ticket, viewer),
      canManage: viewerIsStaff,
      // Was `Boolean(viewer)`, which reported "you can comment" on
      // resolved and closed tickets and left the form enabled until the
      // POST came back rejected.
      canComment: canCommentOnTicket(ticket, viewer),
    },
  };

  if (hasVoted !== null) base.hasVoted = hasVoted;

  /**
   * Resolution rating.
   *
   * Exposed to the reporter (so the prompt is never shown twice) and to
   * staff (so they can see the feedback on work they did). Withheld from
   * uninvolved viewers on the *ticket* payload — the timeline is the place
   * this is published, and it goes through serialiseEvent, which applies
   * the anonymity rules.
   *
   * `null` rather than absent when unrated, so the client can distinguish
   * "not rated" from "not told".
   */
  if (viewerIsAuthor || viewerIsStaff) {
    base.rating = ticket.rating
      ? {
          score: ticket.rating.score,
          comment: ticket.rating.comment ?? null,
          createdAt: ticket.rating.createdAt,
        }
      : null;

    // Derived server-side for the same reason as canComment: the rules
    // (reporter only, resolved only, once only) live in one place.
    base.permissions.canRate =
      viewerIsAuthor &&
      COMMENTS_CLOSED_STATUSES.includes(ticket.status) &&
      !ticket.rating;
  }

  // Flag reason is an internal moderation note
  if (viewerIsStaff) {
    base.isFlagged = ticket.isFlagged;
    base.flagReason = ticket.flagReason;
  }

  if (ticket.isAnonymous && !viewerIsAuthor) {
    base.author = null;
    base.isOwnTicket = false;
    if (viewerIsStaff) base.hasHiddenAuthor = true;
    return base;
  }

  base.author = ticket.author ?? null;
  base.isOwnTicket = viewerIsAuthor;
  return base;
};

/** Internal comments are stripped for anyone who isn't staff. */
export const serialiseComment = (comment, viewer = null, { now = Date.now() } = {}) => {
  if (!comment) return null;

  const viewerIsStaff = isStaff(viewer);
  const isOwnComment = viewer?.id === comment.authorId;
  const deleteWindowMs = commentDeleteWindowRemaining(comment, viewer, now);

  return {
    id: comment.id,
    body: comment.body,
    author: comment.author ?? null,
    isInternal: comment.isInternal,
    isEdited: comment.isEdited,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,

    // Moderation state is staff-only, with one deliberate exception: the
    // author is told their own comment is under review. Without that they
    // see a comment nobody replies to and file a support ticket about it.
    //
    // `moderationReason` quotes the terms that matched, so it goes to
    // staff ONLY — showing it to the author hands them a working recipe
    // for rewording past the filter.
    ...(viewerIsStaff
      ? {
          moderationStatus: comment.moderationStatus ?? 'APPROVED',
          moderationReason: comment.moderationReason ?? null,
          moderationCategories: comment.moderationCategories ?? [],
          moderationSeverity: comment.moderationSeverity ?? null,
          isHidden: comment.isHidden ?? false,
          moderatedAt: comment.moderatedAt ?? null,
          flaggedAt: comment.flaggedAt ?? null,
        }
      : isOwnComment && comment.moderationStatus && comment.moderationStatus !== 'APPROVED'
        ? { moderationStatus: comment.moderationStatus, isHidden: comment.isHidden ?? false }
        : {}),

    /**
     * Remaining deletion window, in milliseconds.
     *
     * `null` means no limit (staff). `0` means the window has closed, or
     * the viewer never had one. A duration rather than a deadline so a
     * skewed device clock cannot disagree with the server about whether
     * the button should be there — same reasoning as `editWindowMs` on
     * announcements.
     *
     * Only sent to someone who could act on it; there is no reason for a
     * third party to learn how long is left on someone else's comment.
     */
    ...(isOwnComment || viewerIsStaff ? { deleteWindowMs } : {}),

    permissions: {
      canEdit: isOwnComment || isAdminUser(viewer),
      // Was `isOwnComment || viewerIsStaff`, with no time limit — a student
      // could delete a comment from any point in the past. Now derived
      // from the same helper the DELETE route enforces with.
      canDelete: canDeleteComment(comment, viewer, now),
    },
  };
};


/**
 * Timeline entry. Actors are always shown — staff actions are
 * accountable — but an anonymous author's own CREATED event is masked.
 *
 * `rating` is the ticket's stored TicketRating row, passed in by the
 * timeline route. RATED events carry the score in `toValue` but have never
 * carried the comment, so the text is read back from the rating record
 * itself rather than duplicated onto the event. That also means every
 * rating already in the database renders correctly, including ones left
 * before this code existed — the data was there, nothing was reading it.
 */
export const serialiseEvent = (event, ticket, rating = null) => {
  const base = {
    id: event.id,
    type: event.type,
    from: event.fromValue,
    to: event.toValue,
    metadata: event.metadata ?? null,
    actor:
      ticket?.isAnonymous && event.actorId === ticket.authorId
        ? null
        : event.actor ?? null,
    createdAt: event.createdAt,
  };

  if (event.type !== 'RATED') return base;

  /**
   * Score resolution order: the event's own metadata (written by newer
   * submissions), then `toValue` (every historical row), then the rating
   * record. Falling through rather than picking one keeps rows written by
   * any version of this code renderable.
   */
  const score =
    Number(event.metadata?.score) ||
    Number(event.toValue) ||
    rating?.score ||
    null;

  return {
    ...base,
    rating: score
      ? {
          score,
          // The event metadata copy wins when present, because a future
          // edit to the rating should not silently rewrite what the
          // timeline said at the time. Falls back to the live record for
          // historical events, which is the only place the text exists.
          comment: event.metadata?.comment ?? rating?.comment ?? null,
        }
      : null,
  };
};

/** Records a timeline entry. Never throws — an audit failure must not fail the action. */
export const recordEvent = async (client, { ticketId, actorId, type, from, to, metadata }) => {
  try {
    await client.ticketEvent.create({
      data: {
        ticketId,
        actorId: actorId ?? null,
        type,
        fromValue: from ?? null,
        toValue: to ?? null,
        metadata: metadata ?? undefined,
      },
    });
  } catch (err) {
    // The timeline is the ticket's audit trail, so a silent gap here is a
    // gap in the record of who did what. Still non-fatal — the status
    // change itself must not be rolled back — but it leaves a trace now.
    logger.error('ticket.event_record_failed', { ticketId, type, actorId, err });
  }
};

/** Maps the `sort` allowlist to Prisma orderBy. */
export const buildOrderBy = (sort) => {
  switch (sort) {
    case 'oldest':
      return [{ createdAt: 'asc' }];
    case 'most_voted':
      return [{ upvoteCount: 'desc' }, { createdAt: 'desc' }];
    case 'most_discussed':
      return [{ commentCount: 'desc' }, { createdAt: 'desc' }];
    case 'due_soon':
      // Unset due dates sort last rather than first
      return [{ dueAt: { sort: 'asc', nulls: 'last' } }];
    case 'urgency':
      // HIGH → LOW happens to be reverse-alphabetical
      return [{ urgency: 'desc' }, { createdAt: 'desc' }];
    case 'newest':
    default:
      return [{ createdAt: 'desc' }];
  }
};

/**
 * Translates list filters into a Prisma `where`.
 *
 * Visibility is applied first and cannot be overridden by query
 * parameters: anonymous callers only ever see public, unflagged tickets.
 */
export const buildWhere = (query, viewer) => {
  const {
    status,
    category,
    urgency,
    departmentId,
    assignedToId,
    faculty,
    q,
    scope,
    includePrivate,
    mine,
    overdue,
  } = query;

  // `?mine=true` is the alias the dashboard has always sent. Treated as
  // scope=mine so both spellings resolve to the same filter.
  const effectiveScope = scope === 'all' && mine ? 'mine' : scope;

  const where = { AND: [] };

  if (isStaff(viewer)) {
    // Staff see private and anonymous submissions by default — they are
    // the people meant to action them. Only an explicit
    // `includePrivate=false` narrows the view to the public board.
    //
    // This was the anonymous-feedback bug: `includePrivate` defaulted to
    // false, so `isPublic: true` was appended to *every* staff query and
    // private reports never reached an admin screen.
    if (includePrivate === false) where.AND.push({ isPublic: true });
  } else if (viewer) {
    where.AND.push({
      OR: [
        { isPublic: true, isFlagged: false },
        { authorId: viewer.id },
        { assignedToId: viewer.id },
      ],
    });
  } else {
    where.AND.push({ isPublic: true, isFlagged: false });
  }

  if (effectiveScope === 'mine') {
    if (!viewer) throw new ApiError(401, 'Sign in to view your tickets.');
    // Anonymous tickets still match here: authorId is retained on the row
    // precisely so a student keeps access to what they filed. Anonymity is
    // applied on the way out by serialiseTicket, not by dropping the link.
    where.AND.push({ authorId: viewer.id });
  } else if (effectiveScope === 'assigned') {
    if (!isStaff(viewer)) throw new ApiError(403, 'Only SRC staff have an assigned queue.');
    where.AND.push({ assignedToId: viewer.id });
  }

  if (status) where.AND.push({ status });
  if (category) where.AND.push({ category });
  if (urgency) where.AND.push({ urgency });
  if (departmentId) where.AND.push({ departmentId });
  if (assignedToId) where.AND.push({ assignedToId });
  if (faculty) where.AND.push({ faculty: { contains: faculty, mode: 'insensitive' } });

  // Past the SLA deadline and not yet closed out. RESOLVED/CLOSED are
  // excluded because a ticket that was answered late is no longer an
  // action item — leaving them in made the "needs attention" queue mostly
  // historical noise.
  if (overdue) {
    where.AND.push({
      dueAt: { not: null, lt: new Date() },
      status: { notIn: ['RESOLVED', 'CLOSED'] },
    });
  }

  if (q) {
    where.AND.push({
      OR: [
        { description: { contains: q, mode: 'insensitive' } },
        { locationText: { contains: q, mode: 'insensitive' } },
        { ticketNumber: { contains: q, mode: 'insensitive' } },
        { faculty: { contains: q, mode: 'insensitive' } },
      ],
    });
  }

  return where.AND.length ? where : {};
};

/** Loads a ticket and enforces view permission in one step. */
export const getTicketOrThrow = async (id, viewer, { include = ticketInclude } = {}) => {
  const ticket = await prisma.ticket.findUnique({ where: { id }, include });

  if (!ticket) throw new ApiError(404, 'Ticket not found.');

  // 404 rather than 403 — don't confirm a hidden ticket exists
  if (!canViewTicket(ticket, viewer)) throw new ApiError(404, 'Ticket not found.');

  return ticket;
};
