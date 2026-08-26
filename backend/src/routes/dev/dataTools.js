/**
 * Data tools.
 *
 * Tools 26 (Test Data Generator), 27 (Safe Data Cleanup), 28 (Reconciliation
 * Tool) and 31 (Workflow Simulator).
 *
 * Three of the four write, and they are the most dangerous endpoints in the
 * console — a cleanup tool is one confident `deleteMany` away from an
 * unrecoverable incident. The safeguards are therefore structural rather than
 * advisory, and each is argued where it is implemented:
 *
 *   - The generator registers every row it creates, and cleanup deletes only
 *     registered rows. Content is never matched. See services/devDataTools.js.
 *   - Cleanup must be previewed, and the confirmation phrase includes the row
 *     count the preview reported, so a stale preview cannot be acted on.
 *   - Reconciliation can only ever set a counter to the count of the rows it
 *     summarises, and refuses to invent a resolution timestamp.
 *   - The simulator writes nothing at all.
 */

import express from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../middleware/errorHandler.js';
import { validateBody } from '../../middleware/validate.js';
import { adminWriteLimiter } from '../../middleware/rateLimiter.js';
import { ApiError } from '../../utils/ApiError.js';
import { recordAudit } from '../../services/auditService.js';
import {
  assertTypedConfirmation,
  assertEnvironmentAcknowledged,
  safeJson,
} from '../../services/devGuards.js';
import {
  GENERATORS,
  CLEANUP_CATEGORIES,
  generateTestData,
  testDataInventory,
  previewCleanup,
  executeCleanup,
  runSimulation,
  simulationCatalog,
} from '../../services/devDataTools.js';
import { detectDrift, applyReconciliation } from '../../services/devDiagnostics.js';
import { env } from '../../config/env.js';

const router = express.Router();

// ------------------------------------------------------------
// Tool 31 — Workflow Simulator
// ------------------------------------------------------------

/**
 * GET /api/dev/simulate
 *
 * The catalog of workflows and the live settings they will be evaluated
 * against. Showing the settings beside the form means a surprising result is
 * explicable without opening another screen.
 */
router.get(
  '/simulate',
  asyncHandler(async (_req, res) => {
    res.json(safeJson(await simulationCatalog()));
  })
);

const simulateSchema = z.object({
  workflow: z.string().trim().min(1),
  input: z.record(z.any()).default({}),
});

/**
 * POST /api/dev/simulate
 *
 * A POST despite writing nothing, for two reasons: the input includes email
 * addresses and comment text, which must not end up in a query string and
 * therefore in the access log, and the moderation workflow does real pattern
 * matching that a browser prefetch should not be able to trigger repeatedly.
 *
 * Not audited, because nothing changes and the inputs are hypothetical. The
 * exception is the visibility workflow, which reads a named account — but it
 * reads strictly less than the account inspector does, and that endpoint is the
 * one that carries the audit obligation.
 */
router.post(
  '/simulate',
  validateBody(simulateSchema),
  asyncHandler(async (req, res) => {
    res.json(safeJson(await runSimulation(req.body)));
  })
);

// ------------------------------------------------------------
// Tool 26 — Test Data Generator
// ------------------------------------------------------------

router.get(
  '/test-data',
  asyncHandler(async (_req, res) => {
    const inventory = await testDataInventory();

    res.json({
      ...safeJson(inventory),
      environment: env.nodeEnv,
      rules: [
        'Generated rows are authored by you, never by another account.',
        'Generated tickets are not public and carry no department, so they never appear on the public board or in a real desk\u2019s queue.',
        'Generated comments are internal and only ever attach to a generated ticket.',
        'Every row is registered in dev_test_data_marks. That registration is what makes Safe Data Cleanup able to remove them without inspecting content.',
        env.nodeEnv === 'production'
          ? 'This is production: generating requires typing the word "production".'
          : `This is the ${env.nodeEnv} environment, so no environment acknowledgement is required.`,
      ],
    });
  })
);

