/**
 * Test Data Generator, Safe Data Cleanup, and the Workflow Simulator.
 *
 * These three are in one file because the first two are only safe as a pair
 * and the third is the reason the pair is needed less often than you would
 * think.
 *
 * THE GENERATOR / CLEANUP CONTRACT
 * ------------------------------------------------------------
 * The obvious cleanup tool matches on content: delete tickets whose
 * description contains "test". That works until the afternoon a student files
 * a real report about a failed test, and then a data-loss incident is
 * indistinguishable from the tool working as designed.
 *
 * So nothing is inferred. Every row the generator creates is registered in
 * `dev_test_data_marks`, and cleanup deletes a ticket, comment or notification
 * *only* if a mark exists for it. The mark is the authority; the content is
 * never consulted. That inverts the risk: a cleanup bug leaves test data
 * behind, which is untidy, rather than removing real data, which is not
 * recoverable.
 *
 * The other cleanup categories are things the system itself has already
 * declared dead — push subscriptions a browser answered 404/410 for, read
 * notifications past a retention age, marks whose row is gone. Each is
 * justified individually below, because "safe cleanup" is a claim that has to
 * be argued per category rather than asserted once.
 *
 * WHY THE SIMULATOR EXISTS
 * ------------------------------------------------------------
 * Most questions that make somebody reach for a data generator are really
 * questions about a rule: would this address be allowed to register, would this
 * comment be flagged, when would this ticket be due, can this user see that
 * report. The simulator answers those by calling the real policy functions with
 * no writes at all — no account, no ticket, no comment, no notification. It is
 * the read-only alternative to finding out by trying it on the live database.
 */

import { randomUUID } from 'node:crypto';

import { prisma } from '../lib/prisma.js';
import { ApiError } from '../utils/ApiError.js';
import { safeJson, isMissingRelation } from './devGuards.js';
import { getSettings } from './settingsService.js';
import { checkSignupAllowed } from './registrationPolicy.js';
import { checkEmailDomain } from './domainPolicy.js';
import { evaluateComment } from './moderationService.js';
import {
  calculateDueDate,
  canViewTicket,
  canCommentOnTicket,
  commentClosureReason,
  assertValidTransition,
  areCommentsLocked,
} from './ticketService.js';
import { permissionMatrix } from './devInspect.js';

// ------------------------------------------------------------
// Test Data Generator
// ------------------------------------------------------------

/**
 * Prefix on every generated row's user-visible text.
 *
 * Not used for deletion — that is what the marks table is for — but it matters
 * for a different failure: a generated ticket that looks real will be picked up
 * and worked by an SRC rep, wasting a caseworker's afternoon. The prefix makes
 * it obvious on the board at a glance.
 */
const TEST_PREFIX = '[DEV TEST]';

/** What the generator can create, and the ceiling on each. */
export const GENERATORS = {
  tickets: {
    label: 'Tickets',
    max: 25,
    description:
      'Non-public reports authored by you, so they never appear on the public board or in a department queue as real work.',
  },
  comments: {
    label: 'Comments',
    max: 25,
    description:
      'Comments on a generated ticket. Requires at least one generated ticket to exist.',
  },
  notifications: {
    label: 'Notifications',
    max: 25,
    description: 'In-app notifications addressed to you. No push is sent.',
  },
};

/**
 * Creates test rows and registers each one.
 *
 * Three deliberate constraints:
 *
 *   1. **Authored by the caller, not by a random student.** Generating rows
 *      under someone else's account puts words in their mouth and corrupts
 *      their activity history.
 *
 *   2. **`isPublic: false` on tickets.** A generated report on the public
 *      board is visible to every student. Non-public means it exists for
 *      inspection without being published.
 *
 *   3. **The mark is written in the same transaction as the row.** If they
 *      could diverge, a crash between them would leave an unmarked test row —
 *      which is a row cleanup can never remove, precisely because cleanup
 *      refuses to guess.
 */
