/**
 * Repairs poll_options.vote_count after the duplicate-trigger defect.
 *
 * THE DEFECT
 * ------------------------------------------------------------
 * Two AFTER-row triggers on public.poll_votes both maintained
 * poll_options.vote_count:
 *
 *   trg_poll_votes_count -> sync_poll_option_vote_count()   01_post_migration.sql:270
 *   poll_votes_sync      -> sync_poll_option_votes()        04_phase4.sql:147
 *
 * so every INSERT added 2 and every DELETE subtracted 2 (floored at 0 by
 * greatest()), while a vote *change* — which the API produces as an UPDATE,
 * because routes/announcementRoutes.js:315 uses prisma.pollVote.upsert — was
 * handled by only one of them and was therefore correct.
 *
 * prisma/sql/14_phase0a_remediation.sql drops the duplicate trigger and stops
 * new drift. This script corrects counts that are already wrong.
 *
 * WHY THIS IS A SEPARATE SCRIPT AND NOT PART OF THE MIGRATION
 * ------------------------------------------------------------
 * The migration is idempotent by design and safe to re-run. A data repair is
 * neither of those things in the same sense: it rewrites values, and doing that
 * silently on every migration run would be indistinguishable from data loss,
 * with no artefact showing what changed. Repair is a deliberate act with a
 * before-image on disk.
 *
 * WHY THE DRIFT CANNOT BE FIXED BY HALVING
 * ------------------------------------------------------------
 * Three things break the "just divide by two" assumption:
 *
 *   - greatest(vote_count - 1, 0) floors at zero, so deletes are not the
 *     inverse of inserts once a count has been driven to 0;
 *   - UPDATE (a changed vote) was counted correctly, so a poll where students
 *     changed their minds has a mixture of correct and doubled contributions;
 *   - counts predating 04_phase4.sql were never doubled at all.
 *
 * The only authoritative source is public.poll_votes itself. This script
 * recomputes from it.
 *
 * USAGE
 * ------------------------------------------------------------
 *   node scripts/repair-poll-counts.mjs
 *       Reports drift. Writes a before-image. Changes nothing.
 *
 *   node scripts/repair-poll-counts.mjs --apply
 *       Writes a before-image, repairs inside one transaction, then re-verifies
 *       and reports any option still disagreeing.
 *
 *   node scripts/repair-poll-counts.mjs --apply --yes
 *       Skips the typed confirmation. For CI only.
 *
 * The before-image is written to backend/backups/poll-counts-<timestamp>.json
 * and contains every option's stored count, actual count, poll, label and
 * announcement. It is written BEFORE any write, and the script aborts if it
 * cannot be written — a repair with no way back is not a repair.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';

import { prisma } from '../src/lib/prisma.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKUP_DIR = resolve(HERE, '..', 'backups');

const apply = process.argv.includes('--apply');
const skipPrompt = process.argv.includes('--yes');

/**
 * Every option with its stored and actual counts.
 *
 * LEFT JOIN, not an inner one: an option with zero votes must still appear, and
 * an option whose stored count is wrong *because* it should be zero is exactly
 * the case an inner join would hide.
 *
 * Parameterless and tagged-template, so there is no interpolation here at all —
 * consistent with the rest of the backend, which has zero $queryRawUnsafe calls.
 */
const readDrift = () => prisma.$queryRaw`
  select
    o.id                          as option_id,
    o.label                       as option_label,
    o.vote_count                  as stored_count,
    count(v.id)::int              as actual_count,
    p.id                          as poll_id,
    p.question                    as poll_question,
    a.id                          as announcement_id,
    a.title                       as announcement_title
  from public.poll_options o
  join public.polls p on p.id = o.poll_id
  left join public.announcements a on a.id = p.announcement_id
  left join public.poll_votes v on v.option_id = o.id
  group by o.id, o.label, o.vote_count, p.id, p.question, a.id, a.title
  order by a.title nulls last, p.question, o.position
`;

/** Confirms the trigger state, so a repair cannot run while the bug is live. */
const readTriggers = () => prisma.$queryRaw`
  select t.tgname::text as trigger_name, p.proname::text as function_name
  from pg_trigger t
  join pg_class c on c.oid = t.tgrelid
  join pg_proc  p on p.oid = t.tgfoid
  where c.relname = 'poll_votes' and not t.tgisinternal
  order by t.tgname
`;

const fmt = (n) => String(n).padStart(6);

