/**
 * Ticket routes.
 *
 * Handlers stay thin — permissions, anonymity and workflow rules live in
 * services/ticketService.js. Every response goes through serialiseTicket()
 * so an anonymous author can never leak through a new endpoint.
 */

import express from 'express';

import { prisma } from '../lib/prisma.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { requireAuth, optionalAuth, requireStaff, requireAdmin } from '../middleware/auth.js';
import {
  createTicketLimiter,
  interactionLimiter,
  commentLimiter,
} from '../middleware/rateLimiter.js';

import { validateBody, validateQuery, validateParams } from '../middleware/validate.js';
import { notify } from '../services/pushService.js';
import { getSettings } from '../services/settingsService.js';
import {
  evaluateComment,
  recordModerationAction,
  MODERATION_ACTION,
} from '../services/moderationService.js';

import {
  createTicketSchema,
  updateTicketSchema,
  updateTicketStatusSchema,
  assignTicketSchema,
  flagTicketSchema,
  createCommentSchema,
  updateCommentSchema,
  listTicketsQuerySchema,
  ticketIdParamSchema,
  createRatingSchema,
  reopenTicketSchema,
} from '../validators/ticketSchemas.js';
import {
  calculateDueDate,
  assertValidTransition,
  canEditTicket,
  canDeleteTicket,
  canDeleteComment,
  commentClosureReason,
  COMMENT_DELETE_WINDOW_MS,
  isStaffUser,
  canCommentOnTicket,
  canDeleteComment,
  ticketInclude,

  authorSelect,
  serialiseTicket,
  serialiseComment,
  serialiseEvent,
  recordEvent,
  buildOrderBy,
  buildWhere,
  getTicketOrThrow,
} from '../services/ticketService.js';

const router = express.Router();

/**
 * Human-readable status names for notification copy. The enum values are
 * fine in JSON but "IN_PROGRESS" reads badly on a lock screen.
 */
const STATUS_LABELS = {
  PENDING: 'Pending',
  IN_PROGRESS: 'In Progress',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
  REOPENED: 'Reopened',
};

/**
 * GET /api/tickets
 * Public board. Signed-in callers additionally see their own private
 * tickets; staff can opt into all private tickets with includePrivate.
 */
router.get(
  '/',
  optionalAuth,
  validateQuery(listTicketsQuerySchema),
  asyncHandler(async (req, res) => {
    const { page, limit, sort } = req.query;
    const viewer = req.user ?? null;

    const where = buildWhere(req.query, viewer);
    const skip = (page - 1) * limit;

    const [total, tickets] = await Promise.all([
      prisma.ticket.count({ where }),
      prisma.ticket.findMany({
        where,
        include: ticketInclude,
        orderBy: buildOrderBy(sort),
        skip,
        take: limit,
      }),
    ]);

    // One query for the viewer's votes across this page, rather than N+1
    let votedIds = new Set();
    if (viewer && tickets.length) {
      const votes = await prisma.ticketVote.findMany({
        where: { userId: viewer.id, ticketId: { in: tickets.map((t) => t.id) } },
        select: { ticketId: true },
      });
      votedIds = new Set(votes.map((v) => v.ticketId));
    }

    res.json({
      tickets: tickets.map((t) =>
        serialiseTicket(t, viewer, { hasVoted: viewer ? votedIds.has(t.id) : null })
      ),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
        hasNext: skip + tickets.length < total,
        hasPrev: page > 1,
      },
    });
  })
);

/**
 * GET /api/tickets/stats
 * Counts for the dashboard. Defined before /:id so "stats" isn't
 * captured as a ticket ID.
 */
router.get(
  '/stats',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const viewer = req.user ?? null;
    // Mirrors the list endpoint's filters so the counts describe the list
    // the user is actually looking at.
    //
    // Previously hardcoded to `{ scope: 'all', includePrivate: false }`,
    // which caused two visible defects:
    //
    //   * The student dashboard sends `?mine=true`. Forcing scope 'all'
    //     meant "My reports" summarised the entire public board, so the
    //     tiles never matched the list beneath them.
    //   * `includePrivate: false` appended `isPublic: true` for staff too,
    //     so private and anonymous submissions were missing from every
    //     admin total — the same root cause as the anonymous-ticket bug.
    const where = buildWhere(
      {
        scope: 'all',
        mine: req.query.mine === 'true' || req.query.mine === true,
        includePrivate: req.query.includePrivate === 'false' ? false : undefined,
      },
      viewer
    );

    const [byStatus, byCategory, byUrgency, total, overdue] = await Promise.all([
      prisma.ticket.groupBy({ by: ['status'], where, _count: true }),
      prisma.ticket.groupBy({ by: ['category'], where, _count: true }),
      prisma.ticket.groupBy({ by: ['urgency'], where, _count: true }),
      prisma.ticket.count({ where }),
      prisma.ticket.count({
        where: {
          AND: [
            where,
            { dueAt: { lt: new Date() } },
            { status: { notIn: ['RESOLVED', 'CLOSED'] } },
          ],
        },
      }),
    ]);

    const tally = (rows, key) =>
      rows.reduce((acc, r) => ({ ...acc, [r[key]]: r._count }), {});

    res.json({
      total,
      overdue,
      byStatus: tally(byStatus, 'status'),
      byCategory: tally(byCategory, 'category'),
      byUrgency: tally(byUrgency, 'urgency'),
    });
  })
);

