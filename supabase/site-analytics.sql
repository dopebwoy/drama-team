begin;

create table if not exists public.device_sessions (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null,
  display_name text not null check (char_length(btrim(display_name)) between 1 and 80),
  page_path text not null default '/',
  entered_at timestamptz not null default now(),
  last_ping_at timestamptz not null default now(),
  left_at timestamptz,
  duration_seconds integer not null default 0 check (duration_seconds >= 0),
  constraint device_sessions_time_order_check check (left_at is null or left_at >= entered_at),
  constraint device_sessions_ping_order_check check (last_ping_at >= entered_at)
);

create index if not exists device_sessions_entered_at_idx
  on public.device_sessions (entered_at desc);
create index if not exists device_sessions_device_entered_idx
  on public.device_sessions (device_id, entered_at desc);
create index if not exists device_sessions_active_ping_idx
  on public.device_sessions (last_ping_at desc) where left_at is null;

create table if not exists public.site_activity_logs (
  id uuid primary key default gen_random_uuid(),
  device_id uuid,
  actor_name text not null default 'Visitor' check (char_length(actor_name) <= 80),
  action_type text not null check (char_length(btrim(action_type)) between 1 and 100),
  target_detail text not null default '' check (char_length(target_detail) <= 1000),
  page_path text not null default '/' check (char_length(page_path) <= 255),
  created_at timestamptz not null default now()
);

alter table public.device_sessions
  add column if not exists location_label text;

create index if not exists site_activity_logs_created_idx
  on public.site_activity_logs (created_at desc);
create index if not exists site_activity_logs_action_created_idx
  on public.site_activity_logs (action_type, created_at desc);
create index if not exists site_activity_logs_device_created_idx
  on public.site_activity_logs (device_id, created_at desc);

alter table public.device_sessions enable row level security;
alter table public.site_activity_logs enable row level security;
revoke all on public.device_sessions, public.site_activity_logs from public, anon, authenticated;
grant all on public.device_sessions, public.site_activity_logs to service_role;

drop policy if exists "Service role manages device sessions" on public.device_sessions;
create policy "Service role manages device sessions"
  on public.device_sessions for all to service_role using (true) with check (true);
drop policy if exists "Service role manages site activity logs" on public.site_activity_logs;
create policy "Service role manages site activity logs"
  on public.site_activity_logs for all to service_role using (true) with check (true);

-- Preserve entries created by the original gallery-likes migration.
do $$
begin
  if to_regclass('public.site_activity_log') is not null then
    execute $copy$
      insert into public.site_activity_logs (id, device_id, actor_name, action_type, target_detail, page_path, created_at)
      select id,
        device_id,
        coalesce(nullif(details->>'actor_name', ''), 'Visitor'),
        coalesce(nullif(action, ''), 'Site Activity'),
        coalesce(nullif(details->>'group_title', ''), details::text),
        case when action like 'gallery_%' then '/store.html' else '/' end,
        created_at
      from public.site_activity_log
      on conflict (id) do nothing
    $copy$;
  end if;
end
$$;

-- Keep the uploader identity on new gallery rows so the insert trigger can audit completed uploads.
do $$
begin
  if to_regclass('public.photos') is not null then
    execute 'alter table public.photos add column if not exists uploader_device_id uuid';
    execute 'alter table public.photos add column if not exists uploader_display_name text';
  end if;
  if to_regclass('public.videos') is not null then
    execute 'alter table public.videos add column if not exists uploader_device_id uuid';
    execute 'alter table public.videos add column if not exists uploader_display_name text';
  end if;
end
$$;

create or replace function public.log_gallery_media_upload()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
set row_security = off
as $$
declare
  record_data jsonb := to_jsonb(new);
  upload_device_id uuid;
  upload_name text;
  media_title text;
  group_name text;
begin
  begin
    upload_device_id := nullif(record_data->>'uploader_device_id', '')::uuid;
  exception when invalid_text_representation then
    upload_device_id := null;
  end;
  upload_name := left(btrim(coalesce(record_data->>'uploader_display_name', record_data->>'uploaded_by', '')), 80);
  media_title := left(btrim(coalesce(record_data->>'title', record_data->>'file_name', 'Untitled media')), 255);
  group_name := left(btrim(coalesce(record_data->>'group_title', '')), 255);

  if upload_name = '' and upload_device_id is not null then
    select session.display_name into upload_name
      from public.device_sessions as session
      where session.device_id = upload_device_id
        and session.left_at is null
        and session.last_ping_at > now() - interval '2 minutes'
      order by session.last_ping_at desc
      limit 1;
  end if;

  insert into public.site_activity_logs (device_id, actor_name, action_type, target_detail, page_path)
  values (
    upload_device_id,
    coalesce(nullif(upload_name, ''), 'Gallery uploader'),
    case when tg_table_name = 'videos' then 'Uploaded Video' else 'Uploaded Photo' end,
    concat(media_title, case when group_name = '' then '' else ' · ' || group_name end),
    '/store.html'
  );
  return new;
end;
$$;

do $$
begin
  if to_regclass('public.photos') is not null then
    execute 'drop trigger if exists photos_site_activity_insert on public.photos';
    execute 'create trigger photos_site_activity_insert after insert on public.photos for each row execute function public.log_gallery_media_upload()';
  end if;
  if to_regclass('public.videos') is not null then
    execute 'drop trigger if exists videos_site_activity_insert on public.videos';
    execute 'create trigger videos_site_activity_insert after insert on public.videos for each row execute function public.log_gallery_media_upload()';
  end if;
end
$$;

revoke all on function public.log_gallery_media_upload() from public, anon, authenticated;
grant execute on function public.log_gallery_media_upload() to service_role;

commit;
