import { cleanString, config, db, json, manager, sitePaused, verifyDeviceToken } from '../contributions-api.mjs';
import { localCorsPreflight, withLocalCors } from '../local-dev.mjs';

const ROOM_NAME = () => process.env.LIVEKIT_ROOM_NAME?.trim() || 'drama-team-family';

async function handleMeetingChat(request) {
  if (!['POST', 'DELETE'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405);
  let body = {};
  const hasBody = request.method === 'POST'
    || Number(request.headers.get('content-length') || 0) > 0
    || Boolean(request.headers.get('transfer-encoding'));
  if (hasBody) {
    try { body = await request.json(); }
    catch { return json({ error: 'Request body must be valid JSON.' }, 400); }
  }

  let cfg;
  try { cfg = config(); }
  catch { return json({ error: 'Meeting chat is not configured.' }, 503); }

  const clearRequested = request.method === 'DELETE' || body.action === 'clear';
  if (clearRequested) {
    let managerSession;
    try { managerSession = await manager(request, body); }
    catch { return json({ error: 'Umukomite sign-in could not be verified.' }, 503); }
    if (!managerSession) return json({ error: 'A valid Umukomite sign-in is required to clear meeting chat.' }, 401);
    const roomName = ROOM_NAME();
    const roomFilter = new URLSearchParams({
      select: 'id,room_name,sender_name,sender_role,device_id,message,created_at',
      room_name: `eq.${roomName}`,
      order: 'created_at.asc,id.asc'
    });
    const messages = [];
    for (let start = 0; ; start += 1000) {
      const page = await db(cfg, 'meeting_chat_messages', roomFilter.toString(), {
        headers: { 'Range-Unit': 'items', Range: `${start}-${start + 999}` }
      });
      if (!Array.isArray(page)) return json({ error: 'Meeting chat could not be archived.' }, 503);
      messages.push(...page);
      if (page.length < 1000) break;
    }
    if (!messages.length) return json({ ok: true, clearedCount: 0 });

    const archiveRows = messages.map(row => ({
      original_message_id: row.id,
      room_name: row.room_name,
      sender_name: row.sender_name,
      sender_role: row.sender_role,
      device_id: row.device_id,
      message: row.message,
      original_created_at: row.created_at,
      deleted_by: cleanString(managerSession.name, 80) || 'Umukomite'
    }));
    const archiveQuery = new URLSearchParams({ on_conflict: 'original_message_id', select: 'original_message_id' });
    for (let start = 0; start < archiveRows.length; start += 500) {
      await db(cfg, 'deleted_meeting_chat_archive', archiveQuery.toString(), {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
        body: JSON.stringify(archiveRows.slice(start, start + 500))
      });
    }

    let clearedCount = 0;
    for (let start = 0; start < messages.length; start += 500) {
      const ids = messages.slice(start, start + 500).map(row => row.id);
      const deleteQuery = new URLSearchParams({ id: `in.(${ids.join(',')})`, select: 'id' });
      const removed = await db(cfg, 'meeting_chat_messages', deleteQuery.toString(), {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' }
      });
      clearedCount += Array.isArray(removed) ? removed.length : 0;
    }
    return json({ ok: true, clearedCount });
  }

  if (request.method !== 'POST' || (body.action && body.action !== 'send')) return json({ error: 'Unknown meeting chat action.' }, 400);
  let paused;
  try { paused = await sitePaused(cfg); }
  catch { return json({ error: 'Meeting chat status is unavailable.' }, 503); }
  if (paused) return json({ error: 'Website temporarily paused.' }, 503);

  const deviceId = cleanString(body.deviceId || request.headers.get('x-dtf-device-id'), 36);
  const deviceToken = body.deviceToken || request.headers.get('x-dtf-device-token');
  if (!/^[0-9a-f-]{36}$/i.test(deviceId) || !verifyDeviceToken(deviceId, deviceToken)) {
    return json({ error: 'A valid registered device is required to send meeting chat.' }, 401);
  }
  const deviceRows = await db(cfg, 'device_registry', `select=device_id,name,role,is_blocked,is_banned_from_meet&device_id=eq.${deviceId}&limit=1`);
  const device = deviceRows?.[0];
  if (!device) return json({ error: 'This device is not registered.' }, 401);
  if (device.is_blocked === true) return json({ error: 'This device is blocked.' }, 403);
  if (device.is_banned_from_meet === true) return json({ error: 'This device is banned from meetings.' }, 403);

  let senderRole = 'umufamiliye';
  let senderName = cleanString(body.displayName, 80) || 'Visitor';
  if (body.role === 'umukomite') {
    let managerSession;
    try { managerSession = await manager(request, body); }
    catch { return json({ error: 'Umukomite sign-in could not be verified.' }, 503); }
    if (!managerSession) return json({ error: 'A valid Umukomite sign-in is required to send as a manager.' }, 401);
    senderRole = 'umukomite';
    senderName = cleanString(body.displayName, 80) || cleanString(managerSession.name, 80) || 'Visitor';
  } else if (!['umufamiliye', 'member', undefined].includes(body.role)) {
    return json({ error: 'Invalid meeting chat role.' }, 400);
  }

  if (typeof body.message !== 'string' || body.message.trim().length > 500) return json({ error: 'Enter a message of 1 to 500 characters.' }, 400);
  const message = cleanString(body.message, 500);
  if (!message) return json({ error: 'Enter a message of 1 to 500 characters.' }, 400);
  const rows = await db(cfg, 'meeting_chat_messages', 'select=id,room_name,sender_name,sender_role,device_id,message,created_at', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      room_name: ROOM_NAME(), sender_name: senderName, sender_role: senderRole,
      device_id: deviceId, message
    })
  });
  if (!rows?.[0]) return json({ error: 'Meeting chat message was not saved.' }, 503);
  return json({ message: rows[0] }, 201);
}

export default async function handler(request) {
  const preflight = localCorsPreflight(request);
  if (preflight) return preflight;
  try { return withLocalCors(await handleMeetingChat(request), request); }
  catch (error) {
    console.error('Meeting chat request failed:', error.message);
    return withLocalCors(json({ error: 'The meeting chat request could not be completed.' }, 503), request);
  }
}
