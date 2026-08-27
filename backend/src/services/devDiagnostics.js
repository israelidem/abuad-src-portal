/**
 * Database diagnostics, orphan detection and reconciliation.
 *
 * Everything in this file is static SQL or a Prisma query. There is no code
 * path that accepts SQL, a table name, or a column name from a request — the
 * brief for this work says "do not introduce unrestricted production SQL
 * execution", and the way to honour that is not to sanitise a query builder
 * but to never have one. Each function below asks one fixed question.
 *
 * WHY RAW SQL AT ALL
 * ------------------------------------------------------------
 * Three of these questions cannot be expressed through Prisma:
 *
 *   - Table and index *sizes* live in pg_catalog, which Prisma does not model.
 *   - Counter drift needs a correlated aggregate compared against a stored
 *     column, which `groupBy` cannot express in one pass. adminRoutes.js
 *     already reaches for `$queryRaw` for the same reason on the analytics
 *     trend.
 *   - Orphan detection needs LEFT JOIN ... IS NULL across a schema boundary
 *     (`auth.users`), which is outside the Prisma datamodel entirely.
 *
 * Doing them in JavaScript would mean fetching every row to count them, which
 * on the tickets table is the one query in this codebase that must never be
 * written.
 *
 * GRACEFUL DEGRADATION
 * ------------------------------------------------------------
 * Several probes touch things that may not exist: `pg_stat_statements` is an
 * extension, `auth.users` is Supabase's schema and readable only because
 * Prisma connects as the owner, and the tables from migration 13 may not be
 * applied yet. Each is wrapped so a missing dependency reports itself as
 * unavailable with a reason. A diagnostics page that 500s because one of
 * eleven probes is unsupported is useless precisely when it is needed.
 */

import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { safeJson } from './devGuards.js';

/**
 * Runs one probe, converting failure into a reported result.
 *
 * The alternative — letting the first failing probe reject the whole
 * `Promise.all` — means a database missing one optional extension produces an
 * empty diagnostics screen instead of ten working panels and one honest
 * "unavailable".
 */
const probe = async (name, fn) => {
  const startedAt = process.hrtime.bigint();
  try {
    const data = await fn();
    return {
      name,
      ok: true,
      ms: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6),
      data: safeJson(data),
    };
  } catch (error) {
    logger.warn('devdiagnostics.probe_failed', { probe: name, reason: error?.message });
    return {
      name,
      ok: false,
      ms: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6),
      // First line only: a Postgres error can carry a multi-line hint and a
      // connection string, and the logger's sanitiser is not in play for a
      // value being returned rather than logged.
      reason: String(error?.message ?? 'Unknown error').split('\n')[0],
      data: null,
    };
  }
};

/**
 * Tables the portal owns, in the order they are worth reading.
 *
 * Hard-coded rather than discovered from pg_catalog so the list is reviewable:
 * a table appearing here that nobody expected is a schema-drift signal, and
 * `information_schema` would hide that by definition.
 */
const PORTAL_TABLES = [
  'profiles',
  'departments',
  'tickets',
  'ticket_attachments',
  'ticket_comments',
  'ticket_events',
  'ticket_votes',
  'ticket_ratings',
  'moderation_words',
  'moderation_actions',
  'notifications',
  'push_subscriptions',
  'announcements',
  'polls',
  'poll_options',
  'poll_votes',
  'saved_views',
  'app_settings',
  'audit_logs',
  'portal_feedback',
  'portal_ratings',
  'feature_flags',
  'dev_test_data_marks',
];

/**
 * Full database diagnostics.
 *
 * Each panel is a probe, so a single unsupported feature degrades one card.
 */
