-- =====================================================================
-- 3DSTL: private tools — only the people the admin adds can open them
-- (first tool: the separator editor, /private/separators)
--
-- Run once in Supabase → SQL Editor. Safe to run again.
-- Same rule as the rest of the site: RLS on with no policies, so only the
-- backend (service role) can read or change this table.
-- =====================================================================

create table if not exists public.special_access (
  id           bigint generated always as identity primary key,
  feature      text        not null,                 -- e.g. 'separators'
  email        text        not null,                 -- always stored in lower case
  user_id      uuid        references auth.users(id) on delete set null, -- filled in when that person opens the tool
  note         text,                                 -- who this is (for you)
  added_by     uuid        references auth.users(id) on delete set null,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  constraint special_access_email_lower check (email = lower(email)),
  constraint special_access_unique unique (feature, email)
);

create index if not exists special_access_user_idx on public.special_access (feature, user_id);

alter table public.special_access enable row level security;
revoke all on public.special_access from anon, authenticated;
grant all on public.special_access to service_role;