const generateSchema = z.object({
  kind: z.enum(Object.keys(GENERATORS)),
  count: z.number().int().min(1).max(25).default(3),
  // Only demanded in production. See assertEnvironmentAcknowledged.
  confirm: z.string().optional(),
});

/**
 * POST /api/dev/test-data
 *
 * WHY PRODUCTION IS TREATED DIFFERENTLY
 * ------------------------------------------------------------
 * Generating fabricated reports on a development database is routine and should
 * be frictionless. Doing it on the live portal puts invented complaints in front
 * of the student council, and — because generated tickets are non-public and
 * internal — the mistake is quiet rather than obvious.
 *
 * It is not forbidden: reproducing a production-only bug sometimes requires it,
 * and a tool that refuses outright gets worked around with a psql session, which
 * leaves no marks and therefore cannot be cleaned up. Instead the environment
 * name becomes the confirmation phrase, so it cannot happen by reflex.
 */
router.post(
  '/test-data',
  adminWriteLimiter,
  validateBody(generateSchema),
  asyncHandler(async (req, res) => {
    assertEnvironmentAcknowledged(req.body.confirm, 'generate test data');

    const result = await generateTestData({
      kind: req.body.kind,
      count: req.body.count,
      actorId: req.user.id,
    });

    await recordAudit(req, 'dev.test_data_generated', 'DevTestDataMark', result.batch, {
      kind: result.kind,
      requested: result.requested,
      created: result.created.length,
      environment: env.nodeEnv,
    });

    res.status(201).json({
      ...result,
      note: 'Remove this batch from Safe Data Cleanup — it is listed by its batch id.',
    });
  })
);

// ------------------------------------------------------------
// Tool 27 — Safe Data Cleanup
// ------------------------------------------------------------

const previewSchema = z.object({
  categories: z.array(z.enum(Object.keys(CLEANUP_CATEGORIES))).default([]),
  batch: z.string().trim().max(120).optional(),
});

/**
 * POST /api/dev/cleanup/preview
 *
 * A POST because the category list is an array and a batch id is long; there is
 * no other reason, and nothing is written.
 *
 * The preview is not optional. Its row count becomes part of the confirmation
 * phrase the execute endpoint demands, which is what stops somebody confirming a
 * delete against numbers they saw ten minutes ago.
 */
router.post(
  '/cleanup/preview',
  validateBody(previewSchema),
  asyncHandler(async (req, res) => {
    const preview = await previewCleanup(req.body);

    res.json({
      ...safeJson(preview),
      // The exact string the execute endpoint will require. Generated here so
      // the client cannot construct it without having asked for a preview.
      confirmationPhrase: `DELETE ${preview.totalRows}`,
      policy: [
        'Only rows this tool can prove are disposable. Generated test data is identified by its registration, never by its content.',
        'Unread notifications are never deleted, at any age.',
        'No ticket, comment or account is deleted unless the Test Data Generator created it.',
      ],
    });
  })
);

const executeSchema = z.object({
  categories: z.array(z.enum(Object.keys(CLEANUP_CATEGORIES))).default([]),
  batch: z.string().trim().max(120).optional(),
  confirm: z.string(),
});

/**
 * POST /api/dev/cleanup/execute
 *
 * WHY THE COUNT IS IN THE CONFIRMATION PHRASE
 * ------------------------------------------------------------
 * A typed confirmation proves the person read *something*. Putting the row count
 * in it proves they read the number, and — because the count is recomputed here
 * immediately before deleting — that the number is still true.
 *
 * The failure this closes is specific: a developer previews a cleanup showing 4
 * rows, is interrupted, and confirms twenty minutes later after a batch of real
 * data has aged past a retention threshold. A phrase of "DELETE" would sail
 * through. "DELETE 4" does not match "DELETE 1207", and the mismatch is the
 * refusal.
 */
