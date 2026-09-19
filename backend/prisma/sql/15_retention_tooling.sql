-- ============================================================
-- 15. Retention tooling and the email-verification switch
--
-- Three operator-requested capabilities that 14_phase0a_remediation.sql does
-- not provide:
--
--   A. `app_settings.require_email_verification` — a switch, so verification
--      can be turned OFF and the portal needs no mail server at all. Students
--      here use personal addresses rather than institutional ones, so there is
--      no domain to trust and no reason for the portal to be unusable while an
--      SMTP decision is outstanding.
--
--   B. `purge_notifications_by_age()` — an ad-hoc purge by arbitrary age.
--      prune_notifications() is the *scheduled* policy with two fixed windows;
--      this is the "find and delete everything older than N days" tool an
--      operator reaches for when the database is close to a limit.
--
--   C. `purge_resolved_tickets()` — deletes closed work older than N days,
--      which is the only remaining way to reclaim meaningful space once
--      notifications are bounded.
--
-- RUN ORDER: after 14_phase0a_remediation.sql.
--
--   node scripts/apply-sql.mjs prisma/sql/15_retention_tooling.sql
--
-- Safe to re-run: every statement is IF NOT EXISTS or CREATE OR REPLACE.
--
-- READ THIS BEFORE USING SECTION C.
--   Deleting a ticket is not like deleting a notification. A notification is
--   derivative; a ticket is the record. The delete cascades through
--   ticket_attachments, ticket_comments, ticket_events, ticket_votes and
--   ticket_ratings — including ticket_events, which is the immutable
--   audit trail of what happened to that report. There is no undo.
--
--   Both purge functions therefore default to a dry run, and
--   purge_resolved_tickets() returns the storage keys of every attachment it
--   is about to orphan so the caller can clean object storage afterwards. The
--   database cannot delete an R2 or Supabase Storage object, and a cascade
--   that silently leaves paid-for bytes behind defeats the purpose.
-- ============================================================


-- ------------------------------------------------------------
-- A. app_settings.require_email_verification
--
--    DEFAULT false, and that is a deliberate fail-open choice consistent with
--    every other gate in this table (see require_matric_number in
--    08_settings_registry.sql:62 and the reasoning in
--    config/settingsRegistry.js).
--
--    Defaulting it ON would be worse than useless: the portal has no SMTP
--    configured, so a fresh deployment would create accounts that can never
--    confirm and never sign in, and the failure would look like a broken
--    signup form rather than a missing mail server.
--
--    OFF reproduces today's behaviour exactly — authRoutes.js passes
--    `email_confirm: true` to Supabase, marking the address confirmed without
--    sending anything. Turning it ON is what makes the portal actually send
--    and require a verification email, and the API refuses to enable it while
--    no mail sender is configured, so the switch cannot lock anybody out.
-- ------------------------------------------------------------

alter table public.app_settings
  add column if not exists require_email_verification boolean not null default false;

comment on column public.app_settings.require_email_verification is
  'When true, signup requires a confirmed email address and a verification mail '
  'is sent. When false (the default) addresses are auto-confirmed, which is '
  'today''s behaviour and needs no mail server. The API refuses to enable this '
  'while no sender is configured.';

-- Clients may read it (the signup form tells the student to check their inbox)
-- but must not write it. Consistent with every other settings column:
-- 06_security_hardening.sql revokes UPDATE on app_settings from both client
-- roles, and settings are written only through PATCH /api/admin/settings.
do $$
begin
  grant select (require_email_verification) on public.app_settings to anon, authenticated;
exception
  when undefined_object then
    raise notice 'anon/authenticated roles absent - not a Supabase database, skipping grant.';
end $$;


-- ------------------------------------------------------------
-- B. purge_notifications_by_age
--
--    WHY THIS IS SEPARATE FROM prune_notifications()
--
--    They answer different questions and conflating them would make both
--    worse:
--
--      prune_notifications()        the standing policy. Two fixed windows,
--                                   read and unread, run on a schedule. Its
--                                   whole job is to be boring and unattended,
--                                   which is why it validates that the unread
--                                   window is not shorter than the read one.
--
--      purge_notifications_by_age() an operator action. One age, applied to
--                                   whatever the operator selects, run once
--                                   because the database is near a limit. It
--                                   deliberately does NOT enforce the
--                                   read/unread ordering, because "delete
--                                   everything older than 7 days regardless"
--                                   is exactly the request it exists to serve.
--
--    Folding the second into the first would mean either loosening the
--    scheduled function's validation — removing a guard that stops a typo
--    emptying the table nightly — or refusing the operator a legitimate
--    request. Two functions, two contracts.
--
--    p_only_read narrows it to notifications the student has already seen,
--    which is the safe half and the sensible first attempt.
-- ------------------------------------------------------------