export const generateTestData = async ({ kind, count, actorId }) => {
  const spec = GENERATORS[kind];
  if (!spec) {
    throw new ApiError(400, `Unknown generator "${kind}".`);
  }

  const requested = Number(count) || 1;
  if (requested < 1 || requested > spec.max) {
    throw new ApiError(400, `Generate between 1 and ${spec.max} ${spec.label.toLowerCase()}.`);
  }

  const batch = `dev-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}-${randomUUID().slice(0, 8)}`;

  const created = [];

  if (kind === 'tickets') {
    // A department is optional on a ticket, and deliberately left null here:
    // routing a fake report into a real desk's queue is the thing to avoid.
    for (let i = 0; i < requested; i += 1) {
      const ticket = await prisma.$transaction(async (tx) => {
        const row = await tx.ticket.create({
          data: {
            authorId: actorId,
            isAnonymous: false,
            faculty: 'Development',
            category: 'OTHER',
            description: `${TEST_PREFIX} Generated report ${i + 1} of ${requested}. Created by the DEV Command Center for testing. Safe to delete.`,
            urgency: 'LOW',
            locationText: 'Developer Tools',
            // The point of constraint 2 above.
            isPublic: false,
          },
          select: { id: true, ticketNumber: true, createdAt: true },
        });

        await tx.devTestDataMark.create({
          data: { batch, entityType: 'Ticket', entityId: row.id, createdById: actorId },
        });

        return row;
      });

      created.push({ type: 'Ticket', id: ticket.id, label: ticket.ticketNumber });
    }
  }

  if (kind === 'comments') {
    /*
     * Only ever attached to a ticket this tool generated.
     *
     * Commenting on a real student's report would notify them and add a
     * comment they cannot account for — a generator must not produce anything
     * a real user can see.
     */
    const marks = await prisma.devTestDataMark.findMany({
      where: { entityType: 'Ticket' },
      orderBy: { createdAt: 'desc' },
      take: 1,
      select: { entityId: true },
    });

    if (marks.length === 0) {
      throw new ApiError(
        409,
        'There is no generated ticket to comment on. Generate tickets first — comments are never attached to a real report.'
      );
    }

    const ticketId = marks[0].entityId;

    for (let i = 0; i < requested; i += 1) {
      const comment = await prisma.$transaction(async (tx) => {
        const row = await tx.ticketComment.create({
          data: {
            ticketId,
            authorId: actorId,
            body: `${TEST_PREFIX} Generated comment ${i + 1} of ${requested}.`,
            // Internal, so it is invisible to students even if the parent
            // ticket is later made public by hand.
            isInternal: true,
          },
          select: { id: true, createdAt: true },
        });

        await tx.devTestDataMark.create({
          data: { batch, entityType: 'TicketComment', entityId: row.id, createdById: actorId },
        });

        return row;
      });

      created.push({ type: 'TicketComment', id: comment.id, label: `on ${ticketId}` });
    }
  }

  if (kind === 'notifications') {
    for (let i = 0; i < requested; i += 1) {
      const notification = await prisma.$transaction(async (tx) => {
        const row = await tx.notification.create({
          data: {
            userId: actorId,
            type: 'ANNOUNCEMENT',
            title: `${TEST_PREFIX} Generated notification ${i + 1}`,
            body: 'Created by the DEV Command Center. Safe to delete.',
            link: '/dev/test-data',
          },
          select: { id: true, createdAt: true },
        });

        await tx.devTestDataMark.create({
          data: { batch, entityType: 'Notification', entityId: row.id, createdById: actorId },
        });

        return row;
      });

      created.push({ type: 'Notification', id: notification.id, label: 'in-app only' });
    }
  }

  return { batch, kind, requested, created: safeJson(created) };
};

