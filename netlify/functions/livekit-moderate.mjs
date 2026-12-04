import { RoomServiceClient, TrackSource, TrackType } from 'livekit-server-sdk';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config as getSupabaseConfig, db } from '../contributions-api.mjs';
import { verifyManagerSession } from '../manager-session.mjs';
import { validDeveloperToken } from '../developer-session.mjs';
import {
  readMeetingLeaderDevices,
  readMeetingPauseState,
  saveMeetingLeaderDevices,
  saveMeetingPauseState
} from '../meeting-pause.mjs';
import { canManagerRemoveParticipant, participantRole } from '../moderation-policy.mjs';
import { isLocalDeveloperRequest, localCorsPreflight, withLocalCors } from '../local-dev.mjs';

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});

function getLiveKitConfig() {
  const serverUrl = process.env.LIVEKIT_URL?.trim();
  const apiKey = process.env.LIVEKIT_API_KEY?.trim();
  const apiSecret = process.env.LIVEKIT_API_SECRET?.trim();
  const roomName = process.env.LIVEKIT_ROOM_NAME?.trim() || 'drama-team-family';
  if (!serverUrl || !apiKey || !apiSecret) throw new Error('LiveKit server credentials are not configured.');
  return { serverUrl, apiKey, apiSecret, roomName };
}

