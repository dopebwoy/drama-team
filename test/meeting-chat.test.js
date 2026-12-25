import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import meetingChat from '../netlify/functions/meeting-chat.mjs';
import siteAdmin from '../netlify/functions/site-admin.mjs';
import { createManagerSession } from '../netlify/manager-session.mjs';

const envKeys = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'DEVICE_TOKEN_SECRET', 'MANAGER_SESSION_SECRET', 'LIVEKIT_ROOM_NAME', 'DTM_LOCAL_DEV'];
const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
const deviceId = 'd7807546-b243-4f1e-bc28-6f87ab321111';
const messageIdOne = '447ca62d-626c-44d0-b3ed-fcd94af3d421';
const messageIdTwo = 'e24c2358-df01-4cc0-b73f-7a493e2cd352';
let originalFetch;

function response(body, status = 200) {
  return new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function configure() {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  process.env.DEVICE_TOKEN_SECRET = 'd'.repeat(40);
  process.env.MANAGER_SESSION_SECRET = 'm'.repeat(40);
  process.env.LIVEKIT_ROOM_NAME = 'drama-team-family';
  delete process.env.DTM_LOCAL_DEV;
}

function deviceToken(id = deviceId) {
  const expires = String(Math.floor(Date.now() / 1000) + 3600);
  const signature = createHmac('sha256', process.env.DEVICE_TOKEN_SECRET).update(`${id}.${expires}`).digest('base64url');
  return `${expires}.${signature}`;
}

function chatRequest(body) {
  return new Request('https://site.example/.netlify/functions/meeting-chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
}

function localDeveloperRequest(action, extra = {}) {
  return new Request('http://localhost:8888/.netlify/functions/site-admin', {
    method: 'POST', headers: { Origin: 'http://localhost:8888', 'X-DTM-Local-Developer': 'true', 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...extra })
  });
}

test.beforeEach(() => { originalFetch = globalThis.fetch; configure(); });
test.afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

test('meeting chat send validates device, pause state, and message length, then uses the joined display name', async () => {
  let inserted;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === '/rest/v1/site_settings') return response([{ value: false }]);
    if (url.pathname === '/rest/v1/device_registry') return response([{ device_id: deviceId, name: 'Registry Name', role: 'member', is_blocked: false, is_banned_from_meet: false }]);
    if (url.pathname === '/rest/v1/meeting_chat_messages' && init.method === 'POST') {
      inserted = JSON.parse(init.body);
      return response([{ ...inserted, id: messageIdOne, created_at: '2026-12-02T10:00:00.000Z' }], 201);
    }
    throw new Error(`Unexpected request ${init.method || 'GET'} ${url}`);
  };

  const request = chatRequest({ action: 'send', message: '  Hello everyone  ', role: 'umufamiliye', displayName: 'severien', deviceId, deviceToken: deviceToken() });
  const sent = await meetingChat(request);
  const sentBody = await sent.json();
  assert.equal(sent.status, 201);
  assert.equal(inserted.sender_name, 'severien');
  assert.equal(inserted.sender_role, 'umufamiliye');
  assert.equal(inserted.message, 'Hello everyone');
  assert.equal(sentBody.message.id, messageIdOne);

  const overlong = await meetingChat(chatRequest({ action: 'send', message: 'x'.repeat(501), role: 'umufamiliye', deviceId, deviceToken: deviceToken() }));
  assert.equal(overlong.status, 400);

  await meetingChat(chatRequest({ action: 'send', message: 'No display name', role: 'umufamiliye', displayName: ' ', deviceId, deviceToken: deviceToken() }));
  assert.equal(inserted.sender_name, 'Visitor');
});

test('meeting chat rejects blocked and meeting-banned devices before insert', async () => {
  for (const state of [{ is_blocked: true }, { is_banned_from_meet: true }]) {
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      if (url.pathname === '/rest/v1/site_settings') return response([{ value: false }]);
      if (url.pathname === '/rest/v1/device_registry') return response([{ device_id: deviceId, name: 'Blocked', role: 'member', ...state }]);
      throw new Error(`Unexpected request ${url}`);
    };
    const result = await meetingChat(chatRequest({ action: 'send', message: 'Hello', role: 'umufamiliye', deviceId, deviceToken: deviceToken() }));
    assert.equal(result.status, 403);
  }
});