/** Existing test data, grouped by batch, so the UI can offer "remove this batch". */
export const testDataInventory = async () => {
  try {
    const marks = await prisma.devTestDataMark.groupBy({
      by: ['batch', 'entityType'],
      _count: true,
      orderBy: { batch: 'desc' },
    });

    const byBatch = new Map();
    for (const row of marks) {
      const existing = byBatch.get(row.batch) ?? { batch: row.batch, total: 0, types: {} };
      existing.types[row.entityType] = row._count;
      existing.total += row._count;
      byBatch.set(row.batch, existing);
    }

    const total = await prisma.devTestDataMark.count();

    return {
      available: true,
      total,
      batches: [...byBatch.values()].sort((a, b) => b.batch.localeCompare(a.batch)),
      generators: GENERATORS,
      prefix: TEST_PREFIX,
    };
  } catch (error) {
    if (!isMissingRelation(error)) throw error;
    return {
      available: false,
      total: 0,
      batches: [],
      generators: GENERATORS,
      prefix: TEST_PREFIX,
      reason:
        'The test-data registry table does not exist yet. Apply backend/prisma/sql/13_dev_tools.sql before generating anything — without it, generated rows could not be tracked and cleanup would refuse to remove them.',
    };
  }
};

// ------------------------------------------------------------
// Safe Data Cleanup
// ------------------------------------------------------------

/**
 * Days a read notification is kept.
 *
 * Read notifications are the largest purely-disposable table in the schema: one
 * row per user per event, and the bell only ever shows recent ones. Ninety days
 * is well past any point at which a student would scroll back to one, and
 * unread rows are never touched at any age — an unread notification is
 * something the user has not seen yet, whatever its date.
 */
const READ_NOTIFICATION_RETENTION_DAYS = 90;

/**
 * Every cleanup category, with the argument for why it is safe.
 *
 * Written as data rather than as a switch statement so the preview and the
 * execution cannot disagree about what a category means — the failure where a
 * preview shows one thing and the delete does another is the worst possible bug
 * in a tool like this.
 *
 * `count` measures. `remove` deletes. Both derive from the same `where`
 * wherever the shape allows.
 */
