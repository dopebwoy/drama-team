import { config, db, json, manager, cleanString, verifyDeviceToken, enforceRequest, summarizeLedger, hashTreasurerPin, uploadTreasurerPhoto } from '../contributions-api.mjs';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isLocalDeveloperRequest, isLocalDevRuntime, localCorsPreflight, upstreamProxyTimeoutMs, withLocalCors } from '../local-dev.mjs';
import { validDeveloperToken } from '../developer-session.mjs';
import { authorizeB2, deleteB2FileVersions, getB2Config, getB2DownloadAuthorization, makeB2DownloadUrl } from '../b2-storage.mjs';
import { RoomServiceClient } from 'livekit-server-sdk';
import { cleanActivityPagePath, logSiteActivity } from '../site-activity.mjs';

function developerOk(body) {
  const expected = process.env.DEV_MASTER_KEY?.trim();
  const supplied = body?.developerKey;
  if (!expected || typeof supplied !== 'string') return false;
  const a = Buffer.from(expected), b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}
function issueDeviceToken(deviceId) {
  const key = process.env.DEVICE_TOKEN_SECRET?.trim();
  if (!key || key.length < 32) throw new Error('DEVICE_TOKEN_SECRET is missing or too short.');
  const expires = Math.floor(Date.now() / 1000) + 30 * 86400;
  const data = `${deviceId}.${expires}`;
  return `${expires}.${createHmac('sha256', key).update(data).digest('base64url')}`;
}

