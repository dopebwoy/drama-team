-- Run in the Supabase SQL Editor after the base gallery tables are installed.
begin;

create table if not exists public.gallery_group_likes (
  id uuid primary key default gen_random_uuid(),
  group_title text not null,
  device_id uuid not null,
  created_at timestamptz not null default now(),
  constraint gallery_group_likes_group_title_nonempty
    check (char_length(btrim(group_title)) between 1 and 255),
  constraint gallery_group_likes_group_title_normalized
    check (group_title = lower(btrim(group_title))),
  constraint gallery_group_likes_group_device_unique
    unique (group_title, device_id)
);

-- Older installs may have created device_id as text. Browser device IDs are
-- UUIDs, so normalize that column before installing the UUID RPC signatures.
do $$
declare
  current_device_id_type text;
begin
  select udt_name into current_device_id_type
  from information_schema.columns
  where table_schema = 'public'
    and table_name = 'gallery_group_likes'
    and column_name = 'device_id';

  if current_device_id_type is not null and current_device_id_type <> 'uuid' then
    alter table public.gallery_group_likes
      alter column device_id type uuid using device_id::uuid;
  end if;
end;
$$;

create index if not exists gallery_group_likes_group_created_at_idx
  on public.gallery_group_likes (group_title, created_at desc);

alter table public.gallery_group_likes enable row level security;
revoke all on public.gallery_group_likes from public, anon, authenticated;
grant all on public.gallery_group_likes to service_role;

drop policy if exists "Service role manages gallery group likes" on public.gallery_group_likes;
create policy "Service role manages gallery group likes"
  on public.gallery_group_likes for all
  to service_role
  using (true)
  with check (true);

create table if not exists public.site_activity_logs (
  id uuid primary key default gen_random_uuid(),
  device_id uuid,
  actor_name text not null default 'Visitor',
  action_type text not null,
  target_detail text not null default '',
  page_path text not null default '/store.html',
  created_at timestamptz not null default now()
);

create index if not exists site_activity_logs_created_at_idx
  on public.site_activity_logs (created_at desc);
create index if not exists site_activity_logs_action_created_at_idx
  on public.site_activity_logs (action_type, created_at desc);

alter table public.site_activity_logs enable row level security;
revoke all on public.site_activity_logs from public, anon, authenticated;
grant all on public.site_activity_logs to service_role;

drop policy if exists "Service role manages site activity logs" on public.site_activity_logs;
create policy "Service role manages site activity logs"
  on public.site_activity_logs for all
  to service_role
  using (true)
  with check (true);

-- Remove legacy text overloads so PostgREST resolves calls to the UUID version.
drop function if exists public.gallery_group_like_summary(text);
drop function if exists public.toggle_gallery_group_like(text, text);

create or replace function public.gallery_group_like_summary(p_device_id uuid)
returns table(group_title text, like_count bigint, liked_by_device boolean)
language sql
stable
security definer
set search_path = pg_catalog, public
set row_security = off
as $$
  select
    likes.group_title,
    count(*)::bigint as like_count,
    bool_or(likes.device_id = p_device_id) as liked_by_device
  from public.gallery_group_likes as likes
  group by likes.group_title
  order by likes.group_title;
$$;

revoke all on function public.gallery_group_like_summary(uuid) from public, anon, authenticated;
grant execute on function public.gallery_group_like_summary(uuid) to service_role;

create or replace function public.toggle_gallery_group_like(p_group_title text, p_device_id uuid)
returns table(group_title text, liked boolean, like_count bigint)
language plpgsql
security definer
set search_path = pg_catalog, public
set row_security = off
as $$
#variable_conflict use_column
declare
  clean_title text := lower(btrim(p_group_title));
  now_liked boolean;
  changed_rows integer;
begin
  if clean_title is null or char_length(clean_title) not between 1 and 255 then
    raise exception 'Choose a valid gallery group.' using errcode = '22023';
  end if;
  if p_device_id is null then
    raise exception 'A registered device is required.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(clean_title || ':' || p_device_id::text, 0));

  if exists (
    select 1 from public.gallery_group_likes as likes
    where likes.group_title = clean_title and likes.device_id = p_device_id
  ) then
    delete from public.gallery_group_likes as likes
    where likes.group_title = clean_title and likes.device_id = p_device_id;
    now_liked := false;
  else
    insert into public.gallery_group_likes (group_title, device_id)
    values (clean_title, p_device_id)
    on conflict on constraint gallery_group_likes_group_device_unique do nothing;
    get diagnostics changed_rows = row_count;
    now_liked := changed_rows > 0;
  end if;

  return query
  select clean_title, now_liked, count(*)::bigint
  from public.gallery_group_likes as likes
  where likes.group_title = clean_title;
end;
$$;

revoke all on function public.toggle_gallery_group_like(text, uuid) from public, anon, authenticated;
grant execute on function public.toggle_gallery_group_like(text, uuid) to service_role;

commit;
