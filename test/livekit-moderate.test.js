import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { RoomServiceClient, TrackSource, TrackType } from 'livekit-server-sdk';
import handler from '../netlify/functions/livekit-moderate.mjs';
import { createManagerSession } from '../netlify/manager-session.mjs';

const envKeys = ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'LIVEKIT_ROOM_NAME', 'MANAGER_SESSION_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'DEVICE_TOKEN_SECRET', 'DTM_LOCAL_DEV'];
const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const originalMethods = {};
let liveParticipants = [];
let mutedCalls = [];
let removedCalls = [];
let permissionCalls = [];
let roomMetadata = '';
let savedMeetingPause = { paused: false, changedBy: '', updatedAt: '' };
let meetingLeaderDevices = [];
let muteShouldFail = false;

for (const method of ['listRooms', 'listParticipants', 'mutePublishedTrack', 'removeParticipant', 'updateRoomMetadata', 'updateParticipant']) {
  originalMethods[method] = RoomServiceClient.prototype[method];
}

beforeEach(() => {
  process.env.LIVEKIT_URL = 'wss://moderation-test.livekit.cloud';
  process.env.LIVEKIT_API_KEY = 'moderation-test-key';
  process.env.LIVEKIT_API_SECRET = 'moderation-test-secret';
  process.env.LIVEKIT_ROOM_NAME = 'test-room';
  process.env.MANAGER_SESSION_SECRET = 'm'.repeat(40);
  process.env.SUPABASE_URL = 'https://moderation-test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'moderation-test-service-key';
  process.env.DTM_LOCAL_DEV = 'true';
  liveParticipants = [];
  mutedCalls = [];
  removedCalls = [];
  permissionCalls = [];
  roomMetadata = '';
  savedMeetingPause = { paused: false, changedBy: '', updatedAt: '' };
  meetingLeaderDevices = [];
  muteShouldFail = false;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.includes('/site_settings') && options.method === 'POST') {
      const row = JSON.parse(options.body);
      if (row.key === 'meeting_paused') {
        savedMeetingPause = row.value;
        return new Response(JSON.stringify([{ key: 'meeting_paused', value: savedMeetingPause }]), { status: 200 });
      }
      if (row.key === 'meeting_leader_devices') {
        meetingLeaderDevices = row.value;
        return new Response(JSON.stringify([{ key: 'meeting_leader_devices', value: meetingLeaderDevices }]), { status: 200 });
      }
    }
    if (target.includes('/site_settings') && target.includes('meeting_paused')) {
      return new Response(JSON.stringify([{ value: savedMeetingPause }]), { status: 200 });
    }
    if (target.includes('/site_settings') && target.includes('meeting_leader_devices')) {
      return new Response(JSON.stringify([{ value: meetingLeaderDevices }]), { status: 200 });
    }
    return new Response(JSON.stringify([{ value: 0 }]), { status: 200 });
  };
  RoomServiceClient.prototype.listRooms = async () => [{ name: 'test-room', metadata: roomMetadata }];
  RoomServiceClient.prototype.listParticipants = async () => liveParticipants;
  RoomServiceClient.prototype.mutePublishedTrack = async (...args) => {
    if (muteShouldFail) throw new Error('LiveKit mute failed');
    mutedCalls.push(args);
  };
  RoomServiceClient.prototype.removeParticipant = async (...args) => { removedCalls.push(args); };
  RoomServiceClient.prototype.updateRoomMetadata = async (_room, metadata) => { roomMetadata = metadata; };
  RoomServiceClient.prototype.updateParticipant = async (room, identity, options) => {
    permissionCalls.push([room, identity, options]);
    const target = liveParticipants.find(item => item.identity === identity);
    if (target) target.permission = { ...target.permission, ...options.permission };
  };
});

after(() => {
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const [method, implementation] of Object.entries(originalMethods)) {
    RoomServiceClient.prototype[method] = implementation;
  }
});

function participant(tracks, identity = 'member-one') {
  return { identity, name: 'Member One', metadata: JSON.stringify({ role: 'umufamiliye', deviceId: 'b02d0cd9-6f12-4f85-bcf6-0e46a5c1fb70' }), tracks };
}

function request(body, { developer = false } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (developer) {
    headers.Origin = 'http://localhost:5500';
    headers['X-DTM-Local-Developer'] = 'true';
  }
  return handler(new Request('http://localhost:8888/.netlify/functions/livekit-moderate', {
    method: 'POST', headers, body: JSON.stringify(body)
  }));
}

