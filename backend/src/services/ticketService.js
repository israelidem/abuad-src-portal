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
 * Declared once, as COMMENTS_LOCKED_STATUSES below, and referenced from
 * both the lock check and the rating gate. There used to be a second copy
 * here under a different name; two lists spelling out the same rule is how
 * they end up disagreeing.
 */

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
/**
 * SUPER_ADMIN outranks ADMIN, and DEV outranks SUPER_ADMIN, so both count
 * as staff everywhere ADMIN does. Delegated to config/roles.js so there is
 * one list to change rather than one per file.
 */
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

/**
 * ------------------------------------------------------------
 * Comment rules
 * ------------------------------------------------------------
 */

/**
 * Statuses in which the discussion is closed to students.
 *
 * Tied to the lifecycle state, not to anything the frontend decides.
 * RESOLVED and CLOSED are both terminal from a student's point of view:
 * the work is finished and the thread is a record of it. REOPENED is
 * deliberately absent — reopening a report is precisely the act of saying
 * "this is not finished", so it must reopen the discussion with it.
 *
 * CLOSED was already refused by the POST handler with a bespoke check;
 * that check is subsumed here so both statuses go through one rule.
 */
export const COMMENTS_LOCKED_STATUSES = ['RESOLVED', 'CLOSED'];

/** True when the report's own state has closed the student discussion. */
export const areCommentsLocked = (ticket) =>
  COMMENTS_LOCKED_STATUSES.includes(ticket?.status);

/**
 * The lock message for a locked report, by status.
 *
 * The two are worded differently on purpose: "resolved" and "closed" are
 * different outcomes and the student's next step differs (reopen vs. accept
 * the resolution), so a single generic string would be less useful and
 * would make the two indistinguishable to the UI.
 */
const commentLockMessage = (ticket) =>
  ticket?.status === 'RESOLVED'
    ? 'This report has been resolved, so comments are now closed.'
    : 'This report is closed, so comments are now closed.';

/**
 * Whether the thread is closed to `user`, ignoring authentication.
 *
 * Two distinct rules, in order of precedence:
 *
 *   CLOSED   — nobody posts, staff included. A closed report is finished
 *              and reopening is the documented way back in. This is
 *              pre-existing behaviour and is preserved.
 *
 *   RESOLVED — closed to the reporter only. Staff keep the ability to post,
 *              because they still attach internal notes and answer ratings
 *              that arrive afterwards, and removing that would be a
 *              regression in their workflow that nothing asked for.
 *
 * Deliberately keyed on `status`, not on `resolvedAt` or "is it not
 * pending": the status column is the one thing the transition state machine
 * guarantees is correct.
 */
const isThreadLockedFor = (ticket, user) => {
  if (ticket?.status === 'CLOSED') return true;
  return areCommentsLocked(ticket) && !isStaff(user);
};

/**
 * Whether `user` may post a comment on `ticket`.
 *
 * The single authority for "may this person post". The POST handler
 * enforces with it, serialiseTicket renders `permissions.canComment` from
 * it, and commentClosureReason below reports the same decision as a bare
 * message — so the button, the explanatory notice and the 409 body cannot
 * drift apart, because there is only one rule.
 *
 * Returns a reason rather than a bare false so the API message and the
 * UI's explanation come from the same place.
 */
export const canCommentOnTicket = (ticket, user) => {
  // Checked before status so a signed-out visitor is told to sign in
  // rather than told the thread is closed, which would be a different and
  // misleading instruction.
  if (!user) {
    return { allowed: false, reason: 'Sign in to join the discussion.' };
  }

  if (isThreadLockedFor(ticket, user)) {
    return { allowed: false, reason: commentLockMessage(ticket) };
  }

  return { allowed: true, reason: null };
};

/**
 * Why the discussion is closed for this viewer, or null if it is open.
 *
 * The message-only form of canCommentOnTicket, for the `commentsClosed` /
 * `commentsClosedReason` fields the client renders in place of the comment
 * box. Signing out is deliberately *not* a closure: an anonymous visitor
 * sees the box and is prompted to sign in when they use it, which is the
 * pre-existing behaviour.
 */