/**
 * POST /api/tickets
 * ticket_number is assigned by a Postgres sequence, so concurrent
 * submissions can't collide.
 */
router.post(
  '/',
  requireAuth,
  createTicketLimiter,
  validateBody(createTicketSchema),
  asyncHandler(async (req, res) => {
    const { attachments, ...data } = req.body;

    /**
     * Portal policy, enforced server-side.
     *
     * The submission form also hides the anonymity checkbox and caps the
     * picker, but the form is not the boundary — these checks are what
     * actually hold when someone posts straight to the API.
     *
     * Read fresh: an admin turning anonymity off wants it off now, not up
     * to CACHE_TTL_MS later. Ticket creation is rate-limited and far less
     * frequent than the maintenance check the cache exists for, so the
     * extra round-trip is affordable here.
     */
    const { allowAnonymousTickets, maxAttachmentsPerTicket } = await getSettings({ fresh: true });

    if (data.isAnonymous && !allowAnonymousTickets) {
      throw new ApiError(403, 'Anonymous submissions are currently disabled.');
    }

    if (attachments && attachments.length > maxAttachmentsPerTicket) {
      throw new ApiError(
        400,
        `You can attach at most ${maxAttachmentsPerTicket} file${maxAttachmentsPerTicket === 1 ? '' : 's'}.`
      );
    }

    if (data.departmentId) {
      const dept = await prisma.department.findUnique({ where: { id: data.departmentId } });
      if (!dept || !dept.isActive) throw new ApiError(400, 'That department is not available.');

      // The form now asks only "which department?", so the category is
      // derived from that choice. An explicit category still wins, which
      // keeps older clients working and lets staff override the mapping
      // when one department handles more than one kind of issue.
      data.category ??= dept.category;
    }

    // Belt and braces. The validator already requires one of the two, but
    // a department row predating the category column would leave us
    // inserting null into a NOT NULL column — a 500 where a sensible
    // default costs nothing.
    data.category ??= 'OTHER';

    const ticket = await prisma.$transaction(async (tx) => {
      const created = await tx.ticket.create({
        data: {
          ...data,
          authorId: req.user.id,
          dueAt: calculateDueDate(data.urgency),
          attachments: attachments?.length ? { create: attachments } : undefined,
        },
        include: ticketInclude,
      });

      await recordEvent(tx, {
        ticketId: created.id,
        actorId: req.user.id,
        type: 'CREATED',
        to: created.status,
      });

      return created;
    });

    res.status(201).json({ ticket: serialiseTicket(ticket, req.user, { hasVoted: false }) });
  })
);

/** GET /api/tickets/:id */
router.get(
  '/:id',
  optionalAuth,
  validateParams(ticketIdParamSchema),
  asyncHandler(async (req, res) => {
    const viewer = req.user ?? null;
    const ticket = await getTicketOrThrow(req.params.id, viewer);

    const hasVoted = viewer
      ? Boolean(
          await prisma.ticketVote.findUnique({
            where: { ticketId_userId: { ticketId: ticket.id, userId: viewer.id } },
            select: { id: true },
          })
        )
      : null;

    res.json({ ticket: serialiseTicket(ticket, viewer, { hasVoted }) });
  })
);

/** GET /api/tickets/:id/timeline */
router.get(
  '/:id/timeline',
  optionalAuth,
  validateParams(ticketIdParamSchema),
  asyncHandler(async (req, res) => {
    const viewer = req.user ?? null;
    const ticket = await getTicketOrThrow(req.params.id, viewer, {
      include: {
        author: { select: { id: true } },
        /**
         * The resolution rating, joined so a RATED event can render the
         * score *and* the comment the student left with it.
         *
         * The timeline previously said only "Resolution rated" because the
         * event row carries the score in `to_value` and has never carried
         * the text. The text has always existed, in ticket_ratings — it was
         * simply never read back. Joining it here exposes the record that
         * already exists rather than writing a second copy onto the event,
         * so every rating ever left renders, not just new ones.
         *
         * One row per ticket (ticket_id is unique on ticket_ratings), so
         * this is a join, not an N+1.
         */
        rating: { select: { score: true, comment: true } },
      },
    });

    const events = await prisma.ticketEvent.findMany({
      where: { ticketId: ticket.id },
      include: { actor: { select: authorSelect } },
      orderBy: { createdAt: 'asc' },
    });

    res.json({ events: events.map((e) => serialiseEvent(e, ticket, ticket.rating ?? null)) });
  })
);

/** PATCH /api/tickets/:id — author edits, PENDING only (admins exempt). */
router.patch(
  '/:id',
  requireAuth,
  validateParams(ticketIdParamSchema),
  validateBody(updateTicketSchema),
  asyncHandler(async (req, res) => {
    const ticket = await getTicketOrThrow(req.params.id, req.user);

    if (!canEditTicket(ticket, req.user)) {
      throw new ApiError(
        403,
        ticket.authorId === req.user.id
          ? 'Tickets can only be edited while still pending.'
          : 'You can only edit your own tickets.'
      );
    }

    // Changing urgency re-derives the SLA target
    const data = { ...req.body };
    if (data.urgency && data.urgency !== ticket.urgency) {
      data.dueAt = calculateDueDate(data.urgency, ticket.createdAt);
    }

    // Routing is a staff decision. Students editing their own ticket must
    // not be able to send it to a department of their choosing.
    if ('departmentId' in data) {
      if (!isStaffUser(req.user)) {
        throw new ApiError(403, 'Only SRC staff can route a ticket to a department.');
      }
      if (data.departmentId) {
        const dept = await prisma.department.findUnique({ where: { id: data.departmentId } });
        if (!dept || !dept.isActive) throw new ApiError(400, 'That department is not available.');
      }
    }

    const updated = await prisma.ticket.update({
      where: { id: ticket.id },
      data,
      include: ticketInclude,
    });

    res.json({ ticket: serialiseTicket(updated, req.user) });
  })
);

