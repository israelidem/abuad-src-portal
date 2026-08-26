/**
 * Report, audit and history tools.
 *
 * Tools 9 (Report Inspector), 10 (Audit Log Explorer) and 32 (Event Timeline).
 *
 * Every endpoint is a read. Two privacy rules run through all three and are
 * worth stating once here rather than three times below:
 *
 *   1. **An anonymous ticket stays anonymous.** The portal has exactly one way
 *      to break that — POST /api/admin/tickets/:id/reveal, which demands a
 *      written reason and writes an audit row — and none of these endpoints is
 *      a second way. The Report Inspector returns `author: null` for an
 *      anonymous report, exactly as the public board and the moderation queue
 *      do, and links to the audited reveal instead of duplicating it.
 *
 *   2. **Audit metadata is shown, but reveal entries are the reason it is
 *      DEV-only.** A reveal row records the id of the student behind an
 *      anonymous ticket. That is why `GET /api/admin/audit` is SUPER_ADMIN and
 *      not ADMIN, and why the richer explorer here sits behind requireDev.
 */

import express from 'express';

import { prisma } from '../../lib/prisma.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../middleware/errorHandler.js';
import { auditChanges } from '../../services/auditService.js';
import { paginate, pagination, safeJson } from '../../services/devGuards.js';

const router = express.Router();

// ------------------------------------------------------------
// Tool 9 — Report Inspector
// ------------------------------------------------------------

/**
 * GET /api/dev/tickets?search=&status=&flagged=&page=&limit=
 *
 * The picker. `search` matches the ticket number or id — not the description,
 * because a full-text search over report bodies is a different tool with
 * different privacy implications, and the board already offers it to staff with
 * the right filters applied.
 */
router.get(
  '/tickets',
  asyncHandler(async (req, res) => {
    const { page, limit, skip, take } = paginate(req.query, { defaultLimit: 25, maxLimit: 100 });

    const search = String(req.query.search ?? '').trim();
    const status = req.query.status || undefined;

    const where = {
      ...(status ? { status } : {}),
      ...(req.query.flagged === 'true' ? { isFlagged: true } : {}),
      ...(req.query.anonymous === 'true' ? { isAnonymous: true } : {}),
      ...(search
        ? {
            OR: [
              { ticketNumber: { contains: search.toUpperCase() } },
              ...(/^[0-9a-f-]{36}$/i.test(search) ? [{ id: search }] : []),
            ],
          }
        : {}),
    };

    const [tickets, total] = await Promise.all([
      prisma.ticket.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        select: {
          id: true,
          ticketNumber: true,
          status: true,
          category: true,
          urgency: true,
          isAnonymous: true,
          isPublic: true,
          isFlagged: true,
          upvoteCount: true,
          commentCount: true,
          dueAt: true,
          resolvedAt: true,
          createdAt: true,
          departmentRef: { select: { id: true, name: true } },
        },
      }),
      prisma.ticket.count({ where }),
    ]);

    res.json({
      tickets: safeJson(tickets),
      pagination: pagination(page, limit, total),
    });
  })
);

/**
 * GET /api/dev/tickets/:id
 *
 * One report in full, accepting either the uuid or the human ticket number —
 * because the number is what appears in an email, a screenshot and a student's
 * message, and forcing a uuid means looking it up first.
 *
 * Everything hanging off the ticket is included: the event timeline, comments
 * with their moderation state, attachments, votes and the rating. That is the
 * whole point of the tool. Comment *bodies* are included here, unlike in the
 * bulk record viewer, because inspecting one report is a targeted act and the
 * thread is what a moderation dispute turns on.
 */
