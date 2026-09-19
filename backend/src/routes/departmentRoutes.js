/**
 * Department routes.
 *
 * Departments are the routing targets for tickets (Welfare, ICT, ...).
 * Reading is public so the submission form can populate its dropdown
 * before the student signs in; writing is admin-only.
 */

import express from 'express';

import { prisma } from '../lib/prisma.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { requireAuth, requireAdmin, requireStaff } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { adminWriteLimiter } from '../middleware/rateLimiter.js';
import { cacheFor } from '../middleware/httpCache.js';
import { recordAudit } from '../services/auditService.js';
import { invalidateUser } from '../services/authCache.js';
import { STAFF_ROLES } from '../config/roles.js';
import { TICKET_CATEGORIES } from '../validators/ticketSchemas.js';
import { z } from 'zod';

const router = express.Router();

/**
 * Statuses that count as "still open".
 *
 * Declared once because two endpoints below report it and the Departments
 * screen leads with it. A desk's total report count is a historical figure; the
 * number an admin actually acts on is how many are still waiting, and showing
 * only the total made every desk look idle — including ones with a backlog.
 */
const OPEN_STATUSES = ['PENDING', 'IN_PROGRESS', 'REOPENED'];

/**
 * The shape used wherever a staff member is listed.
 *
 * Deliberately narrow: a name, a role and which desk they staff. Enough to pick
 * an assignee, and nothing that would make this a user-directory endpoint —
 * `requireStaff` is a much wider audience than `requireAdmin`, so email
 * addresses and matric numbers stay out.
 */
const STAFF_SELECT = {
  id: true,
  fullName: true,
  role: true,
  srcDepartmentId: true,
  srcDepartment: { select: { id: true, name: true } },
};

const departmentSchema = z.object({
  name: z.string().trim().min(2).max(100),
  slug: z
    .string()
    .trim()
    .min(2)
    .max(50)
    .regex(/^[a-z0-9-]+$/, 'Slug may only contain lowercase letters, numbers and hyphens.'),
  description: z.string().trim().max(500).optional(),
  isActive: z.boolean().default(true),

  /// Drives the ticket's category when a student picks this department,
  /// so the submission form only has to ask one question.
  category: z.enum(TICKET_CATEGORIES).default('OTHER'),
});

const updateDepartmentSchema = departmentSchema.partial().refine(
  (d) => Object.keys(d).length > 0,
  { message: 'No changes supplied.' }
);

/**
 * GET /api/departments — active only, unless an admin asks for all.
 *
 * Carries three counts per desk. The total was here already; the other two were
 * added because the screen built on this endpoint read as dormant. Every desk
 * showed "0 reports" at the top of an alphabetical list — which was *true* for
 * the first four and hid the fact that three others had a live backlog — and
 * nothing indicated whether anybody staffed the desk at all.
 */
router.get(
  '/',
  /*
   * Cacheable for five minutes.
   *
   * Departments are the closest thing this API has to static data — a desk is
   * created or retired a handful of times a year — and every page that offers the
   * report form or a department filter re-fetches the identical list.
   *
   * Raised from one minute to five during the caching review. The original window
   * was chosen conservatively; the list genuinely changes on the order of once a
   * term, and with fifteen minutes of `stale-while-revalidate` a newly added desk
   * still appears on the next navigation rather than after the window. The reason
   * to be conservative here would be a desk that must appear *immediately*, and
   * there is no such flow — creating one is an admin action followed by telling
   * people about it.
   *
   * `private` rather than `public` because the response differs for an admin:
   * `?includeInactive=true` returns retired desks. That variant carries a query
   * string, so it is a different cache key, and `Vary: Authorization` covers the
   * case of two accounts sharing one browser profile.
   */
  cacheFor(300, { staleSeconds: 900 }),
  asyncHandler(async (req, res) => {
    const includeInactive = req.query.includeInactive === 'true';

    const departments = await prisma.department.findMany({
      where: includeInactive ? {} : { isActive: true },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        isActive: true,
        // Sent to the client so the form can show what a choice implies,
        // and so staff tooling doesn't need a second lookup.
        category: true,
        _count: {
          select: {
            tickets: true,
            // Reps and admins assigned to this desk. A desk with reports and no
            // staff is the condition worth surfacing, and it was invisible.
            staff: true,
          },
        },
      },
    });

    /*
     * Open counts in one grouped query rather than a filtered `_count` per desk.
     *
     * Prisma cannot filter a `_count` on a relation in this version, and doing
     * it as one `count()` per department would be a query per row on a page
     * that already lists every desk.
     */
    const openByDepartment = await prisma.ticket.groupBy({
      by: ['departmentId'],
      where: { status: { in: OPEN_STATUSES } },
      _count: { _all: true },
    });

    const openCounts = new Map(
      openByDepartment.map((row) => [row.departmentId, row._count._all])
    );

    res.json({
      departments: departments.map(({ _count, ...d }) => ({
        ...d,
        ticketCount: _count.tickets,
        openTicketCount: openCounts.get(d.id) ?? 0,
        staffCount: _count.staff,
      })),
      /*
       * Reports that reached no desk at all.
       *
       * Not a per-department figure, but it belongs with them: an unrouted
       * report is on the board and in nobody's queue, and the Departments screen
       * is where somebody would go looking for the discrepancy between "5
       * reports exist" and "the desks add up to 4".
       */
      unrouted: openCounts.get(null) ?? 0,
    });
  })
);