async function main() {
  const triggers = await readTriggers();

  console.log('\nTriggers on public.poll_votes');
  console.log('-'.repeat(64));
  if (triggers.length === 0) {
    console.log('  (none)');
  }
  for (const t of triggers) {
    console.log(`  ${t.trigger_name.padEnd(28)} -> ${t.function_name}`);
  }

  /*
   * Repairing while both triggers are still attached would be pointless: the
   * very next vote re-introduces drift, and the "validated" counts this script
   * printed would already be stale. The migration must land first.
   */
  const duplicated = triggers.length > 1;
  if (duplicated) {
    console.log(
      '\n  DUPLICATE TRIGGERS STILL PRESENT.\n' +
        '  Apply prisma/sql/14_phase0a_remediation.sql before repairing, or the\n' +
        '  drift returns with the next vote:\n\n' +
        '    node scripts/apply-sql.mjs prisma/sql/14_phase0a_remediation.sql\n'
    );
  }

  const rows = await readDrift();
  const drifted = rows.filter((r) => Number(r.stored_count) !== Number(r.actual_count));

  console.log(`\nPoll options: ${rows.length} total, ${drifted.length} with incorrect counts`);
  console.log('-'.repeat(96));

  if (drifted.length === 0) {
    console.log('  No drift. Nothing to repair.');
  } else {
    console.log(`  ${'stored'.padStart(6)} ${'actual'.padStart(6)} ${'delta'.padStart(6)}  option`);
    for (const r of drifted) {
      const stored = Number(r.stored_count);
      const actual = Number(r.actual_count);
      const delta = actual - stored;
      const where = r.announcement_title ? `${r.announcement_title} / ` : '';
      console.log(
        `  ${fmt(stored)} ${fmt(actual)} ${fmt(delta > 0 ? `+${delta}` : delta)}  ` +
          `${where}${r.poll_question} / ${r.option_label}`
      );
    }

    // A doubled count is the signature of the defect. Anything else is worth
    // a human look before it is overwritten, so it is called out separately
    // rather than folded into the same total.
    const exactlyDoubled = drifted.filter(
      (r) => Number(r.actual_count) > 0 && Number(r.stored_count) === Number(r.actual_count) * 2
    );
    const other = drifted.length - exactlyDoubled.length;

    console.log('-'.repeat(96));
    console.log(`  ${exactlyDoubled.length} option(s) exactly doubled — consistent with the known defect`);
    if (other > 0) {
      console.log(
        `  ${other} option(s) drifted by some other amount — expected where votes were changed,\n` +
          '    where a count was floored at 0, or for polls predating 04_phase4.sql. Review the\n' +
          '    listing above before applying.'
      );
    }
  }

  /*
   * The before-image is written on a dry run too. It costs nothing, and it means
   * the state at the moment of inspection is recorded even if the operator
   * decides to apply hours later from a different shell.
   */
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = resolve(BACKUP_DIR, `poll-counts-${stamp}.json`);

  try {
    await mkdir(BACKUP_DIR, { recursive: true });
    await writeFile(
      backupPath,
      JSON.stringify(
        {
          takenAt: new Date().toISOString(),
          mode: apply ? 'pre-apply' : 'report-only',
          triggers,
          optionCount: rows.length,
          driftedCount: drifted.length,
          options: rows.map((r) => ({
            optionId: r.option_id,
            optionLabel: r.option_label,
            storedCount: Number(r.stored_count),
            actualCount: Number(r.actual_count),
            pollId: r.poll_id,
            pollQuestion: r.poll_question,
            announcementId: r.announcement_id,
            announcementTitle: r.announcement_title,
          })),
        },
        null,
        2
      ),
      'utf8'
    );
    console.log(`\nBefore-image written: ${backupPath}`);
  } catch (err) {
    console.error(`\nCould not write the before-image: ${err.message}`);
    console.error('Refusing to continue. A repair with no way back is not a repair.');
    process.exitCode = 1;
    return;
  }

  if (!apply) {
    console.log('\nReport only. Re-run with --apply to repair.\n');
    return;
  }

  if (drifted.length === 0) {
    console.log('\nNothing to apply.\n');
    return;
  }

  if (duplicated) {
    console.error('\nRefusing to repair while the duplicate trigger is still attached.\n');
    process.exitCode = 1;
    return;
  }

  /*
   * Typed confirmation, matching the pattern the DEV console's destructive
   * tools use (services/devGuards.js): the operator has to type a value derived
   * from the live state, so a stale terminal or a copied command cannot approve
   * a repair that no longer matches what was reviewed.
   */
  if (!skipPrompt) {
    const expected = `repair ${drifted.length}`;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(
      `\nType "${expected}" to rewrite ${drifted.length} vote count(s): `
    );
    rl.close();

    if (answer.trim() !== expected) {
      console.error('Confirmation did not match. Nothing was changed.\n');
      process.exitCode = 1;
      return;
    }
  }

  /*
   * One transaction, one statement.
   *
   * A per-option UPDATE loop would leave the table half-repaired if it failed
   * partway, and would take one round trip per option. `update ... from
   * (subquery)` recomputes every count from poll_votes in a single statement —
   * the same shape the DEV console's counter reconciliation already uses
   * (services/devDiagnostics.js:821).
   *
   * The `where` clause restricts the write to rows that are actually wrong, so
   * the reported row count is the number of corrections rather than the number
   * of options.
   */
  const updated = await prisma.$transaction(async (tx) => {
    return tx.$executeRaw`
      update public.poll_options o
      set vote_count = truth.actual
      from (
        select po.id, count(v.id)::int as actual
        from public.poll_options po
        left join public.poll_votes v on v.option_id = po.id
        group by po.id
      ) as truth
      where o.id = truth.id and o.vote_count <> truth.actual
    `;
  });

  console.log(`\nRepaired ${updated} option(s).`);

  // Re-read rather than trust the write. The only acceptable result is zero.
  const after = await readDrift();
  const stillWrong = after.filter(
    (r) => Number(r.stored_count) !== Number(r.actual_count)
  );

  if (stillWrong.length === 0) {
    console.log('Validation: every poll option now agrees with its vote records.\n');
  } else {
    console.error(`Validation FAILED: ${stillWrong.length} option(s) still disagree:`);
    for (const r of stillWrong) {
      console.error(
        `  ${r.option_id}  stored=${r.stored_count} actual=${r.actual_count}  ${r.option_label}`
      );
    }
    console.error(`\nBefore-image: ${backupPath}\n`);
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error('\nFailed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