router.get(
  '/tickets/:id',
  asyncHandler(async (req, res) => {
    const reference = String(req.params.id).trim();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference);

    const ticket = await prisma.ticket.findFirst({
      where: isUuid ? { id: reference } : { ticketNumber: reference.toUpperCase() },
      select: {
        id: true,
        ticketNumber: true,
        isAnonymous: true,
        faculty: true,
        category: true,
        description: true,
        urgency: true,
        status: true,
        locationText: true,
        locationLat: true,
        locationLng: true,
        departmentId: true,
        assignedToId: true,
        dueAt: true,
        resolvedAt: true,
        closedAt: true,
        upvoteCount: true,
        commentCount: true,
        isPublic: true,
        isFlagged: true,
        flagReason: true,
        createdAt: true,
        updatedAt: true,
        author: { select: { id: true, fullName: true, email: true, role: true, isActive: true } },
        assignedTo: { select: { id: true, fullName: true, role: true, isActive: true } },
        departmentRef: { select: { id: true, name: true, slug: true, isActive: true } },
        rating: { select: { id: true, score: true, createdAt: true } },
        attachments: {
          select: { id: true, storagePath: true, thumbPath: true, mimeType: true, sizeBytes: true, createdAt: true },
        },
        _count: { select: { votes: true, comments: true, events: true } },
      },
    });

    if (!ticket) throw new ApiError(404, 'No ticket with that id or number.');

    const [events, comments] = await Promise.all([
      prisma.ticketEvent.findMany({
        where: { ticketId: ticket.id },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          type: true,
          fromValue: true,
          toValue: true,
          metadata: true,
          createdAt: true,
          actor: { select: { id: true, fullName: true, role: true } },
        },
      }),
      prisma.ticketComment.findMany({
        where: { ticketId: ticket.id },
        orderBy: { createdAt: 'asc' },
        // Bounded: a long thread should page rather than arrive as one
        // multi-megabyte payload.
        take: 200,
        select: {
          id: true,
          body: true,
          isInternal: true,
          isEdited: true,
          moderationStatus: true,
          moderationReason: true,
          moderationCategories: true,
          moderationSeverity: true,
          isHidden: true,
          deletedAt: true,
          createdAt: true,
          updatedAt: true,
          author: { select: { id: true, fullName: true, role: true } },
          moderatedBy: { select: { id: true, fullName: true, role: true } },
          deletedBy: { select: { id: true, fullName: true, role: true } },
        },
      }),
    ]);

    const { author, _count, ...rest } = ticket;

    /*
     * The anonymity rule, applied the same way `GET /api/admin/moderation`
     * applies it: the author is withheld, and the comment thread inherits it.
     * A DEV outranks an admin and can obtain the identity — through the audited
     * reveal endpoint, deliberately, so that obtaining it leaves a record.
     */
    const anonymous = ticket.isAnonymous;

    res.json({
      ticket: safeJson(rest),
      author: anonymous ? null : safeJson(author),
      anonymity: anonymous
        ? {
            anonymous: true,
            note: 'The author is withheld here. Revealing it is POST /api/admin/tickets/:id/reveal, which requires a written reason and writes an audit row — this screen is deliberately not a second, silent route to the same information.',
          }
        : { anonymous: false, note: null },
      counts: _count,
      events: safeJson(events),
      comments: comments.map((comment) => ({
        ...safeJson(comment),
        author: anonymous ? null : safeJson(comment.author),
      })),
      sla: {
        dueAt: ticket.dueAt,
        resolvedAt: ticket.resolvedAt,
        // The derivation analytics uses, shown per-ticket so a suspicious
        // aggregate can be traced to the rows producing it.
        breached: ticket.dueAt
          ? (ticket.resolvedAt ?? new Date()) > ticket.dueAt
          : null,
        resolutionHours:
          ticket.resolvedAt
            ? Math.round(((ticket.resolvedAt - ticket.createdAt) / 3_600_000) * 10) / 10
            : null,
        note: !ticket.resolvedAt && ['RESOLVED', 'CLOSED'].includes(ticket.status)
          ? 'This ticket is resolved or closed but has no resolved_at, so it is silently excluded from average resolution time and SLA compliance. The Reconciliation Tool reports this class of inconsistency.'
          : null,
      },
    });
  })
);

// ------------------------------------------------------------
// Tool 10 — Audit Log Explorer
// ------------------------------------------------------------

/**
 * GET /api/dev/audit/facets
 *
 * The distinct actions and entity types actually present, so the filter is a
 * list of what exists rather than a free-text box that silently matches
 * nothing. Actions are dotted verbs chosen in code, so the set is small and
 * this stays cheap.
 *
 * Declared before `/audit` is irrelevant to Express (different paths), but it
 * is placed first because the UI calls it first.
 */