export const commentClosureReason = (ticket, user) => {
  if (!ticket) return 'Ticket not found.';
  return isThreadLockedFor(ticket, user) ? commentLockMessage(ticket) : null;
};

/**
 * Milliseconds left in the deletion window; 0 once it has passed.
 *
 * Purely a function of the clock — ownership and staff rights are decided
 * by the callers below. `now` accepts a Date or an epoch-millisecond
 * number, because serialiseComment threads a `Date.now()` through while the
 * route and the tests work in Dates; coercing here is cheaper than getting
 * it wrong at one of three call sites.
 *
 * A non-finite `createdAt` yields 0 rather than NaN, so a malformed row
 * fails closed instead of comparing NaN <= 0 and silently permitting.
 */
export const commentDeleteMsRemaining = (comment, now = new Date()) => {
  const created = new Date(comment?.createdAt).getTime();
  if (!Number.isFinite(created)) return 0;

  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(nowMs)) return 0;

  return Math.max(0, COMMENT_DELETE_WINDOW_MS - (nowMs - created));
};

/**
 * Whether `user` may delete `comment`.
 *
 * Three separate rules, deliberately not collapsed:
 *
 *   Staff (REP and above) delete under the existing moderation rules,
 *   with no time limit. That is pre-existing behaviour and moderation
 *   would be useless with a 30-minute expiry — abuse is often reported
 *   long after it is posted.
 *
 *   The author may delete their own comment, but only inside the window.
 *
 *   Everybody else, never. Note the ownership test comes before the
 *   window test, so another student's expired comment and another
 *   student's fresh comment produce the same refusal — the response must
 *   not become an oracle for other people's comment timestamps.
 */
export const canDeleteComment = (comment, user, now = new Date()) => {
  if (!comment || !user) return { allowed: false, reason: 'Sign in to manage your comments.' };

  // Already removed: nothing left to authorise, and returning true here
  // would let a second DELETE overwrite the original deleted_by.
  if (comment.deletedAt) {
    return { allowed: false, reason: 'This comment has already been removed.' };
  }

  if (isStaff(user)) return { allowed: true, reason: null, isModeration: true };

  if (comment.authorId !== user.id) {
    return { allowed: false, reason: 'You can only delete your own comments.' };
  }

  if (commentDeleteMsRemaining(comment, now) <= 0) {
    return {
      allowed: false,
      reason:
        'The 30-minute window for deleting this comment has passed. Ask an SRC admin if it needs removing.',
    };
  }

  return { allowed: true, reason: null, isModeration: false };
};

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
 * Milliseconds of deletion window left on a comment *for this viewer*.
 *
 * The viewer-aware companion to commentDeleteMsRemaining: that one answers
 * "how old is this comment", this one answers "how long has this person
 * got". Kept separate because the route and the tests need the pure clock
 * answer, while the serialiser needs the per-viewer one.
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

  return commentDeleteMsRemaining(comment, now);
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
   * This is the fix for "the feedback request keeps coming back". The row
   * was always written, and `ticket_ratings.ticket_id` is UNIQUE so a
   * second one was always refused — but the ticket payload never carried
   * it. ResolutionActions initialises its `rated` flag from
   * `ticket.rating`, which was therefore permanently undefined, so the
   * form re-appeared on every mount: refresh, re-login, navigate away and
   * back. The state was persisted all along; it simply was not being read.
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
 * The lighter include used by the ticket *list*.
 *
 * WHY A SECOND SHAPE
 * ------------------------------------------------------------
 * Prisma loads each relation as its own query, so `ticketInclude` costs five
 * extra round trips per page. On a detail view that is the right trade — every
 * one of those relations is rendered. On the list it was waste: TicketCard reads
 * only the author and the department. `attachments`, `rating` and `assignedTo`
 * were fetched, serialised, gzipped and sent for twenty tickets so that nothing
 * could display them.
 *
 * `_count` is the interesting omission. It recomputes what
 * `tickets.upvote_count` and `tickets.comment_count` already hold — columns the
 * database maintains by trigger, that this codebase trusts enough to *sort* the
 * public board on (see buildOrderBy), and that `serialiseTicket` already falls
 * back to. Trusting them for ordering while recounting them for display was
 * inconsistent in the direction that costs a query; the Reconciliation Tool in
 * the DEV console exists to catch drift in exactly these two columns, which is
 * the safety net that makes trusting them reasonable.
 *
 * `votes` is included as a *filtered* relation rather than fetched separately.
 * The list route used to issue its own `ticketVote.findMany` after the page came
 * back, which could not start until the ids were known — a strictly serial round
 * trip. Nesting it here means Prisma batches it with the other relations.
 * Callers pass the viewer id; an anonymous caller gets no vote relation at all,
 * which is correct since there is nobody to have voted.
 */
