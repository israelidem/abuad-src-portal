/**
 * Database tools.
 *
 * Tools 14 (Database Diagnostics), 15 (Database Record Viewer) and
 * 29 (Orphaned Data Detector).
 *
 * All three are reads, and none of them accepts SQL, a table name or a column
 * name that reaches a query as an identifier. The record viewer works from the
 * allow-list in services/devInspect.js; the diagnostics and orphan checks are
 * fixed queries in services/devDiagnostics.js. The brief's requirement — no
 * unrestricted production SQL execution — is met by there being no mechanism
 * for it rather than by filtering one.
 */

import express from 'express';

import { asyncHandler } from '../../middleware/errorHandler.js';
import { databaseDiagnostics, detectOrphans } from '../../services/devDiagnostics.js';
import { listModels, readRecords } from '../../services/devInspect.js';

const router = express.Router();

// ------------------------------------------------------------
// Tool 14 — Database Diagnostics
// ------------------------------------------------------------

router.get(
  '/db/diagnostics',
  asyncHandler(async (_req, res) => {
    res.json(await databaseDiagnostics());
  })
);

// ------------------------------------------------------------
// Tool 15 — Database Record Viewer
// ------------------------------------------------------------

/**
 * GET /api/dev/db/models
 *
 * The catalog: which tables can be read, which columns each exposes, which of
 * those are searchable, and — where a column is deliberately absent — the note
 * explaining the omission.
 *
 * Serving the notes matters. Without them a developer looking for
 * `tickets.author_id` concludes the tool is incomplete and goes looking for
 * another way to get it. With them, the omission reads as the decision it is.
 */
router.get(
  '/db/models',
  asyncHandler(async (_req, res) => {
    res.json({
      models: listModels(),
      policy: [
        'Tables and columns come from a server-side allow-list. A column that is not declared cannot be selected, sorted or searched by any request.',
        'No SQL is accepted from the client, on this endpoint or any other.',
        'Columns holding a credential, an anonymity link, or free text written by a student are deliberately excluded. Each exclusion carries a note.',
      ],
    });
  })
);

/**
 * GET /api/dev/db/records?model=&page=&limit=&search=&orderBy=&direction=
 *
 * One page of one allow-listed table.
 */
router.get(
  '/db/records',
  asyncHandler(async (req, res) => {
    res.json(
      await readRecords({
        model: String(req.query.model ?? ''),
        page: req.query.page,
        limit: req.query.limit,
        search: req.query.search,
        orderBy: req.query.orderBy,
        direction: req.query.direction,
      })
    );
  })
);

// ------------------------------------------------------------
// Tool 29 — Orphaned Data Detector
// ------------------------------------------------------------

/**
 * GET /api/dev/orphans
 *
 * Detection only. Nothing here deletes anything — removal is Safe Data
 * Cleanup's job and is restricted to categories it can prove, so a false
 * positive on this screen cannot cost data. See detectOrphans for why that
 * separation is deliberate rather than incidental.
 */
router.get(
  '/orphans',
  asyncHandler(async (_req, res) => {
    const report = await detectOrphans();

    res.json({
      ...report,
      policy:
        'This tool reports and never deletes. Removing what it finds is Safe Data Cleanup, which only touches rows it can prove are disposable.',
    });
  })
);

export default router;