async function handleLivekitModerateRequest(request) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);

  let body;
  try { body = await request.json(); }
  catch { return json({ error: 'Request body must be valid JSON.' }, 400); }

  const mediaAction = normalizeMediaAction(body.action);
  const localDeveloper = isLocalDeveloperRequest(request);
  const meetingControlAction = body.action === 'meeting-state' || body.action === 'set-meeting-paused';
  let managerSession = null;
  if (meetingControlAction && body?.sessionToken) {
    try { managerSession = await verifyManagerSession(body.sessionToken); }
    catch { return json({ error: 'Manager sign-in is not configured on the server.' }, 503); }
  } else if (!meetingControlAction && (!localDeveloper || body.action === 'set-leader')) {
    try { managerSession = await verifyManagerSession(body?.sessionToken); }
    catch { return json({ error: 'Manager sign-in is not configured on the server.' }, 503); }
    if (!managerSession) return json({ error: 'A valid Umukomite sign-in is required.' }, 401);
  }

  try {
    const config = getLiveKitConfig();
    const livekit = new RoomServiceClient(config.serverUrl, config.apiKey, config.apiSecret);
    const activeRooms = await livekit.listRooms([config.roomName]);
    const participants = activeRooms.length ? await livekit.listParticipants(config.roomName) : [];
    const activeRoom = activeRooms[0];
    let roomMetadataRaw = activeRoom?.metadata || '';
    let roomMetadata = parseRoomMetadata(roomMetadataRaw);
    let leaders = normalizeLeaders(roomMetadata.leaders, participants);

    if (activeRoom) {
      const saved = await persistRoomLeaders(livekit, config.roomName, roomMetadataRaw, roomMetadata, leaders);
      roomMetadataRaw = saved.raw;
      roomMetadata = saved.metadata;
    }

    if (body.action === 'meeting-state' || body.action === 'set-meeting-paused') {
      const developerToken = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') || body.developerToken;
      const developerSession = localDeveloper || validDeveloperToken(developerToken);
      const caller = verifyMeetingCaller(body.meetingControlToken || body.livekitToken, config, participants);
      const meetingLeaderDevices = await readMeetingLeaderDevices();
      if (caller && meetingLeaderDevices.includes(participantDeviceId(caller.participant))
        && !leaders.some(leader => leader.identity === caller.identity)) {
        leaders = [...leaders, { identity: caller.identity, name: caller.participant.name || caller.identity }];
        if (activeRoom) {
          const saved = await persistRoomLeaders(livekit, config.roomName, roomMetadataRaw, roomMetadata, leaders);
          roomMetadataRaw = saved.raw;
          roomMetadata = saved.metadata;
        }
      }
      const callerIsLeader = Boolean(caller && (
        participantRole(caller.participant) === 'umukomite'
        || leaders.some(leader => leader.identity === caller.identity)
        || meetingLeaderDevices.includes(participantDeviceId(caller.participant))
      ));
      const canControl = Boolean(developerSession || managerSession || callerIsLeader);
      const controlCallerIdentity = caller && (callerIsLeader || developerSession) ? caller.identity : '';
      const pauseState = await readMeetingPauseState();
      if (body.action === 'meeting-state') {
        return json({
          meetingPaused: pauseState.paused,
          pauseChangedBy: pauseState.changedBy,
          pauseUpdatedAt: pauseState.updatedAt,
          canControl
        });
      }
      if (!canControl) return json({ error: 'A meeting leader or authorized developer session is required.' }, 403);
      if (typeof body.paused !== 'boolean') return json({ error: 'Choose whether to pause or resume the meeting.' }, 400);

      const changed = pauseState.paused !== body.paused;
      const actorName = (managerSession?.name || caller?.participant?.name || (developerSession ? 'Developer' : 'Meeting Leader') || 'Meeting Leader').trim().slice(0, 80);
      const updatedAt = changed ? new Date().toISOString() : pauseState.updatedAt || new Date().toISOString();
      const nextPauseState = changed
        ? await saveMeetingPauseState(body.paused, actorName, updatedAt)
        : pauseState;
      let publishPermissions = roomMetadata.meetingPause?.publishPermissions;
      if (body.paused && changed) {
        publishPermissions = Object.fromEntries(participants
          .filter(participant => !isMeetingLeader(participant, leaders, meetingLeaderDevices, controlCallerIdentity))
          .map(participant => [participant.identity, participant.permission?.canPublish !== false]));
      }
      if (activeRoom) {
        await persistRoomPauseState(livekit, config.roomName, roomMetadataRaw, roomMetadata, {
          ...nextPauseState,
          publishPermissions: body.paused ? (publishPermissions || {}) : undefined
        });
        await enforceMeetingPause(livekit, config.roomName, participants, body.paused, leaders, publishPermissions || {}, meetingLeaderDevices, controlCallerIdentity);
      }
      return json({ ok: true, changed, meetingPaused: nextPauseState.paused, pauseChangedBy: nextPauseState.changedBy, pauseUpdatedAt: nextPauseState.updatedAt });
    }

    if (body.action === 'set-leader') {
      if (typeof body.identity !== 'string' || typeof body.isLeader !== 'boolean') {
        return json({ error: 'Choose a participant and whether they should be a meeting leader.' }, 400);
      }
      const target = participants.find(participant => participant.identity === body.identity);
      if (!target) return json({ error: 'That participant is no longer in the meeting.' }, 404);
      const targetDeviceId = participantDeviceId(target);
      leaders = body.isLeader
        ? [...leaders.filter(leader => leader.identity !== target.identity), { identity: target.identity, name: target.name || target.identity }]
        : leaders.filter(leader => leader.identity !== target.identity);
      if (targetDeviceId) {
        const leaderDevices = await readMeetingLeaderDevices();
        const nextLeaderDevices = body.isLeader
          ? [...new Set([...leaderDevices, targetDeviceId])]
          : leaderDevices.filter(deviceId => deviceId !== targetDeviceId);
        await saveMeetingLeaderDevices(nextLeaderDevices);
      }
      const saved = await persistRoomLeaders(livekit, config.roomName, roomMetadataRaw, roomMetadata, leaders);
      return json({ ok: true, leaders: saved.metadata.leaders || [] });
    }

    const leaderIdentities = new Set(leaders.map(leader => leader.identity));
    const visibleParticipants = participants.map(participant => {
      const role = participantRole(participant);
      return {
        identity: participant.identity,
        name: participant.name || participant.identity,
        role,
        isMeetingLeader: leaderIdentities.has(participant.identity),
        ...participantMediaStatus(participant),
        canRemove: localDeveloper || canManagerRemoveParticipant(participant),
        ...(localDeveloper && participantDeviceId(participant) ? { deviceId: participantDeviceId(participant) } : {})
      };
    });

    if (body.action === 'list') return json({ participants: visibleParticipants, leaders });
    if (mediaAction) {
      if (typeof body.identity !== 'string' || !body.identity.trim()) {
        return json({ error: 'Choose a participant to mute.' }, 400);
      }
      const target = participants.find(participant => participant.identity === body.identity);
      if (!target) return json({ error: 'That participant is no longer in the meeting.' }, 404);
      return await muteParticipantMedia(livekit, config.roomName, target, mediaAction);
    }
    if (body.action !== 'remove' || typeof body.identity !== 'string') {
      return json({ error: 'Choose a participant to remove.' }, 400);
    }

    const target = participants.find(participant => participant.identity === body.identity);
    if (!target) return json({ error: 'That participant is no longer in the meeting.' }, 404);
    if (!localDeveloper && !canManagerRemoveParticipant(target)) {
      return json({ error: 'Umukomite can remove Umufamiliye participants only.' }, 403);
    }

    const deviceId = localDeveloper && body.permanentBan === true ? participantDeviceId(target) : '';
    if (localDeveloper && body.permanentBan === true && !deviceId) {
      return json({ error: 'This participant has no registered device ID in LiveKit metadata; they were not removed.' }, 409);
    }

    let priorMeetingBan = false;
    let registryConfig;
    if (deviceId) {
      registryConfig = getSupabaseConfig();
      const device = (await db(registryConfig, 'device_registry', `select=device_id,is_banned_from_meet&device_id=eq.${deviceId}&limit=1`))?.[0];
      if (!device) return json({ error: 'The participant device is not registered; they were not removed.' }, 409);
      priorMeetingBan = device.is_banned_from_meet === true;
      const banned = await db(registryConfig, 'device_registry', `device_id=eq.${deviceId}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ is_banned_from_meet: true })
      });
      if (!banned?.length) return json({ error: 'Could not save the device meeting ban; the participant was not removed.' }, 503);
    }

    try {
      await livekit.removeParticipant(config.roomName, target.identity);
    } catch (error) {
      if (deviceId && !priorMeetingBan) {
        await db(registryConfig, 'device_registry', `device_id=eq.${deviceId}`, { method: 'PATCH', body: JSON.stringify({ is_banned_from_meet: false }) }).catch(() => {});
      }
      throw error;
    }
    if (leaders.some(leader => leader.identity === target.identity)) {
      const remainingLeaders = leaders.filter(leader => leader.identity !== target.identity);
      await persistRoomLeaders(livekit, config.roomName, roomMetadataRaw, roomMetadata, remainingLeaders);
      if (deviceId) {
        const leaderDevices = await readMeetingLeaderDevices();
        await saveMeetingLeaderDevices(leaderDevices.filter(id => id !== deviceId));
      }
    }
    return json({ ok: true, removedIdentity: target.identity, ...(deviceId ? { bannedDeviceId: deviceId } : {}) });
  } catch (error) {
    console.error('Live meeting moderation failed:', error.message);
    return json({ error: 'Could not manage the meeting. Check LiveKit and Supabase server settings.' }, 503);
  }
}

function normalizeMediaAction(action) {
  if (action === 'mute_mic' || action === 'mute_audio') return 'microphone';
  if (action === 'mute_camera' || action === 'disable_video') return 'camera';
  return null;
}

function mediaTracks(participant, mediaKind) {
  const tracks = Array.isArray(participant?.tracks) ? participant.tracks : [];
  if (mediaKind === 'microphone') {
    return tracks.filter(track => track?.type === TrackType.AUDIO && track.source === TrackSource.MICROPHONE);
  }
  return tracks.filter(track => track?.type === TrackType.VIDEO && track.source === TrackSource.CAMERA);
}

function participantMediaStatus(participant) {
  const microphones = mediaTracks(participant, 'microphone');
  const cameras = mediaTracks(participant, 'camera');
  return {
    hasMicrophoneTrack: microphones.length > 0,
    microphoneStatus: microphones.length ? (microphones.some(track => track.muted !== true) ? 'on' : 'muted') : 'off',
    hasCameraTrack: cameras.length > 0,
    cameraStatus: cameras.length ? (cameras.some(track => track.muted !== true) ? 'on' : 'off') : 'off'
  };
}

async function muteParticipantMedia(livekit, roomName, participant, mediaKind) {
  const tracks = mediaTracks(participant, mediaKind);
  const activeTracks = tracks.filter(track => track.muted !== true);
  const label = mediaKind === 'microphone' ? 'microphone' : 'camera';
  if (!activeTracks.length) {
    const alreadyMuted = tracks.length > 0;
    const message = alreadyMuted
      ? `${participant.name || 'The participant'}'s ${label} is already ${mediaKind === 'microphone' ? 'muted' : 'off'}.`
      : `${participant.name || 'The participant'} has no active ${label} track to mute.`;
    return json({ ok: true, status: alreadyMuted ? 'already-muted' : 'no-active-track', mutedTrackCount: 0, message });
  }

  if (activeTracks.some(track => typeof track.sid !== 'string' || !track.sid)) {
    return json({ error: `The participant's ${label} track has no LiveKit SID.` }, 409);
  }
  for (const track of activeTracks) {
    await livekit.mutePublishedTrack(roomName, participant.identity, track.sid, true);
  }
  return json({
    ok: true,
    status: 'muted',
    mutedTrackCount: activeTracks.length,
    message: `${participant.name || 'The participant'}'s ${label} was muted.`
  });
}

function parseRoomMetadata(rawMetadata) {
  try {
    const metadata = JSON.parse(rawMetadata || '{}');
    return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
  } catch {
    return {};
  }
}

function normalizeLeaders(rawLeaders, participants) {
  if (!Array.isArray(rawLeaders)) return [];
  const activeParticipants = new Map(participants.map(participant => [participant.identity, participant]));
  const seen = new Set();
  const leaders = [];
  for (const leader of rawLeaders) {
    const identity = typeof leader?.identity === 'string' ? leader.identity : '';
    const participant = activeParticipants.get(identity);
    if (!identity || !participant || seen.has(identity)) continue;
    seen.add(identity);
    leaders.push({ identity, name: participant.name || leader.name || identity });
  }
  return leaders;
}

async function persistRoomLeaders(livekit, roomName, rawMetadata, metadata, leaders) {
  const hasLeaderList = Object.prototype.hasOwnProperty.call(metadata, 'leaders');
  const nextMetadata = leaders.length || hasLeaderList ? { ...metadata, leaders } : metadata;
  const serialized = Object.keys(nextMetadata).length ? JSON.stringify(nextMetadata) : '';
  if (serialized !== rawMetadata) await livekit.updateRoomMetadata(roomName, serialized);
  return { metadata: nextMetadata, raw: serialized };
}

async function persistRoomPauseState(livekit, roomName, rawMetadata, metadata, pauseState) {
  const { publishPermissions, ...publicState } = pauseState;
  const nextMetadata = {
    ...metadata,
    meetingPause: {
      ...publicState,
      ...(publishPermissions ? { publishPermissions } : {})
    }
  };
  const serialized = JSON.stringify(nextMetadata);
  if (serialized !== rawMetadata) await livekit.updateRoomMetadata(roomName, serialized);
  return { metadata: nextMetadata, raw: serialized };
}

function isMeetingLeader(participant, leaders, leaderDeviceIds = [], controlCallerIdentity = '') {
  return participantRole(participant) === 'umukomite'
    || leaders.some(leader => leader.identity === participant.identity)
    || leaderDeviceIds.includes(participantDeviceId(participant))
    || participant.identity === controlCallerIdentity;
}

function verifyMeetingCaller(token, config, participants) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch { return null; }
  const validLiveKitToken = claims?.iss === config.apiKey
    && claims.video?.roomJoin === true && claims.video?.room === config.roomName;
  const validMeetingControlToken = claims?.iss === 'dtm-meeting-control' && claims.room === config.roomName;
  if (header?.alg !== 'HS256' || (!validLiveKitToken && !validMeetingControlToken)
    || !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000
    || typeof claims.sub !== 'string' || !claims.sub) return null;
  const expected = createHmac('sha256', config.apiSecret).update(`${parts[0]}.${parts[1]}`).digest('base64url');
  const expectedBytes = Buffer.from(expected);
  const signatureBytes = Buffer.from(parts[2]);
  if (signatureBytes.length !== expectedBytes.length || !timingSafeEqual(signatureBytes, expectedBytes)) return null;
  const participant = participants.find(candidate => candidate.identity === claims.sub);
  return participant ? { identity: claims.sub, participant } : null;
}