create or replace function public.purge_notifications_by_age(
  p_older_than_days  integer,
  p_only_read        boolean default false,
  p_batch_size       integer default 5000,
  p_max_batches      integer default 40,
  p_dry_run          boolean default true
)
returns table (
  cutoff          timestamp,
  candidates      bigint,
  deleted         bigint,
  batches_run     integer,
  more_remaining  boolean,
  oldest          timestamp,
  newest          timestamp
)
language plpgsql
as $$
declare
  v_cutoff         timestamp;
  v_candidates     bigint;
  v_total_deleted  bigint := 0;
  v_batch_deleted  bigint;
  v_batches        integer := 0;
  v_oldest         timestamp;
  v_newest         timestamp;
begin
  -- No default on p_older_than_days: an operator purge must state its age.
  -- A function that deletes "everything older than the default" is one
  -- absent-minded call away from emptying the table.
  if p_older_than_days is null or p_older_than_days < 1 then
    raise exception 'p_older_than_days must be at least 1 (got %)', p_older_than_days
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

  v_cutoff := (now() - make_interval(days => p_older_than_days))::timestamp;

  -- Counted and bracketed before anything is removed, so a dry run reports the
  -- actual date range at risk rather than only a total. "12,431 rows" is not a
  -- decision; "12,431 rows from 2024-01-04 to 2026-08-22" is.
  select count(*), min(n.created_at), max(n.created_at)
    into v_candidates, v_oldest, v_newest
  from public.notifications n
  where n.created_at < v_cutoff
    and (not p_only_read or n.is_read = true);

  if not p_dry_run then
    loop
      exit when v_batches >= p_max_batches;

      with doomed as (
        select n.id
        from public.notifications n
        where n.created_at < v_cutoff
          and (not p_only_read or n.is_read = true)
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
    v_cutoff,
    v_candidates,
    v_total_deleted,
    v_batches,
    (v_total_deleted < v_candidates),
    v_oldest,
    v_newest;
end $$;

comment on function public.purge_notifications_by_age(integer, boolean, integer, integer, boolean) is
  'Ad-hoc notification purge by age. Deletes notifications older than '
  'p_older_than_days, optionally only those already read. Defaults to a DRY RUN. '
  'Reports the candidate count and the date range at risk. For the standing '
  'scheduled policy use prune_notifications() instead.';

revoke all on function public.purge_notifications_by_age(integer, boolean, integer, integer, boolean) from public;
do $$
begin
  revoke all on function public.purge_notifications_by_age(integer, boolean, integer, integer, boolean) from anon, authenticated;
exception
  when undefined_object then null;
end $$;


-- ------------------------------------------------------------
-- C. purge_resolved_tickets
--
--    THE ONE DESTRUCTIVE FUNCTION IN THIS SCHEMA. READ THE HEADER.
--
--    WHAT "RESOLVED" MEANS HERE
--    RESOLVED and CLOSED only. Not REOPENED — a reopened ticket is active work
--    again, which is the whole point of the status. Not PENDING or
--    IN_PROGRESS, obviously.
--
--    Age is measured from `resolved_at`, not `updated_at` or `created_at`.
--    updated_at moves whenever anything touches the row, including a staff
--    member reading and re-saving it, so a genuinely finished ticket could
--    look permanently recent. created_at would delete long-running open work
--    that happened to start a year ago. resolved_at is the only column that
--    means "this stopped being live", and a row in a terminal status with a
--    NULL resolved_at is deliberately SKIPPED rather than guessed at.
--
--    WHAT THE CASCADE TAKES
--    From 00_schema.sql's foreign keys, deleting a ticket removes:
--      ticket_attachments, ticket_comments, ticket_events, ticket_votes,
--      ticket_ratings
--    ticket_events is the immutable audit trail for that report. It is
--    immutable against *clients* (06_security_hardening.sql:497) and it is not
--    immune to its parent being deleted. That is the real cost of this
--    function and it is why it defaults to a dry run.
--
--    audit_logs is NOT affected: it has no foreign key to tickets, so
--    privileged actions taken on a purged ticket remain on record. That is the
--    right side of the trade — who did what stays, the content goes.
--
--    WHY IT RETURNS STORAGE KEYS
--    A database cannot delete an R2 or Supabase Storage object. Cascading away
--    the ticket_attachments rows while leaving the bytes behind converts
--    tracked storage into untracked storage and *increases* the bill this
--    function exists to reduce. So every attachment path is returned, dry run
--    or not, and scripts/purge-resolved-tickets.mjs deletes the objects after
--    the rows are gone.
-- ------------------------------------------------------------

create or replace function public.purge_resolved_tickets(
  p_older_than_days  integer,
  p_batch_size       integer default 500,
  p_dry_run          boolean default true
)
returns table (
  ticket_id       uuid,
  ticket_number   text,
  status          text,
  resolved_at     timestamp,
  storage_paths   text[],
  comment_count   integer,
  event_count     integer,
  would_delete    boolean
)
language plpgsql
as $$
declare
  v_cutoff timestamp;
begin
  if p_older_than_days is null or p_older_than_days < 1 then
    raise exception 'p_older_than_days must be at least 1 (got %)', p_older_than_days
      using errcode = '22023';
  end if;

  -- A deliberately low ceiling. This is not a bulk pipeline; it is a hand-run
  -- operator tool whose output somebody is expected to read before approving.
  -- 500 rows of ticket numbers is reviewable; 50,000 is not, and a limit that
  -- allows an unreviewable batch is an invitation to approve one.
  if p_batch_size < 1 or p_batch_size > 2000 then
    raise exception 'Batch size must be between 1 and 2000 (got %)', p_batch_size
      using errcode = '22023';
  end if;

  v_cutoff := (now() - make_interval(days => p_older_than_days))::timestamp;

  -- Selected once, into a temp table, so the report and the delete operate on
  -- exactly the same set. Re-running the predicate for the delete would let a
  -- ticket resolved between the two statements be removed without appearing in
  -- the output the operator approved.
  create temp table if not exists _purge_candidates (
    id uuid primary key
  ) on commit drop;
  delete from _purge_candidates;

  insert into _purge_candidates (id)
  select t.id
  from public.tickets t
  where t.status::text in ('RESOLVED', 'CLOSED')
    and t.resolved_at is not null
    and t.resolved_at < v_cutoff
  order by t.resolved_at
  limit p_batch_size;

  -- Gathered BEFORE the delete: after the cascade there is nothing left to read.
  create temp table if not exists _purge_report (
    ticket_id     uuid,
    ticket_number text,
    status        text,
    resolved_at   timestamp,
    storage_paths text[],
    comment_count integer,
    event_count   integer
  ) on commit drop;
  delete from _purge_report;

  insert into _purge_report
  select
    t.id,
    t.ticket_number,
    t.status::text,
    t.resolved_at,
    coalesce(
      array_agg(distinct a.storage_path) filter (where a.storage_path is not null),
      '{}'::text[]
    ),
    (select count(*)::int from public.ticket_comments c where c.ticket_id = t.id),
    (select count(*)::int from public.ticket_events e where e.ticket_id = t.id)
  from public.tickets t
  join _purge_candidates pc on pc.id = t.id
  left join public.ticket_attachments a on a.ticket_id = t.id
  group by t.id, t.ticket_number, t.status, t.resolved_at;

  if not p_dry_run then
    delete from public.tickets t
    using _purge_candidates pc
    where t.id = pc.id;
  end if;

  return query
    select
      r.ticket_id,
      r.ticket_number,
      r.status,
      r.resolved_at,
      r.storage_paths,
      r.comment_count,
      r.event_count,
      (not p_dry_run)
    from _purge_report r
    order by r.resolved_at;
end $$;

comment on function public.purge_resolved_tickets(integer, integer, boolean) is
  'DESTRUCTIVE. Deletes RESOLVED/CLOSED tickets whose resolved_at is older than '
  'p_older_than_days, cascading to attachments, comments, events, votes and '
  'ratings. Defaults to a DRY RUN. Returns the attachment storage keys it '
  'orphans so the caller can delete the objects - the database cannot. Use '
  'scripts/purge-resolved-tickets.mjs rather than calling this directly.';

revoke all on function public.purge_resolved_tickets(integer, integer, boolean) from public;
do $$
begin
  revoke all on function public.purge_resolved_tickets(integer, integer, boolean) from anon, authenticated;
exception
  when undefined_object then null;
end $$;


-- ------------------------------------------------------------
-- D. Index supporting the resolved-ticket purge
--
--    The predicate is `status in ('RESOLVED','CLOSED') and resolved_at < X`.
--    tickets_status_idx (00_schema.sql:274) leads on status alone, so it
--    cannot serve the range on resolved_at, and there is no index on
--    resolved_at at all.
--
--    Partial rather than plain: only rows in a terminal status with a
--    resolved_at are ever candidates, which is a fraction of the table and
--    keeps the index small on the table with the highest write rate after
--    notifications.
-- ------------------------------------------------------------

create index if not exists tickets_resolved_purge_idx
  on public.tickets (resolved_at)
  where status in ('RESOLVED', 'CLOSED') and resolved_at is not null;


-- ------------------------------------------------------------
-- E. Verification
--
--    A. The setting exists and defaults to false.
--
--         select require_email_verification from public.app_settings where id = 1;
--       Expected: false
--
--    B. A dry-run notification purge reports without deleting.
--
--         select * from public.purge_notifications_by_age(30);
--       Expected: deleted = 0, and candidates/oldest/newest describing the set.
--
--    C. A dry-run ticket purge reports without deleting, and returns paths.
--
--         select ticket_number, resolved_at, storage_paths, would_delete
--         from public.purge_resolved_tickets(365);
--       Expected: would_delete = false on every row.
--
--    D. Both purges refuse a missing or nonsensical age.
--
--         select * from public.purge_notifications_by_age(0);   -- should raise
--         select * from public.purge_resolved_tickets(null);    -- should raise
--
--    E. Neither client role can execute either purge.
--
--         select
--           has_function_privilege('anon',
--             'public.purge_notifications_by_age(integer,boolean,integer,integer,boolean)', 'execute'),
--           has_function_privilege('authenticated',
--             'public.purge_resolved_tickets(integer,integer,boolean)', 'execute');
--       Expected: false, false.
--
--    F. The purge index exists.
--
--         select indexname from pg_indexes
--         where tablename = 'tickets' and indexname = 'tickets_resolved_purge_idx';
-- ------------------------------------------------------------
