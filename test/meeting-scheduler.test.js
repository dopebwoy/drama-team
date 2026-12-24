import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { RoomServiceClient } from 'livekit-server-sdk';
import siteAdmin from '../netlify/functions/site-admin.mjs';
import livekitStatus from '../netlify/functions/livekit-status.mjs';
import { createManagerSession } from '../netlify/manager-session.mjs';
import { readFile } from 'node:fs/promises';

const envKeys = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'LIVEKIT_ROOM_NAME', 'MANAGER_SESSION_SECRET'];
const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const originalMethods = {};
let setting;
let participants;
let cancelDuringExtension;

for (const method of ['listRooms', 'listParticipants']) originalMethods[method] = RoomServiceClient.prototype[method];

beforeEach(() => {
  process.env.SUPABASE_URL = 'https://scheduler-test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'scheduler-test-service-key';
  process.env.LIVEKIT_URL = 'wss://scheduler-test.livekit.cloud';
  process.env.LIVEKIT_API_KEY = 'scheduler-livekit-key';
  process.env.LIVEKIT_API_SECRET = 'scheduler-livekit-secret';
  process.env.LIVEKIT_ROOM_NAME = 'scheduler-room';
  process.env.MANAGER_SESSION_SECRET = 'meeting-scheduler-manager-session-secret';
  setting = null;
  participants = [];
  cancelDuringExtension = false;
  RoomServiceClient.prototype.listRooms = async () => participants.length ? [{ name: 'scheduler-room' }] : [];
  RoomServiceClient.prototype.listParticipants = async () => participants;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/rpc/ensure_active_meeting_session')) return json(participants.length ? '67ab89cd-0123-4ef5-89ab-cdef01234567' : null);
    if (url.pathname.endsWith('/rpc/complete_active_meeting_session')) return json(null);
    if (url.pathname.endsWith('/rpc/archive_expired_meeting_sessions')) return json(0);
    if (url.pathname.endsWith('/meeting_attendance') || url.pathname.endsWith('/meeting_sessions')) return json([]);
    if (url.pathname !== '/rest/v1/site_settings') throw new Error(`Unexpected request ${init.method || 'GET'} ${url}`);
    if (url.searchParams.get('key') === 'eq.umukomite_session_version') return json([{ value: 0 }]);
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      setting = body.value;
      return json([{ key: body.key, value: setting }], 201);
    }
    if (init.method === 'PATCH') {
      const expected = url.searchParams.get('value');
      if (cancelDuringExtension) setting = null;
      if (setting && expected === `eq.${JSON.stringify(setting)}`) {
        setting = JSON.parse(init.body).value;
        return json([{ key: 'scheduled_meeting', value: setting }]);
      }
      return json([]);
    }
    if (init.method === 'DELETE') {
      setting = null;
      return json(null, 204);
    }
    if (url.searchParams.get('key') === 'eq.meeting_paused') return json([{ value: false }]);
    if (url.searchParams.get('key') === 'eq.scheduled_meeting') return json(setting ? [{ value: setting }] : []);
    throw new Error(`Unexpected site_settings request ${init.method || 'GET'} ${url}`);
  };
});

after(() => {
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const [method, implementation] of Object.entries(originalMethods)) RoomServiceClient.prototype[method] = implementation;
});