/** PATCH /api/tickets/:id/status — staff only. */
router.patch(
  '/:id/status',
  requireAuth,
  requireStaff,
  validateParams(ticketIdParamSchema),
  validateBody(updateTicketStatusSchema),
  asyncHandler(async (req, res) => {
    const { status, note, departmentId } = req.body;
    const ticket = await getTicketOrThrow(req.params.id, req.user);

    assertValidTransition(ticket.status, status);

    const data = { status };
    if (status === 'RESOLVED') data.resolvedAt = new Date();
    if (status === 'CLOSED') data.closedAt = new Date();
    if (status === 'REOPENED') {
      data.resolvedAt = null;
      data.closedAt = null;
    }

    // Re-routing can accompany a status change. Both land in one
    // transaction so a failure can't leave the status moved but the
    // department stale.
    const reroute = departmentId !== undefined && departmentId !== ticket.departmentId;
    let toDepartmentName = null;
    if (reroute) {
      if (departmentId) {
        const dept = await prisma.department.findUnique({ where: { id: departmentId } });
        if (!dept || !dept.isActive) throw new ApiError(400, 'That department is not available.');
        toDepartmentName = dept.name;
      }
      data.departmentId = departmentId;
    }

    const updated = await prisma.$transaction(async (tx) => {
      const result = await tx.ticket.update({
        where: { id: ticket.id },
        data,
        include: ticketInclude,
      });

      await recordEvent(tx, {
        ticketId: ticket.id,
        actorId: req.user.id,
        type: status === 'REOPENED' ? 'REOPENED' : 'STATUS_CHANGED',
        from: ticket.status,
        to: status,
        metadata: note ? { note } : undefined,
      });

      // A reroute is its own fact. Folding it into the status event would
      // lose it entirely when the status didn't change, and the reporter
      // would see a ticket sitting with a new office and no explanation.
      if (reroute) {
        await recordEvent(tx, {
          ticketId: ticket.id,
          actorId: req.user.id,
          type: 'DEPARTMENT_CHANGED',
          from: ticket.departmentId,
          to: departmentId,
          // from/to hold UUIDs, which mean nothing to a student reading
          // the timeline. The name is denormalised here so the entry stays
          // readable even if the department is later renamed or deleted.
          metadata: { toName: toDepartmentName ?? 'Unassigned' },
        });
      }

      if (note) {
        await tx.ticketComment.create({
          data: { ticketId: ticket.id, authorId: req.user.id, body: note },
        });
      }

      return result;
    });

    // After commit — a notification for a rolled-back change would be a
    // lie, and the author doesn't need telling about their own action.
    if (ticket.authorId !== req.user.id) {
      const label = STATUS_LABELS[status] ?? status;
      await notify(ticket.authorId, {
        type: status === 'RESOLVED' ? 'TICKET_RESOLVED' : 'STATUS_CHANGED',
        title: `${ticket.ticketNumber} is now ${label}`,
        body: note ?? `Your report was moved to ${label}.`,
        link: `/tickets/${ticket.id}`,
        // One tag per ticket, so five updates collapse into one entry
        // rather than burying the phone in notifications.
        tag: `ticket-${ticket.id}`,
      });
    }

    res.json({ ticket: serialiseTicket(updated, req.user) });
  })
);

/** PATCH /api/tickets/:id/assign — staff only. */
router.patch(
  '/:id/assign',
  requireAuth,
  requireStaff,
  validateParams(ticketIdParamSchema),
  validateBody(assignTicketSchema),
  asyncHandler(async (req, res) => {
    const { assignedToId } = req.body;
    const ticket = await getTicketOrThrow(req.params.id, req.user);

    if (assignedToId) {
      const assignee = await prisma.profile.findUnique({ where: { id: assignedToId } });
      if (!assignee) throw new ApiError(404, 'That user does not exist.');
      if (assignee.role === 'STUDENT') {
        throw new ApiError(400, 'Tickets can only be assigned to SRC representatives.');
      }
      if (!assignee.isActive) throw new ApiError(400, 'That account is deactivated.');
    }

    const updated = await prisma.$transaction(async (tx) => {
      const result = await tx.ticket.update({
        where: { id: ticket.id },
        data: { assignedToId },
        include: ticketInclude,
      });

      await recordEvent(tx, {
        ticketId: ticket.id,
        actorId: req.user.id,
        type: assignedToId ? 'ASSIGNED' : 'UNASSIGNED',
        from: ticket.assignedToId,
        to: assignedToId,
      });

      return result;
    });

    // Tell the rep they've picked up work — they aren't watching the
    // board waiting for a ticket to land on them.
    if (assignedToId && assignedToId !== req.user.id) {
      await notify(assignedToId, {
        type: 'ASSIGNED',
        title: `${ticket.ticketNumber} assigned to you`,
        body: ticket.description.slice(0, 120),
        link: `/tickets/${ticket.id}`,
        tag: `ticket-${ticket.id}`,
      });
    }

    res.json({ ticket: serialiseTicket(updated, req.user) });
  })
);