export const CLEANUP_CATEGORIES = {
  testData: {
    label: 'Generated test data',
    destructive: true,
    why:
      'Deletes only rows registered in dev_test_data_marks by the Test Data Generator. Content is never inspected, so a real report cannot be matched by accident.',
    async count({ batch }) {
      const where = batch ? { batch } : {};
      const marks = await prisma.devTestDataMark.groupBy({
        by: ['entityType'],
        where,
        _count: true,
      });
      return {
        total: marks.reduce((sum, m) => sum + m._count, 0),
        breakdown: Object.fromEntries(marks.map((m) => [m.entityType, m._count])),
      };
    },
    async remove({ batch }) {
      const where = batch ? { batch } : {};
      const marks = await prisma.devTestDataMark.findMany({
        where,
        select: { id: true, entityType: true, entityId: true },
      });

      const byType = { Ticket: [], TicketComment: [], Notification: [] };
      for (const mark of marks) {
        if (byType[mark.entityType]) byType[mark.entityType].push(mark.entityId);
      }

      /*
       * Tickets first, and comments second, is not arbitrary: deleting a
       * ticket cascades to its comments, so a comment id already removed that
       * way would be a no-op rather than an error — but doing it in the other
       * order would delete comments whose parent then also goes, producing a
       * misleading "deleted 30 rows" for 20 actual rows.
       */
      const removed = {};

      if (byType.Ticket.length) {
        const { count } = await prisma.ticket.deleteMany({
          where: { id: { in: byType.Ticket } },
        });
        removed.Ticket = count;
      }

      if (byType.TicketComment.length) {
        const { count } = await prisma.ticketComment.deleteMany({
          where: { id: { in: byType.TicketComment } },
        });
        removed.TicketComment = count;
      }

      if (byType.Notification.length) {
        const { count } = await prisma.notification.deleteMany({
          where: { id: { in: byType.Notification } },
        });
        removed.Notification = count;
      }

      // The receipts go last. If the row deletions above fail partway, the
      // marks survive and the operation can simply be run again — whereas
      // clearing marks first would orphan whatever was left behind, forever.
      const { count: marksRemoved } = await prisma.devTestDataMark.deleteMany({
        where: { id: { in: marks.map((m) => m.id) } },
      });

      return { removed, marksRemoved };
    },
  },

  staleMarks: {
    label: 'Stale test-data receipts',
    destructive: false,
    why:
      'Removes marks whose row no longer exists. Deletes nothing but the receipt, and without it the preview above overstates what cleanup would remove.',
    async count() {
      const rows = await prisma.$queryRaw`
        SELECT COUNT(*)::int AS count
        FROM public.dev_test_data_marks m
        WHERE (m.entity_type = 'Ticket'
                AND NOT EXISTS (SELECT 1 FROM public.tickets t WHERE t.id::text = m.entity_id))
           OR (m.entity_type = 'TicketComment'
                AND NOT EXISTS (SELECT 1 FROM public.ticket_comments c WHERE c.id::text = m.entity_id))
           OR (m.entity_type = 'Notification'
                AND NOT EXISTS (SELECT 1 FROM public.notifications n WHERE n.id::text = m.entity_id))
      `;
      return { total: rows[0]?.count ?? 0, breakdown: {} };
    },
    async remove() {
      const deleted = await prisma.$executeRaw`
        DELETE FROM public.dev_test_data_marks m
        WHERE (m.entity_type = 'Ticket'
                AND NOT EXISTS (SELECT 1 FROM public.tickets t WHERE t.id::text = m.entity_id))
           OR (m.entity_type = 'TicketComment'
                AND NOT EXISTS (SELECT 1 FROM public.ticket_comments c WHERE c.id::text = m.entity_id))
           OR (m.entity_type = 'Notification'
                AND NOT EXISTS (SELECT 1 FROM public.notifications n WHERE n.id::text = m.entity_id))
      `;
      return { removed: { DevTestDataMark: deleted }, marksRemoved: deleted };
    },
  },

  readNotifications: {
    label: `Read notifications older than ${READ_NOTIFICATION_RETENTION_DAYS} days`,
    destructive: true,
    why:
      'Only rows the recipient has already read, and only past the retention age. Unread notifications are never removed at any age, because an unread notification is something the user has not seen yet.',
    async count() {
      const cutoff = new Date(Date.now() - READ_NOTIFICATION_RETENTION_DAYS * 86_400_000);
      const total = await prisma.notification.count({
        where: { isRead: true, createdAt: { lt: cutoff } },
      });
      return { total, breakdown: { Notification: total } };
    },
    async remove() {
      const cutoff = new Date(Date.now() - READ_NOTIFICATION_RETENTION_DAYS * 86_400_000);
      const { count } = await prisma.notification.deleteMany({
        where: { isRead: true, createdAt: { lt: cutoff } },
      });
      return { removed: { Notification: count }, marksRemoved: 0 };
    },
  },

  deadPushSubscriptions: {
    label: 'Push subscriptions with no owner',
    destructive: true,
    why:
      'A subscription whose profile is gone can never receive anything. Subscriptions the browser rejects with 404/410 are already deleted automatically by pushService.js, so this only sweeps up what a direct database change left behind.',
    async count() {
      const rows = await prisma.$queryRaw`
        SELECT COUNT(*)::int AS count
        FROM public.push_subscriptions s
        LEFT JOIN public.profiles p ON p.id = s.user_id
        WHERE p.id IS NULL
      `;
      return { total: rows[0]?.count ?? 0, breakdown: {} };
    },
    async remove() {
      const deleted = await prisma.$executeRaw`
        DELETE FROM public.push_subscriptions s
        WHERE NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = s.user_id)
      `;
      return { removed: { PushSubscription: deleted }, marksRemoved: 0 };
    },
  },
};

/**
 * What cleanup would do, without doing it.
 *
 * Always run before `executeCleanup`, and the route enforces that the
 * confirmation phrase includes the number this preview reported — so a preview
 * that is stale by the time somebody clicks through cannot be acted on
 * silently.
 */