function accessToken(identity) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'HS256', typ: 'JWT' });
  const payload = encode({
    iss: process.env.LIVEKIT_API_KEY,
    sub: identity,
    exp: Math.floor(Date.now() / 1000) + 600,
    video: { roomJoin: true, room: 'test-room' }
  });
  const signature = createHmac('sha256', process.env.LIVEKIT_API_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

test('authorized Umukomite session mutes published microphone tracks and excludes screen-share audio', async () => {
  liveParticipants = [participant([
    { sid: 'mic-1', type: TrackType.AUDIO, source: TrackSource.MICROPHONE, muted: false },
    { sid: 'screen-audio', type: TrackType.AUDIO, source: TrackSource.SCREEN_SHARE_AUDIO, muted: false }
  ])];
  const response = await request({ action: 'mute_mic', identity: 'member-one', sessionToken: createManagerSession('Manager') });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.status, 'muted');
  assert.equal(body.mutedTrackCount, 1);
  assert.deepEqual(mutedCalls, [['test-room', 'member-one', 'mic-1', true]]);
});

test('authorized local developer request turns off camera source and excludes screen share video', async () => {
  liveParticipants = [participant([
    { sid: 'camera-1', type: TrackType.VIDEO, source: TrackSource.CAMERA, muted: false },
    { sid: 'screen-video', type: TrackType.VIDEO, source: TrackSource.SCREEN_SHARE, muted: false }
  ])];
  const response = await request({ action: 'mute_camera', identity: 'member-one' }, { developer: true });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.status, 'muted');
  assert.deepEqual(mutedCalls, [['test-room', 'member-one', 'camera-1', true]]);
});

test('authorized Umukomite session turns off camera using the camera source', async () => {
  liveParticipants = [participant([
    { sid: 'camera-2', type: TrackType.VIDEO, source: TrackSource.CAMERA, muted: false }
  ])];
  const response = await request({ action: 'mute_camera', identity: 'member-one', sessionToken: createManagerSession('Manager') });
  assert.equal(response.status, 200);
  assert.deepEqual(mutedCalls, [['test-room', 'member-one', 'camera-2', true]]);
});

test('Umukomite removal only kicks the participant and never applies a permanent device ban', async () => {
  liveParticipants = [participant([])];
  const response = await request({ action: 'remove', identity: 'member-one', sessionToken: createManagerSession('Manager') });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body, { ok: true, removedIdentity: 'member-one' });
  assert.deepEqual(removedCalls, [['test-room', 'member-one']]);
  assert.deepEqual(mutedCalls, []);
});

test('Umukomite cannot remove another protected Umukomite participant', async () => {
  liveParticipants = [participant([], 'manager-two')];
  liveParticipants[0].metadata = JSON.stringify({ role: 'umukomite' });
  const response = await request({ action: 'remove', identity: 'manager-two', sessionToken: createManagerSession('Manager') });
  assert.equal(response.status, 403);
  assert.deepEqual(removedCalls, []);
});

test('Umukomite leader assignments save and revoke the participant device access', async () => {
  liveParticipants = [participant([])];
  const sessionToken = createManagerSession('Manager');
  const assigned = await request({ action: 'set-leader', identity: 'member-one', isLeader: true, sessionToken });
  assert.equal(assigned.status, 200);
  assert.deepEqual(meetingLeaderDevices, ['b02d0cd9-6f12-4f85-bcf6-0e46a5c1fb70']);
  assert.deepEqual(JSON.parse(roomMetadata).leaders.map(leader => leader.identity), ['member-one']);

  const revoked = await request({ action: 'set-leader', identity: 'member-one', isLeader: false, sessionToken });
  assert.equal(revoked.status, 200);
  assert.deepEqual(meetingLeaderDevices, []);
});

test('media moderation rejects requests without a manager session or valid local developer origin', async () => {
  const noSession = await request({ action: 'mute_mic', identity: 'member-one' });
  assert.equal(noSession.status, 401);
  const invalidDeveloper = await request({ action: 'mute_camera', identity: 'member-one' }, { developer: false });
  assert.equal(invalidDeveloper.status, 401);
  const unauthenticatedRemove = await request({ action: 'remove', identity: 'member-one' });
  assert.equal(unauthenticatedRemove.status, 401);
  assert.deepEqual(mutedCalls, []);
  assert.deepEqual(removedCalls, []);
});

test('participant list reports microphone and camera status from published track metadata', async () => {
  liveParticipants = [participant([
    { sid: 'mic-1', type: TrackType.AUDIO, source: TrackSource.MICROPHONE, muted: true },
    { sid: 'camera-1', type: TrackType.VIDEO, source: TrackSource.CAMERA, muted: false },
    { sid: 'screen', type: TrackType.VIDEO, source: TrackSource.SCREEN_SHARE, muted: false }
  ])];
  const response = await request({ action: 'list', sessionToken: createManagerSession('Manager') });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.participants[0].microphoneStatus, 'muted');
  assert.equal(body.participants[0].cameraStatus, 'on');
  assert.equal(body.participants[0].hasMicrophoneTrack, true);
  assert.equal(body.participants[0].hasCameraTrack, true);
});