/** PATCH /api/tickets/:id/flag — moderation, admin only. */
router.patch(
  '/:id/flag',
  requireAuth,
  requireAdmin,
  validateParams(ticketIdParamSchema),
  validateBody(flagTicketSchema),
  asyncHandler(async (req, res) => {
    const { isFlagged, reason } = req.body;
    const ticket = await getTicketOrThrow(req.params.id, req.user);

    const updated = await prisma.$transaction(async (tx) => {
      const result = await tx.ticket.update({
        where: { id: ticket.id },
        data: { isFlagged, flagReason: isFlagged ? reason ?? null : null },
        include: ticketInclude,
      });

      await recordEvent(tx, {
        ticketId: ticket.id,
        actorId: req.user.id,
        type: isFlagged ? 'FLAGGED' : 'UNFLAGGED',
        metadata: reason ? { reason } : undefined,
      });

      return result;
    });

    res.json({ ticket: serialiseTicket(updated, req.user) });
  })
);

/** DELETE /api/tickets/:id — author while PENDING, or admin. */
router.delete(
  '/:id',
  requireAuth,
  validateParams(ticketIdParamSchema),
  asyncHandler(async (req, res) => {
    const ticket = await getTicketOrThrow(req.params.id, req.user);

    if (!canDeleteTicket(ticket, req.user)) {
      throw new ApiError(403, 'This ticket can no longer be deleted.');
    }

    // Comments, votes, events and attachments cascade at the DB level
    await prisma.ticket.delete({ where: { id: ticket.id } });

    res.json({ message: 'Ticket deleted.' });
  })
);

// ------------------------------------------------------------
// Votes — "I'm affected too"
// ------------------------------------------------------------

/** POST /api/tickets/:id/vote — idempotent toggle. */
router.post(
  '/:id/vote',
  requireAuth,
  interactionLimiter,
  validateParams(ticketIdParamSchema),
  asyncHandler(async (req, res) => {
    const ticket = await getTicketOrThrow(req.params.id, req.user, {
      include: { author: { select: { id: true } } },
    });

    if (ticket.authorId === req.user.id) {
      throw new ApiError(400, 'You cannot upvote your own ticket.');
    }

    const key = { ticketId_userId: { ticketId: ticket.id, userId: req.user.id } };
    const existing = await prisma.ticketVote.findUnique({ where: key, select: { id: true } });

    if (existing) {
      await prisma.ticketVote.delete({ where: key });
    } else {
      await prisma.ticketVote.create({ data: { ticketId: ticket.id, userId: req.user.id } });
    }

    // Counter is maintained by a trigger — read it back rather than guess
    const { upvoteCount } = await prisma.ticket.findUnique({
      where: { id: ticket.id },
      select: { upvoteCount: true },
    });

    res.json({ hasVoted: !existing, upvoteCount });
  })
);

// ------------------------------------------------------------
// Comments
// ------------------------------------------------------------

/** GET /api/tickets/:id/comments — internal notes filtered out for students. */
router.get(
  '/:id/comments',
  optionalAuth,
  validateParams(ticketIdParamSchema),
  asyncHandler(async (req, res) => {
    const viewer = req.user ?? null;
    const ticket = await getTicketOrThrow(req.params.id, viewer, {
      include: { author: { select: { id: true } } },
    });

    const staff = isStaffUser(viewer);

    const comments = await prisma.ticketComment.findMany({
      where: {
        ticketId: ticket.id,
        // Soft-deleted comments leave the thread for everyone, staff
        // included. The row is retained for the audit trail and is still
        // reachable from the moderation queue; putting it back in the
        // thread would defeat the deletion the author asked for.
        //
        // Filtered in the query, not in JS, for the same reason as the
        // hidden-comment rule below: a body that never leaves the database
        // cannot be leaked by a later refactor that forgets to drop it.
        deletedAt: null,
        ...(staff
          ? {}
          : {
              isInternal: false,
              // Comments hidden by moderation are withheld from everyone
              // except staff and the author. Filtered in the query rather
              // than in JS so a hidden comment never leaves the database
              // on a path where a later refactor might forget to drop it.
              //
              // The author still sees their own (with a "under review"
              // marker from serialiseComment) — silently vanishing their
              // words teaches nothing and generates support tickets.
              ...(viewer ? { OR: [{ isHidden: false }, { authorId: viewer.id }] } : { isHidden: false }),
            }),
      },
      include: { author: { select: authorSelect } },
      orderBy: { createdAt: 'asc' },
      // Bounded. An unbounded comment fetch on a popular ticket is both a
      // slow query and an easy way to make the API do unbounded work.
      take: 200,
    });

    // One timestamp for the whole page, so two comments posted in the same
    // second cannot report deletion windows that differ by a few
    // milliseconds purely because of where they landed in the loop.
    const now = Date.now();

    res.json({
      comments: comments.map((c) => serialiseComment(c, viewer, { now })),
      /**
       * Thread state, alongside the comments.
       *
       * The client already has this on the ticket payload, but the two
       * endpoints are fetched in parallel and either can fail on its own.
       * Returning it here means the comments section can render the right
       * state from its own response rather than depending on the other
       * request having succeeded.
       */
      commentsClosed: commentClosureReason(ticket, viewer) !== null,
      commentsClosedReason: commentClosureReason(ticket, viewer),
    });

  })
);

