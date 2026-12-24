import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const meeting = await readFile(new URL('../meeting.html', import.meta.url), 'utf8');

test('meeting state syncs to the floating-card key in both storage areas and survives page exit events', () => {
  assert.match(meeting, /activeMeetingStorageKey = 'dtm_active_meeting'/);
  assert.match(meeting, /localStorage\.setItem\(activeMeetingStorageKey, JSON\.stringify\(state\)\)/);
  assert.match(meeting, /sessionStorage\.setItem\(activeMeetingStorageKey, JSON\.stringify\(state\)\)/);
  assert.match(meeting, /window\.addEventListener\('beforeunload', markPageLeaving\)/);
  assert.match(meeting, /window\.addEventListener\('pagehide', markPageLeaving\)/);
  assert.match(meeting, /function markPageLeaving\(\)\s*\{\s*isPageLeaving = true;\s*\}/);
  assert.match(meeting, /window\.addEventListener\('pageshow', \(\) => \{ isPageLeaving = false; \}\)/);
  const pageLeaveHandler = meeting.slice(meeting.indexOf('function markPageLeaving()'), meeting.indexOf('async function restoreActiveMeetingOrCheckConfiguration()'));
  assert.doesNotMatch(pageLeaveHandler, /clearActiveMeetingState\(\)|removeItem\(activeMeetingStorageKey\)/);
});

test('reload auto-rejoins saved, unexpired sessions with the saved name and role', () => {
  assert.match(meeting, /activeMeetingMaxAgeMs = 4 \* 60 \* 60 \* 1000/);
  assert.match(meeting, /Date\.now\(\) - joinedAt < activeMeetingMaxAgeMs/);
  assert.match(meeting, /autoRejoinState = saved\.state/);
  assert.match(meeting, /nameInput\.value = saved\.state\.userName/);
  assert.match(meeting, /requestedRole = rejoinState\?\.role \|\|/);
  assert.match(meeting, /setStatus\('Reconnecting to live meeting…'\)/);
  assert.match(meeting, /form\.requestSubmit\(\)/);
  assert.match(meeting, /fetch\(window\.getApiUrl\('\/\.netlify\/functions\/livekit-token'\)\)/);
  assert.match(meeting, /if \(isAutomaticRejoin\)\s*\{\s*clearActiveMeetingState\(\);\s*autoRejoinState = null;/);
});

test('explicit leave, moderator removal, room deletion, stale state, and rejected auto tokens clear saved state', () => {
  const leaveStart = meeting.indexOf('async function leaveRoom()');
  const leaveEnd = meeting.indexOf("form.addEventListener('submit'", leaveStart);
  assert.match(meeting.slice(leaveStart, leaveEnd), /clearActiveMeetingState\(\)/);
  assert.match(meeting, /reason === DisconnectReason\.PARTICIPANT_REMOVED \|\| reason === DisconnectReason\.ROOM_DELETED/);
  assert.match(meeting, /if \(isPageLeaving\) return;/);
  assert.match(meeting, /if \(publishedMeetingState \|\| wasModeratorRemoved\)\s*\{\s*clearActiveMeetingState\(\)/);
  assert.match(meeting, /if \(foundStoredState\)\s*\{\s*clearActiveMeetingState\(\)/);
});

test('auto-rejoin uses the normal strict mute-first flow and restores chat after connection', () => {
  const connect = meeting.indexOf('await room.connect(data.serverUrl, data.token)');
  const microphoneOff = meeting.indexOf('await room.localParticipant.setMicrophoneEnabled(false)', connect);
  const cameraOff = meeting.indexOf('await room.localParticipant.setCameraEnabled(false)', microphoneOff);
  const chatStart = meeting.indexOf('startMeetingChat(data.roomName)', cameraOff);
  const controlsShown = meeting.indexOf('setRoomControlsVisible(true)', cameraOff);
  assert.ok(connect >= 0 && microphoneOff > connect && cameraOff > microphoneOff);
  assert.ok(chatStart > cameraOff && controlsShown > cameraOff);
  assert.match(meeting, /data-enabled="false" aria-pressed="false"/);
  assert.match(meeting, /function stopMeetingChat\(\)[\s\S]*?chatPanel\.hidden = true;\s*joinPanel\.hidden = false;/);
  assert.match(meeting, /form\.requestSubmit\(\)/);
});
