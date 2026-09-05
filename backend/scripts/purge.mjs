/**
 * Database purge tools.
 *
 *   node scripts/purge.mjs notifications --older-than 30
 *   node scripts/purge.mjs notifications --older-than 30 --only-read --apply
 *   node scripts/purge.mjs tickets --older-than 365
 *   node scripts/purge.mjs tickets --older-than 365 --apply
 *
 * Both subcommands REPORT by default and delete only with `--apply`.
 *
 * ## Why this exists alongside the scheduled retention
 *
 * `prune_notifications()` is the standing policy: two fixed windows, run
 * unattended. This is the tool for the other situation — the database is close
 * to a limit and somebody needs to look at what is actually in it and decide.
 * The two have different contracts and deliberately different guards; see
 * section B of prisma/sql/15_retention_tooling.sql.
 *
 * ## The ticket purge is the one genuinely dangerous operation in this codebase
 *
 * Deleting a notification loses the fact that a badge was displayed. Deleting a
 * ticket loses the report: it cascades through attachments, comments, votes,
 * ratings and `ticket_events` — the immutable audit trail of what happened to
 * that complaint. `audit_logs` survives, because it has no foreign key to
 * tickets, so *who did what* remains on record even after the content is gone.
 * That is the right side of the trade, but it is still a trade.
 *
 * Four things stand between an operator and an accident:
 *
 *   1. Report by default. `--apply` is required and is never implied.
 *   2. A JSON export written BEFORE any delete, and the run aborts if it cannot
 *      be written. It contains every ticket, comment, event and attachment path
 *      in the batch, so the content is recoverable from disk even though the
 *      rows are not recoverable from the database.
 *   3. A typed confirmation derived from the live count, so a stale terminal or
 *      a copied command cannot approve a batch that no longer matches what was
 *      reviewed. The same pattern services/devGuards.js uses.
 *   4. Storage objects are deleted AFTER the rows, from the paths the SQL
 *      function returns. A cascade that leaves the bytes behind converts
 *      tracked storage into untracked storage and increases the bill this tool
 *      exists to reduce.
 *
 * Requires prisma/sql/15_retention_tooling.sql to have been applied.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';

import { prisma } from '../src/lib/prisma.js';
import { isR2Configured, deleteObject } from '../src/services/r2Service.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKUP_DIR = resolve(HERE, '..', 'backups');

const args = process.argv.slice(2);
const command = args[0];
const apply = args.includes('--apply');
const skipPrompt = args.includes('--yes');
const onlyRead = args.includes('--only-read');

const numberArg = (flag) => {
  const i = args.indexOf(flag);
  if (i === -1) return null;
  const value = Number(args[i + 1]);
  return Number.isInteger(value) ? value : null;
};

const olderThan = numberArg('--older-than');
const batchSize = numberArg('--batch') ?? (command === 'tickets' ? 500 : 5000);

const usage = () => {
  console.log(`
Database purge tools. Reports by default; deletes only with --apply.

  node scripts/purge.mjs notifications --older-than <days> [--only-read] [--batch N] [--apply] [--yes]
  node scripts/purge.mjs tickets       --older-than <days>              [--batch N] [--apply] [--yes]

  --older-than <days>  required. Age threshold.
                       notifications: measured from created_at
                       tickets:       measured from resolved_at, and only
                                      RESOLVED or CLOSED tickets are eligible
  --only-read          notifications only. Restricts to already-read ones,
                       which is the safe half and the sensible first attempt.
  --batch N            rows per statement. Tickets are capped at 2000 by the
                       SQL function, because a batch nobody can read is a batch
                       nobody should approve.
  --apply              actually delete. Without it nothing is written.
  --yes                skip the typed confirmation. CI only.
`);
};

/** A count is not a decision; a count with a date range is. */
const describeRange = (oldest, newest) => {
  if (!oldest || !newest) return 'no rows';
  const day = (d) => new Date(d).toISOString().slice(0, 10);
  return `${day(oldest)} to ${day(newest)}`;
};

const confirm = async (expected) => {
  if (skipPrompt) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`\nType "${expected}" to proceed: `);
  rl.close();
  if (answer.trim() !== expected) {
    console.error('Confirmation did not match. Nothing was changed.\n');
    return false;
  }
  return true;
};

/* ------------------------------------------------------------------ */
/* notifications                                                      */
/* ------------------------------------------------------------------ */