async function enforceMeetingPause(livekit, roomName, participants, paused, leaders, savedPermissions, leaderDeviceIds, controlCallerIdentity) {
  const failures = [];
  for (const participant of participants) {
    if (isMeetingLeader(participant, leaders, leaderDeviceIds, controlCallerIdentity)) continue;
    if (paused) {
      for (const kind of ['microphone', 'camera']) {
        const tracks = mediaTracks(participant, kind).filter(track => track.muted !== true);
        if (tracks.some(track => typeof track.sid !== 'string' || !track.sid)) {
          failures.push(`${participant.identity} ${kind} track has no LiveKit SID`);
          continue;
        }
        for (const track of tracks) {
          try { await livekit.mutePublishedTrack(roomName, participant.identity, track.sid, true); }
          catch { failures.push(`${participant.identity} ${kind} track could not be muted`); }
        }
      }
      if (participant.permission?.canPublish !== false) {
        try { await livekit.updateParticipant(roomName, participant.identity, { permission: { canPublish: false } }); }
        catch { failures.push(`${participant.identity} publishing permission could not be paused`); }
      }
      continue;
    }

    const canPublish = savedPermissions[participant.identity] !== false;
    if (participant.permission?.canPublish !== canPublish) {
      try { await livekit.updateParticipant(roomName, participant.identity, { permission: { canPublish } }); }
      catch { failures.push(`${participant.identity} publishing permission could not be restored`); }
    }
  }
  if (failures.length) throw new Error(`Meeting pause enforcement was incomplete: ${failures.join('; ')}`);
}

function participantDeviceId(participant) {
  try {
    const value = JSON.parse(participant.metadata || '{}')?.deviceId;
    return typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value) ? value : '';
  } catch {
    return '';
  }
}

export default async function handler(request) {
  const preflight = localCorsPreflight(request);
  if (preflight) return preflight;
  return withLocalCors(await handleLivekitModerateRequest(request), request);
}