test('meeting chat refuses new messages while the site is paused', async () => {
  let lookedUpDevice = false;
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === '/rest/v1/site_settings') return response([{ value: true }]);
    if (url.pathname === '/rest/v1/device_registry') lookedUpDevice = true;
    throw new Error(`Unexpected request ${url}`);
  };
  const paused = await meetingChat(chatRequest({ action: 'send', message: 'Hello', role: 'umufamiliye', deviceId, deviceToken: deviceToken() }));
  assert.equal(paused.status, 503);
  assert.equal(lookedUpDevice, false);
});

test('Umukomite clear archives every selected message before deleting active rows', async () => {
  const order = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === '/rest/v1/site_settings') return response([{ value: 0 }]);
    if (url.pathname === '/rest/v1/meeting_chat_messages' && !init.method) {
      assert.equal(init.headers.Range, '0-999');
      return response([
        { id: messageIdOne, room_name: 'drama-team-family', sender_name: 'One', sender_role: 'umufamiliye', device_id: deviceId, message: 'first', created_at: '2026-12-02T10:00:00Z' },
        { id: messageIdTwo, room_name: 'drama-team-family', sender_name: 'Two', sender_role: 'umukomite', device_id: deviceId, message: 'second', created_at: '2026-12-02T10:01:00Z' }
      ]);
    }
    if (url.pathname === '/rest/v1/deleted_meeting_chat_archive' && init.method === 'POST') {
      order.push('archive');
      assert.match(init.headers.Prefer, /resolution=ignore-duplicates/);
      const rows = JSON.parse(init.body);
      assert.equal(rows.length, 2);
      assert.ok(rows.every(row => row.deleted_by === 'Chat Manager'));
      assert.deepEqual(rows.map(row => row.original_message_id), [messageIdOne, messageIdTwo]);
      return response(rows.map(row => ({ original_message_id: row.original_message_id })), 201);
    }
    if (url.pathname === '/rest/v1/meeting_chat_messages' && init.method === 'DELETE') {
      order.push('delete');
      assert.equal(url.searchParams.get('id'), `in.(${messageIdOne},${messageIdTwo})`);
      return response([{ id: messageIdOne }, { id: messageIdTwo }]);
    }
    throw new Error(`Unexpected request ${init.method || 'GET'} ${url}`);
  };

  const result = await meetingChat(chatRequest({ action: 'clear', sessionToken: createManagerSession('Chat Manager') }));
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { ok: true, clearedCount: 2 });
  assert.deepEqual(order, ['archive', 'delete']);
});

test('chat clear stops before deletion if archive insertion fails and requires a manager session', async () => {
  let deleted = false;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === '/rest/v1/site_settings') return response([{ value: 0 }]);
    if (url.pathname === '/rest/v1/meeting_chat_messages' && !init.method) return response([
      { id: messageIdOne, room_name: 'drama-team-family', sender_name: 'One', sender_role: 'umufamiliye', device_id: deviceId, message: 'first', created_at: '2026-12-02T10:00:00Z' }
    ]);
    if (url.pathname === '/rest/v1/deleted_meeting_chat_archive') return response({ message: 'archive unavailable' }, 500);
    if (url.pathname === '/rest/v1/meeting_chat_messages' && init.method === 'DELETE') { deleted = true; return response([]); }
    throw new Error(`Unexpected request ${init.method || 'GET'} ${url}`);
  };
  const failedArchive = await meetingChat(chatRequest({ action: 'clear', sessionToken: createManagerSession('Chat Manager') }));
  assert.equal(failedArchive.status, 503);
  assert.equal(deleted, false);

  const unauthorized = await meetingChat(chatRequest({ action: 'clear', sessionToken: 'invalid' }));
  assert.equal(unauthorized.status, 401);
});