function json(body, status = 200) {
  return new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function managerRequest(body) {
  return new Request('https://site.example/.netlify/functions/site-admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
}

function scheduledValue({ effectiveOffset = -5 * 60_000, extensionCount = 0 } = {}) {
  const scheduledAt = Date.now() - 60 * 60_000;
  return {
    status: 'scheduled',
    scheduled_at: new Date(scheduledAt).toISOString(),
    effective_at: new Date(Date.now() + effectiveOffset).toISOString(),
    extension_count: extensionCount,
    created_by: 'Manager',
    updated_at: new Date(scheduledAt).toISOString()
  };
}

async function readMeetingStatus() {
  const response = await livekitStatus(new Request('https://site.example/.netlify/functions/livekit-status'));
  return { response, body: await response.json() };
}

test('Umukomite can schedule a future meeting and cancel it; invalid or unauthenticated writes are rejected', async () => {
  const unauthenticated = await siteAdmin(managerRequest({ action: 'set_meeting_schedule', scheduled_at: new Date(Date.now() + 3600_000).toISOString() }));
  assert.equal(unauthenticated.status, 401);

  const sessionToken = createManagerSession('Scheduler Manager');
  const invalid = await siteAdmin(managerRequest({ action: 'set_meeting_schedule', scheduled_at: new Date(Date.now() - 1000).toISOString(), sessionToken }));
  assert.equal(invalid.status, 400);

  const target = new Date(Date.now() + 90 * 60_000).toISOString();
  const created = await siteAdmin(managerRequest({ action: 'set_meeting_schedule', scheduled_at: target, sessionToken }));
  const createdBody = await created.json();
  assert.equal(created.status, 200);
  assert.deepEqual(createdBody.scheduled, {
    status: 'scheduled', scheduled_at: target, effective_at: target, extension_count: 0,
    created_by: 'Scheduler Manager', updated_at: createdBody.scheduled.updated_at
  });
  assert.equal(setting.status, 'scheduled');
  assert.equal(setting.extension_count, 0);

  const deniedCancel = await siteAdmin(managerRequest({ action: 'cancel_meeting_schedule' }));
  assert.equal(deniedCancel.status, 401);
  const getCancel = await siteAdmin(new Request(`https://site.example/.netlify/functions/site-admin?action=cancel_meeting_schedule`, {
    headers: { Authorization: `Bearer ${sessionToken}` }
  }));
  assert.equal(getCancel.status, 405);
  const cancelled = await siteAdmin(managerRequest({ action: 'cancel_meeting_schedule', sessionToken }));
  assert.equal(cancelled.status, 200);
  assert.equal(setting, null);
});

test('livekit status adds one +30 minute extension on the first expiration and a second on the next expiration', async () => {
  setting = scheduledValue({ extensionCount: 0 });
  const originalEffective = Date.parse(setting.effective_at);
  let result = await readMeetingStatus();
  assert.equal(result.body.active, false);
  assert.equal(result.body.scheduled.extension_count, 1);
  assert.equal(Date.parse(result.body.scheduled.effective_at), originalEffective + 30 * 60_000);
  assert.equal(setting.extension_count, 1);

  setting = scheduledValue({ extensionCount: 1 });
  const secondEffective = Date.parse(setting.effective_at);
  result = await readMeetingStatus();
  assert.equal(result.body.scheduled.extension_count, 2);
  assert.equal(Date.parse(result.body.scheduled.effective_at), secondEffective + 30 * 60_000);
  assert.equal(setting.extension_count, 2);
});

test('livekit status cancels after the second window and catches up missed windows without participants', async () => {
  setting = scheduledValue({ extensionCount: 2 });
  const expired = await readMeetingStatus();
  assert.equal(expired.body.scheduled, null);
  assert.equal(setting, null);

  setting = scheduledValue({ effectiveOffset: -65 * 60_000, extensionCount: 0 });
  const missedWindows = await readMeetingStatus();
  assert.equal(missedWindows.body.scheduled, null);
  assert.equal(setting, null);
});

test('livekit status clears a schedule and returns active when participants have joined', async () => {
  setting = scheduledValue({ effectiveOffset: 60 * 60_000, extensionCount: 0 });
  participants = [{ identity: 'member-1' }];
  const result = await readMeetingStatus();
  assert.equal(result.body.active, true);
  assert.equal(result.body.ongoing, true);
  assert.equal(result.body.participantCount, 1);
  assert.equal(result.body.scheduled, null);
  assert.equal(setting, null);
});

test('a concurrent manager cancellation cannot be undone by a stale status extension', async () => {
  setting = scheduledValue({ extensionCount: 0 });
  cancelDuringExtension = true;
  const result = await readMeetingStatus();
  assert.equal(result.body.scheduled, null);
  assert.equal(setting, null);
});

test('community pages render a schedule notice and manager page exposes scheduling and cancellation controls', async () => {
  const [index, store, storeScript, meeting, manager] = await Promise.all([
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../store.html', import.meta.url), 'utf8'),
    readFile(new URL('../store.js', import.meta.url), 'utf8'),
    readFile(new URL('../meeting.html', import.meta.url), 'utf8'),
    readFile(new URL('../umukomite.html', import.meta.url), 'utf8')
  ]);
  assert.match(index, /Meeting is upcoming soon/);
  assert.match(index, /status\.scheduled/);
  assert.match(index, /Starts in \$\{formatRemaining\(remaining\)\}/);
  assert.match(index, /Africa\/Kigali/);
  assert.match(store, /id="meetingScheduleNotice"/);
  assert.match(storeScript, /scheduledMeetingTimeText = meetingTimeLabel\(scheduledMeetingAt\)/);
  assert.match(storeScript, /Upcoming meeting: \$\{scheduledMeetingTimeText\}/);
  assert.match(meeting, /id="upcomingMeetingNotice"/);
  assert.match(meeting, /refreshScheduledMeetingNotice\(\)/);
  assert.match(manager, /id="scheduledMeetingCard"/);
  assert.match(manager, /Postponed \+30 min/);
  assert.match(manager, /Join \/ Open Room Now/);
  assert.match(manager, /Cancel Scheduled Meeting/);
  assert.match(manager, /Start Meeting Now/);
  assert.match(manager, /action: "set_meeting_schedule"/);
  assert.match(manager, /action: "cancel_meeting_schedule"/);
});