router.get(
  '/audit/facets',
  asyncHandler(async (_req, res) => {
    const [actions, entityTypes, actors, oldest] = await Promise.all([
      prisma.auditLog.groupBy({ by: ['action'], _count: true, orderBy: { _count: { action: 'desc' } } }),
      prisma.auditLog.groupBy({ by: ['entityType'], _count: true }),
      prisma.auditLog.groupBy({ by: ['actorId'], _count: true, orderBy: { _count: { actorId: 'desc' } }, take: 25 }),
      prisma.auditLog.findFirst({ orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
    ]);

    // groupBy cannot join, so actor names are resolved in one follow-up query.
    const actorIds = actors.map((a) => a.actorId).filter(Boolean);
    const profiles = actorIds.length
      ? await prisma.profile.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, fullName: true, role: true },
        })
      : [];
    const byId = new Map(profiles.map((p) => [p.id, p]));

    res.json({
      actions: actions.map((a) => ({ action: a.action, count: a._count })),
      entityTypes: entityTypes.map((e) => ({ entityType: e.entityType, count: e._count })),
      topActors: actors.map((a) => ({
        actorId: a.actorId,
        name: byId.get(a.actorId)?.fullName ?? null,
        role: byId.get(a.actorId)?.role ?? null,
        count: a._count,
      })),
      oldestEntry: oldest?.createdAt ?? null,
      total: actions.reduce((sum, a) => sum + a._count, 0),
    });
  })
);

/**
 * GET /api/dev/audit
 *
 * The trail with the filters `GET /api/admin/audit` does not have: a date
 * range, and a text match across action, entity type and entity id.
 *
 * This does not replace that endpoint and does not change it — the super-admin
 * view stays exactly as it was. What it adds is the ability to answer "what
 * changed on Tuesday afternoon", which the existing filters cannot express at
 * all because they are all exact-match.
 */
