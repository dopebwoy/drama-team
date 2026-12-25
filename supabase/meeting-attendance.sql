begin;

create table if not exists public.meeting_sessions (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  status text not null default 'active'
    check (status in ('active', 'completed', 'archived')),
  constraint meeting_sessions_end_state_check
    check ((status = 'active' and ended_at is null) or (status <> 'active' and ended_at is not null))
);

create unique index if not exists meeting_sessions_one_active_idx
  on public.meeting_sessions ((status)) where status = 'active';
create index if not exists meeting_sessions_status_ended_at_idx
  on public.meeting_sessions (status, ended_at desc);

create table if not exists public.meeting_attendance (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.meeting_sessions (id) on delete cascade,
  device_id uuid not null,
  display_name text not null check (char_length(btrim(display_name)) between 1 and 80),
  role text not null check (role in ('umukomite', 'umufamiliye')),
  joined_at timestamptz not null default now(),
  left_at timestamptz,
  constraint meeting_attendance_time_order_check check (left_at is null or left_at >= joined_at)
);

create index if not exists meeting_attendance_session_joined_idx
  on public.meeting_attendance (session_id, joined_at, id);
create index if not exists meeting_attendance_device_joined_idx
  on public.meeting_attendance (device_id, joined_at desc);
create unique index if not exists meeting_attendance_one_open_device_idx
  on public.meeting_attendance (session_id, device_id) where left_at is null;

alter table public.meeting_sessions enable row level security;
alter table public.meeting_attendance enable row level security;
revoke all on public.meeting_sessions, public.meeting_attendance from public, anon, authenticated;
grant all on public.meeting_sessions, public.meeting_attendance to service_role;

drop policy if exists "Service role manages meeting sessions" on public.meeting_sessions;
create policy "Service role manages meeting sessions"
  on public.meeting_sessions for all to service_role using (true) with check (true);
drop policy if exists "Service role manages meeting attendance" on public.meeting_attendance;
create policy "Service role manages meeting attendance"
  on public.meeting_attendance for all to service_role using (true) with check (true);

create or replace function public.meeting_attendance_join(
  p_device_id uuid,
  p_display_name text,
  p_role text
)
returns table(session_id uuid, attendance_id uuid, joined_at timestamptz, started_at timestamptz)
language plpgsql
security definer
set search_path = pg_catalog, public
set row_security = off
as $$
#variable_conflict use_column
declare
  active_session public.meeting_sessions%rowtype;
  active_attendance public.meeting_attendance%rowtype;
  clean_name text := left(btrim(p_display_name), 80);
  clean_role text := case when p_role = 'umukomite' then 'umukomite' else 'umufamiliye' end;
begin
  if p_device_id is null or clean_name is null or clean_name = '' then
    raise exception 'A registered participant and display name are required.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('dtf-meeting-attendance', 0));
  update public.meeting_sessions as sessions set status = 'archived'
    where sessions.status = 'completed';
  select sessions.* into active_session
    from public.meeting_sessions as sessions
    where sessions.status = 'active'
    limit 1;
  if not found then
    insert into public.meeting_sessions (status) values ('active') returning * into active_session;
  end if;

  select attendance.* into active_attendance
    from public.meeting_attendance as attendance
    where attendance.session_id = active_session.id
      and attendance.device_id = p_device_id
      and attendance.left_at is null
    order by attendance.joined_at desc
    limit 1;
  if found then
    update public.meeting_attendance as attendance
      set display_name = clean_name, role = clean_role
      where attendance.id = active_attendance.id
      returning * into active_attendance;
  else
    insert into public.meeting_attendance (session_id, device_id, display_name, role)
      values (active_session.id, p_device_id, clean_name, clean_role)
      returning * into active_attendance;
  end if;

  return query select active_session.id, active_attendance.id, active_attendance.joined_at, active_session.started_at;
end;
$$;

create or replace function public.ensure_active_meeting_session()
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
set row_security = off
as $$
declare
  active_session_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('dtf-meeting-attendance', 0));
  update public.meeting_sessions set status = 'archived'
    where status = 'completed';
  select id into active_session_id from public.meeting_sessions where status = 'active' limit 1;
  if active_session_id is null then
    insert into public.meeting_sessions (status) values ('active') returning id into active_session_id;
  end if;
  return active_session_id;
end;
$$;

create or replace function public.meeting_attendance_leave(p_session_id uuid, p_device_id uuid)
returns table(session_id uuid, session_ended boolean)
language plpgsql
security definer
set search_path = pg_catalog, public
set row_security = off
as $$
#variable_conflict use_column
declare
  ended boolean := false;
begin
  if p_session_id is null or p_device_id is null then
    raise exception 'A meeting session and registered device are required.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('dtf-meeting-attendance', 0));
  update public.meeting_attendance as target_attendance
    set left_at = now()
    where target_attendance.id = (
      select attendance.id from public.meeting_attendance as attendance
      where attendance.session_id = p_session_id
        and attendance.device_id = p_device_id
        and attendance.left_at is null
      order by attendance.joined_at desc
      limit 1
    );
  if exists (
       select 1 from public.meeting_sessions as sessions
       where sessions.id = p_session_id and sessions.status = 'active'
     )
     and not exists (
       select 1 from public.meeting_attendance as attendance
       where attendance.session_id = p_session_id and attendance.left_at is null
     ) then
    update public.meeting_sessions as sessions set status = 'completed', ended_at = now()
      where sessions.id = p_session_id and sessions.status = 'active';
    ended := found;
  end if;
  return query select p_session_id, ended;
end;
$$;

create or replace function public.complete_active_meeting_session()
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
set row_security = off
as $$
declare
  active_session_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('dtf-meeting-attendance', 0));
  select id into active_session_id from public.meeting_sessions where status = 'active' limit 1;
  if active_session_id is not null then
    update public.meeting_attendance set left_at = now()
      where session_id = active_session_id and left_at is null;
    update public.meeting_sessions set status = 'completed', ended_at = now()
      where id = active_session_id and status = 'active';
  end if;
  return active_session_id;
end;
$$;

create or replace function public.archive_expired_meeting_sessions()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
set row_security = off
as $$
declare
  archived_count integer;
begin
  update public.meeting_sessions
    set status = 'archived'
    where status = 'completed' and ended_at <= now() - interval '24 hours';
  get diagnostics archived_count = row_count;
  return archived_count;
end;
$$;

revoke all on function public.meeting_attendance_join(uuid, text, text) from public, anon, authenticated;
revoke all on function public.ensure_active_meeting_session() from public, anon, authenticated;
revoke all on function public.meeting_attendance_leave(uuid, uuid) from public, anon, authenticated;
revoke all on function public.complete_active_meeting_session() from public, anon, authenticated;
revoke all on function public.archive_expired_meeting_sessions() from public, anon, authenticated;
grant execute on function public.meeting_attendance_join(uuid, text, text) to service_role;
grant execute on function public.ensure_active_meeting_session() to service_role;
grant execute on function public.meeting_attendance_leave(uuid, uuid) to service_role;
grant execute on function public.complete_active_meeting_session() to service_role;
grant execute on function public.archive_expired_meeting_sessions() to service_role;

commit;
