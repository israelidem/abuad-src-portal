-- ============================================================
-- 12. DEV role + comment soft delete
--
-- Two changes that arrived together because both touch permission
-- surfaces, and applying them separately would leave the database in a
-- state where the API and the schema disagree about who may do what.
--
--   A. `UserRole.DEV` — the software maintainer, ranked above SUPER_ADMIN
--      and deliberately unmanageable from the portal.
--   B. `ticket_comments.deleted_at` / `deleted_by` — soft delete, so a
--      removed comment stays auditable and the moderation trail hanging
--      off it survives.
--
-- RUN ORDER: after 11_feedback_and_ratings.sql.
--
-- IMPORTANT — read before pasting into the Supabase SQL editor:
--   `ALTER TYPE ... ADD VALUE` cannot run inside a transaction block in
--   PostgreSQL < 12 and, more importantly here, the new enum label is not
--   usable by later statements in the *same* transaction. The Supabase
--   editor wraps a pasted script in one transaction, so section 1 must be
--   executed on its own before the rest. `scripts/apply-sql.mjs` sends
--   statements individually and already does the right thing:
--
--     node scripts/apply-sql.mjs prisma/sql/12_dev_role_and_comment_lifecycle.sql
--
--   This is the same trap documented in 03_add_department_changed_event.sql
--   and 07_signup_control.sql.
-- ============================================================


-- ------------------------------------------------------------
-- 1. UserRole.DEV
--
--    IF NOT EXISTS so re-running the migration is safe. Enum labels
--    cannot be removed in PostgreSQL, which is a further reason to add
--    exactly one and get the name right.
-- ------------------------------------------------------------

alter type "UserRole" add value if not exists 'DEV';


-- ------------------------------------------------------------
-- 2. SQL authorisation helpers
--
--    These are the RLS safety net, not the primary control — Prisma
--    connects as the table owner and bypasses RLS entirely (see the note
--    in 06_security_hardening.sql). They still have to agree with the
--    Express middleware, because the moment they don't, a direct client
--    session gets a different answer from the API and the difference is
--    the vulnerability.
--
--    DEV is added to both. A role that outranks SUPER_ADMIN but is denied
--    what SUPER_ADMIN is allowed would be a privilege *inversion*.
-- ------------------------------------------------------------

create or replace function public.is_staff()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid()
      and is_active = true
      and role::text in ('REP', 'ADMIN', 'SUPER_ADMIN', 'DEV')
  );
$$;

create or replace function public.is_super_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid()
      and is_active = true
      and role::text in ('SUPER_ADMIN', 'DEV')
  );
$$;


-- ------------------------------------------------------------
-- 2b. Database-level protection for DEV accounts
--
--     This is the rule the role exists for: a super admin can do
--     everything a DEV can, but cannot deactivate, demote or delete a DEV.
--
--     The API enforces it in canManageAccount (config/roles.js), and that
--     is the layer that actually runs on every request. These triggers
--     close the gap the API cannot cover: a direct psql session, an edit
--     from the Supabase dashboard, a script written in a hurry, or a future
--     endpoint that forgets to call the check. Prisma connects as the table
--     owner and bypasses RLS, so a policy could not express this — only a
--     trigger runs on the owner's writes too.
--
--     The rule is deliberately narrow. It does not freeze a DEV row; it
--     blocks the three changes that would strip the protection itself:
--     demotion, deactivation and deletion. Renaming a DEV, changing its
--     department or updating its avatar are all still ordinary updates.
--
--     Demotion is blocked as well as deactivation because protecting only
--     deactivation would be theatre: demote the DEV to STUDENT first, and
--     the deactivation is then permitted.
--
--     THE ESCAPE HATCH, AND WHY IT IS NOT A HOLE
--
--     A DEV may manage another DEV — equal rank, the same rule that already
--     lets one super admin demote another, and without it a stale DEV
--     account could never be retired. The trigger cannot work that out for
--     itself: `auth.uid()` is null on the Prisma connection, so the trigger
--     has no idea who the actor is.
--
--     So the API says so explicitly. `app.dev_override` is set with
--     `set_config(..., true)` — transaction-local — on the one code path
--     that has already passed canManageAccount with a DEV actor. Being
--     transaction-local is the important part: it cannot leak to the next
--     request that borrows the same pooled connection, which a session-level
--     SET would.
--
--     A superuser session is also exempt, because the account has to be
--     recoverable by whoever administers the database — a lost DEV login
--     must not be an unfixable state.
-- ------------------------------------------------------------