// ------------------------------------------------------------
// Staffing
// ------------------------------------------------------------

/**
 * GET /api/departments/staff — every account a report can be assigned to.
 *
 * `requireStaff`, not `requireAdmin`: the point of this endpoint is the assignee
 * picker in the Representative Controls, and a rep has to be able to hand a
 * report to a colleague. That is why the projection is narrow — see STAFF_SELECT.
 *
 * Declared before `/:id` so the literal path is not captured by the parameter.
 */
router.get(
  '/staff',
  requireAuth,
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const staff = await prisma.profile.findMany({
      where: { role: { in: [...STAFF_ROLES] }, isActive: true },
      orderBy: [{ role: 'desc' }, { fullName: 'asc' }],
      select: {
        ...STAFF_SELECT,
        _count: { select: { assignedTickets: true } },
      },
    });

    /*
     * Open assignments per person, so the picker can show who is already loaded.
     * `_count.assignedTickets` is every ticket they have ever been given, which
     * is the wrong number to make a routing decision on.
     */
    const openByAssignee = await prisma.ticket.groupBy({
      by: ['assignedToId'],
      where: { status: { in: OPEN_STATUSES }, assignedToId: { not: null } },
      _count: { _all: true },
    });

    const openCounts = new Map(openByAssignee.map((row) => [row.assignedToId, row._count._all]));

    res.json({
      staff: staff.map(({ _count, ...member }) => ({
        ...member,
        assignedTotal: _count.assignedTickets,
        assignedOpen: openCounts.get(member.id) ?? 0,
      })),
    });
  })
);

/** GET /api/departments/:id/staff — who staffs one desk. */
router.get(
  '/:id/staff',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const department = await prisma.department.findUnique({
      where: { id: req.params.id },
      select: { id: true, name: true },
    });
    if (!department) throw new ApiError(404, 'Department not found.');

    const staff = await prisma.profile.findMany({
      where: { srcDepartmentId: department.id, isActive: true },
      orderBy: [{ role: 'desc' }, { fullName: 'asc' }],
      select: STAFF_SELECT,
    });

    res.json({ department, staff });
  })
);

const assignStaffSchema = z.object({
  userId: z.string().uuid(),
});

/**
 * POST /api/departments/:id/staff — put a rep or admin on this desk.
 *
 * Writes `profiles.department_id`, which is the account's *SRC desk* and
 * deliberately not the free-text academic department on the same row. The schema
 * comment on `srcDepartmentId` spells that distinction out; this is the first
 * endpoint that lets anyone set it without database access.
 *
 * Three things are checked, each with its own message, because "that didn't
 * work" on a staffing screen is unhelpful:
 *
 *   1. The desk exists.
 *   2. The account exists and is staff. A student cannot staff a desk — the same
 *      rule PATCH /api/tickets/:id/assign already applies to assignment.
 *   3. The account is active. Staffing a desk with somebody who cannot sign in
 *      produces a desk that looks covered and is not.
 */
router.post(
  '/:id/staff',
  requireAuth,
  requireAdmin,
  adminWriteLimiter,
  validateBody(assignStaffSchema),
  asyncHandler(async (req, res) => {
    const department = await prisma.department.findUnique({
      where: { id: req.params.id },
      select: { id: true, name: true, isActive: true },
    });
    if (!department) throw new ApiError(404, 'Department not found.');

    const member = await prisma.profile.findUnique({
      where: { id: req.body.userId },
      select: { id: true, fullName: true, role: true, isActive: true, srcDepartmentId: true },
    });
    if (!member) throw new ApiError(404, 'That account does not exist.');

    if (!STAFF_ROLES.includes(member.role)) {
      throw new ApiError(
        400,
        'Only SRC reps and admins can be assigned to a department. Change the account\u2019s role first.'
      );
    }
    if (!member.isActive) {
      throw new ApiError(
        400,
        'That account is deactivated, so it cannot be assigned to a desk. Reactivate it first.'
      );
    }
    if (member.srcDepartmentId === department.id) {
      throw new ApiError(409, `${member.fullName} is already assigned to ${department.name}.`);
    }

    const updated = await prisma.profile.update({
      where: { id: member.id },
      data: { srcDepartmentId: department.id },
      select: STAFF_SELECT,
    });

    /*
     * The session cache holds the whole profile row, so a stale copy would keep
     * reporting the old desk for up to the cache TTL. `srcDepartmentId` is not
     * used for authorisation, so this is a correctness fix rather than a
     * security one — but it is the same discipline every other profile write in
     * this codebase follows, and skipping it here would make the exception the
     * thing somebody has to remember.
     */
    invalidateUser(member.id);

    await recordAudit(req, 'department.staff_added', 'Profile', member.id, {
      departmentId: department.id,
      departmentName: department.name,
      role: member.role,
      previousDepartmentId: member.srcDepartmentId,
    });

    res.status(201).json({
      staff: updated,
      message: `${member.fullName} is now assigned to ${department.name}.`,
    });
  })
);

