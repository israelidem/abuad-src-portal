-- ============================================================
-- 14. Phase 0A remediation — duplicate poll counter, notification retention
--
-- Two confirmed audit findings, both data-integrity or unbounded-growth
-- problems that must be fixed on the current infrastructure BEFORE any
-- platform migration. Migrating them unchanged would move a bug and validate
-- the wrong numbers on the far side.
--
--   A. poll_options.vote_count is incremented TWICE per vote.
--   B. public.notifications has no retention policy and grows without bound.
--
-- RUN ORDER: after 13_dev_tools.sql.
--
--   node scripts/apply-sql.mjs prisma/sql/14_phase0a_remediation.sql
--
-- Safe to re-run: every statement is IF NOT EXISTS, IF EXISTS, or
-- CREATE OR REPLACE. Applying this file twice changes nothing.
--
-- THIS FILE DOES NOT REPAIR HISTORICAL DATA.
--   Section 1 stops the bug producing new drift. Correcting counts that are
--   already wrong is a separate, deliberate, backed-up operation:
--
--     node scripts/repair-poll-counts.mjs            (report only)
--     node scripts/repair-poll-counts.mjs --apply    (after reviewing)
--
--   That separation is the point. An idempotent migration that silently
--   rewrote vote tallies every time it ran would be indistinguishable from
--   data loss, and there would be no artefact showing what it changed.
-- ============================================================


-- ------------------------------------------------------------
-- 1. Remove the duplicate poll vote counter
--
--    THE DEFECT
--    Two AFTER-row triggers on public.poll_votes both maintain the same
--    column:
--
--      trg_poll_votes_count -> sync_poll_option_vote_count()
--        created 01_post_migration.sql:270-273
--        fires on INSERT or DELETE
--
--      poll_votes_sync      -> sync_poll_option_votes()
--        created 04_phase4.sql:147-150
--        fires on INSERT or UPDATE or DELETE
--
--    Each file drops only its own trigger name, so 04 did not replace 01 —
--    it joined it. 04's comment describes the mechanism as "the same
--    denormalisation pattern the ticket counters use", apparently unaware the
--    pattern was already installed for polls.
--
--    Observable behaviour for any vote cast after 04 was applied:
--
--      INSERT  both fire  -> vote_count += 2
--      DELETE  both fire  -> vote_count -= 2   (floored at 0 by greatest())
--      UPDATE  only poll_votes_sync fires -> correct (-1 old, +1 new)
--
--    So displayed tallies are 2x actual for straightforward voting, and a
--    mixture wherever students changed their vote. The floor at 0 means the
--    drift is not symmetric and cannot be corrected by halving.
--
--    WHICH IMPLEMENTATION IS AUTHORITATIVE
--    sync_poll_option_votes() (from 04), unambiguously. It is the only one
--    that handles UPDATE, and UPDATE is a real code path rather than a
--    theoretical one: routes/announcementRoutes.js:315-319 votes with
--    prisma.pollVote.upsert(... update: { optionId } ...), so a student
--    changing their mind produces an UPDATE of option_id, not a
--    DELETE + INSERT. The unique constraint poll_votes(poll_id, user_id)
--    (00_schema.sql:337) is what forces that shape.
--
--    Dropping 04's trigger and keeping 01's would therefore trade a
--    double-count for a silent failure to move the tally when a vote
--    changes — a worse bug, because it is invisible.
--
--    WHY THE FUNCTION IS LEFT IN PLACE
--    Only the trigger is dropped. public.sync_poll_option_vote_count() stays
--    defined but unattached, for two reasons: dropping it would make
--    re-running 01_post_migration.sql (which recreates both the function and
--    the trigger) reintroduce the defect silently, whereas leaving the
--    function means a re-run of 01 is caught by the verification query at the
--    bottom of this file; and an unattached function costs nothing. The
--    hazard is documented in section 4 rather than papered over.
-- ------------------------------------------------------------

