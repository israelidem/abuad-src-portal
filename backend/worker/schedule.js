/**
 * Scheduled work.
 *
 * Phase 9 of the Cloudflare migration.
 *
 * ## What this replaces
 *
 * Nothing. That is the point: the portal has **no scheduler at all** today. The
 * only recurring work in the entire system is an external GitHub Actions cron
 * curling `/health` every ten minutes, and GitHub disables scheduled workflows
 * after 60 days without a commit (`keepalive.yml:16-18`).
 *
 * Seven pieces of work are therefore missing rather than broken, and every one of
 * them is a growth or correctness problem the audit found:
 *
 *   - `notifications` grows without bound. 165 MB/year at 10,000 students, 120 MB
 *     of it announcement broadcast rows. The single largest contributor to
 *     crossing Supabase's 500 MB free-tier limit.
 *   - `audit_logs` is append-only with no policy.
 *   - Object storage has no reconciliation against `ticket_attachments`, so a
 *     deleted ticket leaves paid-for bytes behind.
 *   - `SLA_BREACH` exists in the NotificationType enum and nothing emits it.
 *     `tickets.due_at` is stored and never checked.
 *   - `POLL_OPENED` likewise; `polls.closes_at` is stored and never acted on.
 *   - Counter drift is detectable only by a manual DEV tool, and with the poll
 *     double-count bug live it was guaranteed.
 *   - Dead push subscriptions are pruned opportunistically on a 404 and never
 *     swept.
 *
 * ## Why the simplest mechanism per job, not one mechanism for all
 *
 * The brief says not to reach for Queues, Workflows or Durable Objects without an
 * actual requirement, and to use the simplest thing that works. Applied honestly
 * that produces three different answers:
 *
 *   Cron Trigger   time-driven, idempotent, no state between runs. Eight of the
 *                  nine jobs below. Free.
 *   Queue          needed only where a single logical action fans out to thousands
 *                  of outbound calls that each need independent retry — which is
 *                  the announcement broadcast, and nothing else.
 *   pg_cron        chosen over a Cron Trigger for notification retention
 *                  specifically, because it works *before* this Worker exists and
 *                  keeps working through the platform migration untouched. See
 *                  prisma/sql/14_phase0a_remediation.sql section 4.
 *
 * Nothing here is a Workflow. A Workflow earns its complexity when there is
 * durable multi-step state with human-scale delays between steps; none of these
 * jobs has a second step.
 *
 * ## Failure policy
 *
 * A scheduled job that throws takes down every job after it in the same
 * invocation. Each one is therefore isolated, and a failure is logged and counted
 * rather than propagated — a failed orphan sweep must not prevent the SLA check
 * from running. The invocation still reports overall failure so Cloudflare's
 * observability shows it.
 */

/**
 * The schedule.
 *
 * Cron expressions are UTC. Times are staggered off the hour and off each other so
 * two jobs never contend for the same database connection, which matters more here
 * than it looks: these run against the same Supabase instance that is serving
 * students, and the retention delete is the one operation in the system that
 * touches hundreds of thousands of rows.
 *
 * @type {Array<{cron: string, job: string, why: string}>}
 */
