-- Run in the Supabase SQL Editor before enabling deleted-media archiving.
begin;

create table if not exists public.deleted_media_archive (
  id uuid primary key default gen_random_uuid(),
  media_type text not null check (media_type in ('photo', 'video')),
  original_id text not null,
  title text,
  group_title text,
  uploader_name text,
  deleted_by text,
  b2_media_key text,
  b2_thumb_key text,
  mime_type text,
  file_size bigint check (file_size is null or file_size >= 0),
  original_created_at timestamptz,
  deleted_at timestamptz not null default now(),
  constraint deleted_media_archive_has_file_key
    check (b2_media_key is not null or b2_thumb_key is not null or media_type = 'photo')
);

alter table if exists public.deleted_media_archive add column if not exists deleted_by text;

alter table public.deleted_media_archive enable row level security;
revoke all privileges on table public.deleted_media_archive from public, anon, authenticated;
grant all privileges on table public.deleted_media_archive to service_role;

create index if not exists deleted_media_archive_deleted_at_idx
  on public.deleted_media_archive (deleted_at desc);
create index if not exists deleted_media_archive_original_idx
  on public.deleted_media_archive (media_type, original_id);

commit;