drop trigger if exists trg_poll_votes_count on public.poll_votes;

-- Wrapped so a database where 01_post_migration.sql has not been applied does
-- not halt the whole run on a COMMENT for a function that is not there.
-- scripts/apply-sql.mjs stops at the first failing statement, by design.
do $$
begin
  comment on function public.sync_poll_option_vote_count() is
    'SUPERSEDED by sync_poll_option_votes(). Deliberately left unattached by '
    '14_phase0a_remediation.sql: it does not handle UPDATE, and poll votes are '
    'written with an upsert, so a changed vote never reaches it. Do NOT attach '
    'a trigger to this function - doing so double-counts every poll vote.';
exception
  when undefined_function then
    raise notice 'sync_poll_option_vote_count() not present - nothing to annotate.';
end $$;

do $$
begin
  comment on function public.sync_poll_option_votes() is
    'AUTHORITATIVE maintainer of poll_options.vote_count. Handles INSERT, '
    'DELETE and UPDATE-of-option_id. Attached as trigger poll_votes_sync.';
exception
  when undefined_function then
    raise notice 'sync_poll_option_votes() not present - apply 04_phase4.sql first.';
end $$;


-- ------------------------------------------------------------
-- 2. Notification retention — index
--
--    THE PROBLEM
--    public.notifications is append-only and nothing anywhere deletes from it
--    on a schedule. Modelled at 10,000 students it grows ~165 MB/year, of
--    which ~120 MB is announcement broadcast rows: publishing one
--    announcement inserts one row per active student
--    (services/pushService.js:201). That single table is the largest
--    contributor to crossing Supabase's 500 MB free-tier limit, projected at
--    roughly month 12-13.
--
--    WHY THE EXISTING INDEX CANNOT SERVE CLEANUP
--    notifications_user_id_is_read_created_at_idx (00_schema.sql:322) leads
--    with user_id. Retention deletes across all users, so there is no user_id
--    predicate and that index is unusable for it. Without a usable index the
--    cleanup is a sequential scan of the largest table in the database.
--
--    WHY ONE PLAIN INDEX AND NOT TWO PARTIAL ONES
--    The retention policy has two windows (read: 90 days, unread: 365 days),
--    which invites a partial index per window. A single btree on created_at
--    serves both, because both predicates are a range scan on created_at with
--    is_read filtered from the heap afterwards, and the candidate set per
--    daily run is small. Two indexes would double the write amplification on
--    the table with the highest insert rate in the schema to save a heap
--    filter on a row set measured in thousands. One index.
-- ------------------------------------------------------------

create index if not exists notifications_created_at_idx
  on public.notifications (created_at);


