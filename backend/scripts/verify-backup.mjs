/**
 * Backup integrity verification — Phase 0.2 of the Cloudflare migration.
 *
 * The migration plan says: do not continue until backup integrity is confirmed.
 * "The dump completed without error" is not that confirmation. A `pg_dump` can
 * exit 0 having captured a schema whose functions, triggers and policies are
 * missing, because the role running it could not read them — and that failure is
 * invisible until the restore, which is the worst possible moment to discover it.
 *
 * This script counts the objects that actually matter and compares two
 * databases: the live one and a restored copy.
 *
 * WHAT IT COUNTS, AND WHY THESE
 * ------------------------------------------------------------
 * Rows are the obvious thing and the least likely to go missing. The things that
 * silently do not survive a careless dump are exactly the things this schema
 * depends on most:
 *
 *   functions   15 of them, including the three that protect the DEV role and
 *               the two that make signup atomic. A restore without these leaves
 *               a database that accepts writes and enforces nothing.
 *   triggers    10, two of which live on auth.users — a schema a non-superuser
 *               dump may skip entirely.
 *   policies    29 RLS policies plus 5 on storage.objects.
 *   grants      ~30 column-level REVOKEs are the primary database-layer control
 *               (see 06_security_hardening.sql). Column privileges are checked
 *               before RLS, and they are easy to lose.
 *   enums       6 types with 3 later ADD VALUEs. A missing enum label breaks
 *               inserts for one code path and nothing else, which is how it goes
 *               unnoticed.
 *   sequences   ticket_number_seq. Restored at the wrong value, the next ticket
 *               collides with an existing ticket_number on a unique index.
 *
 * USAGE
 * ------------------------------------------------------------
 *   node scripts/verify-backup.mjs
 *       Fingerprints the database in DATABASE_URL and writes it to
 *       ../artifacts/db-fingerprint-<timestamp>.json
 *
 *   node scripts/verify-backup.mjs --compare <fingerprint.json>
 *       Fingerprints the current database and diffs it against a saved one.
 *       Exits non-zero on any difference. Run this against the RESTORED copy
 *       with the fingerprint taken from production.
 *
 *   node scripts/verify-backup.mjs --url <postgres-url>
 *       Fingerprints a specific database instead of DATABASE_URL. Use this to
 *       point at a scratch restore without editing any environment.
 *
 * READ-ONLY. Every statement is a SELECT.
 *
 * No connection string or credential is ever printed — only the host and
 * database name, so the output says which database was measured without
 * disclosing how to reach it.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PrismaClient } from '@prisma/client';

const HERE = dirname(fileURLToPath(import.meta.url));
const ARTIFACTS = resolve(HERE, '..', 'artifacts');

const argOf = (flag) => {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
};

const comparePath = argOf('--compare');
const overrideUrl = argOf('--url');

/**
 * Every table the portal owns, as a literal list.
 *
 * Deliberately not `select * from information_schema.tables`: the point of the
 * check is to notice a table that has gone missing, and a query that enumerates
 * what is present cannot notice an absence. Mirrors PORTAL_TABLES in
 * src/services/devDiagnostics.js.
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
  'notifications',
  'push_subscriptions',
  'announcements',
  'polls',
  'poll_options',
  'poll_votes',
  'saved_views',
  'app_settings',
  'audit_logs',
  'moderation_words',
  'moderation_actions',
  'portal_feedback',
  'portal_ratings',
  'feature_flags',
  'dev_test_data_marks',
];

/** Hides the credential while still identifying the target. */
const describeTarget = (url) => {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}${parsed.pathname}`;
  } catch {
    return '(unparseable connection string)';
  }
};

const fingerprint = async (prisma) => {
  /*
   * Row counts come from the tables themselves, not from pg_class.reltuples.
   * reltuples is an estimate maintained by ANALYZE and is routinely wrong by
   * thousands on a freshly restored database that has never been analysed —
   * which would make every comparison fail for the wrong reason.
   */
  const rowCounts = {};
  for (const table of PORTAL_TABLES) {
    try {
      const [{ count }] = await prisma.$queryRawUnsafe(
        `select count(*)::bigint as count from public."${table}"`
      );
      rowCounts[table] = Number(count);
    } catch (err) {
      // A missing table is the finding, not an error to abort on.
      rowCounts[table] = err.message.includes('does not exist') ? 'MISSING' : `ERROR: ${err.code}`;
    }
  }

  const [functions, triggers, policies, columnGrants, enums, sequences, indexes, constraints, extensions] =
    await Promise.all([
      prisma.$queryRaw`
        select p.proname::text as name, pg_get_function_identity_arguments(p.oid) as args
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
        order by 1, 2
      `,
      prisma.$queryRaw`
        select t.tgname::text as name, c.relname::text as table_name, n.nspname::text as schema_name
        from pg_trigger t
        join pg_class c on c.oid = t.tgrelid
        join pg_namespace n on n.oid = c.relnamespace
        where not t.tgisinternal and n.nspname in ('public', 'auth', 'storage')
        order by 3, 2, 1
      `,
      prisma.$queryRaw`
        select schemaname::text as schema_name, tablename::text as table_name, policyname::text as name
        from pg_policies
        where schemaname in ('public', 'storage')
        order by 1, 2, 3
      `,
      /*
       * Column-level privileges. Restricted to the client roles, because those
       * are the ones 06_security_hardening.sql manipulates and the ones whose
       * loss would silently widen access.
       */
      prisma.$queryRaw`
        select
          table_name::text,
          column_name::text,
          grantee::text,
          privilege_type::text
        from information_schema.column_privileges
        where table_schema = 'public'
          and grantee in ('anon', 'authenticated')
        order by 1, 2, 3, 4
      `,
      prisma.$queryRaw`
        select t.typname::text as type_name, e.enumlabel::text as label
        from pg_type t
        join pg_enum e on e.enumtypid = t.oid
        join pg_namespace n on n.oid = t.typnamespace
        where n.nspname = 'public'
        order by 1, e.enumsortorder
      `,
      prisma.$queryRaw`
        select sequencename::text as name, last_value
        from pg_sequences
        where schemaname = 'public'
        order by 1
      `,
      prisma.$queryRaw`
        select tablename::text as table_name, indexname::text as name
        from pg_indexes
        where schemaname = 'public'
        order by 1, 2
      `,
      prisma.$queryRaw`
        select
          c.conname::text as name,
          c.contype::text as kind,
          rel.relname::text as table_name
        from pg_constraint c
        join pg_class rel on rel.oid = c.conrelid
        join pg_namespace n on n.oid = rel.relnamespace
        where n.nspname = 'public'
        order by 3, 1
      `,
      prisma.$queryRaw`
        select extname::text as name from pg_extension order by 1
      `,
    ]);

  /*
   * RLS state per table, separately from the policy list. A table can have RLS
   * enabled with zero policies — seven of them do, deliberately, as a deny-all —
   * and that combination is invisible in pg_policies. Losing the enable while
   * keeping no policies would look identical.
   */
  const rlsState = await prisma.$queryRaw`
    select c.relname::text as table_name, c.relrowsecurity as enabled, c.relforcerowsecurity as forced
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
    order by 1
  `;

  return {
    rowCounts,
    functions: functions.map((f) => `${f.name}(${f.args})`),
    triggers: triggers.map((t) => `${t.schema_name}.${t.table_name}:${t.name}`),
    policies: policies.map((p) => `${p.schema_name}.${p.table_name}:${p.name}`),
    columnGrants: columnGrants.map(
      (g) => `${g.table_name}.${g.column_name}:${g.grantee}:${g.privilege_type}`
    ),
    enums: enums.map((e) => `${e.type_name}.${e.label}`),
    sequences: sequences.map((s) => ({ name: s.name, lastValue: Number(s.last_value ?? 0) })),
    indexes: indexes.map((i) => `${i.table_name}:${i.name}`),
    constraints: constraints.map((c) => `${c.table_name}:${c.kind}:${c.name}`),
    extensions: extensions.map((e) => e.name),
    rls: rlsState.map((r) => `${r.table_name}:${r.enabled ? 'on' : 'OFF'}${r.forced ? ':forced' : ''}`),
  };
};

/** Set difference in both directions, so a gain is reported as well as a loss. */
const diffLists = (label, before, after) => {
  const b = new Set(before);
  const a = new Set(after);
  const missing = before.filter((x) => !a.has(x));
  const added = after.filter((x) => !b.has(x));
  return { label, beforeCount: b.size, afterCount: a.size, missing, added };
};

async function main() {
  const url = overrideUrl ?? process.env.DATABASE_URL;

  if (!url) {
    console.error(
      'verify-backup: no database URL. Set DATABASE_URL or pass --url <postgres-url>.'
    );
    process.exitCode = 1;
    return;
  }

  const prisma = new PrismaClient({ datasources: { db: { url } } });

  try {
    console.log(`\nDATABASE FINGERPRINT`);
    console.log('='.repeat(78));
    console.log(`Target: ${describeTarget(url)}`);
    console.log('Read-only: every statement is a SELECT.\n');

    const current = await fingerprint(prisma);

    const missingTables = Object.entries(current.rowCounts).filter(([, v]) => v === 'MISSING');
    const totalRows = Object.values(current.rowCounts)
      .filter((v) => typeof v === 'number')
      .reduce((n, v) => n + v, 0);

    console.log(`  Tables present          ${PORTAL_TABLES.length - missingTables.length} / ${PORTAL_TABLES.length}`);
    console.log(`  Total rows              ${totalRows}`);
    console.log(`  Functions (public)      ${current.functions.length}`);
    console.log(`  Triggers                ${current.triggers.length}`);
    console.log(`  RLS policies            ${current.policies.length}`);
    console.log(`  Column grants           ${current.columnGrants.length}`);
    console.log(`  Enum labels             ${current.enums.length}`);
    console.log(`  Sequences               ${current.sequences.length}`);
    console.log(`  Indexes                 ${current.indexes.length}`);
    console.log(`  Constraints             ${current.constraints.length}`);
    console.log(`  Extensions              ${current.extensions.length}`);
    console.log(`  RLS-enabled tables      ${current.rls.filter((r) => r.includes(':on')).length}`);
    console.log('');

    if (missingTables.length > 0) {
      console.error('  MISSING TABLES:');
      for (const [name] of missingTables) console.error(`    ${name}`);
      console.error('');
      process.exitCode = 1;
    }

    /*
     * Named as a specific check rather than left to the generic diff, because
     * a restored sequence behind its table is the failure mode most likely to
     * corrupt data *after* a seemingly successful restore: next_ticket_number()
     * would hand out a ticket_number that already exists, and the unique index
     * would reject the insert.
     */
    const ticketSeq = current.sequences.find((s) => s.name === 'ticket_number_seq');
    if (ticketSeq) {
      const [{ max }] = await prisma.$queryRaw`
        select coalesce(max(nullif(regexp_replace(ticket_number, '\\D', '', 'g'), '')::bigint), 0) as max
        from public.tickets
      `;
      const highest = Number(max);
      console.log(`  ticket_number_seq       last_value=${ticketSeq.lastValue}, highest ticket=${highest}`);
      if (ticketSeq.lastValue < highest) {
        console.error(
          '    SEQUENCE IS BEHIND. next_ticket_number() would collide with an existing\n' +
            '    ticket_number on the unique index. Fix with:\n' +
            `      select setval('public.ticket_number_seq', ${highest});`
        );
        process.exitCode = 1;
      }
      console.log('');
    }

    if (comparePath) {
      const text = (await readFile(resolve(process.cwd(), comparePath), 'utf8')).replace(
        /^\uFEFF/,
        ''
      );
      const saved = JSON.parse(text);
      const before = saved.fingerprint;

      console.log(`COMPARISON against ${comparePath}`);
      console.log(`  reference taken at ${saved.takenAt} from ${saved.target}`);
      console.log('-'.repeat(78));

      const diffs = [
        diffLists('functions', before.functions, current.functions),
        diffLists('triggers', before.triggers, current.triggers),
        diffLists('policies', before.policies, current.policies),
        diffLists('column grants', before.columnGrants, current.columnGrants),
        diffLists('enum labels', before.enums, current.enums),
        diffLists('indexes', before.indexes, current.indexes),
        diffLists('constraints', before.constraints, current.constraints),
        diffLists('extensions', before.extensions, current.extensions),
        diffLists('rls state', before.rls, current.rls),
      ];

      let failed = false;

      for (const d of diffs) {
        const ok = d.missing.length === 0 && d.added.length === 0;
        console.log(
          `  ${ok ? 'OK  ' : 'DIFF'} ${d.label.padEnd(16)} ${d.beforeCount} -> ${d.afterCount}`
        );
        for (const m of d.missing.slice(0, 20)) console.log(`         MISSING: ${m}`);
        if (d.missing.length > 20) console.log(`         ... and ${d.missing.length - 20} more missing`);
        for (const a of d.added.slice(0, 20)) console.log(`         ADDED:   ${a}`);
        if (d.added.length > 20) console.log(`         ... and ${d.added.length - 20} more added`);

        // A missing object is a restore failure. An added one is a drift warning
        // and does not by itself invalidate the backup.
        if (d.missing.length > 0) failed = true;
      }

      console.log('');
      console.log('  Row counts');
      for (const table of PORTAL_TABLES) {
        const b = before.rowCounts[table];
        const a = current.rowCounts[table];
        if (b === a) continue;
        console.log(`    DIFF ${table.padEnd(22)} ${b} -> ${a}`);
        if (typeof b === 'number' && (a === 'MISSING' || (typeof a === 'number' && a < b))) {
          failed = true;
        }
      }

      console.log('');
      if (failed) {
        console.error('BACKUP VERIFICATION FAILED. Do not proceed with the migration.\n');
        process.exitCode = 1;
      } else {
        console.log('BACKUP VERIFIED: no schema object or row is missing from the copy.\n');
      }
      return;
    }

    await mkdir(ARTIFACTS, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outPath = resolve(ARTIFACTS, `db-fingerprint-${stamp}.json`);
    await writeFile(
      outPath,
      JSON.stringify(
        { takenAt: new Date().toISOString(), target: describeTarget(url), fingerprint: current },
        null,
        2
      ),
      'utf8'
    );

    console.log(`Fingerprint written: ${outPath}`);
    console.log('\nNext steps:');
    console.log('  1. pg_dump the database (see MIGRATION_PHASE_LOG.md for the exact command).');
    console.log('  2. Restore it into a scratch database.');
    console.log('  3. node scripts/verify-backup.mjs --url <scratch-url> \\');
    console.log(`       --compare ${outPath}`);
    console.log('  4. Only continue if that reports BACKUP VERIFIED.\n');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('\nverify-backup failed:', err.message);
  process.exitCode = 1;
});