create or replace function public.dev_override_active()
returns boolean
language plpgsql
stable
as $$
begin
  -- current_setting(..., true) returns null instead of raising when the GUC
  -- was never set, which is the normal case for every other request.
  return coalesce(current_setting('app.dev_override', true), '') = 'on'
     or coalesce((select usesuper from pg_user where usename = current_user), false);
end $$;

create or replace function public.protect_dev_accounts()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Only DEV rows are protected. Note this tests OLD: promoting somebody
  -- *to* DEV is a grant, governed by canGrantRole, not by this trigger.
  if old.role::text <> 'DEV' then
    return new;
  end if;

  if public.dev_override_active() then
    return new;
  end if;

  if new.role::text <> old.role::text then
    raise exception 'A DEV account cannot be demoted through the application.'
      using errcode = 'insufficient_privilege';
  end if;

  if old.is_active = true and new.is_active = false then
    raise exception 'A DEV account cannot be deactivated through the application.'
      using errcode = 'insufficient_privilege';
  end if;

  return new;
end $$;

drop trigger if exists trg_protect_dev_accounts on public.profiles;
create trigger trg_protect_dev_accounts
  before update on public.profiles
  for each row
  execute function public.protect_dev_accounts();

-- Deletion is a separate trigger: BEFORE DELETE has no `new` row, so the
-- comparisons above are not available.
create or replace function public.protect_dev_deletion()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.role::text = 'DEV' and not public.dev_override_active() then
    raise exception 'A DEV account cannot be deleted through the application.'
      using errcode = 'insufficient_privilege';
  end if;
  return old;
end $$;

drop trigger if exists trg_protect_dev_deletion on public.profiles;
create trigger trg_protect_dev_deletion
  before delete on public.profiles
  for each row
  execute function public.protect_dev_deletion();


-- ------------------------------------------------------------
-- 2c. Matric number uniqueness
--
--     Folded in from the superseded prisma/migrations/05_dev_role.sql,
--     which carried a second, conflicting copy of the DEV role. Keeping
--     two files that both define the same role is how they drift, and the
--     older copy had no transaction-local escape hatch — applying it after
--     this file would have blocked the legitimate DEV-manages-DEV path at
--     the database while the API still allowed it.
--
--     `profiles_matric_number_key` already exists from the Prisma schema
--     (@unique); asserted here only so this file documents the whole
--     picture, and `if not exists` makes it a no-op.
-- ------------------------------------------------------------

create unique index if not exists profiles_matric_number_key
  on public.profiles (matric_number)
  where matric_number is not null;

-- A trailing-space or case-variant matric number is the same number. The
-- API normalises before insert; this makes the guarantee independent of
-- which code path did the writing.
create unique index if not exists profiles_matric_number_normalised_key
  on public.profiles (upper(btrim(matric_number)))
  where matric_number is not null;


-- ------------------------------------------------------------
-- 3. Comment soft delete columns
-- ------------------------------------------------------------

alter table public.ticket_comments
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by uuid;

-- SetNull, not Cascade. Deleting the account of whoever removed a comment
-- must not resurrect the comment, and must not erase the comment either.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'ticket_comments_deleted_by_fkey'
  ) then
    alter table public.ticket_comments
      add constraint ticket_comments_deleted_by_fkey
      foreign key (deleted_by) references public.profiles(id) on delete set null;
  end if;
end $$;

-- Both columns are set together or neither is. A row with `deleted_at` and
-- no `deleted_by` cannot answer "who removed this", which is the only
-- reason to keep the row at all. NULL deleted_by is still permitted *after*
-- the FK above nulls it on account deletion, so the check is one-directional:
-- a deleter without a timestamp is the impossible state.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'ticket_comments_delete_consistency'
  ) then
    alter table public.ticket_comments
      add constraint ticket_comments_delete_consistency
      check (deleted_by is null or deleted_at is not null);
  end if;
end $$;

-- Partial index: the thread read filters `deleted_at is null` on every
-- page view, and the overwhelming majority of rows match. A partial index
-- keeps it small enough to stay in cache.
create index if not exists ticket_comments_active_idx
  on public.ticket_comments (ticket_id, created_at)
  where deleted_at is null;