-- ------------------------------------------------------------
-- 3. Notification retention — the prune function
--
--    RETENTION POLICY, AND WHY DELETING IS SAFE
--
--      read notifications    deleted after 14 days
--      unread notifications  deleted after 30 days
--
--    A notification is derivative, not a record of fact. Every one points at
--    something that remains in the database: a ticket, a comment, a rating, a
--    status change, an announcement. The audit-grade history of what actually
--    happened is public.ticket_events, which is immutable by design —
--    06_security_hardening.sql:497 revokes INSERT, UPDATE and DELETE on it
--    from every client role — plus public.audit_logs for privileged actions.
--    Pruning a notification loses the fact that a badge was once displayed.
--    It does not lose anything about the report.
--
--    That is the whole justification for deleting rather than archiving, and
--    it is why no notification type is exempt. If that ever stops being true —
--    if a notification is ever the only place some fact is recorded — this
--    policy must be revisited, not the exemption list extended.
--
--    WHY THESE WINDOWS, AND WHAT THEY COST
--    14/30 is an operator decision, chosen over the 90/365 this file first
--    proposed. It is aggressive, and the trade-off should be stated rather
--    than buried: a student who does not open the portal for three weeks
--    returns to an empty bell. What they have NOT lost is any of the
--    underlying work — every ticket, comment, status change and announcement
--    is still there, and /dashboard still lists their reports. Only the
--    "you were notified" markers go.
--
--    In exchange, steady-state notifications fall to roughly 4% of the
--    unbounded projection instead of 25%, which takes the single largest
--    contributor to the Supabase 500 MB limit off the table more or less
--    permanently.
--
--    Both windows are parameters, so changing the policy is a call-site
--    change and not a migration.
--
--    WHY BATCHED
--    The first run against an accumulated table may face hundreds of
--    thousands of rows. A single unbounded DELETE would hold row locks for
--    the duration, bloat one WAL transaction, and on Supabase risk the
--    statement timeout — leaving nothing deleted and no progress recorded.
--    Deleting in bounded batches means every batch commits, an interrupted
--    run has still made progress, and the next run continues.
--
--    p_dry_run defaults to true. Calling this function with no arguments
--    reports what it would remove and removes nothing. A cleanup routine
--    whose default is destructive is a cleanup routine that eventually runs
--    by accident.
--
--    SECURITY
--    Deliberately NOT security definer. It must run as a role that already
--    holds DELETE on public.notifications — the table owner or service_role.
--    A security definer function here would hand every caller, including the
--    anon and authenticated roles, the ability to empty the table; and
--    06_security_hardening.sql:432 revokes INSERT and DELETE on notifications
--    from exactly those roles on purpose. EXECUTE is revoked below to make
--    that explicit rather than incidental.
-- ------------------------------------------------------------

create or replace function public.prune_notifications(
  p_read_after_days    integer default 14,
  p_unread_after_days  integer default 30,
  p_batch_size         integer default 5000,
  p_max_batches        integer default 20,
  p_dry_run            boolean default true
)
returns table (
  scope           text,
  cutoff          timestamp,
  candidates      bigint,
  deleted         bigint,
  batches_run     integer,
  more_remaining  boolean
)
language plpgsql
as $$
declare
  v_read_cutoff    timestamp;
  v_unread_cutoff  timestamp;
  v_candidates     bigint;
  v_total_deleted  bigint;
  v_batch_deleted  bigint;
  v_batches        integer;
begin
  -- Refuse obviously wrong input rather than interpreting it. A negative or
  -- zero retention window would mean "delete everything", which is never what
  -- a caller of a function named "prune" intends.
  if p_read_after_days < 1 or p_unread_after_days < 1 then
    raise exception 'Retention windows must be at least 1 day (got read=%, unread=%)',
      p_read_after_days, p_unread_after_days
      using errcode = '22023';
  end if;

  if p_unread_after_days < p_read_after_days then
    raise exception 'Unread retention (%) must not be shorter than read retention (%)',
      p_unread_after_days, p_read_after_days
      using errcode = '22023';
  end if;

  if p_batch_size < 1 or p_batch_size > 50000 then
    raise exception 'Batch size must be between 1 and 50000 (got %)', p_batch_size
      using errcode = '22023';
  end if;

  if p_max_batches < 1 then
    raise exception 'Max batches must be at least 1 (got %)', p_max_batches
      using errcode = '22023';
  end if;

  -- created_at is timestamp WITHOUT time zone on this table (Prisma-generated,
  -- 00_schema.sql:151), so the cutoff is computed in the same domain rather
  -- than mixing timestamptz arithmetic into a timestamp comparison. This is
  -- correct only while the session TimeZone is UTC, which it is on Supabase;
  -- the mixed-timestamp-type hazard is recorded in CLOUDFLARE_MIGRATION_AUDIT.md
  -- section 7.8 finding 2.
  v_read_cutoff   := (now() - make_interval(days => p_read_after_days))::timestamp;
  v_unread_cutoff := (now() - make_interval(days => p_unread_after_days))::timestamp;

  -- ---- read notifications ----
  select count(*) into v_candidates
  from public.notifications n
  where n.is_read = true and n.created_at < v_read_cutoff;

  v_total_deleted := 0;
  v_batches := 0;

  if not p_dry_run then
    loop
      exit when v_batches >= p_max_batches;

      with doomed as (
        select n.id
        from public.notifications n
        where n.is_read = true and n.created_at < v_read_cutoff
        limit p_batch_size
      )
      delete from public.notifications d
      using doomed
      where d.id = doomed.id;

      -- Read immediately after the DELETE; any statement in between resets it.
      get diagnostics v_batch_deleted = row_count;

      v_total_deleted := v_total_deleted + v_batch_deleted;
      v_batches := v_batches + 1;

      -- A short batch means the predicate is exhausted. Covers the zero case
      -- too, so no separate `not found` check is needed.
      exit when v_batch_deleted < p_batch_size;
    end loop;
  end if;

  return query select
    'read'::text,
    v_read_cutoff,
    v_candidates,
    v_total_deleted,
    v_batches,
    (v_total_deleted < v_candidates);

  -- ---- unread notifications ----
  select count(*) into v_candidates
  from public.notifications n
  where n.is_read = false and n.created_at < v_unread_cutoff;

  v_total_deleted := 0;
  v_batches := 0;

  if not p_dry_run then
    loop
      exit when v_batches >= p_max_batches;

      with doomed as (
        select n.id
        from public.notifications n
        where n.is_read = false and n.created_at < v_unread_cutoff
        limit p_batch_size
      )
      delete from public.notifications d
      using doomed
      where d.id = doomed.id;

      get diagnostics v_batch_deleted = row_count;

      v_total_deleted := v_total_deleted + v_batch_deleted;
      v_batches := v_batches + 1;

      exit when v_batch_deleted < p_batch_size;
    end loop;
  end if;

  return query select
    'unread'::text,
    v_unread_cutoff,
    v_candidates,
    v_total_deleted,
    v_batches,
    (v_total_deleted < v_candidates);