async function purgeNotifications() {
  const [report] = await prisma.$queryRaw`
    select * from public.purge_notifications_by_age(
      ${olderThan}::integer,
      ${onlyRead}::boolean,
      ${batchSize}::integer,
      40::integer,
      true::boolean
    )
  `;

  const candidates = Number(report.candidates);

  console.log('\nNOTIFICATION PURGE');
  console.log('='.repeat(70));
  console.log(`  Scope           ${onlyRead ? 'read only' : 'read and unread'}`);
  console.log(`  Older than      ${olderThan} day(s)`);
  console.log(`  Cutoff          ${new Date(report.cutoff).toISOString()}`);
  console.log(`  Candidates      ${candidates}`);
  console.log(`  Date range      ${describeRange(report.oldest, report.newest)}`);
  console.log('');

  if (candidates === 0) {
    console.log('  Nothing to purge.\n');
    return;
  }

  if (!apply) {
    console.log('  Report only. Re-run with --apply to delete.\n');
    return;
  }

  if (!(await confirm(`delete ${candidates} notifications`))) {
    process.exitCode = 1;
    return;
  }

  const [result] = await prisma.$queryRaw`
    select * from public.purge_notifications_by_age(
      ${olderThan}::integer,
      ${onlyRead}::boolean,
      ${batchSize}::integer,
      40::integer,
      false::boolean
    )
  `;

  console.log(`\n  Deleted ${result.deleted} of ${result.candidates} in ${result.batches_run} batch(es).`);
  if (result.more_remaining) {
    console.log('  More remain — the batch ceiling was reached. Re-run to continue.');
  }
  console.log('');
}

/* ------------------------------------------------------------------ */
/* resolved tickets                                                   */
/* ------------------------------------------------------------------ */