/** POST /api/tickets/:id/comments */
router.post(
  '/:id/comments',
  requireAuth,
  // Tighter than the generic interaction budget: each comment runs the
  // moderation matcher, fans out notifications and is publicly visible,
  // making it the most attractive spam target on the API.
  commentLimiter,
  validateParams(ticketIdParamSchema),
  validateBody(createCommentSchema),

  asyncHandler(async (req, res) => {
    const ticket = await getTicketOrThrow(req.params.id, req.user, {
      include: { author: { select: { id: true } } },
    });

<<<<<<< HEAD
    /**
     * The comment thread closes when the issue is resolved.
     *
     * Enforced here, not only in the UI. Hiding the form stops the honest
     * case; this stops `curl -X POST .../comments` on a resolved ticket,
     * which is the case the requirement actually asks about.
     *
     * 409 rather than 400: nothing is wrong with the request, the resource
     * is in a state that does not accept it — and the client distinguishes
     * the two (a 409 refreshes the ticket to pick up the new status, a 400
     * is shown as a validation error).
     *
     * The rule itself lives in ticketService.commentClosureReason so this
     * route and serialiseTicket can never disagree about who may post.
     */
    const closed = commentClosureReason(ticket, req.user);
    if (closed) throw new ApiError(409, closed);
=======
    /*
     * The resolved/closed lock, enforced here and not only in the UI.
     *
     * This replaces a bare `status === 'CLOSED'` check that let students
     * keep commenting on RESOLVED reports. canCommentOnTicket is the same
     * function serialiseTicket uses for `permissions.canComment`, so a
     * student who hides the disabled button, replays the request from
     * devtools or posts straight to the API with curl gets the identical
     * refusal — the button and the rule cannot drift apart because there
     * is only one rule.
     *
     * Staff pass, deliberately: reps still add closing notes after
     * resolution, and PATCH /:id/status writes its `note` through this
     * same table.
     */
    const commentGate = canCommentOnTicket(ticket, req.user);
    if (!commentGate.allowed) {
      // 409 rather than 400: the request is well-formed, it conflicts with
      // the report's current state. A client can therefore distinguish
      // "you typed something invalid" from "the thread has since closed"
      // and refresh instead of asking the student to edit their text.
      throw new ApiError(409, commentGate.reason);
    }
>>>>>>> 6f54ac5b1fc696f234044ae73f1ebdaa72ae9e2b

    // isInternal is staff-only regardless of what the client sends
    const staff = isStaffUser(req.user);

    const isInternal = staff && req.body.isInternal === true;

    // Automatic moderation. Runs before the insert so the comment is
    // stored already carrying its verdict — there is no window in which a
    // flagged comment exists as APPROVED and is served to other students.
    //
    // Internal staff notes are still scanned. Staff are not exempt from
    // the code of conduct, and skipping them would leave an obvious hole
    // (post the abuse as an internal note). They are simply never public.
    const moderation = await evaluateComment(req.body.body);

    const comment = await prisma.$transaction(async (tx) => {
      const created = await tx.ticketComment.create({
        data: {
          ticketId: ticket.id,
          authorId: req.user.id,
          body: req.body.body,
          isInternal,
          ...moderation.fields,
        },
        include: { author: { select: authorSelect } },
      });

      // Internal notes stay off the public timeline
      if (!isInternal) {
        await recordEvent(tx, {
          ticketId: ticket.id,
          actorId: req.user.id,
          type: 'COMMENTED',
        });
      }

      return created;
    });

    // Opens the audit trail for this comment. Written after the
    // transaction so a failure to log history cannot roll back the
    // comment the student successfully posted.
    if (moderation.flagged) {
      await recordModerationAction({
        commentId: comment.id,
        actorId: null, // the filter, not a person
        actorRole: 'SYSTEM',
        action: MODERATION_ACTION.AUTO_FLAGGED,
        reason: moderation.fields.moderationReason,
        fromStatus: null,
        toStatus: moderation.fields.moderationStatus,
      });
    }


    // Internal notes are staff-only, so notifying the student about one
    // would leak both its existence and its contents.
    if (!isInternal) {
      // Staff replying notifies the reporter; the reporter replying
      // notifies whoever is handling it. Nobody hears about their own
      // comment.
      const recipientId = req.user.id === ticket.authorId ? ticket.assignedToId : ticket.authorId;

      if (recipientId && recipientId !== req.user.id) {
        await notify(recipientId, {
          type: 'NEW_COMMENT',
          title: `New comment on ${ticket.ticketNumber}`,
          body: req.body.body.slice(0, 120),
          link: `/tickets/${ticket.id}`,
          tag: `ticket-${ticket.id}`,
        });
      }
    }

    res.status(201).json({ comment: serialiseComment(comment, req.user) });
  })
);

