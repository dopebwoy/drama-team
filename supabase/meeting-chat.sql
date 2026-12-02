create table if not exists public.meeting_chat_messages (
  id uuid primary key default gen_random_uuid(),
  room_name text not null,
  sender_name text not null,
  sender_role text not null check (sender_role in ('umukomite', 'umufamiliye')),
  device_id uuid not null,
  message text not null check (char_length(message) between 1 and 500),
  created_at timestamptz not null default now()
);

create index if not exists meeting_chat_messages_room_created_idx
  on public.meeting_chat_messages (room_name, created_at, id);

alter table public.meeting_chat_messages enable row level security;
alter table public.meeting_chat_messages replica identity full;
revoke all privileges on table public.meeting_chat_messages from public, anon, authenticated;
grant select on table public.meeting_chat_messages to anon, authenticated;
grant all privileges on table public.meeting_chat_messages to service_role;

drop policy if exists "Public can read live meeting chat" on public.meeting_chat_messages;
create policy "Public can read live meeting chat"
  on public.meeting_chat_messages for select to anon, authenticated using (true);

create table if not exists public.deleted_meeting_chat_archive (
  id uuid primary key default gen_random_uuid(),
  original_message_id uuid not null unique,
  room_name text not null,
  sender_name text not null,
  sender_role text not null check (sender_role in ('umukomite', 'umufamiliye')),
  device_id uuid not null,
  message text not null,
  original_created_at timestamptz not null,
  deleted_by text not null,
  deleted_at timestamptz not null default now()
);

create index if not exists deleted_meeting_chat_archive_deleted_idx
  on public.deleted_meeting_chat_archive (deleted_at desc);

alter table public.deleted_meeting_chat_archive enable row level security;
revoke all privileges on table public.deleted_meeting_chat_archive from public, anon, authenticated;
grant all privileges on table public.deleted_meeting_chat_archive to service_role;

drop policy if exists "Service role only deleted meeting chat archive" on public.deleted_meeting_chat_archive;
create policy "Service role only deleted meeting chat archive"
  on public.deleted_meeting_chat_archive for all to service_role using (true) with check (true);

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'meeting_chat_messages'
     ) then
    alter publication supabase_realtime add table public.meeting_chat_messages;
  end if;
end
$$;