async function purgeTickets() {
  const rows = await prisma.$queryRaw`
    select * from public.purge_resolved_tickets(
      ${olderThan}::integer,
      ${batchSize}::integer,
      true::boolean
    )
  `;

  console.log('\nRESOLVED TICKET PURGE  —  DESTRUCTIVE');
  console.log('='.repeat(78));
  console.log(`  Eligible statuses   RESOLVED, CLOSED  (REOPENED is active work, excluded)`);
  console.log(`  Age measured from   resolved_at`);
  console.log(`  Older than          ${olderThan} day(s)`);
  console.log(`  Batch ceiling       ${batchSize}`);
  console.log('');

  if (rows.length === 0) {
    console.log('  No tickets match.\n');
    return;
  }

  const totalComments = rows.reduce((n, r) => n + Number(r.comment_count), 0);
  const totalEvents = rows.reduce((n, r) => n + Number(r.event_count), 0);
  const allPaths = rows.flatMap((r) => r.storage_paths ?? []);

  console.log(`  ${'resolved'.padEnd(12)} ${'ticket'.padEnd(14)} ${'status'.padEnd(9)} cmts  evts  files`);
  for (const r of rows.slice(0, 40)) {
    console.log(
      `  ${new Date(r.resolved_at).toISOString().slice(0, 10).padEnd(12)} ` +
        `${String(r.ticket_number).padEnd(14)} ${String(r.status).padEnd(9)} ` +
        `${String(r.comment_count).padStart(4)}  ${String(r.event_count).padStart(4)}  ` +
        `${String((r.storage_paths ?? []).length).padStart(5)}`
    );
  }
  if (rows.length > 40) console.log(`  ... and ${rows.length - 40} more`);

  console.log('-'.repeat(78));
  console.log(`  Tickets                 ${rows.length}`);
  console.log(`  Comments cascaded       ${totalComments}`);
  console.log(`  Timeline events lost    ${totalEvents}   <- the audit trail for these reports`);
  console.log(`  Attachment objects      ${allPaths.length}`);
  console.log('');
  console.log('  audit_logs is NOT affected: it has no foreign key to tickets, so');
  console.log('  privileged actions taken on these reports stay on record.');
  console.log('');

  /*
   * The export is written on a dry run too. It costs nothing, and it means the
   * state at the moment of review is on disk even if the operator returns hours
   * later from a different shell.
   */
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const exportPath = resolve(BACKUP_DIR, `purged-tickets-${stamp}.json`);

  try {
    await mkdir(BACKUP_DIR, { recursive: true });

    /*
     * The export carries the ticket CONTENT, not just its identifiers. A list of
     * ticket numbers is not a recovery path — the point of an export before an
     * irreversible delete is that the report can be read afterwards.
     */
    const ids = rows.map((r) => r.ticket_id);
    const [tickets, comments, events] = await Promise.all([
      prisma.ticket.findMany({ where: { id: { in: ids } } }),
      prisma.ticketComment.findMany({ where: { ticketId: { in: ids } } }),
      prisma.ticketEvent.findMany({ where: { ticketId: { in: ids } } }),
    ]);

    await writeFile(
      exportPath,
      JSON.stringify(
        {
          takenAt: new Date().toISOString(),
          mode: apply ? 'pre-apply' : 'report-only',
          criteria: { olderThanDays: olderThan, statuses: ['RESOLVED', 'CLOSED'] },
          summary: {
            tickets: rows.length,
            comments: totalComments,
            events: totalEvents,
            attachmentObjects: allPaths.length,
          },
          storagePaths: allPaths,
          tickets,
          comments,
          events,
        },
        null,
        2
      ),
      'utf8'
    );
    console.log(`  Export written: ${exportPath}`);
  } catch (err) {
    console.error(`\n  Could not write the export: ${err.message}`);
    console.error('  Refusing to continue. An irreversible delete with no export is not a purge.\n');
    process.exitCode = 1;
    return;
  }

  if (!apply) {
    console.log('\n  Report only. Re-run with --apply to delete.\n');
    return;
  }

  console.log('');
  console.log('  THIS CANNOT BE UNDONE. The export above is the only copy.');

  if (!(await confirm(`delete ${rows.length} tickets`))) {
    process.exitCode = 1;
    return;
  }

  const deleted = await prisma.$queryRaw`
    select * from public.purge_resolved_tickets(
      ${olderThan}::integer,
      ${batchSize}::integer,
      false::boolean
    )
  `;

  console.log(`\n  Deleted ${deleted.length} ticket(s) and their cascaded rows.`);

  /*
   * Storage last, and only after the rows are gone.
   *
   * This ordering is deliberate. If the object delete fails, the result is an
   * orphaned file that the weekly sweep will find — recoverable, and it costs
   * pennies. The reverse ordering risks a live ticket whose attachment has been
   * deleted, which is a visibly broken report and unrecoverable.
   */
  const paths = deleted.flatMap((r) => r.storage_paths ?? []);

  if (paths.length === 0) {
    console.log('  No attachment objects to remove.\n');
    return;
  }

  if (!isR2Configured()) {
    console.log(`\n  ${paths.length} attachment object(s) are now orphaned in storage.`);
    console.log('  R2 is not configured here, so they were not deleted. They are listed in');
    console.log(`  the export at ${exportPath} under "storagePaths".`);
    console.log('  Delete them from Supabase Storage, or re-run once R2 is configured.\n');
    return;
  }

  let removed = 0;
  let failed = 0;
  for (const path of paths) {
    // Sequential rather than Promise.all: a burst of deletes against storage
    // gains nothing here and a failure is easier to attribute one at a time.
    // eslint-disable-next-line no-await-in-loop
    if (await deleteObject(path)) removed += 1;
    else failed += 1;
  }

  console.log(`  Storage: ${removed} object(s) removed, ${failed} failed.`);
  if (failed > 0) {
    console.log('  Failures are orphans now. The weekly sweep will report them.');
  }
  console.log('');
}

/* ------------------------------------------------------------------ */

async function main() {
  if (!command || !['notifications', 'tickets'].includes(command)) {
    usage();
    process.exitCode = 1;
    return;
  }

  if (olderThan === null || olderThan < 1) {
    console.error('\n--older-than <days> is required and must be at least 1.\n');
    console.error('There is deliberately no default: a purge that deletes "everything');
    console.error('older than the default" is one absent-minded command away from');
    console.error('emptying a table.\n');
    process.exitCode = 1;
    return;
  }

  if (command === 'notifications') await purgeNotifications();
  else await purgeTickets();
}

main()
  .catch((err) => {
    if (/purge_notifications_by_age|purge_resolved_tickets/.test(err.message)) {
      console.error(
        '\nThe purge functions are missing. Apply the migration first:\n' +
          '  node scripts/apply-sql.mjs prisma/sql/15_retention_tooling.sql\n'
      );
    } else {
      console.error('\nPurge failed:', err.message);
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