/** PATCH /api/tickets/:id/comments/:commentId — author only. */
router.patch(
  '/:id/comments/:commentId',
  requireAuth,
  // Edits are re-moderated, so this needs the same budget as posting.
  // Without a limiter, editing one comment in a loop is an unmetered way
  // to run the matcher as often as you like.
  commentLimiter,
  validateBody(updateCommentSchema),
  asyncHandler(async (req, res) => {
    const comment = await prisma.ticketComment.findUnique({
      where: { id: req.params.commentId },
      include: { author: { select: authorSelect } },
    });

    if (!comment || comment.ticketId !== req.params.id) {
      throw new ApiError(404, 'Comment not found.');
    }
    // A soft-deleted comment is gone as far as the thread is concerned.
    // Without this check the author could edit a removed comment and, since
    // nothing clears `deletedAt`, quietly keep a hidden row up to date —
    // and a staff-removed comment could be rewritten by its author.
    if (comment.deletedAt) throw new ApiError(404, 'Comment not found.');

    if (comment.authorId !== req.user.id) {
      throw new ApiError(403, 'You can only edit your own comments.');
    }

    /**
     * Editing is subject to the same closure rule as posting.
     *
     * Without this, "comments are closed on resolved reports" is
     * bypassable in one step: post something before resolution, then edit
     * the new content in afterwards. The thread would still be growing,
     * just through a different verb.
     *
     * Loaded here rather than passed down because the PATCH route did not
     * previously need the ticket at all.
     */
    const ticket = await prisma.ticket.findUnique({
      where: { id: comment.ticketId },
      select: { id: true, status: true },
    });
    const closed = commentClosureReason(ticket, req.user);
    if (closed) throw new ApiError(409, closed);

    // Re-moderate on edit. This closes the obvious bypass: post something
    // innocuous, let it through, then edit in the abuse. Without this the
    // filter only ever sees the first version of any comment.
    const moderation = await evaluateComment(req.body.body);

    // A moderator's decision is not undone by the author editing the text.
    // If staff already approved this comment, an edit re-queues it rather
    // than silently inheriting that approval — otherwise "get approved,
    // then edit" is a clean way past review.
    const updated = await prisma.ticketComment.update({
      where: { id: comment.id },
      data: {
        body: req.body.body,
        isEdited: true,
        ...moderation.fields,
      },
      include: { author: { select: authorSelect } },
    });

    if (moderation.flagged) {
      await recordModerationAction({
        commentId: comment.id,
        actorId: null,
        actorRole: 'SYSTEM',
        action: MODERATION_ACTION.AUTO_FLAGGED,
        reason: `Re-flagged after edit. ${moderation.fields.moderationReason ?? ''}`.trim(),
        fromStatus: comment.moderationStatus ?? null,
        toStatus: moderation.fields.moderationStatus,
      });
    }

    res.json({ comment: serialiseComment(updated, req.user) });
  })
);


/**
 * DELETE /api/tickets/:id/comments/:commentId
 *
<<<<<<< HEAD
 * Soft delete. Two callers, two different rules:
 *
 *   the author — own comment only, and only within
 *                COMMENT_DELETE_WINDOW_MS (30 minutes) of posting it. Long
 *                enough to retract something said in frustration, short
 *                enough that a thread staff have already acted on cannot
 *                be rewritten from under them.
 *
 *   staff      — unchanged from before this feature. Their authority comes
 *                from moderation rights, not recency, so no time limit
 *                applies. This is deliberately *not* extended to students:
 *                the ownership test runs first and independently.
 *
 * Why soft: `moderation_actions` rows hang off the comment, and a comment
 * that has been reported is evidence. Hard-deleting it destroyed the trail
 * that an appeal would be judged on, and also handed the author a way to
 * make a flagged comment disappear from the queue entirely.
 *
 * The window is measured from `created_at`, which is a database default,
 * against the server's clock. The client supplies neither, so there is no
 * timestamp to tamper with — sending a forged `createdAt` or a system clock
 * set to last week changes nothing.
=======
 * The author within 30 minutes of posting, or staff at any time under the
 * existing moderation rules.
>>>>>>> 6f54ac5b1fc696f234044ae73f1ebdaa72ae9e2b
 */
