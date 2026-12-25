import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import siteAdmin from '../netlify/functions/site-admin.mjs';

const deviceId = '123e4567-e89b-42d3-a456-426614174000';
const sessionId = '67ab89cd-0123-4ef5-89ab-cdef01234567';
const attendanceId = '89ab0123-cdef-4567-89ab-cdef01234567';
const deviceSecret = 'meeting-attendance-test-device-secret-32';

function signedDeviceToken() {
  const expires = String(Math.floor(Date.now() / 1000) + 3600);
  const signature = createHmac('sha256', deviceSecret).update(`${deviceId}.${expires}`).digest('base64url');
  return `${expires}.${signature}`;
}

test('signed attendance actions record a participant join and leave against the active session', async t => {
  const env = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    DEVICE_TOKEN_SECRET: process.env.DEVICE_TOKEN_SECRET
  };
  const previousFetch = globalThis.fetch;
  process.env.SUPABASE_URL = 'https://attendance-test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_attendance_test';
  process.env.DEVICE_TOKEN_SECRET = deviceSecret;
  const requests = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push({ url, init });
    if (url.pathname.endsWith('/site_settings')) return Response.json([{ value: false }]);
    if (url.pathname.endsWith('/device_registry')) return Response.json([{ is_blocked: false, is_banned_from_meet: false }]);
    if (url.pathname.endsWith('/rpc/meeting_attendance_join')) {
      return Response.json([{ session_id: sessionId, attendance_id: attendanceId, joined_at: '2026-12-23T08:30:00.000Z' }]);
    }
    if (url.pathname.endsWith('/rpc/meeting_attendance_leave')) {
      return Response.json([{ session_id: sessionId, session_ended: false }]);
    }
    if (url.pathname.endsWith('/site_activity_logs')) return new Response(null, { status: 204 });
    assert.fail(`Unexpected database request: ${init.method || 'GET'} ${url}`);
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
    for (const [key, value] of Object.entries({ SUPABASE_URL: env.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: env.SUPABASE_SERVICE_ROLE_KEY, DEVICE_TOKEN_SECRET: env.DEVICE_TOKEN_SECRET })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  const headers = {
    'Content-Type': 'application/json',
    'x-dtf-device-id': deviceId,
    'x-dtf-device-token': signedDeviceToken()
  };
  const join = await siteAdmin(new Request('https://site.example/.netlify/functions/site-admin', {
    method: 'POST', headers,
    body: JSON.stringify({ action: 'meeting-attendance-join', displayName: 'Aline', role: 'umufamiliye' })
  }));
  assert.equal(join.status, 200);
  assert.deepEqual(await join.json(), {
    ok: true, sessionId, attendanceId, joinedAt: '2026-12-23T08:30:00.000Z'
  });
  const joinBody = JSON.parse(requests.find(item => item.url.pathname.endsWith('/rpc/meeting_attendance_join')).init.body);
  assert.deepEqual(joinBody, { p_device_id: deviceId, p_display_name: 'Aline', p_role: 'umufamiliye' });

  const leave = await siteAdmin(new Request('https://site.example/.netlify/functions/site-admin', {
    method: 'POST', headers,
    body: JSON.stringify({ action: 'meeting-attendance-leave', sessionId })
  }));
  assert.deepEqual(await leave.json(), { ok: true, sessionEnded: false });
  const leaveBody = JSON.parse(requests.find(item => item.url.pathname.endsWith('/rpc/meeting_attendance_leave')).init.body);
  assert.deepEqual(leaveBody, { p_session_id: sessionId, p_device_id: deviceId });
});

test('meeting attendance migration and client surfaces support live sessions, public 24-hour summaries, and archived review', async () => {
  const [sql, meeting, token, status, manager, homepage, developer] = await Promise.all([
    readFile(new URL('../supabase/meeting-attendance.sql', import.meta.url), 'utf8'),
    readFile(new URL('../meeting.html', import.meta.url), 'utf8'),
    readFile(new URL('../netlify/functions/livekit-token.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../netlify/functions/livekit-status.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../umukomite.html', import.meta.url), 'utf8'),
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../dev-secret.html', import.meta.url), 'utf8')
  ]);
  assert.match(sql, /create table if not exists public\.meeting_sessions/i);
  assert.match(sql, /create table if not exists public\.meeting_attendance/i);
  assert.equal((sql.match(/#variable_conflict use_column/g) || []).length, 2);
  assert.match(sql, /attendance\.session_id = active_session\.id/i);
  assert.match(sql, /target_attendance\.id = \(/i);
  assert.match(sql, /interval '24 hours'/i);
  assert.match(meeting, /ConnectionQualityChanged/);
  assert.match(meeting, /30_000/);
  assert.match(meeting, /type: 'chat-message'/);
  assert.match(meeting, /showFloatingChatMessage\(sender, payload\.message\)/);
  assert.match(meeting, /meeting-attendance-join/);
  assert.match(meeting, /meeting-attendance-leave/);
  assert.match(meeting, /ConnectionQuality\.Poor, ConnectionQuality\.Lost/);
  assert.match(meeting, /VideoPresets\.h540/);
  assert.match(meeting, /echoCancellation: true/);
  assert.match(meeting, /simulcast: true/);
  assert.match(meeting, /dtx: true/);
  assert.match(token, /ttl: '60m'/);
  assert.match(status, /ensure_active_meeting_session/);
  assert.match(status, /archive_expired_meeting_sessions/);
  assert.match(manager, /Meeting Attendance/);
  assert.match(manager, /meeting-attendance-current/);
  assert.match(manager, /end_meeting/);
  assert.match(homepage, /meetingRecentAttendance/);
  assert.match(developer, /developer-meeting-archive/);
  assert.match(developer, /developer-clear-meeting-archive/);
});
