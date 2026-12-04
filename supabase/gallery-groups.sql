-- Apply in the Supabase SQL Editor before deploying the grouped gallery.
-- Existing records keep a useful group name based on their current title/name.
begin;

alter table public.photos
  add column if not exists group_title text;

alter table public.videos
  add column if not exists group_title text;

update public.photos
set group_title = left(
  coalesce(
    nullif(btrim(group_title), ''),
    nullif(regexp_replace(coalesce(file_name, ''), '\.[^.]+$', ''), ''),
    'Previous uploads'
  ),
  255
)
where group_title is null or btrim(group_title) = '';

update public.videos
set group_title = left(
  coalesce(
    nullif(btrim(group_title), ''),
    nullif(btrim(title), ''),
    'Previous uploads'
  ),
  255
)
where group_title is null or btrim(group_title) = '';

alter table public.photos
  alter column group_title set not null;

alter table public.videos
  alter column group_title set not null;

alter table public.photos
  drop constraint if exists photos_group_title_nonempty;
alter table public.photos
  add constraint photos_group_title_nonempty
  check (char_length(btrim(group_title)) between 1 and 255);

alter table public.videos
  drop constraint if exists videos_group_title_nonempty;
alter table public.videos
  add constraint videos_group_title_nonempty
  check (char_length(btrim(group_title)) between 1 and 255);

create index if not exists photos_group_title_created_at_idx
  on public.photos (group_title, created_at desc);
create index if not exists videos_group_title_created_at_idx
  on public.videos (group_title, created_at desc);

create or replace function public.rename_gallery_group(p_old_title text, p_new_title text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  renamed_photos integer;
  renamed_videos integer;
  clean_old_title text := btrim(p_old_title);
  clean_new_title text := btrim(p_new_title);
begin
  if clean_old_title is null or char_length(clean_old_title) not between 1 and 255 then
    raise exception 'Choose a valid existing group title.' using errcode = '22023';
  end if;
  if clean_new_title is null or char_length(clean_new_title) not between 1 and 255 then
    raise exception 'The new group title must contain 1 to 255 characters.' using errcode = '22023';
  end if;

  update public.photos
  set group_title = clean_new_title
  where lower(btrim(group_title)) = lower(clean_old_title);
  get diagnostics renamed_photos = row_count;

  update public.videos
  set group_title = clean_new_title
  where lower(btrim(group_title)) = lower(clean_old_title);
  get diagnostics renamed_videos = row_count;

  return jsonb_build_object('photos', renamed_photos, 'videos', renamed_videos);
end;
$$;

revoke all on function public.rename_gallery_group(text, text) from public, anon, authenticated;
grant execute on function public.rename_gallery_group(text, text) to service_role;

drop policy if exists "Public can add videos" on public.videos;
create policy "Public can add videos"
  on public.videos for insert
  to anon, authenticated
  with check (
    length(title) between 1 and 255
    and char_length(btrim(group_title)) between 1 and 255
    and file_key like 'videos/%'
    and (file_hash is null or file_hash ~ '^[0-9a-f]{64}$')
    and (thumbnail_path is null or thumbnail_path like 'video-thumbnails/%')
  );

commit;