router.delete(
  '/:id/comments/:commentId',
  requireAuth,
  // Same budget as the other comment verbs. Without a limiter, probing the
  // 30-minute boundary is an unmetered way to hammer the endpoint.
  commentLimiter,
  asyncHandler(async (req, res) => {
    const comment = await prisma.ticketComment.findUnique({
      where: { id: req.params.commentId },
      select: {
        id: true,
        ticketId: true,
        authorId: true,
        body: true,
        isInternal: true,
        createdAt: true,
        deletedAt: true,
        moderationStatus: true,
      },
    });

    if (!comment || comment.ticketId !== req.params.id) {
      throw new ApiError(404, 'Comment not found.');
    }

<<<<<<< HEAD
    // Already gone. 404 rather than 200 so a double-submit is
    // distinguishable in the logs, and idempotent from the client's point
    // of view either way — the comment is absent after both.
    if (comment.deletedAt) throw new ApiError(404, 'Comment not found.');

    const staff = isStaffUser(req.user);
    const isOwn = comment.authorId === req.user.id;

    // Ownership before timing. A student probing someone else's comment id
    // must not be able to tell "not yours" from "too late" — both are the
    // same refusal.
    if (!isOwn && !staff) {
      throw new ApiError(403, 'You can only delete your own comments.');
    }

    /**
     * The window check, taken from the server clock at the moment of the
     * request.
     *
     * The race at the boundary resolves in the database's favour by
     * construction: this is a single read-then-conditional-write, and the
     * write below is guarded by `deletedAt: null` so two requests arriving
     * either side of the deadline cannot both succeed.
     */
    const now = Date.now();
    if (!canDeleteComment(comment, req.user, now)) {
      const minutes = Math.round(COMMENT_DELETE_WINDOW_MS / 60000);
      throw new ApiError(
        403,
        `Comments can only be deleted within ${minutes} minutes of posting. This one is older than that.`
      );
    }

    /**
     * Conditional update: `deletedAt: null` in the WHERE makes this a
     * compare-and-set. If a concurrent request won, `updateMany` reports
     * zero rows and this one reports the comment as already gone rather
     * than overwriting who deleted it and when.
     */
    const { count } = await prisma.ticketComment.updateMany({
      where: { id: comment.id, deletedAt: null },
      data: { deletedAt: new Date(), deletedById: req.user.id },
    });

    if (count === 0) throw new ApiError(404, 'Comment not found.');

    /**
     * Moderation history. Written after the update, best-effort, matching
     * every other call to this service: losing the history entry must not
     * fail the deletion the user asked for.
     *
     * `actorRole` is denormalised by the service, so a later role change
     * does not rewrite what this person was when they did it.
     */
    await recordModerationAction({
      commentId: comment.id,
      actorId: req.user.id,
      actorRole: req.user.role,
      action: MODERATION_ACTION.DELETED,
      reason: isOwn ? 'Deleted by author within the edit window.' : 'Removed by staff.',
      fromStatus: comment.moderationStatus ?? null,
      toStatus: comment.moderationStatus ?? null,
    });

    res.json({ message: 'Comment deleted.', commentId: comment.id });
=======
    /*
     * Ownership *and* the time window are decided by canDeleteComment,
     * against `comment.createdAt` as stored by Postgres and the server's
     * own clock.
     *
     * Nothing here comes from the request: no client timestamp, no
     * client-declared role, no "minutes elapsed" field. That is what makes
     * the window unforgeable — a crafted DELETE with a doctored body or a
     * skewed system clock is evaluated against exactly the same two values
     * as a click in the UI. The row's `created_at` is only ever written by
     * the database default, so it cannot be back-dated through the API
     * either.
     */
    const gate = canDeleteComment(comment, req.user);
    if (!gate.allowed) {
      /*
       * 403 both for "not yours" and for "too late". Two different codes
       * would let a student probe whether a given comment id is theirs, or
       * how old someone else's comment is.
       */
      throw new ApiError(403, gate.reason);
    }

    /*
     * Hard delete, matching the existing behaviour of this endpoint.
     *
     * Soft delete was considered and rejected: ticket_comments has no
     * deleted_at column, and adding one for this path alone would mean
     * every existing read (the GET above, the moderation queue, the
     * comment_count trigger, the moderation audit view) needs a matching
     * filter. Miss one and "deleted" comments come back — a worse failure
     * than the one being fixed.
     *
     * Auditability is preserved where this codebase already keeps it: the
     * COMMENTED timeline event is not removed, so the record that the
     * student commented at that time survives the text being withdrawn,
     * and moderation_actions rows already written for the comment remain
     * (moderated_by is ON DELETE SET NULL, not CASCADE).
     *
     * No moderation_actions row is written here. MODERATION_ACTION has no
     * DELETED member and the column is constrained to that set, so
     * inventing one would need a migration and would fail the CHECK until
     * it ran. Staff deletion is therefore left exactly as it behaved
     * before this change.
     */
    await prisma.ticketComment.delete({ where: { id: comment.id } });


    res.json({ message: 'Comment deleted.' });
>>>>>>> 6f54ac5b1fc696f234044ae73f1ebdaa72ae9e2b
  })
);


// ------------------------------------------------------------
// Satisfaction rating & reopen (Phase 4b)
// ------------------------------------------------------------

/**
 * POST /api/tickets/:id/rating
 *
 * Only the reporter rates, and only once a ticket is actually resolved —
 * rating an open ticket would measure impatience, not service. The unique
 * constraint on ticket_id makes the "once" part real.
 */
