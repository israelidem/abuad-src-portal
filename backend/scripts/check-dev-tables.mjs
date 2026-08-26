/**
 * Confirms migration 13 landed as intended.
 *
 * Run after applying `prisma/sql/13_dev_tools.sql`, and again after any restore —
 * `feature_flags` governs live behaviour and `dev_test_data_marks` is what makes
 * Safe Data Cleanup able to prove a row is disposable, so both being present and
 * correctly locked down is worth checking rather than assuming.
 *
 * It asks the four questions the migration's own verification block asks — do the
 * tables exist, is RLS on, are there zero policies, do the CHECK constraints
 * actually refuse bad input — plus the two only the application can answer: can
 * Prisma see the models, and does the client in this build know about them.
 *
 *   npm run check:dev-tables
 *
 * Exits non-zero on any failure. Writes nothing that survives: the two constraint
 * probes are expected to be rejected, and the rows they would have created are
 * deleted if a constraint ever fails to fire.
 */

import { prisma } from '../src/lib/prisma.js';

const results = [];
const check = (ok, description, detail = '') => {
  results.push({ ok, description, detail });
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${description}${!ok && detail ? ` — ${detail}` : ''}`);
};

const main = async () => {
  const tables = await prisma.$queryRaw`
    SELECT c.relname AS table,
           c.relrowsecurity AS rls,
           (SELECT COUNT(*)::int FROM pg_policies p
             WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname IN ('feature_flags', 'dev_test_data_marks')
    ORDER BY 1
  `;

  check(tables.length === 2, 'both tables exist', `found ${tables.map((t) => t.table).join(', ')}`);

  for (const table of tables) {
    check(table.rls === true, `${table.table}: RLS enabled`);
    // RLS with zero policies is the deny-all posture migrations 01, 06, 10 and 11
    // use. A policy appearing here would mean a leaked anon key could read it.
    check(table.policies === 0, `${table.table}: zero policies (deny-all)`, `${table.policies} found`);
  }

  const constraints = await prisma.$queryRaw`
    SELECT conname FROM pg_constraint
    WHERE conname IN ('feature_flags_rollout_range', 'feature_flags_key_shape')
    ORDER BY 1
  `;
  check(constraints.length === 2, 'both CHECK constraints present', constraints.map((c) => c.conname).join(', '));

  const trigger = await prisma.$queryRaw`
    SELECT tgname FROM pg_trigger WHERE tgname = 'feature_flags_touch_updated_at'
  `;
  check(trigger.length === 1, 'updated_at trigger installed');

  // Prisma can see the models — the thing that was returning 500 before.
  check((await prisma.featureFlag.count()) >= 0, 'Prisma can query FeatureFlag');
  check((await prisma.devTestDataMark.count()) >= 0, 'Prisma can query DevTestDataMark');

  // The constraints refuse bad input rather than merely existing.
  try {
    await prisma.$executeRaw`
      INSERT INTO public.feature_flags (key, rollout_percentage) VALUES ('probe.bad', 250)
    `;
    check(false, 'a rollout of 250 is refused', 'it was accepted');
    await prisma.$executeRaw`DELETE FROM public.feature_flags WHERE key = 'probe.bad'`;
  } catch {
    check(true, 'a rollout of 250 is refused');
  }

  try {
    await prisma.$executeRaw`INSERT INTO public.feature_flags (key) VALUES ('probe bad')`;
    check(false, 'a key with a space is refused', 'it was accepted');
    await prisma.$executeRaw`DELETE FROM public.feature_flags WHERE key = 'probe bad'`;
  } catch {
    check(true, 'a key with a space is refused');
  }

  const failures = results.filter((result) => !result.ok).length;
  console.log(`\n${results.length - failures}/${results.length} checks passed`);

  await prisma.$disconnect();
  process.exit(failures > 0 ? 1 : 0);
};

main().catch(async (error) => {
  console.error('check failed:', error.message);
  await prisma.$disconnect();
  process.exit(1);
});
