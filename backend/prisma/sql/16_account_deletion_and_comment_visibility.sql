-- ============================================================
-- 16. Account deletion retention and strict comment visibility
--
-- Run after 15_retention_tooling.sql. Historical reports/comments/events remain
-- attached to an anonymised inactive profile tombstone while the auth identity
-- is removed. This prevents personal profile data from surviving deletion while
-- preserving legitimate audit and dispute traceability.
-- ============================================================

-- The profile row is retained as a de-identified tombstone after auth.users is
-- deleted, so the original auth foreign key must no longer cascade/delete it.
alter table public.profiles
  drop constraint if exists profiles_id_fkey_auth_users;

-- Public comment reads are served only by approved, visible rows. The API is
-- still the security boundary; this partial index keeps the intended predicate
-- explicit and efficient for direct database-backed board queries.
create index if not exists idx_ticket_comments_public_visible
  on public.ticket_comments (ticket_id, created_at)
  where deleted_at is null
    and is_internal = false
    and moderation_status = 'APPROVED'
    and is_hidden = false;
