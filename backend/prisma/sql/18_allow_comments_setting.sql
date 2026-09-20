-- ============================================================
-- 18. Portal-wide comment switch.
--
-- Additive and idempotent. When off, students cannot post comments; SRC reps
-- still can. Enforced in backend/src/routes/ticketRoutes.js. Defaults on so a
-- settings read failure never silently mutes discussion.
-- Run after 17_portal_description.sql.
-- ============================================================

alter table public.app_settings
  add column if not exists allow_comments boolean not null default true;

comment on column public.app_settings.allow_comments is
  'When false, only staff may post ticket comments. Enforced server-side.';

select column_name, data_type, column_default, is_nullable
from information_schema.columns
where table_schema = 'public'
  and table_name = 'app_settings'
  and column_name = 'allow_comments';