export const ticketListInclude = (viewerId = null) => ({
  author: { select: authorSelect },
  departmentRef: { select: { id: true, name: true, slug: true } },
  ...(viewerId
    ? { votes: { where: { userId: viewerId }, select: { id: true }, take: 1 } }
    : {}),
});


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
      /*
       * `canComment` was `Boolean(viewer)` — "signed in" — which is why a
       * resolved report still showed a comment box. It now carries the
       * real answer, from the same function the POST handler enforces
       * with, so the button and the API can never disagree.
       */
      canComment: canCommentOnTicket(ticket, viewer).allowed,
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
      COMMENTS_LOCKED_STATUSES.includes(ticket.status) &&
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
export const serialiseComment = (
  comment,
  viewer = null,
  { now = Date.now(), anonymousTicket = false } = {}
) => {
  if (!comment) return null;

  const viewerIsStaff = isStaff(viewer);
  const isOwnComment = viewer?.id === comment.authorId;
  const moderationStatus = comment.moderationStatus ?? 'APPROVED';
  const bodyVisible =
    viewerIsStaff ||
    (isOwnComment && moderationStatus === 'PENDING') ||
    (moderationStatus === 'APPROVED' && comment.isHidden !== true);
  const authorVisible = !anonymousTicket || viewerIsStaff || isOwnComment;
  const deleteWindowMs = commentDeleteWindowRemaining(comment, viewer, now);

  return {
    id: comment.id,
    // A rejected/removed comment is not readable by its author. Pending
    // comments remain readable only to their author so the UI can explain
    // what happened; staff can read all states for moderation.
    body: bodyVisible ? comment.body : null,
    author: authorVisible ? comment.author ?? null : null,
    isOwnComment,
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
          moderationStatus,
          moderationReason: comment.moderationReason ?? null,
          moderationCategories: comment.moderationCategories ?? [],
          moderationSeverity: comment.moderationSeverity ?? null,
          isHidden: comment.isHidden ?? false,
          moderatedAt: comment.moderatedAt ?? null,
          flaggedAt: comment.flaggedAt ?? null,
        }
      : isOwnComment && moderationStatus !== 'APPROVED'
        ? { moderationStatus, isHidden: comment.isHidden ?? false }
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
      /*
       * Was `isOwnComment || viewerIsStaff`, i.e. an author could delete
       * their own comment forever. The 30-minute window is now applied
       * from the same helper the DELETE handler uses, so what the UI
       * offers and what the API permits are the same decision.
       *
       * `now` is threaded through rather than defaulted, so every field on
       * this payload is computed against one instant.
       */
      canDelete: canDeleteComment(comment, viewer, now).allowed,
    },

    /*
     * When the author's deletion window closes, as an absolute instant.
     *
     * Sent as an ISO timestamp derived from the server's own clock rather
     * than as "minutes left", so a client whose clock is wrong shows the
     * wrong countdown but still cannot delete late — the server re-checks
     * regardless. Omitted entirely once the window has passed or for
     * anyone but the author, so it never leaks other people's timings.
     */
    ...(isOwnComment && !viewerIsStaff && commentDeleteMsRemaining(comment, now) > 0
      ? {
          deletableUntil: new Date(
            new Date(comment.createdAt).getTime() + COMMENT_DELETE_WINDOW_MS
          ).toISOString(),
        }
      : {}),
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
    if (!isStaff(viewer)) throw new ApiError(403, 'Only SRC reps have an assigned queue.');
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