test('media moderation gives a descriptive response when no active track exists', async () => {
  liveParticipants = [participant([
    { sid: 'mic-1', type: TrackType.AUDIO, source: TrackSource.MICROPHONE, muted: true }
  ])];
  const alreadyMuted = await request({ action: 'mute_mic', identity: 'member-one', sessionToken: createManagerSession('Manager') });
  const alreadyMutedBody = await alreadyMuted.json();
  assert.equal(alreadyMuted.status, 200);
  assert.equal(alreadyMutedBody.status, 'already-muted');
  assert.match(alreadyMutedBody.message, /already muted/i);

  liveParticipants = [participant([])];
  const noTrack = await request({ action: 'mute_camera', identity: 'member-one', sessionToken: createManagerSession('Manager') });
  const noTrackBody = await noTrack.json();
  assert.equal(noTrack.status, 200);
  assert.equal(noTrackBody.status, 'no-active-track');
  assert.match(noTrackBody.message, /no active camera track/i);
  assert.deepEqual(mutedCalls, []);
});

test('authorized Umukomite pauses and resumes meeting state, tracks, and publishing permission', async () => {
  const host = participant([], 'manager-host');
  host.metadata = JSON.stringify({ role: 'umukomite' });
  liveParticipants = [participant([
    { sid: 'pause-mic', type: TrackType.AUDIO, source: TrackSource.MICROPHONE, muted: false },
    { sid: 'pause-camera', type: TrackType.VIDEO, source: TrackSource.CAMERA, muted: false }
  ]), host];
  const sessionToken = createManagerSession('Manager');
  const paused = await request({ action: 'set-meeting-paused', paused: true, sessionToken });
  const pausedBody = await paused.json();
  assert.equal(paused.status, 200);
  assert.equal(pausedBody.meetingPaused, true);
  assert.equal(pausedBody.changed, true);
  assert.equal(savedMeetingPause.paused, true);
  assert.deepEqual(mutedCalls, [
    ['test-room', 'member-one', 'pause-mic', true],
    ['test-room', 'member-one', 'pause-camera', true]
  ]);
  assert.deepEqual(permissionCalls[0], ['test-room', 'member-one', { permission: { canPublish: false } }]);
  assert.equal(JSON.parse(roomMetadata).meetingPause.paused, true);

  const resumed = await request({ action: 'set-meeting-paused', paused: false, sessionToken });
  const resumedBody = await resumed.json();
  assert.equal(resumed.status, 200);
  assert.equal(resumedBody.meetingPaused, false);
  assert.equal(resumedBody.changed, true);
  assert.equal(savedMeetingPause.paused, false);
  assert.deepEqual(permissionCalls[1], ['test-room', 'member-one', { permission: { canPublish: true } }]);
  assert.equal(JSON.parse(roomMetadata).meetingPause.paused, false);
});

test('an active server-assigned meeting leader can pause through its signed LiveKit identity', async () => {
  liveParticipants = [participant([])];
  meetingLeaderDevices = ['b02d0cd9-6f12-4f85-bcf6-0e46a5c1fb70'];
  const response = await request({ action: 'set-meeting-paused', paused: true, livekitToken: accessToken('member-one') });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).meetingPaused, true);
  assert.equal(savedMeetingPause.paused, true);
  assert.deepEqual(permissionCalls, []);
});

test('an unauthorized member cannot pause the meeting by claiming an identity', async () => {
  liveParticipants = [participant([])];
  const regularMember = await request({ action: 'set-meeting-paused', paused: true, livekitToken: accessToken('member-one') });
  assert.equal(regularMember.status, 403);
  const spoofedIdentity = await request({ action: 'set-meeting-paused', paused: true, livekitToken: accessToken('someone-else') });
  assert.equal(spoofedIdentity.status, 403);
  assert.equal(savedMeetingPause.paused, false);
  assert.deepEqual(permissionCalls, []);
});

test('missing track SIDs and LiveKit failures return safe error responses', async () => {
  liveParticipants = [participant([{ type: TrackType.AUDIO, source: TrackSource.MICROPHONE, muted: false }])];
  const missingSid = await request({ action: 'mute_mic', identity: 'member-one', sessionToken: createManagerSession('Manager') });
  assert.equal(missingSid.status, 409);

  liveParticipants = [participant([{ sid: 'mic-1', type: TrackType.AUDIO, source: TrackSource.MICROPHONE, muted: false }])];
  muteShouldFail = true;
  const failed = await request({ action: 'mute_mic', identity: 'member-one', sessionToken: createManagerSession('Manager') });
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'Could not manage the meeting. Check LiveKit and Supabase server settings.' });
});