router.get(
  '/audit',
  asyncHandler(async (req, res) => {
    const { page, limit, skip, take } = paginate(req.query, { defaultLimit: 50, maxLimit: 200 });

    const parseDate = (value) => {
      if (!value) return null;
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? null : date;
    };

    const from = parseDate(req.query.from);
    const to = parseDate(req.query.to);
    const search = String(req.query.search ?? '').trim();

    const where = {
      ...(req.query.action ? { action: req.query.action } : {}),
      ...(req.query.entityType ? { entityType: req.query.entityType } : {}),
      ...(req.query.entityId ? { entityId: req.query.entityId } : {}),
      ...(req.query.actorId ? { actorId: req.query.actorId } : {}),
      ...(from || to
        ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }
        : {}),
      ...(search
        ? {
            OR: [
              { action: { contains: search, mode: 'insensitive' } },
              { entityType: { contains: search, mode: 'insensitive' } },
              { entityId: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [entries, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: { actor: { select: { id: true, fullName: true, email: true, role: true } } },
      }),
      prisma.auditLog.count({ where }),
    ]);

    res.json({
      entries: entries.map((entry) => ({
        id: entry.id,
        actor: entry.actor
          ? { id: entry.actor.id, name: entry.actor.fullName, role: entry.actor.role }
          : null,
        action: entry.action,
        target: { type: entry.entityType, id: entry.entityId },
        // Split apart: the caller's diff, and the request id recordAudit
        // stores alongside it. Presenting them together would make every row
        // look as though a field called "requestId" had been edited.
        changes: safeJson(auditChanges(entry.metadata)),
        requestId: entry.metadata?.requestId ?? null,
        ipAddress: entry.ipAddress,
        timestamp: entry.createdAt,
      })),
      pagination: pagination(page, limit, total),
      filters: { from: from?.toISOString() ?? null, to: to?.toISOString() ?? null, search: search || null },
    });
  })
);

// ------------------------------------------------------------
// Tool 32 — Event Timeline
// ------------------------------------------------------------

/**
 * GET /api/dev/timeline?ticketId=&userId=&hours=&limit=
 *
 * Four separate histories on one clock: ticket events, audit rows, moderation
 * decisions and notifications.
 *
 * WHY THE MERGE HAPPENS IN JAVASCRIPT
 * ------------------------------------------------------------
 * A `UNION ALL` over four tables with different shapes needs a common
 * projection, which means casting every column to text and then parsing it back
 * — and the resulting query has to be maintained in SQL where a mistake is a
 * runtime error rather than a type error. Four bounded queries and a sort is
 * more code but less risk, and each query is served by an existing index.
 *
 * The cost is that the window is paged rather than streamed, which the response
 * states. That is acceptable because the question this answers is always about
 * a specific ticket, a specific person, or the last few hours.
 */
router.get(
  '/timeline',
  asyncHandler(async (req, res) => {
    const hours = Math.min(720, Math.max(1, Number(req.query.hours) || 24));
    const since = new Date(Date.now() - hours * 3_600_000);
    const perSource = Math.min(200, Math.max(10, Number(req.query.limit) || 100));

    const ticketId = req.query.ticketId || undefined;
    const userId = req.query.userId || undefined;

    const [ticketEvents, auditRows, moderationRows, notifications] = await Promise.all([
      prisma.ticketEvent.findMany({
        where: {
          createdAt: { gte: since },
          ...(ticketId ? { ticketId } : {}),
          ...(userId ? { actorId: userId } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: perSource,
        select: {
          id: true,
          type: true,
          fromValue: true,
          toValue: true,
          createdAt: true,
          ticket: { select: { id: true, ticketNumber: true, isAnonymous: true } },
          actor: { select: { id: true, fullName: true, role: true } },
        },
      }),

      prisma.auditLog.findMany({
        where: {
          createdAt: { gte: since },
          ...(ticketId ? { entityId: ticketId } : {}),
          ...(userId ? { actorId: userId } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: perSource,
        select: {
          id: true,
          action: true,
          entityType: true,
          entityId: true,
          metadata: true,
          createdAt: true,
          actor: { select: { id: true, fullName: true, role: true } },
        },
      }),

      prisma.moderationAction.findMany({
        where: {
          createdAt: { gte: since },
          ...(ticketId ? { comment: { ticketId } } : {}),
          ...(userId ? { actorId: userId } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: perSource,
        select: {
          id: true,
          action: true,
          fromStatus: true,
          toStatus: true,
          actorRole: true,
          createdAt: true,
          commentId: true,
          actor: { select: { id: true, fullName: true, role: true } },
        },
      }),

      /*
       * Notifications are included because "the student says they were never
       * told" is one of the most common reports, and the answer is either "no
       * row was created" or "a row exists and they did not read it". Titles
       * only — the body quotes ticket content.
       */
      prisma.notification.findMany({
        where: { createdAt: { gte: since }, ...(userId ? { userId } : {}) },
        orderBy: { createdAt: 'desc' },
        take: perSource,
        select: { id: true, type: true, title: true, isRead: true, userId: true, createdAt: true },
      }),
    ]);

    const entries = [
      ...ticketEvents.map((event) => ({
        source: 'ticket-event',
        id: event.id,
        at: event.createdAt,
        label: event.type,
        detail:
          event.fromValue || event.toValue
            ? `${event.fromValue ?? '—'} → ${event.toValue ?? '—'}`
            : null,
        actor: event.actor,
        subject: event.ticket
          ? { type: 'Ticket', id: event.ticket.id, label: event.ticket.ticketNumber }
          : null,
      })),

      ...auditRows.map((row) => ({
        source: 'audit',
        id: row.id,
        at: row.createdAt,
        label: row.action,
        detail: (() => {
          const diff = auditChanges(row.metadata);
          if (!diff) return null;
          // Rendered as a short summary rather than raw JSON: a timeline is
          // scanned, and an unfolded diff per row makes it unscannable.
          return Object.entries(diff)
            .slice(0, 3)
            .map(([key, value]) =>
              value && typeof value === 'object' && 'from' in value
                ? `${key}: ${value.from} → ${value.to}`
                : `${key}: ${JSON.stringify(value)}`
            )
            .join(', ');
        })(),
        actor: row.actor,
        subject: { type: row.entityType, id: row.entityId, label: row.entityId },
        requestId: row.metadata?.requestId ?? null,
      })),

      ...moderationRows.map((row) => ({
        source: 'moderation',
        id: row.id,
        at: row.createdAt,
        label: row.action,
        detail:
          row.fromStatus || row.toStatus ? `${row.fromStatus ?? '—'} → ${row.toStatus ?? '—'}` : null,
        actor: row.actor ?? (row.actorRole ? { fullName: null, role: row.actorRole } : null),
        subject: { type: 'TicketComment', id: row.commentId, label: row.commentId },
      })),

      ...notifications.map((row) => ({
        source: 'notification',
        id: row.id,
        at: row.createdAt,
        label: row.type,
        detail: `${row.title}${row.isRead ? '' : ' (unread)'}`,
        actor: null,
        subject: { type: 'Profile', id: row.userId, label: row.userId },
      })),
    ].sort((a, b) => new Date(b.at) - new Date(a.at));

    res.json({
      entries: safeJson(entries),
      window: { hours, since: since.toISOString() },
      sources: {
        'ticket-event': ticketEvents.length,
        audit: auditRows.length,
        moderation: moderationRows.length,
        notification: notifications.length,
      },
      truncated: [ticketEvents, auditRows, moderationRows, notifications].some(
        (rows) => rows.length === perSource
      ),
      note: `Up to ${perSource} rows per source, merged and sorted in the API. If "truncated" is true, narrow the window or filter by ticket or user.`,
    });
  })
);

export default router;