-- ------------------------------------------------------------
-- 4. Keep tickets.comment_count honest under soft delete
--
--    The existing trigger (01_post_migration.sql) counts INSERT and
--    DELETE. A soft delete is an UPDATE, so without this change removing
--    a comment would leave the ticket claiming a comment that the thread
--    no longer shows — the counter on the issue board would drift upward
--    and never come back down.
--
--    Written as a transition test rather than "is it deleted now", so an
--    unrelated UPDATE (an edit, a moderation decision) does not decrement
--    the counter a second time.
-- ------------------------------------------------------------

create or replace function public.sync_ticket_comment_count()
returns trigger
language plpgsql
as $$
begin
  -- Internal staff notes don't count toward the public tally
  if tg_op = 'INSERT' then
    if new.is_internal = false and new.deleted_at is null then
      update public.tickets set comment_count = comment_count + 1 where id = new.ticket_id;
    end if;

  elsif tg_op = 'DELETE' then
    if old.is_internal = false and old.deleted_at is null then
      update public.tickets set comment_count = greatest(comment_count - 1, 0) where id = old.ticket_id;
    end if;

  elsif tg_op = 'UPDATE' then
    -- Soft delete: visible -> removed
    if old.deleted_at is null and new.deleted_at is not null and new.is_internal = false then
      update public.tickets set comment_count = greatest(comment_count - 1, 0) where id = new.ticket_id;

    -- Restore: removed -> visible. Not currently reachable from the API,
    -- but the trigger has to be symmetric or a future restore path
    -- silently under-counts.
    elsif old.deleted_at is not null and new.deleted_at is null and new.is_internal = false then
      update public.tickets set comment_count = comment_count + 1 where id = new.ticket_id;

    -- A comment promoted to / demoted from an internal note while visible.
    elsif old.deleted_at is null and new.deleted_at is null
          and old.is_internal is distinct from new.is_internal then
      if new.is_internal = true then
        update public.tickets set comment_count = greatest(comment_count - 1, 0) where id = new.ticket_id;
      else
        update public.tickets set comment_count = comment_count + 1 where id = new.ticket_id;
      end if;
    end if;
  end if;

  return null;
end;
$$;

drop trigger if exists trg_ticket_comments_count on public.ticket_comments;
create trigger trg_ticket_comments_count
  after insert or delete or update on public.ticket_comments
  for each row execute function public.sync_ticket_comment_count();

-- One-off reconciliation. Any drift that predates this migration (a hard
-- delete that raced the old trigger, a direct SQL insert) is corrected
-- here so the counter starts from a known-true value.
update public.tickets t
set comment_count = sub.n
from (
  select tk.id, count(c.id) as n
  from public.tickets tk
  left join public.ticket_comments c
    on c.ticket_id = tk.id
   and c.is_internal = false
   and c.deleted_at is null
  group by tk.id
) sub
where t.id = sub.id
  and t.comment_count <> sub.n;


-- ------------------------------------------------------------
-- 5. moderation_actions: allow the DELETED / RESTORED verbs
--
--    A soft delete is a moderation event and belongs in the same trail as
--    approve/reject, or the history of a comment has a hole in it exactly
--    where the most consequential action happened.
-- ------------------------------------------------------------

alter table public.moderation_actions
  drop constraint if exists moderation_actions_action_check;

alter table public.moderation_actions
  add constraint moderation_actions_action_check
  check (action in (
    'AUTO_FLAGGED',
    'APPROVED',
    'REJECTED',
    'RESOLVED',
    'HIDDEN',
    'UNHIDDEN',
    'DELETED',
    'RESTORED'
  ));


-- ------------------------------------------------------------
-- 6. Client-side privilege revocation
--
--    Migration 06 established the rule: anything that decides visibility
--    or permission is writable by the API only, never by a browser
--    holding the anon key.
--
--    `deleted_at` is now such a column. If `authenticated` could set it,
--    the 30-minute deletion window would be advisory — a student could
--    remove a two-week-old comment, or someone else's, straight from
--    devtools. And if they could *clear* it, they could restore a comment
--    staff had removed.
--
--    Note the DELETE policy from 06_security_hardening.sql is also
--    dropped: with soft delete as the supported path, leaving a row-level
--    hard delete open to the author would let them destroy the audit trail
--    the soft delete exists to keep, and bypass the time limit by removing
--    the row instead of marking it.
-- ------------------------------------------------------------

revoke update (deleted_at, deleted_by)
  on public.ticket_comments from anon, authenticated;