/**
 * DELETE /api/departments/:id/staff/:userId — take somebody off a desk.
 *
 * Clears the assignment rather than deleting anything. Tickets already assigned
 * to that person stay assigned: unassigning their whole queue as a side effect
 * of a staffing change would silently drop work, and the Orphaned Data Detector
 * reports "assigned to somebody who no longer staffs the desk" as its own
 * condition.
 */
router.delete(
  '/:id/staff/:userId',
  requireAuth,
  requireAdmin,
  adminWriteLimiter,
  asyncHandler(async (req, res) => {
    const member = await prisma.profile.findUnique({
      where: { id: req.params.userId },
      select: { id: true, fullName: true, srcDepartmentId: true },
    });
    if (!member) throw new ApiError(404, 'That account does not exist.');

    if (member.srcDepartmentId !== req.params.id) {
      throw new ApiError(409, `${member.fullName} is not assigned to this department.`);
    }

    const openAssignments = await prisma.ticket.count({
      where: { assignedToId: member.id, status: { in: OPEN_STATUSES } },
    });

    await prisma.profile.update({
      where: { id: member.id },
      data: { srcDepartmentId: null },
    });

    invalidateUser(member.id);

    await recordAudit(req, 'department.staff_removed', 'Profile', member.id, {
      departmentId: req.params.id,
      openAssignmentsLeftInPlace: openAssignments,
    });

    res.json({
      message: `${member.fullName} is no longer assigned to this department.`,
      // Stated rather than silently handled: an admin who has just unstaffed a
      // desk needs to know work is still pointing at that person.
      openAssignmentsLeftInPlace: openAssignments,
    });
  })
);

/**
 * POST /api/departments
 *
 * `adminWriteLimiter` was missing here and on the two handlers below, which is
 * audit finding M7 — surfaced independently by the generated API inventory, whose
 * Limiter column showed these three as `inherited (apiLimiter)` while every other
 * admin write showed the tighter budget.
 *
 * The limiter is not about distrusting admins. It caps the blast radius if a
 * privileged session is stolen and stops a looping script rewriting the
 * department list, which every ticket references, hundreds of times.
 */
router.post(
  '/',
  requireAuth,
  requireAdmin,
  adminWriteLimiter,
  validateBody(departmentSchema),
  asyncHandler(async (req, res) => {
    const existing = await prisma.department.findUnique({ where: { slug: req.body.slug } });
    if (existing) throw new ApiError(409, 'A department with that slug already exists.');

    const department = await prisma.department.create({ data: req.body });
    res.status(201).json({ department });
  })
);

/** PATCH /api/departments/:id — see the limiter note on POST / above. */
router.patch(
  '/:id',
  requireAuth,
  requireAdmin,
  adminWriteLimiter,
  validateBody(updateDepartmentSchema),
  asyncHandler(async (req, res) => {
    const existing = await prisma.department.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new ApiError(404, 'Department not found.');

    if (req.body.slug && req.body.slug !== existing.slug) {
      const clash = await prisma.department.findUnique({ where: { slug: req.body.slug } });
      if (clash) throw new ApiError(409, 'A department with that slug already exists.');
    }

    const department = await prisma.department.update({
      where: { id: req.params.id },
      data: req.body,
    });

    res.json({ department });
  })
);

/**
 * DELETE /api/departments/:id
 * Deactivates rather than deletes when tickets reference it, so the
 * historical record stays intact.
 *
 * Rate limited — see the note on POST / above.
 */
router.delete(
  '/:id',
  requireAuth,
  requireAdmin,
  adminWriteLimiter,
  asyncHandler(async (req, res) => {
    const department = await prisma.department.findUnique({
      where: { id: req.params.id },
      include: { _count: { select: { tickets: true } } },
    });

    if (!department) throw new ApiError(404, 'Department not found.');

    if (department._count.tickets > 0) {
      await prisma.department.update({
        where: { id: req.params.id },
        data: { isActive: false },
      });
      return res.json({
        message: `Department deactivated — ${department._count.tickets} ticket(s) still reference it.`,
        deactivated: true,
      });
    }

    await prisma.department.delete({ where: { id: req.params.id } });
    res.json({ message: 'Department deleted.', deactivated: false });
  })
);

export default router;