export const databaseDiagnostics = async () => {
  const probes = await Promise.all([
    probe('connectivity', async () => {
      const startedAt = process.hrtime.bigint();
      await prisma.$queryRaw`SELECT 1 AS ok`;
      const roundTripMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

      const [row] = await prisma.$queryRaw`
        SELECT version() AS version,
               current_database() AS database,
               current_user AS role,
               pg_postmaster_start_time() AS started_at
      `;

      return {
        roundTripMs: Math.round(roundTripMs * 10) / 10,
        // Trimmed to the first clause: the full version() string is a
        // paragraph of build flags.
        version: String(row.version ?? '').split(' on ')[0],
        database: row.database,
        role: row.role,
        serverStartedAt: row.started_at,
      };
    }),

    probe('tables', async () => {
      /*
       * Sizes and live-row estimates for the portal's own tables.
       *
       * `n_live_tup` is an estimate maintained by the statistics collector,
       * not a COUNT(*). That is the point: an exact count of every table is
       * a full scan of the database, which is not something a dashboard
       * should do on load. The estimate is accurate enough to spot a table
       * growing unexpectedly, and the row viewer gives an exact count for
       * one table when it matters.
       *
       * The table list is bound as an array parameter, so it is data rather
       * than interpolated identifiers.
       */
      const rows = await prisma.$queryRaw`
        SELECT c.relname                                   AS table,
               pg_total_relation_size(c.oid)               AS total_bytes,
               pg_relation_size(c.oid)                     AS table_bytes,
               pg_indexes_size(c.oid)                      AS index_bytes,
               COALESCE(s.n_live_tup, 0)                   AS live_rows,
               COALESCE(s.n_dead_tup, 0)                   AS dead_rows,
               s.last_autovacuum,
               s.last_autoanalyze
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
        WHERE n.nspname = 'public'
          AND c.relkind = 'r'
          AND c.relname = ANY(${PORTAL_TABLES})
        ORDER BY pg_total_relation_size(c.oid) DESC
      `;

      const present = new Set(rows.map((r) => r.table));

      return {
        tables: rows,
        /*
         * The drift check that matters operationally. A table this codebase
         * expects but the database does not have means a migration in
         * prisma/sql was never applied — the exact failure settingsService.js
         * warns about, where the portal quietly runs on defaults.
         */
        missing: PORTAL_TABLES.filter((name) => !present.has(name)),
      };
    }),

    probe('indexes', async () => {
      /*
       * Unused indexes, worst first.
       *
       * `idx_scan = 0` on a large index means the query it was created for
       * either changed or never existed. This schema adds a lot of indexes
       * deliberately (see the @@index blocks), so knowing which are earning
       * their write cost is worth a panel.
       *
       * Fresh databases legitimately show zeros; the UI says so rather than
       * presenting them as a problem.
       */
      const rows = await prisma.$queryRaw`
        SELECT s.relname          AS table,
               s.indexrelname     AS index,
               s.idx_scan         AS scans,
               pg_relation_size(s.indexrelid) AS bytes
        FROM pg_stat_user_indexes s
        JOIN pg_index i ON i.indexrelid = s.indexrelid
        WHERE s.schemaname = 'public'
          AND NOT i.indisunique
          AND NOT i.indisprimary
        ORDER BY s.idx_scan ASC, pg_relation_size(s.indexrelid) DESC
        LIMIT 40
      `;

      return { indexes: rows };
    }),

    probe('connections', async () => {
      const [limits] = await prisma.$queryRaw`
        SELECT current_setting('max_connections')::int AS max_connections
      `;

      const byState = await prisma.$queryRaw`
        SELECT state, COUNT(*)::int AS count
        FROM pg_stat_activity
        WHERE datname = current_database()
        GROUP BY state
        ORDER BY 2 DESC
      `;

      /*
       * `clock_timestamp()`, not `now()`.
       *
       * `now()` is the *transaction* start time, so measuring against it made
       * this figure negative: the query being measured is the one asking, and
       * it started after the transaction did. The panel showed "-0.4 s", which
       * reads as a bug in the tool rather than in the data.
       *
       * GREATEST is belt-and-braces for the same reason — a clock that jumps
       * backwards should produce 0, not a negative duration.
       */
      const [longest] = await prisma.$queryRaw`
        SELECT COALESCE(
                 GREATEST(MAX(EXTRACT(EPOCH FROM (clock_timestamp() - query_start))), 0),
                 0
               )::float8 AS seconds
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND state = 'active'
          AND query_start IS NOT NULL
          AND pid <> pg_backend_pid()
      `;

      return {
        maxConnections: limits.max_connections,
        byState,
        total: byState.reduce((sum, row) => sum + row.count, 0),
        longestActiveQuerySeconds: Math.round((longest?.seconds ?? 0) * 10) / 10,
        note: 'Counted through the pooler this process connects to, so it reflects the pool rather than every client of the database.',
      };
    }),

    probe('statements', async () => {
      /*
       * Slowest statements, if pg_stat_statements is installed.
       *
       * Checked for first rather than caught, because a missing extension is
       * an expected configuration rather than an error and the message should
       * say what to do about it. Supabase can enable it; a plain Postgres
       * needs shared_preload_libraries.
       *
       * The `query` text is a normalised template with literals stripped by
       * the extension itself, so this cannot expose a student's search term.
       */
      const [installed] = await prisma.$queryRaw`
        SELECT EXISTS (
          SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements'
        ) AS present
      `;

      if (!installed?.present) {
        return {
          available: false,
          reason:
            'pg_stat_statements is not installed, so per-statement timings are unavailable. The Performance Profiler measures the same work from the API side.',
        };
      }

      /*
       * `::float8`, not `ROUND(...::numeric, n)`.
       *
       * Postgres `numeric` arrives through Prisma as a Decimal object, and
       * `safeJson` walked into it and serialised its internals — so the client
       * received `{ "s": 1, "e": 4, "d": [58461, 9000000] }` where a number
       * belonged. React then threw "Objects are not valid as a React child"
       * and the whole Database Diagnostics page fell to the error boundary.
       *
       * Rounding moved to JavaScript for the same reason: float8 maps to a
       * plain number, which cannot surprise anything downstream. safeJson also
       * handles Decimal now, but the right fix is not to produce one.
       */
      const rows = await prisma.$queryRaw`
        SELECT query,
               calls,
               total_exec_time::float8 AS total_ms,
               mean_exec_time::float8  AS mean_ms,
               rows
        FROM pg_stat_statements
        ORDER BY total_exec_time DESC
        LIMIT 20
      `;

      return {
        available: true,
        statements: rows.map((row) => ({
          ...row,
          totalMs: Math.round(row.total_ms * 10) / 10,
          meanMs: Math.round(row.mean_ms * 100) / 100,
        })),
      };
    }),

    probe('sequences', async () => {
      /*
       * The ticket-number sequence.
       *
       * `next_ticket_number()` is the default for tickets.ticket_number, so a
       * sequence that has fallen behind the table — after a restore, say —
       * produces a unique-constraint violation on the next submission. That
       * failure looks like "students can't file reports" and its cause is
       * invisible without this.
       *
       * Reads pg_sequences rather than the sequence relations themselves. Note
       * that it has no `is_called` column: that lives on the sequence object,
       * and selecting it here failed the whole probe with `column s.is_called
       * does not exist`. `last_value` is null until the sequence has been used
       * at least once, which is the same information in a form pg_sequences
       * actually exposes.
       */
      const rows = await prisma.$queryRaw`
        SELECT c.relname       AS sequence,
               s.last_value    AS last_value,
               s.start_value   AS start_value,
               s.increment_by  AS increment_by,
               s.max_value     AS max_value
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_sequences s
          ON s.schemaname = n.nspname AND s.sequencename = c.relname
        WHERE n.nspname = 'public' AND c.relkind = 'S'
        ORDER BY c.relname
      `;

      return {
        sequences: rows,
        note: 'A null last_value means the sequence has not been used yet, which is normal on a fresh database.',
      };
    }),

    probe('enums', async () => {
      /*
       * Enum labels as the database has them.
       *
       * The Prisma schema and the database can disagree here in a way no
       * other drift can: `ALTER TYPE ... ADD VALUE` cannot run in the same
       * transaction as statements that use the new label, which is a trap
       * migrations 03, 07 and 12 all warn about. A missing 'DEV' label would
       * make the role unassignable while every JavaScript check believed it
       * existed.
       */
      const rows = await prisma.$queryRaw`
        SELECT t.typname AS enum, ARRAY_AGG(e.enumlabel ORDER BY e.enumsortorder) AS labels
        FROM pg_type t
        JOIN pg_enum e ON e.enumtypid = t.oid
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'
        GROUP BY t.typname
        ORDER BY t.typname
      `;

      return { enums: rows };
    }),

    probe('rowSecurity', async () => {
      /*
       * RLS state per table.
       *
       * Prisma connects as the owner and bypasses RLS, so these policies are
       * the safety net for a leaked anon key rather than the primary control
       * — exactly as 06_security_hardening.sql explains. That makes them easy
       * to get wrong silently, which is why the console reports them.
       */
      const rows = await prisma.$queryRaw`
        SELECT c.relname AS table,
               c.relrowsecurity AS rls_enabled,
               (SELECT COUNT(*)::int FROM pg_policies p
                 WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'r'
          AND c.relname = ANY(${PORTAL_TABLES})
        ORDER BY c.relname
      `;

      return {
        tables: rows,
        withoutRls: rows.filter((r) => !r.rls_enabled).map((r) => r.table),
      };
    }),
  ]);

  return {
    probes,
    // A single verdict, so the UI does not make a developer read nine cards
    // to learn whether anything is wrong.
    ok: probes.every((p) => p.ok),
    failed: probes.filter((p) => !p.ok).map((p) => p.name),
    generatedAt: new Date().toISOString(),
  };
};