export const previewCleanup = async ({ categories, batch }) => {
  const wanted = (categories?.length ? categories : Object.keys(CLEANUP_CATEGORIES)).filter(
    (key) => CLEANUP_CATEGORIES[key]
  );

  if (wanted.length === 0) {
    throw new ApiError(400, 'Choose at least one cleanup category.');
  }

  const results = [];
  for (const key of wanted) {
    const category = CLEANUP_CATEGORIES[key];
    try {
      const { total, breakdown } = await category.count({ batch });
      results.push({
        key,
        label: category.label,
        destructive: category.destructive,
        why: category.why,
        total,
        breakdown,
        available: true,
      });
    } catch (error) {
      if (!isMissingRelation(error)) throw error;
      results.push({
        key,
        label: category.label,
        destructive: category.destructive,
        why: category.why,
        total: 0,
        breakdown: {},
        available: false,
        reason: 'Needs backend/prisma/sql/13_dev_tools.sql.',
      });
    }
  }

  return {
    categories: results,
    totalRows: results.reduce((sum, r) => sum + r.total, 0),
    batch: batch ?? null,
    generatedAt: new Date().toISOString(),
  };
};

/** Performs the cleanup. Called only after a typed confirmation the route checks. */
export const executeCleanup = async ({ categories, batch }) => {
  const wanted = (categories?.length ? categories : Object.keys(CLEANUP_CATEGORIES)).filter(
    (key) => CLEANUP_CATEGORIES[key]
  );

  if (wanted.length === 0) {
    throw new ApiError(400, 'Choose at least one cleanup category.');
  }

  const results = [];
  for (const key of wanted) {
    const category = CLEANUP_CATEGORIES[key];
    try {
      const outcome = await category.remove({ batch });
      results.push({ key, label: category.label, ...outcome, ok: true });
    } catch (error) {
      if (!isMissingRelation(error)) throw error;
      results.push({
        key,
        label: category.label,
        ok: false,
        reason: 'Needs backend/prisma/sql/13_dev_tools.sql.',
      });
    }
  }

  const totalRemoved = results.reduce(
    (sum, r) => sum + Object.values(r.removed ?? {}).reduce((a, b) => a + b, 0),
    0
  );

  return { results, totalRemoved, batch: batch ?? null };
};

// ------------------------------------------------------------
// Workflow Simulator
// ------------------------------------------------------------

/**
 * The workflows that can be dry-run, and what each one needs.
 *
 * Served to the UI so the form is data-driven, for the same reason the settings
 * form is: a workflow added here appears in the console without a frontend
 * change, and one that is removed cannot be left behind as a dead form.
 */
export const SIMULATIONS = {
  signup: {
    label: 'Registration policy',
    description:
      'Would this email address be allowed to register right now, under the live settings?',
    inputs: [
      { key: 'email', label: 'Email address', type: 'text', required: true },
      { key: 'matricNumber', label: 'Matric number', type: 'text', required: false },
    ],
  },
  moderation: {
    label: 'Comment moderation filter',
    description:
      'Run the real filter over a sample comment and see the verdict, matched categories and severity.',
    inputs: [{ key: 'text', label: 'Comment text', type: 'textarea', required: true }],
  },
  sla: {
    label: 'SLA due date',
    description: 'When a ticket at each urgency would fall due, from a chosen submission time.',
    inputs: [
      {
        key: 'submittedAt',
        label: 'Submitted at (ISO, blank for now)',
        type: 'text',
        required: false,
      },
    ],
  },
  visibility: {
    label: 'Ticket visibility',
    description: 'Whether a given account can see and comment on a given ticket, and why.',
    inputs: [
      { key: 'userId', label: 'User id', type: 'text', required: true },
      { key: 'ticketId', label: 'Ticket id or number', type: 'text', required: true },
    ],
  },
  transition: {
    label: 'Status transition',
    description: 'Whether a status change is permitted by the state machine.',
    inputs: [
      { key: 'from', label: 'From status', type: 'text', required: true },
      { key: 'to', label: 'To status', type: 'text', required: true },
    ],
  },
};

