-- ============================================================
-- Portal identity: administrator-managed description.
--
-- Additive and idempotent. The registry, Prisma model and public settings
-- endpoint all derive their behaviour from this column once it is present.
-- ============================================================

alter table public.app_settings
  add column if not exists portal_description text not null default
    'Report campus issues to the Students'' Representative Council and track how they''re resolved.';

comment on column public.app_settings.portal_description is
  'Short public description shown in metadata and the maintenance screen.';

select column_name, data_type, column_default, is_nullable
from information_schema.columns
where table_schema = 'public'
  and table_name = 'app_settings'
  and column_name = 'portal_description';