// ------------------------------------------------------------
// Orphaned Data Detector
// ------------------------------------------------------------

/**
 * Rows whose owner is gone, or whose owner was never there.
 *
 * DETECTION ONLY. Nothing here deletes anything, and that separation is
 * deliberate: an orphan check is heuristic, a false positive is likely, and a
 * tool that both decides a row is garbage and removes it gives a mistake
 * nowhere to be caught. Removal is Safe Data Cleanup's job and is limited to
 * categories it can prove.
 *
 * Most of the schema cannot orphan at all — the foreign keys are declared with
 * CASCADE or SET NULL, which is why this list is shorter than it might be.
 * The checks that remain are the ones the database cannot enforce for itself:
 * a boundary with Supabase's `auth` schema that Prisma does not model, and
 * consistency rules that are logical rather than referential.
 */
export const detectOrphans = async () => {
  const checks = await Promise.all([
    probe('authUsersWithoutProfile', async () => {
      /*
       * An auth.users row with no profiles row.
       *
       * The profile is created by a database trigger on signup, so this only
       * happens when that trigger failed or the profile was deleted directly.
       * The account can then sign in — Supabase accepts the credentials — and
       * requireAuth rejects it with "Profile not found", which reads to the
       * student as "my password stopped working".
       *
       * Only counts and ids are returned. Emails would make this a user
       * export.
       */
      const rows = await prisma.$queryRaw`
        SELECT u.id, u.created_at
        FROM auth.users u
        LEFT JOIN public.profiles p ON p.id = u.id
        WHERE p.id IS NULL
        ORDER BY u.created_at DESC
        LIMIT 50
      `;

      const [{ count }] = await prisma.$queryRaw`
        SELECT COUNT(*)::int AS count
        FROM auth.users u
        LEFT JOIN public.profiles p ON p.id = u.id
        WHERE p.id IS NULL
      `;

      return {
        count,
        sample: rows,
        impact: 'These accounts can authenticate but every API request fails with "Profile not found".',
        remedy: 'Re-run the profile trigger for the id, or delete the auth user with scripts/delete-user.mjs.',
      };
    }),

    probe('profilesWithoutAuthUser', async () => {
      /*
       * The mirror case: a profile with no auth.users row.
       *
       * Cannot sign in at all, and holds a unique email and matric number
       * that block the real person from registering. That is the symptom this
       * check exists for — "it says my email is already taken and I have
       * never had an account".
       */
      const rows = await prisma.$queryRaw`
        SELECT p.id, p.role, p.is_active, p.created_at
        FROM public.profiles p
        LEFT JOIN auth.users u ON u.id = p.id
        WHERE u.id IS NULL
        ORDER BY p.created_at DESC
        LIMIT 50
      `;

      return {
        count: rows.length,
        sample: rows,
        impact: 'Cannot sign in, but still occupies the unique email and matric number.',
        remedy: 'Confirm with the person, then remove the profile row.',
      };
    }),

    probe('ticketsWithoutDepartment', async () => {
      // departmentId is SET NULL on department deletion, so a retired desk
      // leaves its tickets unrouted. They are still visible and workable,
      // but nothing owns them — the practical symptom is a report nobody
      // picks up.
      const count = await prisma.ticket.count({
        where: { departmentId: null, status: { notIn: ['RESOLVED', 'CLOSED'] } },
      });

      const sample = await prisma.ticket.findMany({
        where: { departmentId: null, status: { notIn: ['RESOLVED', 'CLOSED'] } },
        select: { id: true, ticketNumber: true, category: true, status: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 50,
      });

      return {
        count,
        sample,
        impact: 'Open reports with no department: they appear on the board but are not in any desk\u2019s queue.',
        remedy: 'Re-route them from the ticket detail page.',
      };
    }),

    probe('assignedToInactiveStaff', async () => {
      // Not referential — the FK is satisfied — but operationally an orphan:
      // the ticket is assigned to somebody who can no longer sign in.
      const rows = await prisma.ticket.findMany({
        where: {
          status: { notIn: ['RESOLVED', 'CLOSED'] },
          assignedTo: { isActive: false },
        },
        select: {
          id: true,
          ticketNumber: true,
          status: true,
          assignedToId: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
      });

      return {
        count: rows.length,
        sample: rows,
        impact: 'Assigned to a deactivated account, so nobody is actually working them.',
        remedy: 'Reassign, or deactivate the department.',
      };
    }),

    probe('pollVotesForClosedPolls', async () => {
      const count = await prisma.pollVote.count({
        where: { poll: { isActive: false } },
      });
      return {
        count,
        sample: [],
        impact: 'Informational only — votes on closed polls are history, not a fault.',
        remedy: 'None required.',
      };
    }),

    probe('pollVotesWithMismatchedOption', async () => {
      /*
       * A vote whose option belongs to a different poll.
       *
       * Both foreign keys are satisfied independently, so the database
       * permits it; only the combination is wrong. This is the kind of
       * inconsistency that no constraint catches and that silently skews a
       * result, which is why it is worth its own check.
       */
      const rows = await prisma.$queryRaw`
        SELECT v.id, v.poll_id, v.option_id
        FROM public.poll_votes v
        JOIN public.poll_options o ON o.id = v.option_id
        WHERE o.poll_id <> v.poll_id
        LIMIT 50
      `;

      return {
        count: rows.length,
        sample: rows,
        impact: 'A vote counted against an option from another poll. Results are wrong wherever this appears.',
        remedy: 'Delete the offending vote rows and re-run reconciliation to fix the option counters.',
      };
    }),

    probe('moderationActionsForDeletedComments', async () => {
      // Cascade means these cannot exist; the check is here to prove it
      // rather than to assume it, because the claim "the FK handles it" is
      // worth verifying once per incident.
      const rows = await prisma.$queryRaw`
        SELECT a.id, a.comment_id
        FROM public.moderation_actions a
        LEFT JOIN public.ticket_comments c ON c.id = a.comment_id
        WHERE c.id IS NULL
        LIMIT 50
      `;

      return {
        count: rows.length,
        sample: rows,
        impact: 'Should be impossible — moderation_actions cascades from ticket_comments.',
        remedy: 'If any appear, the foreign key has been dropped. Re-apply 10_comment_moderation.sql.',
      };
    }),

    probe('testDataMarksForMissingRows', async () => {
      /*
       * A test-data receipt whose row is gone.
       *
       * Harmless, but it makes the cleanup preview overstate what it will
       * remove, and a preview that lies is worse than no preview.
       */
      const rows = await prisma.$queryRaw`
        SELECT m.id, m.batch, m.entity_type, m.entity_id
        FROM public.dev_test_data_marks m
        WHERE (m.entity_type = 'Ticket'
                AND NOT EXISTS (SELECT 1 FROM public.tickets t WHERE t.id::text = m.entity_id))
           OR (m.entity_type = 'TicketComment'
                AND NOT EXISTS (SELECT 1 FROM public.ticket_comments c WHERE c.id::text = m.entity_id))
           OR (m.entity_type = 'Notification'
                AND NOT EXISTS (SELECT 1 FROM public.notifications n WHERE n.id::text = m.entity_id))
        LIMIT 50
      `;

      return {
        count: rows.length,
        sample: rows,
        impact: 'Stale test-data receipts. The cleanup preview would count rows that no longer exist.',
        remedy: 'Safe Data Cleanup removes these as part of the "stale marks" category.',
      };
    }),
  ]);

  const total = checks.reduce((sum, check) => sum + (check.data?.count ?? 0), 0);

  return {
    checks,
    // Excludes the informational check from the headline, so a healthy
    // database reports zero rather than "hundreds of poll votes".
    totalFindings: checks
      .filter((c) => c.name !== 'pollVotesForClosedPolls')
      .reduce((sum, check) => sum + (check.data?.count ?? 0), 0),
    countedIncludingInformational: total,
    unavailable: checks.filter((c) => !c.ok).map((c) => ({ name: c.name, reason: c.reason })),
    generatedAt: new Date().toISOString(),
  };
};

// ------------------------------------------------------------
// Reconciliation Tool
// ------------------------------------------------------------

/**
 * Denormalised counters and the rows they are supposed to summarise.
 *
 * `tickets.upvote_count`, `tickets.comment_count` and
 * `poll_options.vote_count` are maintained by database triggers for fast
 * sorting. Triggers are the right design, but they are also the design where a
 * bulk delete run outside the application, a restore, or a trigger dropped
 * during a migration leaves a number that no longer matches reality — and
 * because the board *sorts* on upvote_count, drift there silently changes what
 * students see first.
 *
 * `detect` returns the drift. `apply` fixes it, and can only ever set a
 * counter to the count of the rows it summarises: there is no input, no
 * arbitrary value, and no way for it to delete a source row.
 */
export const detectDrift = async () => {
  const checks = await Promise.all([
    probe('ticketUpvoteCount', async () => {
      const rows = await prisma.$queryRaw`
        SELECT t.id,
               t.ticket_number                        AS ticket_number,
               t.upvote_count                         AS stored,
               COUNT(v.id)::int                       AS actual
        FROM public.tickets t
        LEFT JOIN public.ticket_votes v ON v.ticket_id = t.id
        GROUP BY t.id, t.ticket_number, t.upvote_count
        HAVING t.upvote_count <> COUNT(v.id)
        ORDER BY ABS(t.upvote_count - COUNT(v.id)) DESC
        LIMIT 200
      `;
      return {
        count: rows.length,
        rows,
        column: 'tickets.upvote_count',
        impact: 'The public board sorts on this column, so drift changes which reports students see first.',
      };
    }),

    probe('ticketCommentCount', async () => {
      /*
       * Comment counts exclude soft-deleted rows, matching what the thread
       * renders. Counting deleted comments would make the badge disagree with
       * the page, which is the bug rather than the fix.
       */
      const rows = await prisma.$queryRaw`
        SELECT t.id,
               t.ticket_number AS ticket_number,
               t.comment_count AS stored,
               COUNT(c.id) FILTER (WHERE c.deleted_at IS NULL)::int AS actual
        FROM public.tickets t
        LEFT JOIN public.ticket_comments c ON c.ticket_id = t.id
        GROUP BY t.id, t.ticket_number, t.comment_count
        HAVING t.comment_count <> COUNT(c.id) FILTER (WHERE c.deleted_at IS NULL)
        ORDER BY ABS(t.comment_count - COUNT(c.id) FILTER (WHERE c.deleted_at IS NULL)) DESC
        LIMIT 200
      `;
      return {
        count: rows.length,
        rows,
        column: 'tickets.comment_count',
        impact: 'The badge on a ticket card disagrees with the number of comments in the thread.',
      };
    }),

    probe('pollOptionVoteCount', async () => {
      const rows = await prisma.$queryRaw`
        SELECT o.id,
               o.poll_id    AS poll_id,
               o.label,
               o.vote_count AS stored,
               COUNT(v.id)::int AS actual
        FROM public.poll_options o
        LEFT JOIN public.poll_votes v ON v.option_id = o.id
        GROUP BY o.id, o.poll_id, o.label, o.vote_count
        HAVING o.vote_count <> COUNT(v.id)
        ORDER BY ABS(o.vote_count - COUNT(v.id)) DESC
        LIMIT 200
      `;
      return {
        count: rows.length,
        rows,
        column: 'poll_options.vote_count',
        impact: 'Published poll results are wrong.',
      };
    }),

    probe('resolvedWithoutTimestamp', async () => {
      /*
       * A ticket in RESOLVED or CLOSED with no resolved_at.
       *
       * Not a counter, but the same class of inconsistency: the analytics
       * endpoint computes average resolution time and SLA compliance from
       * resolved_at, so a null here does not show up as an error — it quietly
       * removes the ticket from the denominator and flatters the numbers.
       *
       * Deliberately *detect only*, and the reason is in `apply` below.
       */
      const rows = await prisma.$queryRaw`
        SELECT id, ticket_number AS ticket_number, status, updated_at
        FROM public.tickets
        WHERE status IN ('RESOLVED', 'CLOSED') AND resolved_at IS NULL
        ORDER BY updated_at DESC
        LIMIT 200
      `;
      return {
        count: rows.length,
        rows,
        column: 'tickets.resolved_at',
        impact: 'These tickets are excluded from average resolution time and SLA compliance, making both look better than they are.',
        repairable: false,
      };
    }),
  ]);

  return {
    checks,
    totalDrifted: checks.reduce((sum, check) => sum + (check.data?.count ?? 0), 0),
    repairable: checks
      .filter((c) => c.ok && c.data?.count > 0 && c.data?.repairable !== false)
      .map((c) => c.name),
    generatedAt: new Date().toISOString(),
  };
};

/**
 * Repairs counter drift.
 *
 * Every statement here recomputes a counter from the rows it summarises. There
 * is no parameter that becomes a value, so the worst possible outcome of a bug
 * in this function is that a counter is set to the correct number twice.
 *
 * `resolvedWithoutTimestamp` is deliberately *not* repaired. The obvious fix —
 * set `resolved_at = updated_at` — invents a resolution time that was never
 * measured, and then every SLA figure derived from it is fiction presented as
 * data. Reporting it and leaving the decision to a person is the honest
 * behaviour; the alternative is a tool that makes analytics *look* correct.
 */
export const applyReconciliation = async () => {
  const results = [];

  const upvotes = await prisma.$executeRaw`
    UPDATE public.tickets t
    SET upvote_count = sub.actual
    FROM (
      SELECT t2.id, COUNT(v.id)::int AS actual
      FROM public.tickets t2
      LEFT JOIN public.ticket_votes v ON v.ticket_id = t2.id
      GROUP BY t2.id
    ) sub
    WHERE t.id = sub.id AND t.upvote_count <> sub.actual
  `;
  results.push({ column: 'tickets.upvote_count', rowsUpdated: upvotes });

  const comments = await prisma.$executeRaw`
    UPDATE public.tickets t
    SET comment_count = sub.actual
    FROM (
      SELECT t2.id, COUNT(c.id) FILTER (WHERE c.deleted_at IS NULL)::int AS actual
      FROM public.tickets t2
      LEFT JOIN public.ticket_comments c ON c.ticket_id = t2.id
      GROUP BY t2.id
    ) sub
    WHERE t.id = sub.id AND t.comment_count <> sub.actual
  `;
  results.push({ column: 'tickets.comment_count', rowsUpdated: comments });

  const pollOptions = await prisma.$executeRaw`
    UPDATE public.poll_options o
    SET vote_count = sub.actual
    FROM (
      SELECT o2.id, COUNT(v.id)::int AS actual
      FROM public.poll_options o2
      LEFT JOIN public.poll_votes v ON v.option_id = o2.id
      GROUP BY o2.id
    ) sub
    WHERE o.id = sub.id AND o.vote_count <> sub.actual
  `;
  results.push({ column: 'poll_options.vote_count', rowsUpdated: pollOptions });

  return {
    results,
    totalRowsUpdated: results.reduce((sum, r) => sum + r.rowsUpdated, 0),
    skipped: [
      {
        column: 'tickets.resolved_at',
        reason:
          'Not repaired on purpose. Setting it from updated_at would fabricate a resolution time and then present every SLA figure derived from it as measured data.',
      },
    ],
  };
};