/**
 * Runs one simulation.
 *
 * Every branch calls the same function the request path calls. Nothing here
 * reimplements a rule, because a simulator that approximates the rule reports
 * confidently on behaviour the portal does not have — which is worse than no
 * simulator.
 *
 * Nothing here writes.
 */
export const runSimulation = async ({ workflow, input = {} }) => {
  if (!SIMULATIONS[workflow]) {
    throw new ApiError(400, `Unknown workflow "${workflow}".`);
  }

  const settings = await getSettings({ fresh: true });

  if (workflow === 'signup') {
    const email = String(input.email ?? '').trim().toLowerCase();
    if (!email) throw new ApiError(400, 'Enter an email address to test.');

    const gate = checkSignupAllowed(settings);
    const domain = await checkEmailDomain(email, settings);

    // Mirrors the order authRoutes.js applies them in, so the *first*
    // refusal shown here is the one a real signup would actually hit.
    const matricRequired = settings.requireMatricNumber === true;
    const matricSupplied = Boolean(String(input.matricNumber ?? '').trim());

    const steps = [
      {
        step: 'Registration open',
        passed: gate.allowed,
        detail: gate.allowed ? 'Signups are enabled.' : gate.reason,
        enforcedBy: 'services/registrationPolicy.js',
      },
      {
        step: 'Email domain policy',
        passed: domain.allowed,
        detail: domain.allowed
          ? settings.restrictSignupDomains
            ? 'Inside the allowed domain list.'
            : 'Domain restriction is off; only the blocklist applies.'
          : domain.reason,
        enforcedBy: 'services/domainPolicy.js',
      },
      {
        step: 'Matric number',
        passed: !matricRequired || matricSupplied,
        detail: matricRequired
          ? matricSupplied
            ? 'Supplied, as required.'
            : 'A matric number is currently mandatory and none was supplied.'
          : 'Not currently required.',
        enforcedBy: 'routes/authRoutes.js',
      },
    ];

    return {
      workflow,
      wouldSucceed: steps.every((s) => s.passed),
      steps,
      // Uniqueness is checked against live data at signup and cannot be
      // simulated without querying it, so it is checked — reading is fine,
      // it is writing this tool refuses to do.
      uniqueness: {
        emailTaken: Boolean(await prisma.profile.findUnique({ where: { email }, select: { id: true } })),
        matricTaken: matricSupplied
          ? Boolean(
              await prisma.profile.findUnique({
                where: { matricNumber: String(input.matricNumber).trim() },
                select: { id: true },
              })
            )
          : false,
      },
      note: 'No account is created. This calls the same policy functions POST /api/auth/signup calls.',
    };
  }

  if (workflow === 'moderation') {
    const text = String(input.text ?? '');
    if (!text.trim()) throw new ApiError(400, 'Enter some text to run through the filter.');

    /*
     * The real evaluator, including the admin-managed word list from the
     * database — not just the built-in list. A simulator that only saw the
     * built-ins would clear text that the live filter blocks, which is the
     * exact confusion an admin reports as "the blocklist isn't working".
     */
    const verdict = await evaluateComment(text);

    return {
      workflow,
      verdict: safeJson(verdict),
      note: 'No comment is created and nothing is written to the moderation queue.',
    };
  }

  if (workflow === 'sla') {
    const from = input.submittedAt ? new Date(input.submittedAt) : new Date();
    if (Number.isNaN(from.getTime())) {
      throw new ApiError(400, 'That is not a valid date. Use an ISO timestamp, or leave it blank.');
    }

    const urgencies = ['LOW', 'MEDIUM', 'HIGH'];

    return {
      workflow,
      submittedAt: from.toISOString(),
      dueDates: urgencies.map((urgency) => {
        const dueAt = calculateDueDate(urgency, from);
        return {
          urgency,
          dueAt: dueAt ? dueAt.toISOString() : null,
          hoursAllowed: dueAt ? Math.round((dueAt - from) / 3_600_000) : null,
        };
      }),
      note: 'Calls services/ticketService.js calculateDueDate, the same function ticket creation uses.',
    };
  }

  if (workflow === 'visibility') {
    const user = await prisma.profile.findUnique({
      where: { id: String(input.userId ?? '') },
      select: { id: true, role: true, isActive: true, fullName: true },
    });
    if (!user) throw new ApiError(404, 'No account with that id.');

    const reference = String(input.ticketId ?? '').trim();
    const ticket = await prisma.ticket.findFirst({
      where: {
        OR: [
          // A UUID lookup on a non-UUID string throws in Prisma, so the
          // number branch is tried on its own when the input is not a UUID.
          ...(/^[0-9a-f-]{36}$/i.test(reference) ? [{ id: reference }] : []),
          { ticketNumber: reference.toUpperCase() },
        ],
      },
      select: {
        id: true,
        ticketNumber: true,
        status: true,
        isPublic: true,
        // canViewTicket short-circuits on `isPublic && !isFlagged`, so
        // omitting isFlagged here would make every flagged ticket look
        // publicly visible in the simulation and nowhere else.
        isFlagged: true,
        isAnonymous: true,
        authorId: true,
        assignedToId: true,
        departmentId: true,
      },
    });

    if (!ticket) throw new ApiError(404, 'No ticket with that id or number.');

    const canView = canViewTicket(ticket, user);
    const canComment = canCommentOnTicket(ticket, user);

    return {
      workflow,
      user: { id: user.id, role: user.role, isActive: user.isActive },
      ticket: {
        id: ticket.id,
        ticketNumber: ticket.ticketNumber,
        status: ticket.status,
        isPublic: ticket.isPublic,
        isFlagged: ticket.isFlagged,
        isAnonymous: ticket.isAnonymous,
        isTheirOwn: ticket.authorId === user.id,
        isAssignedToThem: ticket.assignedToId === user.id,
      },
      result: {
        canView,
        canComment,
        commentsLocked: areCommentsLocked(ticket),
        // The user-facing wording, so a support answer can be quoted
        // verbatim instead of paraphrased.
        commentClosureReason: commentClosureReason(ticket, user),
      },
      note: 'Calls canViewTicket and canCommentOnTicket from services/ticketService.js — the same predicates the API applies.',
    };
  }

  if (workflow === 'transition') {
    const from = String(input.from ?? '').toUpperCase();
    const to = String(input.to ?? '').toUpperCase();

    try {
      assertValidTransition(from, to);
      return {
        workflow,
        from,
        to,
        allowed: true,
        note: 'Calls assertValidTransition, the same guard the status endpoint uses.',
      };
    } catch (error) {
      return {
        workflow,
        from,
        to,
        allowed: false,
        reason: error?.message ?? 'Refused.',
        note: 'Calls assertValidTransition, the same guard the status endpoint uses.',
      };
    }
  }

  // Unreachable: the workflow was checked against SIMULATIONS above. Present
  // so a workflow added to the catalog without a branch fails loudly rather
  // than returning undefined.
  throw new ApiError(500, `Workflow "${workflow}" is declared but not implemented.`);
};

/** The simulator catalog, plus the live settings the policies will be evaluated against. */
export const simulationCatalog = async () => {
  const settings = await getSettings({ fresh: true });

  return {
    workflows: Object.entries(SIMULATIONS).map(([key, value]) => ({ key, ...value })),
    // Shown beside the form so a surprising result is explicable without
    // opening another screen: "of course it was refused, signups are closed".
    liveSettings: {
      allowStudentSignups: settings.allowStudentSignups,
      restrictSignupDomains: settings.restrictSignupDomains,
      allowSubdomains: settings.allowSubdomains,
      requireMatricNumber: settings.requireMatricNumber,
      allowAnonymousTickets: settings.allowAnonymousTickets,
      maintenanceMode: settings.maintenanceMode,
    },
    roles: permissionMatrix().roles,
    note: 'Every workflow is read-only. Nothing on this screen creates an account, ticket, comment or notification.',
  };
};