router.post(
  '/cleanup/execute',
  adminWriteLimiter,
  validateBody(executeSchema),
  asyncHandler(async (req, res) => {
    // Recomputed, not trusted from the client. This is the whole mechanism.
    const preview = await previewCleanup(req.body);
    const expected = `DELETE ${preview.totalRows}`;

    if (req.body.confirm?.trim() !== expected) {
      throw new ApiError(
        400,
        `This cleanup would remove ${preview.totalRows} row(s). Confirm with the exact phrase "${expected}". If that number is not what you expected, preview again before continuing — the counts have changed since you last looked.`
      );
    }

    if (preview.totalRows === 0) {
      res.json({
        results: [],
        totalRemoved: 0,
        note: 'Nothing matched, so nothing was deleted.',
      });
      return;
    }

    /*
     * Audited before the delete. If the deletion fails partway, the record that
     * it was attempted — and what the preview said — survives. The reverse
     * ordering would leave a partial delete with no explanation.
     */
    await recordAudit(req, 'dev.cleanup_executed', 'DevCleanup', req.body.batch ?? 'all', {
      categories: preview.categories.map((c) => ({ key: c.key, rows: c.total })),
      totalRows: preview.totalRows,
      batch: req.body.batch ?? null,
    });

    const result = await executeCleanup(req.body);

    res.json({
      ...safeJson(result),
      previewedRows: preview.totalRows,
      note: 'Recorded in the audit log with the per-category counts as previewed.',
    });
  })
);

// ------------------------------------------------------------
// Tool 28 — Reconciliation Tool
// ------------------------------------------------------------

/**
 * GET /api/dev/reconcile
 *
 * Drift between the denormalised counters and the rows they summarise.
 *
 * Read-only, and safe to open at any time. The queries are correlated aggregates
 * over the whole tickets table, so they are the most expensive read in the
 * console — capped at 200 drifted rows per check, since a fourth page of drift
 * tells you nothing the first did not.
 */
router.get(
  '/reconcile',
  asyncHandler(async (_req, res) => {
    const report = await detectDrift();

    res.json({
      ...safeJson(report),
      explanation: [
        'tickets.upvote_count, tickets.comment_count and poll_options.vote_count are maintained by database triggers so the board can sort on them without a join.',
        'Triggers are the right design, but a bulk change made outside the application, a restore, or a trigger dropped during a migration leaves a number that no longer matches. The board sorts on upvote_count, so drift there changes what students see first.',
        'Repair recomputes each counter from the rows it summarises. There is no input, so the worst outcome of a bug in the repair is that a counter is set to the correct value twice.',
      ],
    });
  })
);

const reconcileSchema = z.object({ confirm: z.string() });

/**
 * POST /api/dev/reconcile/apply
 *
 * Typed confirmation, even though this is the least dangerous mutation in the
 * console — it can only set a counter to the count of existing rows.
 *
 * The consistency is the argument: every mutating tool here demands
 * confirmation, so a developer never has to remember which ones do. A tool that
 * is exempt because it "isn't really destructive" is a judgement call, and
 * judgement calls are what get skipped at 2am.
 */
router.post(
  '/reconcile/apply',
  adminWriteLimiter,
  validateBody(reconcileSchema),
  asyncHandler(async (req, res) => {
    assertTypedConfirmation(req.body.confirm, 'RECONCILE', 'recompute the denormalised counters');

    const before = await detectDrift();

    await recordAudit(req, 'dev.reconciliation_applied', 'Ticket', null, {
      driftedBefore: before.totalDrifted,
      checks: before.checks.map((check) => ({ name: check.name, count: check.data?.count ?? 0 })),
    });

    const result = await applyReconciliation();
    const after = await detectDrift();

    res.json({
      ...safeJson(result),
      driftedBefore: before.totalDrifted,
      driftedAfter: after.totalDrifted,
      note:
        after.totalDrifted > 0
          ? 'Remaining drift is in a column this tool deliberately does not repair — see "skipped".'
          : 'All repairable counters now match their source rows.',
    });
  })
);

export default router;