async function handleSiteAdminRequest(request) {
  if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405);
  let body = {};
  if (request.method === 'POST') try { body = await request.json(); } catch { return json({ error: 'Invalid JSON.' }, 400); }
  const action = request.method === 'GET' ? new URL(request.url).searchParams.get('action') : body.action;
  const managerActions = ['manager-state', 'set_meeting_schedule', 'cancel_meeting_schedule', 'end_meeting', 'meeting-attendance-current'];
  if (['set_meeting_schedule', 'cancel_meeting_schedule', 'end_meeting', 'meeting-attendance-current', 'meeting-attendance-join', 'meeting-attendance-leave', 'device-session'].includes(action) && request.method !== 'POST') {
    return json({ error: 'This meeting action requires POST.' }, 405);
  }
  const localDeveloper = isLocalDeveloperRequest(request);
  let cfg;
  let authenticatedDevice = null;
  try { cfg = config(request); } catch { return json({ error: 'Site controls are not configured.' }, 503); }
  try {
    if (!['status','register-device','developer-login','device-state','device-session', ...managerActions].includes(action) && !action?.startsWith('developer-')) {
      const gate = await enforceRequest(request);
      if (gate.error) return gate.error;
      authenticatedDevice = gate.deviceId ? { id: gate.deviceId, record: gate.device } : null;
    }
    if (action === 'status') {
      const deviceId = request.method === 'GET' ? new URL(request.url).searchParams.get('deviceId') : body.deviceId;
      const rows = await db(cfg, 'site_settings', 'select=key,value&key=in.(site_paused,whatsapp_group_url)');
      const settings = Object.fromEntries((rows || []).map(row => [row.key, row.value]));
      if (deviceId && /^[0-9a-f-]{36}$/i.test(deviceId)) {
        const auth = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
        const registry = await db(cfg, 'device_registry', `select=is_blocked,is_banned_from_meet&device_id=eq.${deviceId}&limit=1`);
        const device = registry?.[0];
        if (!device && auth) return json({ error: 'Unknown device.' }, 401);
        if (device && !verifyDeviceToken(deviceId, auth)) return json({ error: 'Device authorization expired.' }, 401);
        if (device) return json({ paused: settings.site_paused === true || settings.site_paused === 'true', blocked: device.is_blocked === true, bannedFromMeet: device.is_banned_from_meet === true, whatsappUrl: sanitizeUrl(settings.whatsapp_group_url) });
      }
      return json({ paused: settings.site_paused === true || settings.site_paused === 'true', whatsappUrl: sanitizeUrl(settings.whatsapp_group_url) });
    }
    if (action === 'register-device') {
      if (!process.env.DEVICE_TOKEN_SECRET?.trim() || process.env.DEVICE_TOKEN_SECRET.trim().length < 32) {
        return json({ error: 'Device checks are not configured: set DEVICE_TOKEN_SECRET to at least 32 characters.' }, 503);
      }
      const deviceId = cleanString(body.deviceId, 36), name = cleanString(body.name, 80);
      if (!/^[0-9a-f-]{36}$/i.test(deviceId) || !name || !['member', 'umukomite'].includes(body.role)) return json({ error: 'Invalid device registration.' }, 400);
      const rows = await db(cfg, 'device_registry', 'on_conflict=device_id&select=is_blocked,is_banned_from_meet', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({ device_id: deviceId, name, role: body.role, last_seen: new Date().toISOString() })
      });
      const state = rows?.[0];
      if (!state) return json({ error: 'This device could not be registered.' }, 503);
      return json({ token: issueDeviceToken(deviceId), blocked: state?.is_blocked === true, bannedFromMeet: state?.is_banned_from_meet === true });
    }
    if (action === 'device-session') {
      const deviceId = cleanString(body.deviceId || request.headers.get('x-dtf-device-id'), 36);
      const headerDeviceId = cleanString(request.headers.get('x-dtf-device-id'), 36);
      const deviceToken = body.deviceToken || request.headers.get('x-dtf-device-token');
      if (!/^[0-9a-f-]{36}$/i.test(deviceId) || (headerDeviceId && headerDeviceId !== deviceId) || !verifyDeviceToken(deviceId, deviceToken)) {
        return json({ error: 'A valid signed device is required to track this visit.' }, 401);
      }
      const registered = (await db(cfg, 'device_registry', `select=name,is_blocked&device_id=eq.${deviceId}&limit=1`))?.[0];
      if (!registered) return json({ error: 'This device is not registered.' }, 401);
      if (registered.is_blocked === true) return json({ error: 'This device is blocked.' }, 403);
      const event = body.event;
      const sessionId = cleanString(body.sessionId, 36);
      if (!['start', 'ping', 'leave'].includes(event) || !/^[0-9a-f-]{36}$/i.test(sessionId)) {
        return json({ error: 'A valid visit event and session ID are required.' }, 400);
      }
      const displayName = cleanString(body.displayName, 80) || cleanString(registered.name, 80) || 'Visitor';
      const pagePath = cleanActivityPagePath(body.pagePath);
      const now = new Date();
      if (event === 'start') {
        const enteredAt = now.toISOString();
        const rows = await db(cfg, 'device_sessions', 'on_conflict=id&select=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
          body: JSON.stringify({
            id: sessionId, device_id: deviceId, display_name: displayName,
            page_path: pagePath, entered_at: enteredAt, last_ping_at: enteredAt,
            left_at: null, duration_seconds: 0
          })
        });
        if (!rows?.length) return json({ error: 'This page visit could not be started.' }, 503);
        await logSiteActivity(cfg, { deviceId, actorName: displayName, actionType: 'Page Visit Started', targetDetail: pagePath, pagePath });
        return json({ ok: true, enteredAt });
      }
      const visit = (await db(cfg, 'device_sessions', `select=entered_at,left_at&id=eq.${sessionId}&device_id=eq.${deviceId}&limit=1`))?.[0];
      if (!visit) return json({ error: 'This page visit was not found.' }, 404);
      if (visit.left_at) return json({ ok: true, alreadyLeft: true });
      const enteredAt = Date.parse(visit.entered_at);
      if (!Number.isFinite(enteredAt)) return json({ error: 'This page visit has an invalid start time.' }, 503);
      const fields = {
        last_ping_at: now.toISOString(),
        duration_seconds: Math.max(0, Math.floor((now.getTime() - enteredAt) / 1000))
      };
      if (event === 'leave') fields.left_at = now.toISOString();
      await db(cfg, 'device_sessions', `id=eq.${sessionId}&device_id=eq.${deviceId}&left_at=is.null`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify(fields)
      });
      if (event === 'leave') {
        await logSiteActivity(cfg, { deviceId, actorName: displayName, actionType: 'Page Visit Ended', targetDetail: `${pagePath} · ${fields.duration_seconds}s`, pagePath });
      }
      return json({ ok: true, durationSeconds: fields.duration_seconds });
    }
    if (action === 'developer-login') {
      if (!localDeveloper && !developerOk(body)) return json({ error: 'Developer key rejected.' }, 401);
      return json({ token: localDeveloper ? null : issueDeveloperToken(), local: localDeveloper });
    }
    const devAuth = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') || body.developerToken;
    if (action?.startsWith('developer-') && !localDeveloper && !validDeveloperToken(devAuth)) return json({ error: 'Developer authorization required.' }, 401);
    const managerAuth = managerActions.includes(action) ? await manager(request, body) : null;
    if (managerActions.includes(action) && !managerAuth) return json({ error: 'A valid Umukomite sign-in is required.' }, 401);
    if (action === 'manager-state') {
      const rows = await db(cfg, 'site_settings', 'select=key,value&key=in.(site_paused,whatsapp_group_url)');
      return json({ paused: rows?.find(x => x.key === 'site_paused')?.value === true, whatsappUrl: sanitizeUrl(rows?.find(x => x.key === 'whatsapp_group_url')?.value) });
    }
    if (action === 'set_meeting_schedule') {
      const scheduledAtValue = typeof body.scheduled_at === 'string' ? body.scheduled_at.trim() : '';
      const scheduledAt = Date.parse(scheduledAtValue);
      if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(scheduledAtValue) || !Number.isFinite(scheduledAt) || scheduledAt <= Date.now()) {
        return json({ error: 'Choose a future meeting date and time.' }, 400);
      }
      const now = new Date().toISOString();
      const schedule = {
        status: 'scheduled',
        scheduled_at: new Date(scheduledAt).toISOString(),
        effective_at: new Date(scheduledAt).toISOString(),
        extension_count: 0,
        created_by: cleanString(managerAuth.name, 80) || 'Umukomite',
        updated_at: now
      };
      const saved = await db(cfg, 'site_settings', 'on_conflict=key&select=key,value', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({ key: 'scheduled_meeting', value: schedule })
      });
      if (!saved?.some(row => row.key === 'scheduled_meeting')) return json({ error: 'Meeting schedule was not saved.' }, 503);
      return json({ ok: true, scheduled: schedule });
    }
    if (action === 'cancel_meeting_schedule') {
      await db(cfg, 'site_settings', 'key=eq.scheduled_meeting', {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' }
      });
      return json({ ok: true, scheduled: null });
    }
    if (action === 'meeting-attendance-join') {
      if (!authenticatedDevice?.id) return json({ error: 'A signed in device is required to record meeting attendance.' }, 401);
      const requestedRole = body.role === 'umukomite' ? 'umukomite' : 'umufamiliye';
      let displayName = cleanString(body.displayName, 80);
      if (requestedRole === 'umukomite') {
        const managerSession = await manager(request, { sessionToken: body.sessionToken });
        if (!managerSession) return json({ error: 'A valid Umukomite sign-in is required to record manager attendance.' }, 401);
        displayName = cleanString(managerSession.name, 80) || displayName;
      }
      if (!displayName) return json({ error: 'A participant name is required to record meeting attendance.' }, 400);
      const joined = await db(cfg, 'rpc/meeting_attendance_join', '', {
        method: 'POST',
        body: JSON.stringify({ p_device_id: authenticatedDevice.id, p_display_name: displayName, p_role: requestedRole })
      });
      const attendance = Array.isArray(joined) ? joined[0] : joined;
      if (!attendance?.session_id || !attendance?.attendance_id) return json({ error: 'Meeting attendance could not be recorded.' }, 503);
      await logSiteActivity(cfg, { deviceId: authenticatedDevice.id, actorName: displayName, actionType: 'Meeting Joined', targetDetail: `${requestedRole} · ${attendance.session_id}`, pagePath: '/meeting.html' });
      return json({ ok: true, sessionId: attendance.session_id, attendanceId: attendance.attendance_id, joinedAt: attendance.joined_at });
    }
    if (action === 'meeting-attendance-current') {
      const session = (await db(cfg, 'meeting_sessions', 'select=id,started_at&status=eq.active&limit=1'))?.[0] || null;
      if (!session) return json({ sessionId: null, attendance: [] });
      const attendance = await db(cfg, 'meeting_attendance', `select=display_name,role,joined_at&session_id=eq.${session.id}&left_at=is.null&order=joined_at.asc`);
      return json({
        sessionId: session.id,
        attendance: (Array.isArray(attendance) ? attendance : []).map(row => ({
          display_name: String(row.display_name || 'Meeting participant').slice(0, 80),
          role: row.role === 'umukomite' ? 'umukomite' : 'umufamiliye',
          joined_at: row.joined_at
        }))
      });
    }
    if (action === 'meeting-attendance-leave') {
      if (!authenticatedDevice?.id) return json({ error: 'A signed in device is required to record meeting attendance.' }, 401);
      const sessionId = cleanString(body.sessionId, 36);
      if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return json({ error: 'A valid meeting session is required.' }, 400);
      const left = await db(cfg, 'rpc/meeting_attendance_leave', '', {
        method: 'POST',
        body: JSON.stringify({ p_session_id: sessionId, p_device_id: authenticatedDevice.id })
      });
      const attendance = Array.isArray(left) ? left[0] : left;
      await logSiteActivity(cfg, { deviceId: authenticatedDevice.id, actorName: cleanString(body.displayName, 80) || authenticatedDevice.record?.name || 'Meeting participant', actionType: 'Meeting Left', targetDetail: sessionId, pagePath: '/meeting.html' });
      return json({ ok: true, sessionEnded: attendance?.session_ended === true });
    }
    if (action === 'end_meeting') {
      const serverUrl = process.env.LIVEKIT_URL?.trim();
      const apiKey = process.env.LIVEKIT_API_KEY?.trim();
      const apiSecret = process.env.LIVEKIT_API_SECRET?.trim();
      const roomName = process.env.LIVEKIT_ROOM_NAME?.trim() || 'drama-team-family';
      if (!serverUrl || !apiKey || !apiSecret) return json({ error: 'Live meeting controls are not configured.' }, 503);
      const upstreamTimeoutMs = upstreamProxyTimeoutMs(request);
      const livekit = new RoomServiceClient(serverUrl, apiKey, apiSecret, upstreamTimeoutMs
        ? { requestTimeout: upstreamTimeoutMs / 1000 }
        : undefined);
      const rooms = await livekit.listRooms([roomName]);
      if (rooms.length) await livekit.deleteRoom(roomName);
      const endedSession = await db(cfg, 'rpc/complete_active_meeting_session', '', { method: 'POST', body: '{}' });
      return json({ ok: true, ended: rooms.length > 0, sessionId: endedSession || null });
    }
    if (action === 'developer-mass-delete-alert') {
      const row = (await db(cfg, 'site_settings', 'select=value&key=eq.mass_delete_alert&limit=1'))?.[0];
      const value = row?.value;
      const photoCount = Number(value?.photoCount);
      const totalCount = Number(value?.totalCount);
      const triggeredAt = typeof value?.triggeredAt === 'string' ? Date.parse(value.triggeredAt) : NaN;
      const isActive = value && typeof value === 'object' && value.acknowledged !== true
        && Number.isSafeInteger(photoCount) && photoCount >= 100
        && Number.isSafeInteger(totalCount) && totalCount >= photoCount
        && Number.isFinite(triggeredAt);
      const alert = isActive ? {
        photoCount,
        totalCount,
        triggeredAt: new Date(triggeredAt).toISOString(),
        acknowledged: false
      } : null;
      return json({ alert });
    }
    if (action === 'developer-dismiss-mass-delete-alert') {
      const row = (await db(cfg, 'site_settings', 'select=value&key=eq.mass_delete_alert&limit=1'))?.[0];
      if (!row?.value || typeof row.value !== 'object') return json({ ok: true, alert: null });
      const alert = { ...row.value, acknowledged: true };
      await db(cfg, 'site_settings', 'on_conflict=key&select=key', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ key: 'mass_delete_alert', value: alert })
      });
      return json({ ok: true });
    }
    if (action === 'developer-deleted-media-archive') {
      const query = new URLSearchParams({
        select: 'id,media_type,original_id,title,group_title,uploader_name,deleted_by,b2_media_key,b2_thumb_key,mime_type,file_size,original_created_at,deleted_at',
        order: 'deleted_at.desc',
        limit: '500'
      });
      const items = await db(cfg, 'deleted_media_archive', query.toString());
      if (!items?.length) return json({ items: [] });
      const thumbnailKeys = items.map(item => item.b2_thumb_key).filter(isSafeDeletedArchiveKey);
      let auth = null;
      let download = null;
      if (thumbnailKeys.length) {
        auth = await authorizeB2(getB2Config(), {
          requiredCapabilities: ['shareFiles'],
          fileKeys: thumbnailKeys
        });
        download = await getB2DownloadAuthorization(auth, 'deleted-archive/', 300);
      }
      const signedUrlExpiresAt = download ? Date.now() + 300_000 : null;
      return json({ items: items.map(({ b2_media_key, b2_thumb_key, ...item }) => ({
        ...item,
        hasMedia: isSafeDeletedArchiveKey(b2_media_key),
        thumbnailUrl: auth && download && isSafeDeletedArchiveKey(b2_thumb_key)
          ? makeB2DownloadUrl(auth, b2_thumb_key, download.authorizationToken)
          : null,
        thumbnailUrlExpiresAt: signedUrlExpiresAt
      })) });
    }
    if (action === 'developer-deleted-media-archive-view') {
      const archiveId = cleanString(body.archiveId, 36);
      if (!/^[0-9a-f-]{36}$/i.test(archiveId)) return json({ error: 'Invalid archive item.' }, 400);
      const query = new URLSearchParams({
        select: 'id,media_type,b2_media_key,b2_thumb_key',
        id: `eq.${archiveId}`,
        limit: '1'
      });
      const item = (await db(cfg, 'deleted_media_archive', query.toString()))?.[0];
      if (!item) return json({ error: 'Archived item was not found.' }, 404);
      if (!isSafeDeletedArchiveKey(item.b2_media_key) || (item.b2_thumb_key && !isSafeDeletedArchiveKey(item.b2_thumb_key))) {
        return json({ error: 'The archive item has an invalid Backblaze file key.' }, 400);
      }
      const auth = await authorizeB2(getB2Config(), {
        requiredCapabilities: ['shareFiles'],
        fileKeys: [item.b2_media_key, item.b2_thumb_key].filter(Boolean)
      });
      const download = await getB2DownloadAuthorization(auth, 'deleted-archive/', 300);
      return json({
        mediaUrl: makeB2DownloadUrl(auth, item.b2_media_key, download.authorizationToken),
        thumbnailUrl: item.b2_thumb_key ? makeB2DownloadUrl(auth, item.b2_thumb_key, download.authorizationToken) : null,
        signedUrlExpiresAt: Date.now() + 300_000
      });
    }
    if (action === 'developer-delete-archived-media') {
      const archiveId = cleanString(body.archiveId, 36);
      if (!/^[0-9a-f-]{36}$/i.test(archiveId)) return json({ error: 'Invalid archive item.' }, 400);
      const itemQuery = new URLSearchParams({ select: 'id,b2_media_key,b2_thumb_key', id: `eq.${archiveId}`, limit: '1' });
      const item = (await db(cfg, 'deleted_media_archive', itemQuery.toString()))?.[0];
      if (!item) return json({ error: 'Archived item was not found.' }, 404);
      const keys = [item.b2_media_key, item.b2_thumb_key].filter(Boolean);
      if (keys.some(key => typeof key !== 'string' || !key.startsWith('deleted-archive/') || key.split('/').some(part => !part || part === '.' || part === '..'))) {
        return json({ error: 'The archive item has an invalid Backblaze file key.' }, 400);
      }
      if (keys.length) {
        const b2Config = getB2Config();
        const auth = await authorizeB2(b2Config, {
          requiredCapabilities: ['listFiles', 'deleteFiles'],
          fileKeys: keys
        });
        for (const key of keys) await deleteB2FileVersions(auth, key);
      }
      const removed = await db(cfg, 'deleted_media_archive', `id=eq.${archiveId}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' }
      });
      if (!removed?.length) return json({ error: 'Archived item was not removed.' }, 404);
      return json({ ok: true });
    }
    if (action === 'developer-deleted-meeting-chat-archive') {
      const query = new URLSearchParams({
        select: 'id,original_message_id,room_name,sender_name,sender_role,device_id,message,original_created_at,deleted_by,deleted_at',
        order: 'deleted_at.desc',
        limit: '1000'
      });
      const items = await db(cfg, 'deleted_meeting_chat_archive', query.toString());
      return json({ items: Array.isArray(items) ? items : [] });
    }
    if (action === 'developer-delete-archived-meeting-chat') {
      const archiveId = cleanString(body.archiveId, 36);
      if (!/^[0-9a-f-]{36}$/i.test(archiveId)) return json({ error: 'Invalid archived chat message.' }, 400);
      const removed = await db(cfg, 'deleted_meeting_chat_archive', `id=eq.${archiveId}&select=id`, {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' }
      });
      if (!removed?.length) return json({ error: 'Archived chat message was not found.' }, 404);
      return json({ ok: true });
    }
    if (action === 'developer-delete-all-archived-meeting-chat') {
      await db(cfg, 'deleted_meeting_chat_archive', 'id=not.is.null', {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' }
      });
      return json({ ok: true });
    }
    if (action === 'developer-meeting-archive') {
      const sessions = await db(cfg, 'meeting_sessions', 'select=id,started_at,ended_at,status&status=eq.archived&order=started_at.desc&limit=100');
      if (!sessions?.length) return json({ sessions: [], attendance: [] });
      const sessionIds = sessions.map(session => session.id).filter(id => /^[0-9a-f-]{36}$/i.test(id));
      if (!sessionIds.length) return json({ sessions: [], attendance: [] });
      const attendance = await db(cfg, 'meeting_attendance', `select=session_id,display_name,role,joined_at,left_at&session_id=in.(${sessionIds.join(',')})&order=joined_at.asc`);
      return json({ sessions, attendance: Array.isArray(attendance) ? attendance : [] });
    }
    if (action === 'developer-site-analytics') {
      const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const [sessions, actions, devices] = await Promise.all([
        db(cfg, 'device_sessions', `select=id,device_id,display_name,page_path,entered_at,last_ping_at,left_at,duration_seconds&entered_at=gte.${encodeURIComponent(cutoff)}&order=entered_at.desc&limit=2000`),
        db(cfg, 'site_activity_logs', 'select=id,device_id,actor_name,action_type,target_detail,page_path,created_at&order=created_at.desc&limit=1000'),
        db(cfg, 'device_registry', 'select=device_id,name,is_blocked,is_banned_from_meet&order=last_seen.desc&limit=2000')
      ]);
      return json({
        sessions: Array.isArray(sessions) ? sessions : [],
        actions: Array.isArray(actions) ? actions : [],
        devices: Array.isArray(devices) ? devices : [],
        generatedAt: new Date().toISOString()
      });
    }
    if (action === 'developer-clear-meeting-archive-session') {
      const sessionId = cleanString(body.sessionId, 36);
      if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return json({ error: 'Choose a valid archived meeting.' }, 400);
      const removed = await db(cfg, 'meeting_sessions', `id=eq.${sessionId}&status=eq.archived&select=id`, {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' }
      });
      if (!removed?.length) return json({ error: 'Archived meeting was not found.' }, 404);
      return json({ ok: true });
    }
    if (action === 'developer-clear-meeting-archive') {
      const removed = await db(cfg, 'meeting_sessions', 'status=eq.archived&select=id', {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' }
      });
      return json({ ok: true, clearedCount: Array.isArray(removed) ? removed.length : 0 });
    }
    if (action === 'developer-ledger') {
      const [events,payments,requests] = await Promise.all([
        db(cfg,'contribution_events','select=id,title,description,start_date,end_date,treasurer_name,treasurer_phone,treasurer_photo_url,target_amount,active,created_at&order=created_at.desc&limit=500'),
        db(cfg,'contribution_payments','select=*&order=created_at.desc&limit=5000'),
        db(cfg,'treasurer_change_requests','select=*&status=eq.pending&order=created_at.desc&limit=100')
      ]);
      const activeEvent=events.find(item=>item.active)||null;
      const ledger=activeEvent?payments.filter(item=>item.event_id===activeEvent.id):[];
      return json({activeEvent,payments:ledger,requests,summary:summarizeLedger(activeEvent,ledger)});
    }
    if (action === 'developer-manual-add-payment') {
      const eventId = cleanString(body.eventId, 36);
      const name = cleanString(body.memberName, 80);
      const phone = cleanString(body.phone, 16);
      const amount = Number(body.amount);
      if (!/^[0-9a-f-]{36}$/i.test(eventId) || !name || !/^07[89]\d{7}$/.test(phone) || !Number.isSafeInteger(amount) || amount < 1 || amount > 100_000_000) {
        return json({ error: 'Enter a member name, valid MTN number, and positive FRW amount.' }, 400);
      }
      const active = (await db(cfg, 'contribution_events', `id=eq.${eventId}&active=eq.true&select=id&limit=1`))?.[0];
      if (!active) return json({ error: 'The active contribution event was not found.' }, 404);
      const rows = await db(cfg, 'contribution_payments', '', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ event_id: eventId, member_name: name, phone, claimed_amount: amount, verified_amount: amount, status: 'approved', verified_by: 'developer' })
      });
      if (!rows?.length) return json({ error: 'The manual payment was not saved.' }, 503);
      return json({ ok: true, memberName: name, amount }, 201);
    }
    if (action === 'developer-delete-payment') {
      const paymentId = cleanString(body.paymentId, 36);
      if (!/^[0-9a-f-]{36}$/i.test(paymentId)) return json({ error: 'Invalid payment.' }, 400);
      const active = (await db(cfg, 'contribution_events', 'select=id&active=eq.true&limit=1'))?.[0];
      if (!active) return json({ error: 'There is no active contribution event.' }, 404);
      const payment = (await db(cfg, 'contribution_payments', `id=eq.${paymentId}&event_id=eq.${active.id}&select=id,event_id,member_name,status`))?.[0];
      if (!payment || payment.status !== 'approved') return json({ error: 'Approved payment was not found in the active event.' }, 404);
      const removed = await db(cfg, 'contribution_payments', `id=eq.${paymentId}&event_id=eq.${active.id}&status=eq.approved`, {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' }
      });
      if (!removed?.length) return json({ error: 'Approved payment was not removed.' }, 404);
      return json({ ok: true, memberName: payment.member_name });
    }
    if (action === 'developer-reset-event-pin') {
      const eventId=cleanString(body.eventId,36); if(!/^[0-9a-f-]{36}$/i.test(eventId)) return json({error:'Invalid event.'},400);
      let pinFields; try { pinFields=hashTreasurerPin(body.approvalPin); } catch(error) { return json({error:error.message},400); }
      const changed=await db(cfg,'contribution_events',`id=eq.${eventId}`,{method:'PATCH',headers:{Prefer:'return=representation'},body:JSON.stringify(pinFields)});
      if(!changed?.length)return json({error:'Event was not found.'},404);
      return json({ok:true,eventTitle:changed[0].title});
    }
    if (action === 'developer-close-event') {
      const active=(await db(cfg,'contribution_events','select=id,title,active&active=eq.true&limit=1'))?.[0];
      if(!active)return json({error:'There is no active event to close.'},404);
      await db(cfg,'contribution_events',`id=eq.${active.id}`,{method:'PATCH',body:JSON.stringify({active:false})});
      return json({ok:true,eventTitle:active.title});
    }
    if (action === 'developer-treasurer-photo') {
      const eventId = cleanString(body.eventId, 36);
      if (!/^[0-9a-f-]{36}$/i.test(eventId) || typeof body.treasurerPhotoData !== 'string') return json({ error: 'Choose a treasurer photo for the active event.' }, 400);
      const active = (await db(cfg, 'contribution_events', `select=id,active&id=eq.${eventId}&active=eq.true&limit=1`))?.[0];
      if (!active) return json({ error: 'The active contribution event was not found.' }, 404);
      let photoUrl;
      try { photoUrl = await uploadTreasurerPhoto(cfg, body.treasurerPhotoData); }
      catch (error) { return json({ error: `Treasurer photo upload failed: ${error.message}` }, 503); }
      const updated = await db(cfg, 'contribution_events', `id=eq.${eventId}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ treasurer_photo_url: photoUrl })
      });
      if (!updated?.length) return json({ error: 'The treasurer photo URL was not saved.' }, 503);
      return json({ ok: true, photoUrl });
    }
    if (action === 'developer-approve-payment' || action === 'developer-reject-payment') {
      const paymentId=cleanString(body.paymentId,36);if(!/^[0-9a-f-]{36}$/i.test(paymentId))return json({error:'Invalid payment.'},400);
      const active=(await db(cfg,'contribution_events','select=id&active=eq.true&limit=1'))?.[0];
      const payment=(await db(cfg,'contribution_payments',`id=eq.${paymentId}&select=event_id,member_name`))?.[0];
      if(!active||!payment||payment.event_id!==active.id)return json({error:'Payment does not belong to the active event.'},404);
      const approved=action==='developer-approve-payment';
      const amount=approved?Number(body.verifiedAmount):null;
      if(approved&&(!Number.isSafeInteger(amount)||amount<1||amount>100_000_000))return json({error:'Enter a valid verified amount.'},400);
      await db(cfg,'contribution_payments',`id=eq.${paymentId}`,{method:'PATCH',body:JSON.stringify({status:approved?'approved':'rejected',verified_amount:amount,verified_by:'developer'})});
      return json({ok:true,memberName:payment.member_name});
    }
    if (action === 'developer-devices') return json({ devices: await db(cfg, 'device_registry', 'select=*&order=last_seen.desc&limit=1000') });
    if (action === 'developer-requests') return json({ requests: await db(cfg, 'treasurer_change_requests', 'select=*&status=eq.pending&order=created_at.desc&limit=100') });
    if (action === 'developer-setting') {
      const key = cleanString(body.key, 80);
      if (!['site_paused', 'whatsapp_group_url', 'umukomite_password'].includes(key)) return json({ error: 'Invalid setting.' }, 400);
      let value = body.value;
      if (key === 'site_paused') value = value === true;
      if (key === 'whatsapp_group_url') { value = sanitizeUrl(value); if (!value) return json({ error: 'WhatsApp link must be HTTPS.' }, 400); }
      if (key === 'umukomite_password') {
        value = cleanString(value, 200);
        if (value.length < 12) return json({ error: 'Use a password of at least 12 characters.' }, 400);
      }
      if (key === 'umukomite_password') {
        const versionRow = (await db(cfg, 'site_settings', 'select=value&key=eq.umukomite_session_version&limit=1'))?.[0];
        const currentVersion = versionRow === undefined ? 0 : Number(versionRow.value);
        if (!Number.isSafeInteger(currentVersion) || currentVersion < 0) return json({ error: 'The manager session version setting is invalid.' }, 503);
        const nextVersion = Math.max(Date.now(), currentVersion + 1);
        const saved = await db(cfg, 'site_settings', 'on_conflict=key&select=key,value', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
          body: JSON.stringify([
            { key, value },
            { key: 'umukomite_session_version', value: nextVersion }
          ])
        });
        const savedKeys = new Set(Array.isArray(saved) ? saved.map(row => row.key) : []);
        if (!savedKeys.has(key) || !savedKeys.has('umukomite_session_version')) return json({ error: 'The setting was not saved in Supabase.' }, 503);
      } else {
        const saved = await db(cfg, 'site_settings', 'on_conflict=key&select=key,value', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' }, body: JSON.stringify({ key, value }) });
        if (!Array.isArray(saved) || saved[0]?.key !== key) return json({ error: 'The setting was not saved in Supabase.' }, 503);
      }
      return json({ ok: true });
    }
    if (action === 'developer-device') {
      const id = cleanString(body.deviceId, 36);
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: 'Invalid device id.' }, 400);
      const fields = body.kind === 'block' ? { is_blocked: body.value === true } : body.kind === 'ban' ? { is_banned_from_meet: body.value === true } : null;
      if (!fields) return json({ error: 'Invalid device action.' }, 400);
      await db(cfg, 'device_registry', `device_id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(fields) });
      return json({ ok: true });
    }
    if (action === 'developer-phone-request') {
      const id = cleanString(body.requestId, 36), phone = cleanString(body.phone, 16), name = cleanString(body.treasurerName, 80);
      if (!/^[0-9a-f-]{36}$/i.test(id) || !/^07[89]\d{7}$/.test(phone) || !name) return json({ error: 'Invalid event or MTN number.' }, 400);
      const req = (await db(cfg, 'treasurer_change_requests', `id=eq.${id}&select=event_id`))?.[0];
      if (!req) return json({ error: 'Change request was not found.' }, 404);
      await db(cfg, 'contribution_events', `id=eq.${req.event_id}`, { method: 'PATCH', body: JSON.stringify({ treasurer_phone: phone, treasurer_name: name }) });
      await db(cfg, 'treasurer_change_requests', `id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'approved' }) });
      return json({ ok: true });
    }
    if (action === 'device-state') {
      const deviceId = cleanString(body.deviceId, 36);
      if (!/^[0-9a-f-]{36}$/i.test(deviceId) || !verifyDeviceToken(deviceId, body.deviceToken)) return json({ error: 'Device authorization required.' }, 401);
      const device = (await db(cfg, 'device_registry', `select=is_blocked,is_banned_from_meet&device_id=eq.${deviceId}&limit=1`))?.[0];
      return json({ paused: (await db(cfg, 'site_settings', 'select=value&key=eq.site_paused'))?.[0]?.value === true, blocked: device?.is_blocked === true, bannedFromMeet: device?.is_banned_from_meet === true });
    }
    return json({ error: 'Unknown site action.' }, 400);
  } catch (error) {
    console.error('Site administration request failed:', error.message);
    const message = typeof error?.message === 'string' ? error.message.trim().slice(0, 220) : '';
    return json({ error: isLocalDevRuntime() ? (message || 'Local server or database configuration error.') : 'The site action could not be completed.' }, 503);
  }
}

export default async function handler(request) {
  const preflight = localCorsPreflight(request);
  if (preflight) return preflight;
  return withLocalCors(await handleSiteAdminRequest(request), request);
}

function sanitizeUrl(value) { return typeof value === 'string' && /^https:\/\//i.test(value) ? value : null; }
function isSafeDeletedArchiveKey(key) {
  return typeof key === 'string'
    && key.startsWith('deleted-archive/')
    && !key.split('/').some(part => !part || part === '.' || part === '..');
}
function issueDeveloperToken() {
  const key = process.env.DEV_MASTER_KEY?.trim();
  const secret = process.env.DEVICE_TOKEN_SECRET?.trim();
  if (!key || !secret || secret.length < 32) throw new Error('Developer configuration missing.');
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const sig = createHmac('sha256', secret).update(`developer.${expires}`).digest('base64url');
  return `${expires}.${sig}`;
}