test('developer-only meeting chat archive can list, delete one, and purge all records', async () => {
  process.env.DTM_LOCAL_DEV = 'true';
  const requests = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push({ url, method: init.method || 'GET' });
    if (url.pathname !== '/rest/v1/deleted_meeting_chat_archive') throw new Error(`Unexpected request ${init.method || 'GET'} ${url}`);
    if (init.method === 'DELETE') return response(init.headers.Prefer === 'return=representation' ? [{ id: messageIdOne }] : null);
    return response([{ id: messageIdOne, sender_name: 'Review me', sender_role: 'umufamiliye', message: 'Archived text', deleted_by: 'Manager' }]);
  };

  const denied = await siteAdmin(new Request('https://site.example/.netlify/functions/site-admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'developer-deleted-meeting-chat-archive' })
  }));
  assert.equal(denied.status, 401);

  const listed = await siteAdmin(localDeveloperRequest('developer-deleted-meeting-chat-archive'));
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).items[0].message, 'Archived text');
  const deleted = await siteAdmin(localDeveloperRequest('developer-delete-archived-meeting-chat', { archiveId: messageIdOne }));
  assert.equal(deleted.status, 200);
  const purged = await siteAdmin(localDeveloperRequest('developer-delete-all-archived-meeting-chat'));
  assert.equal(purged.status, 200);
  assert.equal(requests.filter(item => item.method === 'DELETE').length, 2);
  assert.equal(requests.at(-1).url.searchParams.get('id'), 'not.is.null');
});

test('meeting UI swaps join form for safe inline chat and manager console exposes clear action', async () => {
  const [meeting, managerPage, developerPage, schema] = await Promise.all([
    readFile(new URL('../meeting.html', import.meta.url), 'utf8'),
    readFile(new URL('../umukomite.html', import.meta.url), 'utf8'),
    readFile(new URL('../dev-secret.html', import.meta.url), 'utf8'),
    readFile(new URL('../supabase/meeting-chat.sql', import.meta.url), 'utf8')
  ]);
  assert.match(meeting, /id="meetingJoinPanel"/);
  assert.match(meeting, /id="meetingChatPanel"[^>]*hidden/);
  assert.match(meeting, /function startMeetingChat\(roomName\)/);
  assert.match(meeting, /joinPanel.hidden = true;[\s\S]*chatPanel.hidden = false;/);
  assert.match(meeting, /chatPanel.hidden = true;[\s\S]*joinPanel.hidden = false;/);
  assert.match(meeting, /createClient\('https:\/\/fedwjrefdabcbbklaafz\.supabase\.co', 'sb_publishable_[^']+'\)/);
  assert.doesNotMatch(meeting, /SUPABASE_SERVICE_ROLE_KEY|MANAGER_SESSION_SECRET/);
  assert.doesNotMatch(meeting, /deleted_meeting_chat_archive/);
  assert.match(meeting, /text.textContent = message.message/);
  assert.match(meeting, /event: 'INSERT', schema: 'public', table: 'meeting_chat_messages'/);
  assert.match(meeting, /event: 'DELETE', schema: 'public', table: 'meeting_chat_messages'/);
  assert.match(meeting, /class="stage-hud-tab is-active" role="tab" aria-selected="true" aria-controls="hudActivityPanel" data-hud-tab="activity">Activity Console/);
  assert.match(meeting, /\.room\.is-live \.chat-messages\s*\{[^}]*max-height: 120px;[^}]*overflow-y: auto;[^}]*-webkit-overflow-scrolling: touch;[^}]*pointer-events: auto;/);
  assert.match(meeting, /\.room\.is-live \.chat-compose\s*\{[^}]*pointer-events: auto/);
  assert.match(meeting, /if \(name === 'chat'\)\s*\{\s*requestAnimationFrame\(\(\) => \{\s*chatMessagesEl\.scrollTop = chatMessagesEl\.scrollHeight;/);
  assert.match(meeting, /displayName: room\?\.localParticipant\?\.name \|\| nameInput\.value\.trim\(\)/);
  assert.match(managerPage, /Clear Meeting Chat/);
  assert.match(managerPage, /action: "clear", sessionToken: managerSessionToken/);
  assert.match(managerPage, /confirm\("Clear the live meeting chat for everyone\?/);
  assert.doesNotMatch(managerPage, /archived for developer review/i);
  assert.match(developerPage, /Deleted Meeting Chat Archive/);
  assert.match(developerPage, /developer-deleted-meeting-chat-archive/);
  assert.match(developerPage, /developer-delete-archived-meeting-chat/);
  assert.match(developerPage, /developer-delete-all-archived-meeting-chat/);
  assert.match(schema, /create table if not exists public.meeting_chat_messages/);
  assert.match(schema, /grant select on table public.meeting_chat_messages to anon, authenticated/);
  assert.match(schema, /revoke all privileges on table public.deleted_meeting_chat_archive from public, anon, authenticated/);
  assert.match(schema, /grant all privileges on table public.deleted_meeting_chat_archive to service_role/);
});