drop policy if exists ticket_comments_delete_own_or_staff on public.ticket_comments;

-- Reads must not surface removed comments to a direct client session
-- either. Recreated rather than altered because Postgres has no
-- "ALTER POLICY ... ADD condition".
drop policy if exists ticket_comments_select on public.ticket_comments;
create policy ticket_comments_select on public.ticket_comments
  for select using (
    deleted_at is null
    and (
      (is_internal = false and exists (
        select 1 from public.tickets t
        where t.id = ticket_id
          and ((t.is_public = true and t.is_flagged = false)
               or t.author_id = auth.uid()
               or t.assigned_to_id = auth.uid())
      ))
      or public.is_staff()
    )
  );


-- ------------------------------------------------------------
-- 7. Verification
--
--    RAISE NOTICE rather than an exception, matching 08: a verification
--    failure should be readable in the output without rolling back the
--    columns that did apply.
-- ------------------------------------------------------------

do $$
declare
  has_dev boolean;
  has_deleted_at boolean;
  has_update_trigger boolean;
  has_dev_guards boolean;
  super_admin_sees_dev boolean;
begin
  select exists (
    select 1 from pg_enum e
    join pg_type t on t.oid = e.enumtypid
    where t.typname = 'UserRole' and e.enumlabel = 'DEV'
  ) into has_dev;

  select exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'ticket_comments'
      and column_name = 'deleted_at'
  ) into has_deleted_at;

  select exists (
    select 1 from pg_trigger
    where tgname = 'trg_ticket_comments_count'
      and tgtype & 16 = 16 -- UPDATE bit
  ) into has_update_trigger;

  -- Both DEV protection triggers, not just one: deletion is guarded
  -- separately from update, and having only the update trigger would leave
  -- "delete the row" as an unguarded way to remove the account.
  select count(*) = 2 from pg_trigger
    where tgname in ('trg_protect_dev_accounts', 'trg_protect_dev_deletion')
    into has_dev_guards;

  /*
   * The privilege-inversion check, asserted rather than assumed.
   *
   * is_super_admin() must answer true for DEV. If some later re-run of 04
   * or 06 replaced these helpers with a copy that omits DEV, everything
   * would still *work* — the API would keep authorising DEV — and the only
   * symptom would be a direct client session silently getting different
   * answers from the API. That is the failure this line is here to catch,
   * because it is invisible otherwise.
   *
   * Read straight from the function body, since there is no DEV session to
   * test with at migration time.
   */
  select pg_get_functiondef(p.oid) like '%DEV%'
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'is_super_admin'
    into super_admin_sees_dev;

  raise notice 'UserRole.DEV present: %', has_dev;
  raise notice 'ticket_comments.deleted_at present: %', has_deleted_at;
  raise notice 'comment count trigger fires on UPDATE: %', has_update_trigger;
  raise notice 'DEV protection triggers installed (both): %', has_dev_guards;
  raise notice 'is_super_admin() admits DEV: %', coalesce(super_admin_sees_dev, false);

  if not (has_dev and has_deleted_at and has_update_trigger and has_dev_guards
          and coalesce(super_admin_sees_dev, false)) then
    raise notice '*** MIGRATION 12 INCOMPLETE — re-read the header note about transactions. ***';
  end if;
end $$;


-- ------------------------------------------------------------
-- 8. Creating the first DEV account — run manually, once, by hand.
--
--    Deliberately left commented out, and it has to be done here at least
--    once because of the bootstrap problem: the API will not grant DEV to
--    anyone who is not already a DEV (canGrantRole), so with no DEV in the
--    table there is no way to make the first one through the portal. That
--    is the point rather than a limitation — the recovery account cannot be
--    minted by whoever has taken over the admin screens.
--
--    Once one DEV exists, a DEV *can* create or promote another through the
--    normal admin UI, and only a DEV can. Everyone else, super admins
--    included, is refused by canGrantRole.
--
--    Replace the address and run it yourself:
--
--      update public.profiles set role = 'DEV'
--      where email = 'you@example.com';
--
--    To confirm:
--
--      select email, role, is_active from public.profiles where role = 'DEV';
--
--    To confirm the protection is live, as a non-superuser role. Both of
--    these must raise insufficient_privilege:
--
--      update public.profiles set is_active = false where role = 'DEV';
--      update public.profiles set role = 'STUDENT' where role = 'DEV';
-- ------------------------------------------------------------