router.post(
  '/:id/rating',
  requireAuth,
  interactionLimiter,
  validateParams(ticketIdParamSchema),
  validateBody(createRatingSchema),
  asyncHandler(async (req, res) => {
    // `req.user` is passed deliberately. Without a viewer, canViewTicket
    // falls back to the anonymous rule (public and unflagged only), so the
    // author of a *private* resolved report got a 404 when trying to rate
    // their own ticket.
    const ticket = await getTicketOrThrow(req.params.id, req.user);

    if (ticket.authorId !== req.user.id) {
      throw new ApiError(403, 'Only the person who reported this can rate it.');
    }

    if (!['RESOLVED', 'CLOSED'].includes(ticket.status)) {
      throw new ApiError(409, 'You can rate this once it has been resolved.');
    }

    const existing = await prisma.ticketRating.findUnique({
      where: { ticketId: ticket.id },
    });
    if (existing) throw new ApiError(409, 'You have already rated this report.');

    let rating;
    try {
      rating = await prisma.$transaction(async (tx) => {
        const created = await tx.ticketRating.create({
          data: {
            ticketId: ticket.id,
            userId: req.user.id,
            score: req.body.score,
            comment: req.body.comment ?? null,
          },
        });

        await recordEvent(tx, {
          ticketId: ticket.id,
          actorId: req.user.id,
          type: 'RATED',
          to: String(req.body.score),
          /**
           * Score and comment are copied onto the event as well as living
           * in ticket_ratings.
           *
           * Not redundancy for its own sake: the timeline is an immutable
           * record of what happened when, and if the rating is ever edited
           * or removed the entry should still say what it said at the time.
           * serialiseEvent prefers this copy and falls back to the live
           * rating row for events written before this existed.
           */
          metadata: {
            score: req.body.score,
            ...(req.body.comment ? { comment: req.body.comment } : {}),
          },
        });

<<<<<<< HEAD
        return created;
=======
      await recordEvent(tx, {
        ticketId: ticket.id,
        actorId: req.user.id,
        type: 'RATED',
        to: String(req.body.score),
        /*
         * The comment is denormalised onto the event so the timeline can
         * show what was actually said, not just "Resolution rated".
         *
         * `toValue` already held the score, which is why the timeline could
         * have rendered "4/5" all along; the text was the missing half. It
         * is copied rather than joined because ticket_events is the
         * immutable record of what happened at that moment — the same
         * reason DEPARTMENT_CHANGED stores `toName`. The canonical copy
         * remains ticket_ratings, and TicketTimeline prefers the live
         * rating when the API supplies one, so historical events written
         * before this change still render their score and gain their
         * comment from the joined record.
         */
        metadata: req.body.comment ? { comment: req.body.comment } : undefined,
>>>>>>> 6f54ac5b1fc696f234044ae73f1ebdaa72ae9e2b
      });
    } catch (error) {
      /**
       * The genuine race: two submissions in flight, both past the
       * `existing` check above, one loses on the unique index.
       *
       * Translated to the same 409 the check produces, so a double-tap on
       * a slow connection reads as "already rated" rather than a 500. This
       * is why the unique constraint exists on top of the application
       * check — the check narrows the window, the constraint closes it.
       */
      if (error?.code === 'P2002') {
        throw new ApiError(409, 'You have already rated this report.');
      }
      throw error;
    }


    // Tell whoever handled it. Praise is as useful as complaint, and
    // silence after a fix is what makes reps stop caring.
    if (ticket.assignedToId) {
      await notify(ticket.assignedToId, {
        type: 'TICKET_RESOLVED',
        title: `${req.body.score}★ rating on ${ticket.ticketNumber}`,
        body: req.body.comment || 'The reporter rated your resolution.',
        link: `/tickets/${ticket.id}`,
      }).catch(() => {});
    }

    res.status(201).json({ rating });
  })
);

/**
 * PATCH /api/tickets/:id/reopen
 *
 * The reporter's escape hatch for "marked resolved, still broken" —
 * without it their only option is filing a duplicate, which loses the
 * history and inflates the numbers.
 */
router.patch(
  '/:id/reopen',
  requireAuth,
  interactionLimiter,
  validateParams(ticketIdParamSchema),
  validateBody(reopenTicketSchema),
  asyncHandler(async (req, res) => {
    // Same reasoning as the rating route: a private ticket's own author
    // must not 404 on their own report.
    const ticket = await getTicketOrThrow(req.params.id, req.user);

    const isOwner = ticket.authorId === req.user.id;
    if (!isOwner && !isStaffUser(req.user)) {
      throw new ApiError(403, 'Only the reporter or SRC staff can reopen this.');
    }

    if (!['RESOLVED', 'CLOSED'].includes(ticket.status)) {
      throw new ApiError(409, 'This report is already open.');
    }

    const updated = await prisma.$transaction(async (tx) => {
      const t = await tx.ticket.update({
        where: { id: ticket.id },
        data: {
          status: 'REOPENED',
          // Cleared so the ticket doesn't still look resolved in
          // analytics, and so resolution time is measured from the
          // real fix rather than the premature one.
          resolvedAt: null,
          closedAt: null,
        },
        include: ticketInclude,
      });

      await recordEvent(tx, {
        ticketId: ticket.id,
        actorId: req.user.id,
        type: 'REOPENED',
        from: ticket.status,
        to: 'REOPENED',
        metadata: { reason: req.body.reason },
      });

      return t;
    });

    // Notify the assignee, or nobody will know it bounced back.
    if (ticket.assignedToId && ticket.assignedToId !== req.user.id) {
      await notify(ticket.assignedToId, {
        type: 'STATUS_CHANGED',
        title: `${ticket.ticketNumber} was reopened`,
        body: req.body.reason,
        link: `/tickets/${ticket.id}`,
      }).catch(() => {});
    }

    res.json({ ticket: serialiseTicket(updated, req.user) });
  })
);

/**
 * GET /api/tickets/track/:ticketNumber — no auth.
 *
 * Lets a student check progress from a shared ticket number without an
 * account. Deliberately minimal: status and timestamps only, no
 * description, no comments, no author. The ticket number is guessable
 * (SRC-000142), so anything returned here is effectively public.
 */
router.get(
  '/track/:ticketNumber',
  asyncHandler(async (req, res) => {
    const ticketNumber = String(req.params.ticketNumber || '').trim().toUpperCase();

    const ticket = await prisma.ticket.findUnique({
      where: { ticketNumber },
      select: {
        ticketNumber: true,
        status: true,
        category: true,
        urgency: true,
        createdAt: true,
        updatedAt: true,
        resolvedAt: true,
        isPublic: true,
        departmentRef: { select: { name: true } },
      },
    });

    // Same response either way: a 404 that differs from "private" would
    // confirm the ticket exists to anyone enumerating numbers.
    if (!ticket || !ticket.isPublic) {
      throw new ApiError(404, 'No public report found with that number.');
    }

    const { isPublic: _isPublic, departmentRef, ...rest } = ticket;
    res.json({ ticket: { ...rest, department: departmentRef?.name ?? null } });
  })
);

export default router;