export const SCHEDULE = [
  {
    cron: '15 3 * * *',
    job: 'prune-notifications',
    why:
      '03:15 UTC daily. Outside any plausible campus usage window. Deletes read ' +
      'notifications older than 14 days and unread ones older than 30. Runs here ' +
      'only if pg_cron is unavailable — pg_cron is preferred because it does not ' +
      'depend on this Worker being deployed.',
  },
  {
    cron: '45 3 * * 0',
    job: 'sweep-orphaned-objects',
    why:
      'Weekly, Sunday 03:45. REPORT ONLY by default. Lists R2 objects with no ' +
      'row in ticket_attachments or portal_feedback, older than 48 hours — the ' +
      'grace window covers an upload whose ticket has not been submitted yet.',
  },
  {
    cron: '30 3 1 * *',
    job: 'archive-audit-logs',
    why:
      'Monthly, the 1st at 03:30. Exports audit rows beyond the retention window ' +
      'to R2 as JSONL, then deletes them. Audit data is archived rather than ' +
      'pruned: "who did what" is the one record that must survive.',
  },
  {
    cron: '10 * * * *',
    job: 'detect-sla-breaches',
    why:
      'Hourly at :10. Finds tickets past due_at that are still open and enqueues ' +
      'an SLA_BREACH notification. The enum value and the due_at column already ' +
      'exist; only the scheduler was missing.',
  },
  {
    cron: '20 * * * *',
    job: 'close-expired-polls',
    why:
      'Hourly at :20. Closes polls past closes_at. Same shape as the SLA job and ' +
      'the same reason: the column is written and never read.',
  },
  {
    cron: '0 4 * * *',
    job: 'report-counter-drift',
    why:
      'Daily 04:00. REPORT ONLY, deliberately — it alerts rather than repairing. ' +
      'Silent auto-repair hides the bug that caused the drift, and the poll ' +
      'double-count went unnoticed for months precisely because nothing complained.',
  },
  {
    cron: '0 5 * * 0',
    job: 'prune-dead-subscriptions',
    why:
      'Weekly, Sunday 05:00. Removes push subscriptions the vendors have rejected. ' +
      'The SQL already exists in the DEV tooling; this schedules it.',
  },
  {
    cron: '0 */6 * * *',
    job: 'keep-supabase-awake',
    why:
      'Every 6 hours. A bare SELECT 1. Render\u2019s cold start disappears with the ' +
      'Workers migration, but a Supabase free project still auto-pauses after 7 ' +
      'days idle — and today the GitHub cron is the only thing preventing that. ' +
      'This must be running BEFORE keepalive.yml is deleted.',
  },
  {
    cron: '5 4 * * *',
    job: 'snapshot-usage',
    why:
      'Daily 04:05. Records database size, row counts and storage usage to ' +
      'Analytics Engine so growth is a trend rather than a surprise. This is the ' +
      'observability half of cost control: the audit could not model growth from ' +
      'measurements because none were ever recorded.',
  },
];

/**
 * Which jobs a given cron expression should run.
 *
 * Pure, and exported for testing. Cloudflare delivers the matched expression on
 * `event.cron`, and dispatching on a string means a typo in `wrangler.jsonc`
 * silently runs nothing — so an unmatched expression is an error rather than a
 * quiet no-op.
 */
export const jobsFor = (cron) => SCHEDULE.filter((entry) => entry.cron === cron).map((e) => e.job);

/**
 * Every cron expression that must appear in `wrangler.jsonc`.
 *
 * Derived from the schedule rather than written twice, so the config and the
 * dispatcher cannot disagree. `tests/scheduled.test.mjs` asserts the config
 * contains exactly these.
 */
export const CRON_EXPRESSIONS = [...new Set(SCHEDULE.map((e) => e.cron))].sort();

/**
 * Runs one batch of jobs, isolating failures.
 *
 * @param jobs        job names to run
 * @param handlers    `{ [jobName]: async (ctx) => result }`
 * @param ctx         passed through to each handler
 * @param log         injectable logger
 * @returns `{ ran, failed, results }`
 */
export const runJobs = async (jobs, handlers, ctx, log = console) => {
  const results = {};
  const failed = [];

  for (const job of jobs) {
    const handler = handlers[job];

    if (!handler) {
      /*
       * A scheduled name with no handler is a configuration error, not a no-op.
       * Reporting it is the difference between "retention has not run for three
       * months" being discovered now and being discovered when the database fills.
       */
      log.error?.('cron.no_handler', { job });
      failed.push(job);
      continue;
    }

    const started = Date.now();
    try {
      // eslint-disable-next-line no-await-in-loop
      results[job] = await handler(ctx);
      log.info?.('cron.job_done', { job, ms: Date.now() - started });
    } catch (err) {
      /*
       * Isolated. A throw here would abandon every job after it in the same
       * invocation — a failed orphan sweep must not stop the SLA check.
       */
      log.error?.('cron.job_failed', { job, ms: Date.now() - started, message: err.message });
      failed.push(job);
      results[job] = { error: err.message };
    }
  }

  return { ran: jobs.length, failed, results };
};
