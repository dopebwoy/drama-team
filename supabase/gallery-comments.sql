-- Run in the Supabase SQL Editor to enable shared gallery group comments.
begin;

create table if not exists public.gallery_group_comments (
  id uuid primary key default gen_random_uuid(),
  group_title text not null,
  device_id uuid not null,
  author_name text not null default 'Member',
  comment_text text not null,
  created_at timestamptz not null default now(),
  parent_id uuid,
  updated_at timestamptz,
  constraint gallery_group_comments_parent_id_fkey
    foreign key (parent_id) references public.gallery_group_comments(id) on delete cascade,
  constraint gallery_group_comments_group_title_nonempty
    check (char_length(btrim(group_title)) between 1 and 255),
  constraint gallery_group_comments_group_title_normalized
    check (group_title = lower(btrim(group_title))),
  constraint gallery_group_comments_author_name_nonempty
    check (char_length(btrim(author_name)) between 1 and 80),
  constraint gallery_group_comments_text_nonempty
    check (char_length(btrim(comment_text)) between 1 and 1000)
);

-- Safe migration for tables created before replies and edit timestamps existed.
alter table public.gallery_group_comments
  add column if not exists parent_id uuid;
alter table public.gallery_group_comments
  add column if not exists updated_at timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.gallery_group_comments'::regclass
      and conname = 'gallery_group_comments_parent_id_fkey'
  ) then
    alter table public.gallery_group_comments
      add constraint gallery_group_comments_parent_id_fkey
      foreign key (parent_id) references public.gallery_group_comments(id) on delete cascade;
  end if;
end;
$$;

create index if not exists gallery_group_comments_group_created_at_idx
  on public.gallery_group_comments (group_title, created_at, id);
create index if not exists gallery_group_comments_parent_id_idx
  on public.gallery_group_comments (parent_id);

alter table public.gallery_group_comments enable row level security;
revoke all on public.gallery_group_comments from public, anon, authenticated;
grant all on public.gallery_group_comments to service_role;

drop policy if exists "Service role manages gallery group comments" on public.gallery_group_comments;
create policy "Service role manages gallery group comments"
  on public.gallery_group_comments for all
  to service_role
  using (true)
  with check (true);

create or replace function public.set_gallery_group_comment_updated_at()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists gallery_group_comments_set_updated_at on public.gallery_group_comments;
create trigger gallery_group_comments_set_updated_at
  before update of comment_text on public.gallery_group_comments
  for each row execute function public.set_gallery_group_comment_updated_at();

create or replace function public.gallery_group_comment_summary(p_group_title text default null)
returns table(group_title text, comment_count bigint)
language sql
stable
security definer
set search_path = pg_catalog, public
set row_security = off
as $$
  -- The table includes parent comments and replies, so count(*) is the full thread total.
  select comments.group_title, count(*)::bigint as comment_count
  from public.gallery_group_comments as comments
  where p_group_title is null or comments.group_title = lower(btrim(p_group_title))
  group by comments.group_title
  order by comments.group_title;
$$;

revoke all on function public.gallery_group_comment_summary(text) from public, anon, authenticated;
grant execute on function public.gallery_group_comment_summary(text) to service_role;

revoke all on function public.set_gallery_group_comment_updated_at() from public, anon, authenticated;
grant execute on function public.set_gallery_group_comment_updated_at() to service_role;

commit;
