/**
 * User-facing inspection tools.
 *
 * Tools 6 (User Impersonation / View-As), 7 (Permission Inspector) and
 * 8 (User Account Inspector).
 *
 * All three are reads. The one that writes anything writes only an audit row,
 * and that is the point: looking at a named person's account is a
 * privacy-relevant act even when nothing changes, so the act of looking is
 * recorded.
 */

import express from 'express';

import { prisma } from '../../lib/prisma.js';
import { asyncHandler } from '../../middleware/errorHandler.js';
import { recordAudit } from '../../services/auditService.js';
import { paginate, pagination, safeJson } from '../../services/devGuards.js';
import { permissionMatrix, viewAsSummary, accountDetail } from '../../services/devInspect.js';
import { ALL_ROLES } from '../../config/roles.js';

const router = express.Router();

// ------------------------------------------------------------
// Tool 7 — Permission Inspector
// ------------------------------------------------------------

/**
 * GET /api/dev/permissions
 *
 * The whole matrix in one payload. Small, static, and derived from the same
 * role lists the middleware uses — see services/devInspect.js for why it is
 * derived rather than written out.
 */
router.get(
  '/permissions',
  asyncHandler(async (_req, res) => {
    res.json(permissionMatrix());
  })
);

// ------------------------------------------------------------
// Tool 8 — User Account Inspector
// ------------------------------------------------------------

/**
 * GET /api/dev/users?search=&role=&isActive=&page=&limit=
 *
 * The picker for the two tools below.
 *
 * Deliberately narrower than `GET /api/admin/users`, which this does not
 * replace: that endpoint is the admin user-management screen and returns the
 * fields that screen edits. This one is a lookup, so it returns what identifies
 * an account and nothing else — no matric number in a list, for the reason set
 * out in devInspect.js.
 */
router.get(
  '/users',
  asyncHandler(async (req, res) => {
    const { page, limit, skip, take } = paginate(req.query, { defaultLimit: 25, maxLimit: 100 });

    const search = String(req.query.search ?? '').trim();
    const role = ALL_ROLES.includes(req.query.role) ? req.query.role : undefined;

    // Tri-state: absent means "either", so an unset filter must not be read as
    // `isActive: false`.
    const isActive =
      req.query.isActive === 'true' ? true : req.query.isActive === 'false' ? false : undefined;

    const where = {
      ...(role ? { role } : {}),
      ...(isActive === undefined ? {} : { isActive }),
      ...(search
        ? {
            OR: [
              { email: { contains: search, mode: 'insensitive' } },
              { fullName: { contains: search, mode: 'insensitive' } },
              // Ids are searchable because the console's own links quote them:
              // a request-inspector row gives you a userId and this is where
              // you paste it.
              ...(search.length >= 8 ? [{ id: { contains: search, mode: 'insensitive' } }] : []),
            ],
          }
        : {}),
    };

    const [users, total] = await Promise.all([
      prisma.profile.findMany({
        where,
        orderBy: [{ role: 'desc' }, { createdAt: 'desc' }],
        skip,
        take,
        select: {
          id: true,
          email: true,
          fullName: true,
          role: true,
          isActive: true,
          createdAt: true,
          _count: { select: { tickets: true, comments: true } },
        },
      }),
      prisma.profile.count({ where }),
    ]);

    res.json({
      users: users.map(({ _count, ...user }) => ({
        ...user,
        ticketCount: _count.tickets,
        commentCount: _count.comments,
      })),
      pagination: pagination(page, limit, total),
      roles: ALL_ROLES,
    });
  })
);

/**
 * GET /api/dev/users/:id
 *
 * One account in full.
 *
 * Declared after the collection route and before nothing else that could shadow
 * it. Express matches in declaration order, so `/users/:id` must not be able to
 * swallow a literal sub-path — which is why the view-as route below is declared
 * with its own suffix rather than as a query parameter on this one.
 */
router.get(
  '/users/:id',
  asyncHandler(async (req, res) => {
    res.json(safeJson(await accountDetail(req.params.id)));
  })
);

// ------------------------------------------------------------
// Tool 6 — User Impersonation / View-As
// ------------------------------------------------------------

/**
 * GET /api/dev/users/:id/view-as
 *
 * Read-only, and read-only in a structural sense rather than by convention: no
 * token is minted, no session is created, and nothing downstream ever sees a
 * request as though it came from the target account. The endpoint computes a
 * description of what that account could do. See viewAsSummary in
 * services/devInspect.js for the full argument.
 *
 * AUDITED, THOUGH NOTHING CHANGES
 * ------------------------------------------------------------
 * Reads are not normally audited in this codebase, and the exception is
 * deliberate. The precedent is POST /api/admin/tickets/:id/reveal, which is
 * also "only" a read and is audited because the thing being read is somebody's
 * identity. This is the same category: it produces a picture of one named
 * person's account, their ticket counts and their device count. Recording who
 * looked, and at whom, is what makes the read-only promise accountable rather
 * than merely stated.
 *
 * Unlike reveal, no reason is required. Reveal breaks a promise the portal made
 * to a student; this shows a developer what the portal already shows that
 * student about themselves, so demanding a written justification for every
 * support lookup would make the tool unused rather than making it safer.
 */
router.get(
  '/users/:id/view-as',
  asyncHandler(async (req, res) => {
    const summary = await viewAsSummary(req.params.id);

    /*
     * Not awaited-then-returned as a gate: unlike reveal, if the audit write
     * fails the read is still legitimate and blocking it would take a support
     * tool offline over a logging problem. recordAudit is non-fatal by design
     * and logs its own failure, which is the right balance here.
     */
    await recordAudit(req, 'dev.view_as', 'Profile', req.params.id, {
      targetRole: summary.target.role,
      mode: 'read-only',
    });

    res.json(safeJson(summary));
  })
);

export default router;