end $$;

comment on function public.prune_notifications(integer, integer, integer, integer, boolean) is
  'Scheduled notification retention. Deletes read notifications older than '
  'p_read_after_days (default 14) and unread ones older than p_unread_after_days '
  '(default 30), in bounded batches. Defaults to a DRY RUN: pass '
  'p_dry_run => false to delete. Safe to delete these rows because every '
  'notification is derivative - ticket_events and audit_logs hold the durable '
  'history. For ad-hoc purges by arbitrary age see purge_notifications_by_age() '
  'in 15_retention_tooling.sql.';

-- The anon and authenticated roles must never reach this. 06_security_hardening
-- revokes INSERT and DELETE on notifications from them; a callable prune
-- function would be a way around that.
revoke all on function public.prune_notifications(integer, integer, integer, integer, boolean)
  from public;
revoke all on function public.prune_notifications(integer, integer, integer, integer, boolean)
  from anon;
revoke all on function public.prune_notifications(integer, integer, integer, integer, boolean)
  from authenticated;


-- ------------------------------------------------------------
-- 4. Scheduling — evaluated, not assumed
--
--    The requirement is a retention policy that actually runs. Four
--    mechanisms were considered:
--
--    (a) pg_cron, in this database.            CHOSEN, when available.
--        Database-native. No external service, no Cloudflare product, and no
--        dependency on the API being deployed, awake, or migrated. It keeps
--        working through the Render -> Workers migration without being touched,
--        which matters because retention is worth roughly $25/month in
--        deferred Supabase Pro and should not wait for a platform move.
--
--    (b) Cloudflare Cron Trigger.              FALLBACK only.
--        Free and reliable, but it does not exist until the Workers migration
--        lands, and it makes a database housekeeping task depend on the
--        availability of the application layer. Adopt only if pg_cron cannot
--        be enabled on this project.
--
--    (c) Opportunistic cleanup on write.       REJECTED.
--        "Delete a few old rows on every insert" makes request latency
--        unpredictable, is untestable, and hides the growth it exists to
--        control.
--
--    (d) A manual DEV console button.          NECESSARY BUT NOT SUFFICIENT.
--        Required for observability and for environments without pg_cron, but
--        a policy that depends on somebody remembering is not a policy.
--
--    pg_cron is NOT created here. Creating an extension needs privileges this
--    migration should not assume, and on Supabase it is a deliberate one-time
--    action taken in Database -> Extensions (or `create extension pg_cron;`
--    as the postgres role). The block below schedules the job only if the
--    extension is already present, and says so plainly if it is not, rather
--    than failing the migration.
-- ------------------------------------------------------------

