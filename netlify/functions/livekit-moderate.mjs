import { RoomServiceClient } from 'livekit-server-sdk';
import { config as getSupabaseConfig, db } from '../contributions-api.mjs';
import { verifyManagerSession } from '../manager-session.mjs';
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

  const localDeveloper = isLocalDeveloperRequest(request);
  if (!localDeveloper || body.action === 'set-leader') {
    let managerSession;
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

    if (body.action === 'set-leader') {
      if (typeof body.identity !== 'string' || typeof body.isLeader !== 'boolean') {
        return json({ error: 'Choose a participant and whether they should be a meeting leader.' }, 400);
      }
      const target = participants.find(participant => participant.identity === body.identity);
      if (!target) return json({ error: 'That participant is no longer in the meeting.' }, 404);
      leaders = body.isLeader
        ? [...leaders.filter(leader => leader.identity !== target.identity), { identity: target.identity, name: target.name || target.identity }]
        : leaders.filter(leader => leader.identity !== target.identity);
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
        canRemove: localDeveloper || canManagerRemoveParticipant(participant),
        ...(localDeveloper && participantDeviceId(participant) ? { deviceId: participantDeviceId(participant) } : {})
      };
    });

    if (body.action === 'list') return json({ participants: visibleParticipants, leaders });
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
    }
    return json({ ok: true, removedIdentity: target.identity, ...(deviceId ? { bannedDeviceId: deviceId } : {}) });
  } catch (error) {
    console.error('Live meeting moderation failed:', error.message);
    return json({ error: 'Could not manage the meeting. Check LiveKit and Supabase server settings.' }, 503);
  }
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
