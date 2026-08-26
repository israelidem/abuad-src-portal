-- ============================================================
-- 13. Developer Tools support tables
--
-- The DEV Command Center is overwhelmingly a *read* surface built on data
-- that already exists: audit_logs, ticket_events, moderation_actions,
-- notifications, app_settings, pg_catalog. Two capabilities cannot be
-- expressed that way and are the only reason this migration exists.
--
--   A. `feature_flags` — a flag has to survive a restart and be visible to
--      every instance, so it cannot live in process memory. It is
--      deliberately not another column on app_settings: settings are a fixed,
--      typed, singleton row described by config/settingsRegistry.js, and
--      flags are an open set created and retired at runtime. Adding a column
--      per flag would mean a migration per experiment.
--
--   B. `dev_test_data_marks` — the Test Data Generator and Safe Data Cleanup
--      are only safe as a pair, and the pair only works if "this row is test
--      data" is recorded somewhere authoritative. Inferring it from a naming
--      convention in the description text is how a cleanup tool eventually
--      deletes a real student's report that happened to contain the word
--      "test". A generated row is registered here, and cleanup will not
--      touch anything that is not.
--
-- RUN ORDER: after 12_dev_role_and_comment_lifecycle.sql.
--
--   node scripts/apply-sql.mjs prisma/sql/13_dev_tools.sql
--
-- Safe to re-run: every statement is IF NOT EXISTS or CREATE OR REPLACE.
--
-- NOTE ON DEGRADED OPERATION
--   The API does not require this migration to have been applied. Both
--   services that read these tables catch the "relation does not exist"
--   error (42P01) and report the feature as unavailable with a pointer to
--   this file, rather than 500-ing the whole console. That is deliberate:
--   the same pattern settingsService.js uses, and it means shipping the code
--   before the SQL cannot take the portal down.
-- ============================================================


-- ------------------------------------------------------------
-- 1. feature_flags
--
--    `key` is the stable identifier code checks against, and is the primary
--    key rather than a surrogate uuid: a flag is referenced from source by
--    name, so a second identifier would only create the possibility of two
--    rows meaning the same thing.
--
--    `rollout_percentage` is present but is *not* a targeting engine. It is
--    stored so a flag can express "on for a tenth of traffic" and the
--    evaluator can hash a stable key against it. Without a column for it,
--    the only options a flag has are fully on and fully off, and a staged
--    rollout is the main reason to have flags at all.
--
--    `is_enabled` is the master switch and wins over the percentage: off
--    means off for everyone. That ordering matters because the emergency
--    case is "turn this off now", and a flag that is 30% on when disabled
--    would make that button a lie.
-- ------------------------------------------------------------

create table if not exists public.feature_flags (
  key                text primary key,
  description        text,
  is_enabled         boolean not null default false,
  rollout_percentage integer not null default 0,
  -- Free-form context for the evaluator: which environments it applies to,
  -- a ticket link, an owner. Kept as jsonb rather than more columns because
  -- the shape differs per flag and none of it is queried.
  metadata           jsonb,
  created_by         uuid references public.profiles (id) on delete set null,
  updated_by         uuid references public.profiles (id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- 0..100. A flag at 250% is a typo, and the check turns it into an error at
-- the point of the mistake instead of a silently-always-on flag.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'feature_flags_rollout_range'
  ) then
    alter table public.feature_flags
      add constraint feature_flags_rollout_range
      check (rollout_percentage between 0 and 100);
  end if;
end $$;

-- Flag keys are referenced from source code, so the character set is
-- restricted to what is safe to embed there and in a URL. This also stops a
-- key with a leading/trailing space becoming a second, invisible flag.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'feature_flags_key_shape'
  ) then
    alter table public.feature_flags
      add constraint feature_flags_key_shape
      check (key ~ '^[a-z0-9][a-z0-9._-]{1,80}$');
  end if;
end $$;

create index if not exists feature_flags_enabled_idx
  on public.feature_flags (is_enabled);


-- ------------------------------------------------------------
-- 2. dev_test_data_marks
--
--    One row per record the Test Data Generator created.
--
--    `entity_type` / `entity_id` are intentionally *not* foreign keys. A FK
--    would need one column per referenced table, and — worse — an ON DELETE
--    CASCADE would erase the mark at the same moment the row it describes
--    disappears, which is precisely when the cleanup tool needs to know the
--    row was test data. The mark is a receipt, and a receipt that vanishes
--    with the goods is not one.
--
--    `batch` groups everything one generator run produced, so cleanup can
--    offer "remove the batch I just made" rather than "remove all test data
--    ever", which is the difference between a reversible action and a
--    surprise.
-- ------------------------------------------------------------

create table if not exists public.dev_test_data_marks (
  id          uuid primary key default gen_random_uuid(),
  batch       text not null,
  entity_type text not null,
  entity_id   text not null,
  -- Who generated it. SET NULL rather than CASCADE for the same reason as
  -- moderation_actions: retiring an account must not erase the record of
  -- what it created, or cleanup loses the only evidence a row is disposable.
  created_by  uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),

  -- The same row cannot be marked twice. Without this a re-run of a
  -- half-failed generation would double-count, and the cleanup preview would
  -- report more rows than exist.
  unique (entity_type, entity_id)
);

create index if not exists dev_test_data_marks_batch_idx
  on public.dev_test_data_marks (batch, created_at);

create index if not exists dev_test_data_marks_entity_idx
  on public.dev_test_data_marks (entity_type, created_at);


-- ------------------------------------------------------------
-- 3. RLS and client grants
--
-- Consistent with 01, 06, 10 and 11: RLS on, no policies, no grants to anon
-- or authenticated. The API connects as the table owner and authorisation is
-- enforced in Express — for these two tables specifically, behind requireDev.
--
-- With RLS enabled and zero policies, a leaked anon key reaches nothing here.
-- That matters more than usual for feature_flags: a client that could read it
-- would learn the names of unreleased features, and a client that could write
-- it would be able to turn them on.
-- ------------------------------------------------------------

alter table public.feature_flags       enable row level security;
alter table public.dev_test_data_marks enable row level security;

revoke all on public.feature_flags       from anon, authenticated;
revoke all on public.dev_test_data_marks from anon, authenticated;


-- ------------------------------------------------------------
-- 4. updated_at maintenance
--
--    Prisma sets `updated_at` on writes it makes, but the flag table is
--    exactly the sort a maintainer edits by hand in the SQL editor during an
--    incident. A trigger means the timestamp is true regardless of who wrote
--    the row, which is the only way "when did this flag last change" is a
--    question the console can answer honestly.
-- ------------------------------------------------------------

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists feature_flags_touch_updated_at on public.feature_flags;

create trigger feature_flags_touch_updated_at
  before update on public.feature_flags
  for each row
  execute function public.touch_updated_at();


-- ------------------------------------------------------------
-- 5. Verification
--
--    Run these after applying. Both should report the table present with
--    RLS enabled and no policies.
--
--    select relname, relrowsecurity
--    from pg_class
--    where relname in ('feature_flags', 'dev_test_data_marks');
--
--    select tablename, count(*) as policies
--    from pg_policies
--    where tablename in ('feature_flags', 'dev_test_data_marks')
--    group by 1;
--
--    -- Should refuse: rollout outside 0..100
--    insert into public.feature_flags (key, rollout_percentage)
--    values ('probe.bad', 250);
--
--    -- Should refuse: key with a space
--    insert into public.feature_flags (key) values ('probe bad');
-- ------------------------------------------------------------