do $$
declare
  v_has_cron boolean;
  v_job_id   bigint;
begin
  select exists (select 1 from pg_extension where extname = 'pg_cron')
    into v_has_cron;

  if not v_has_cron then
    raise notice
      'pg_cron is not installed - notification retention is NOT scheduled. '
      'Either enable it (Supabase: Database > Extensions > pg_cron) and re-run '
      'this file, or drive public.prune_notifications() from the application. '
      'The function itself is installed and usable either way.';
    return;
  end if;

  -- Idempotent: unschedule any previous definition before re-creating it, so
  -- re-running this file cannot leave two jobs pruning the same table.
  begin
    select jobid into v_job_id from cron.job where jobname = 'prune_notifications';
    if v_job_id is not null then
      perform cron.unschedule(v_job_id);
    end if;
  exception
    when insufficient_privilege or undefined_table then
      raise notice
        'pg_cron is present but cron.job is not readable by the current role - '
        'schedule public.prune_notifications() manually.';
      return;
  end;

  -- 03:15 UTC daily: outside any plausible campus usage window, and staggered
  -- off the hour so it does not collide with other scheduled work.
  perform cron.schedule(
    'prune_notifications',
    '15 3 * * *',
    $job$select public.prune_notifications(p_dry_run => false)$job$
  );

  raise notice 'Scheduled prune_notifications daily at 03:15 UTC via pg_cron.';
end $$;


-- ------------------------------------------------------------
-- 5. Verification
--
--    A. Exactly ONE trigger must remain on poll_votes, and it must be the
--       one backed by sync_poll_option_votes. If this returns two rows, or
--       one row naming sync_poll_option_vote_count, someone has re-applied
--       01_post_migration.sql after this file and the double-count is back.
--
--         select t.tgname, p.proname
--         from pg_trigger t
--         join pg_class c on c.oid = t.tgrelid
--         join pg_proc  p on p.oid = t.tgfoid
--         where c.relname = 'poll_votes' and not t.tgisinternal
--         order by t.tgname;
--
--       Expected: exactly one row -> poll_votes_sync | sync_poll_option_votes
--
--    B. No poll option may disagree with its vote records. Expected: 0 rows.
--       (Will report rows until scripts/repair-poll-counts.mjs has run -
--        that is the point of keeping repair separate.)
--
--         select o.id, o.label, o.vote_count as stored, count(v.id) as actual
--         from public.poll_options o
--         left join public.poll_votes v on v.option_id = o.id
--         group by o.id, o.label, o.vote_count
--         having o.vote_count <> count(v.id);
--
--    C. The retention index exists.
--
--         select indexname from pg_indexes
--         where tablename = 'notifications' and indexname = 'notifications_created_at_idx';
--
--    D. The prune function is installed, and a dry run is harmless.
--
--         select * from public.prune_notifications();
--
--       Expected: two rows ('read', 'unread') with deleted = 0.
--
--    E. Neither client role can execute it.
--
--         select has_function_privilege('anon',
--           'public.prune_notifications(integer,integer,integer,integer,boolean)', 'execute');
--         select has_function_privilege('authenticated',
--           'public.prune_notifications(integer,integer,integer,integer,boolean)', 'execute');
--
--       Expected: false, false.
--
--    F. Whether the job is scheduled (only if pg_cron is installed).
--
--         select jobname, schedule, active from cron.job
--         where jobname = 'prune_notifications';
-- ------------------------------------------------------------
