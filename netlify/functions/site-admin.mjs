import { config, db, json, manager, cleanString, verifyDeviceToken, enforceRequest, summarizeLedger, hashTreasurerPin, uploadTreasurerPhoto } from '../contributions-api.mjs';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { isLocalDeveloperRequest, isLocalDevRuntime, localCorsPreflight, upstreamProxyTimeoutMs, withLocalCors } from '../local-dev.mjs';
import { validDeveloperToken } from '../developer-session.mjs';
import { authorizeB2, copyCurrentB2File, deleteB2FileVersions, getB2Config, getB2DownloadAuthorization, makeB2DownloadUrl } from '../b2-storage.mjs';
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

const canonicalDeviceId = value => {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) ? id : null;
};

function analyticsDays(value, fallback = 7) {
  const days = Number(value);
  return [1, 7, 30].includes(days) ? days : fallback;
}

function requestLocationLabel(request) {
  const hostname = new URL(request.url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(hostname)) return 'Localhost';

  let geo = null;
  const encodedGeo = request.headers.get('x-nf-geo')?.trim();
  if (encodedGeo) {
    const candidates = [encodedGeo];
    try {
      const decoded = Buffer.from(encodedGeo, 'base64').toString('utf8');
      if (decoded && decoded !== encodedGeo) candidates.push(decoded);
    } catch {}
    for (const candidate of candidates) {
      try { geo = JSON.parse(candidate); break; } catch {}
    }
  }

  const city = cleanString(geo?.city, 80);
  const region = cleanString(geo?.subdivision?.name, 80);
  const country = cleanString(geo?.country?.name || geo?.country?.code, 80)
    || cleanString(request.headers.get('x-country') || request.headers.get('cf-ipcountry'), 80);
  const parts = [];
  for (const value of [city, region, country]) {
    if (value && !parts.some(part => part.toLowerCase() === value.toLowerCase())) parts.push(value);
  }
  return parts.length ? parts.join(', ').slice(0, 200) : null;
}

async function fetchAllRows(cfg, table, query = '', pageSize = 1000) {
  const base = new URLSearchParams(query);
  base.delete('offset');
  base.delete('limit');
  const rows = [];
  for (let offset = 0; offset < 1_000_000; offset += pageSize) {
    const pageQuery = new URLSearchParams(base);
    pageQuery.set('offset', String(offset));
    pageQuery.set('limit', String(pageSize));
    const page = await db(cfg, table, pageQuery.toString());
    if (!Array.isArray(page)) throw new Error(`Supabase returned an invalid ${table} list.`);
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
  throw new Error(`The ${table} history is too large to load safely in one request.`);
}

function selectedUuids(value, limit = 500) {
  if (!Array.isArray(value)) return [];
  const ids = [...new Set(value.map(canonicalDeviceId).filter(Boolean))];
  return ids.length <= limit ? ids : null;
}

async function deleteRowsByIds(cfg, table, ids, column = 'id') {
  let deletedCount = 0;
  for (let start = 0; start < ids.length; start += 100) {
    const chunk = ids.slice(start, start + 100);
    const query = new URLSearchParams({ [column]: `in.(${chunk.join(',')})`, select: column });
    const removed = await db(cfg, table, query.toString(), {
      method: 'DELETE',
      headers: { Prefer: 'return=representation' }
    });
    deletedCount += Array.isArray(removed) ? removed.length : chunk.length;
  }
  return deletedCount;
}

function resolveDeviceAttribution(devices, sessions, actions, attendance = []) {
  const latest = new Map();
  const consider = (deviceId, name, role, timestamp) => {
    const id = canonicalDeviceId(deviceId);
    if (!id) return;
    const at = Date.parse(timestamp || '') || 0;
    const current = latest.get(id) || { name: '', role: '', at: 0 };
    const safeName = cleanString(name, 80);
    const safeRole = ['member', 'umukomite', 'umufamiliye'].includes(String(role || '').toLowerCase())
      ? String(role).toLowerCase()
      : '';
    if (safeName && !['visitor', 'member', 'meeting participant'].includes(safeName.toLowerCase()) && at >= current.at) {
      current.name = safeName;
      current.at = at;
    }
    if (safeRole && at >= current.at) current.role = safeRole;
    latest.set(id, current);
  };
  for (const device of devices) consider(device.device_id, device.name, device.role, device.last_seen);
  for (const session of sessions) consider(session.device_id, session.display_name, '', session.last_ping_at || session.entered_at);
  for (const action of actions) consider(action.device_id, action.actor_name, action.action_type === 'Umukomite Login' ? 'umukomite' : '', action.created_at);
  for (const attendee of attendance) consider(attendee.device_id, attendee.display_name, attendee.role, attendee.joined_at);

  const resolved = id => latest.get(canonicalDeviceId(id)) || { name: '', role: '', at: 0 };
  const normalizedDevices = new Map();
  for (const device of devices) {
    const id = canonicalDeviceId(device.device_id);
    if (!id) continue;
    const attribution = resolved(id);
    normalizedDevices.set(id, {
      ...device,
      device_id: id,
      registered: true,
      name: attribution.name || cleanString(device.name, 80) || 'Unknown device',
      role: attribution.role || device.role || 'member',
      resolved_name: attribution.name || cleanString(device.name, 80) || 'Unknown device',
      resolved_role: attribution.role || device.role || 'member'
    });
  }
  const enrich = row => {
    const id = canonicalDeviceId(row.device_id);
    if (!id) return { ...row, device_id: null, resolved_name: '', resolved_role: '' };
    const attribution = resolved(id);
    const device = normalizedDevices.get(id);
    return {
      ...row,
      device_id: id,
      resolved_name: attribution.name || device?.name || cleanString(row.display_name || row.actor_name, 80) || 'Unknown device',
      resolved_role: attribution.role || device?.role || (row.action_type === 'Umukomite Login' ? 'umukomite' : '')
    };
  };
  for (const row of sessions) Object.assign(row, enrich(row));
  for (const row of actions) Object.assign(row, enrich(row));
  for (const row of attendance) Object.assign(row, enrich(row));
  for (const row of [...sessions, ...actions, ...attendance]) {
    const id = canonicalDeviceId(row.device_id);
    if (!id || normalizedDevices.has(id)) continue;
    const attribution = resolved(id);
    normalizedDevices.set(id, {
      device_id: id,
      name: attribution.name || row.resolved_name || 'Unknown device',
      role: attribution.role || row.resolved_role || '',
      last_seen: row.last_ping_at || row.entered_at || row.created_at || row.joined_at || null,
      is_blocked: false,
      is_banned_from_meet: false,
      registered: false,
      resolved_name: attribution.name || row.resolved_name || 'Unknown device',
      resolved_role: attribution.role || row.resolved_role || ''
    });
  }
  return [...normalizedDevices.values()];
}

async function getDeveloperAnalytics(cfg, value) {
  const days = analyticsDays(value);
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const [sessions, actions, registeredDevices] = await Promise.all([
    fetchAllRows(cfg, 'device_sessions', `select=id,device_id,display_name,page_path,entered_at,last_ping_at,left_at,duration_seconds,location_label&entered_at=gte.${encodeURIComponent(cutoff)}&order=entered_at.desc`),
    fetchAllRows(cfg, 'site_activity_logs', `select=id,device_id,actor_name,action_type,target_detail,page_path,created_at&created_at=gte.${encodeURIComponent(cutoff)}&order=created_at.desc`),
    fetchAllRows(cfg, 'device_registry', 'select=device_id,name,role,is_blocked,is_banned_from_meet,last_seen&order=last_seen.desc')
  ]);
  const devices = resolveDeviceAttribution(registeredDevices, sessions, actions);
  const latestLocations = new Map();
  for (const session of sessions) {
    const id = canonicalDeviceId(session.device_id);
    const locationLabel = cleanString(session.location_label, 200);
    if (id && locationLabel && !latestLocations.has(id)) latestLocations.set(id, locationLabel);
  }
  for (const device of devices) device.location_label = latestLocations.get(device.device_id) || null;
  const recentDeviceIds = new Set([...sessions, ...actions].map(row => canonicalDeviceId(row.device_id)).filter(Boolean));
  return {
    days,
    cutoff,
    sessions,
    actions,
    devices: devices.filter(device => recentDeviceIds.has(device.device_id) || (Date.parse(device.last_seen || '') || 0) >= Date.parse(cutoff))
  };
}

function supabaseStorageHeaders(cfg) {
  return {
    apikey: cfg.key,
    ...(cfg.key.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${cfg.key}` })
  };
}

function safeStoragePath(path) {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('The restore target has an invalid storage path.');
  }
  return path.split('/').map(encodeURIComponent).join('/');
}

async function uploadRestoredPhotoObject(cfg, path, bytes, contentType) {
  const response = await fetch(`${cfg.url}/storage/v1/object/photos/${safeStoragePath(path)}`, {
    method: 'POST',
    headers: { ...supabaseStorageHeaders(cfg), 'Content-Type': contentType || 'application/octet-stream', 'x-upsert': 'false' },
    body: bytes
  });
  if (!response.ok) throw new Error(`Could not restore a media file to Supabase Storage (${response.status}).`);
}

async function removeRestoredPhotoObjects(cfg, paths) {
  if (!paths.length) return;
  const response = await fetch(`${cfg.url}/storage/v1/object/photos`, {
    method: 'DELETE',
    headers: { ...supabaseStorageHeaders(cfg), 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefixes: paths })
  });
  if (!response.ok) throw new Error(`Could not clean up restored Supabase Storage files (${response.status}).`);
}

async function downloadArchivedObject(auth, download, fileKey) {
  if (!isSafeDeletedArchiveKey(fileKey)) throw new Error('The archive item has an invalid Backblaze file key.');
  const response = await fetch(makeB2DownloadUrl(auth, fileKey, download.authorizationToken));
  if (!response.ok) throw new Error(`Could not download archived media from Backblaze (${response.status}).`);
  return { bytes: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get('content-type') || 'application/octet-stream' };
}

async function getDeletedMediaArchiveItem(cfg, archiveId) {
  const query = new URLSearchParams({ select: 'id,media_type,original_id,title,group_title,uploader_name,b2_media_key,b2_thumb_key,mime_type,file_size,original_created_at', id: `eq.${archiveId}`, limit: '1' });
  return (await db(cfg, 'deleted_media_archive', query.toString()))?.[0] || null;
}

async function permanentlyDeleteArchivedMedia(cfg, archiveId) {
  const item = await getDeletedMediaArchiveItem(cfg, archiveId);
  if (!item) return false;
  const keys = [item.b2_media_key, item.b2_thumb_key].filter(Boolean);
  if (keys.some(key => !isSafeDeletedArchiveKey(key))) throw new Error('The archive item has an invalid Backblaze file key.');
  if (keys.length) {
    const auth = await authorizeB2(getB2Config(), { requiredCapabilities: ['listFiles', 'deleteFiles'], fileKeys: keys });
    for (const key of keys) await deleteB2FileVersions(auth, key);
  }
  const removed = await db(cfg, 'deleted_media_archive', `id=eq.${archiveId}`, {
    method: 'DELETE', headers: { Prefer: 'return=representation' }
  });
  if (!removed?.length) throw new Error('Archived media was not removed from the database.');
  return true;
}

async function restoreArchivedMedia(cfg, archiveId) {
  const item = await getDeletedMediaArchiveItem(cfg, archiveId);
  if (!item) throw new Error('Archived media was not found.');
  if (!isSafeDeletedArchiveKey(item.b2_media_key)) throw new Error('The archived original file is no longer available.');
  const originalId = canonicalDeviceId(item.original_id) || randomUUID();
  const groupTitle = cleanString(item.group_title, 255) || 'Previous uploads';
  const auth = await authorizeB2(getB2Config(), {
    requiredCapabilities: ['listFiles', 'readFiles', 'shareFiles', ...(item.media_type === 'video' ? ['writeFiles'] : [])],
    fileKeys: [item.b2_media_key, item.b2_thumb_key, ...(item.media_type === 'video' ? ['videos/'] : [])].filter(Boolean)
  });
  const download = await getB2DownloadAuthorization(auth, 'deleted-archive/', 300);
  const original = await downloadArchivedObject(auth, download, item.b2_media_key);
  const extension = (item.title || '').match(/\.([a-z0-9]{1,10})$/i)?.[1]?.toLowerCase()
    || (item.mime_type || original.contentType || '').split('/')[1]?.split(/[;+]/)[0]?.replace(/[^a-z0-9]/gi, '').toLowerCase()
    || (item.media_type === 'video' ? 'mp4' : 'jpg');
  let restoredB2Key = null;
  const uploadedStoragePaths = [];
  try {
    let row;
    if (item.media_type === 'photo') {
      const storagePath = `restored/${randomUUID()}.${extension}`;
      await uploadRestoredPhotoObject(cfg, storagePath, original.bytes, item.mime_type || original.contentType);
      uploadedStoragePaths.push(storagePath);
      let thumbnailPath = null;
      if (isSafeDeletedArchiveKey(item.b2_thumb_key)) {
        const thumbnail = await downloadArchivedObject(auth, download, item.b2_thumb_key);
        thumbnailPath = `${storagePath}.thumb.webp`;
        await uploadRestoredPhotoObject(cfg, thumbnailPath, thumbnail.bytes, thumbnail.contentType || 'image/webp');
        uploadedStoragePaths.push(thumbnailPath);
      }
      row = {
        id: originalId,
        file_name: cleanString(item.title, 255) || 'Restored photo',
        group_title: groupTitle,
        storage_path: storagePath,
        uploaded_by: cleanString(item.uploader_name, 80) || 'Restored archive',
        file_size: original.bytes.length,
        created_at: item.original_created_at || new Date().toISOString()
      };
      const inserted = await db(cfg, 'photos', 'select=id', {
        method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(row)
      });
      if (!Array.isArray(inserted) || !inserted.length) throw new Error('The restored photo record was not created.');
    } else if (item.media_type === 'video') {
      const activeFileKey = `videos/${randomUUID()}.${extension}`;
      const copied = await copyCurrentB2File(auth, item.b2_media_key, activeFileKey);
      restoredB2Key = activeFileKey;
      let thumbnailPath = null;
      if (isSafeDeletedArchiveKey(item.b2_thumb_key)) {
        const thumbnail = await downloadArchivedObject(auth, download, item.b2_thumb_key);
        const thumbExt = item.b2_thumb_key.match(/\.([a-z0-9]{1,10})$/i)?.[1]?.toLowerCase() || 'webp';
        thumbnailPath = `video-thumbnails/${randomUUID()}.${thumbExt}`;
        await uploadRestoredPhotoObject(cfg, thumbnailPath, thumbnail.bytes, thumbnail.contentType || `image/${thumbExt}`);
        uploadedStoragePaths.push(thumbnailPath);
      }
      row = {
        id: originalId,
        title: cleanString(item.title, 255) || 'Restored video',
        group_title: groupTitle,
        file_key: activeFileKey,
        file_hash: null,
        thumbnail_path: thumbnailPath,
        created_at: item.original_created_at || new Date().toISOString()
      };
      const inserted = await db(cfg, 'videos', 'select=id', {
        method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(row)
      });
      if (!Array.isArray(inserted) || !inserted.length) throw new Error('The restored video record was not created.');
      restoredB2Key = null;
      void copied;
    } else {
      throw new Error('The archive item has an unsupported media type.');
    }
  } catch (error) {
    if (restoredB2Key) {
      try {
        const cleanupAuth = await authorizeB2(getB2Config(), { requiredCapabilities: ['listFiles', 'deleteFiles'], fileKeys: [restoredB2Key] });
        await deleteB2FileVersions(cleanupAuth, restoredB2Key);
      } catch (cleanupError) { console.warn('Could not clean up a failed media restore:', cleanupError.message); }
    }
    if (uploadedStoragePaths.length) {
      try { await removeRestoredPhotoObjects(cfg, uploadedStoragePaths); }
      catch (cleanupError) { console.warn('Could not clean up failed restored storage objects:', cleanupError.message); }
    }
    throw error;
  }
  const removed = await db(cfg, 'deleted_media_archive', `id=eq.${archiveId}`, { method: 'DELETE', headers: { Prefer: 'return=representation' } });
  if (!removed?.length) throw new Error('Media was restored, but its archive record could not be removed. Refresh before retrying.');
  try {
    await deleteB2FileVersions(auth, item.b2_media_key);
    if (item.b2_thumb_key) await deleteB2FileVersions(auth, item.b2_thumb_key);
  } catch (error) { console.warn('Could not remove copied archive files after restore:', error.message); }
  return { id: originalId, mediaType: item.media_type };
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
      const id = canonicalDeviceId(gate.deviceId);
      authenticatedDevice = id ? { id, record: gate.device } : null;
    }
    if (action === 'status') {
      const deviceId = canonicalDeviceId(request.method === 'GET' ? new URL(request.url).searchParams.get('deviceId') : body.deviceId);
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
      const deviceId = canonicalDeviceId(cleanString(body.deviceId, 36)), name = cleanString(body.name, 80);
      if (!deviceId || !name || !['member', 'umukomite'].includes(body.role)) return json({ error: 'Invalid device registration.' }, 400);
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
      const deviceId = canonicalDeviceId(cleanString(body.deviceId || request.headers.get('x-dtf-device-id'), 36));
      const headerDeviceId = canonicalDeviceId(cleanString(request.headers.get('x-dtf-device-id'), 36));
      const deviceToken = body.deviceToken || request.headers.get('x-dtf-device-token');
      if (!deviceId || (headerDeviceId && headerDeviceId !== deviceId) || !verifyDeviceToken(deviceId, deviceToken)) {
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
      const suppliedLocation = typeof body.precise_location === 'string'
        ? cleanString(body.precise_location, 200)
        : cleanString(body.precise_location?.label, 200);
      const locationLabel = suppliedLocation || requestLocationLabel(request);
      const now = new Date();
      if (event === 'start') {
        const enteredAt = now.toISOString();
        const rows = await db(cfg, 'device_sessions', 'on_conflict=id&select=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
          body: JSON.stringify({
            id: sessionId, device_id: deviceId, display_name: displayName,
            page_path: pagePath, entered_at: enteredAt, last_ping_at: enteredAt,
            left_at: null, duration_seconds: 0, location_label: locationLabel
          })
        });
        if (!rows?.length) return json({ error: 'This page visit could not be started.' }, 503);
        await logSiteActivity(cfg, { deviceId, actorName: displayName, actionType: 'Page Visit Started', targetDetail: pagePath, pagePath });
        return json({ ok: true, enteredAt, locationLabel });
      }
      const visit = (await db(cfg, 'device_sessions', `select=entered_at,left_at&id=eq.${sessionId}&device_id=eq.${deviceId}&limit=1`))?.[0];
      if (!visit) return json({ error: 'This page visit was not found.' }, 404);
      if (visit.left_at) return json({ ok: true, alreadyLeft: true });
      const enteredAt = Date.parse(visit.entered_at);
      if (!Number.isFinite(enteredAt)) return json({ error: 'This page visit has an invalid start time.' }, 503);
      const fields = {
        last_ping_at: now.toISOString(),
        duration_seconds: Math.max(0, Math.floor((now.getTime() - enteredAt) / 1000)),
        location_label: locationLabel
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
        order: 'deleted_at.desc'
      });
      const items = await fetchAllRows(cfg, 'deleted_media_archive', query.toString());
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
      if (!await permanentlyDeleteArchivedMedia(cfg, archiveId)) return json({ error: 'Archived item was not found.' }, 404);
      return json({ ok: true });
    }
    if (['developer-delete-archived-media-bulk', 'developer-clear-all-deleted-media'].includes(action)) {
      const ids = action === 'developer-clear-all-deleted-media'
        ? (await fetchAllRows(cfg, 'deleted_media_archive', 'select=id&order=deleted_at.desc')).map(item => canonicalDeviceId(item.id)).filter(Boolean)
        : selectedUuids(body.archiveIds, 500);
      if (ids === null) return json({ error: 'Choose 500 or fewer archived media items at a time.' }, 400);
      if (action !== 'developer-clear-all-deleted-media' && !ids.length) return json({ error: 'Select at least one archived media item.' }, 400);
      const deleted = [];
      const failed = [];
      for (const archiveId of ids) {
        try { if (await permanentlyDeleteArchivedMedia(cfg, archiveId)) deleted.push(archiveId); }
        catch (error) { failed.push({ id: archiveId, error: cleanString(error?.message, 240) || 'Could not delete this item.' }); }
      }
      return json({ deletedIds: deleted, failed, deletedCount: deleted.length });
    }
    if (action === 'developer-restore-archived-media') {
      const ids = selectedUuids(body.archiveIds || (body.archiveId ? [body.archiveId] : []), 100);
      if (ids === null) return json({ error: 'Choose 100 or fewer archived media items at a time.' }, 400);
      if (!ids.length) return json({ error: 'Select at least one archived media item to restore.' }, 400);
      const restored = [];
      const failed = [];
      for (const archiveId of ids) {
        try { restored.push({ archiveId, ...(await restoreArchivedMedia(cfg, archiveId)) }); }
        catch (error) { failed.push({ id: archiveId, error: cleanString(error?.message, 240) || 'Could not restore this item.' }); }
      }
      return json({ restored, failed, restoredCount: restored.length });
    }
    if (action === 'developer-deleted-meeting-chat-archive') {
      const query = new URLSearchParams({
        select: 'id,original_message_id,room_name,sender_name,sender_role,device_id,message,original_created_at,deleted_by,deleted_at',
        order: 'deleted_at.desc'
      });
      const items = await fetchAllRows(cfg, 'deleted_meeting_chat_archive', query.toString());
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
    if (action === 'developer-delete-archived-meeting-chat-bulk') {
      const ids = selectedUuids(body.archiveIds, 500);
      if (ids === null) return json({ error: 'Choose 500 or fewer archived messages at a time.' }, 400);
      if (!ids.length) return json({ error: 'Select at least one archived message.' }, 400);
      const deletedCount = await deleteRowsByIds(cfg, 'deleted_meeting_chat_archive', ids);
      return json({ ok: true, deletedCount });
    }
    if (action === 'developer-delete-all-archived-meeting-chat') {
      await db(cfg, 'deleted_meeting_chat_archive', 'id=not.is.null', {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' }
      });
      return json({ ok: true });
    }
    if (action === 'developer-meeting-archive') {
      const sessions = await fetchAllRows(cfg, 'meeting_sessions', 'select=id,started_at,ended_at,status&status=eq.archived&order=started_at.desc');
      if (!sessions?.length) return json({ sessions: [], attendance: [] });
      const sessionIds = sessions.map(session => canonicalDeviceId(session.id)).filter(Boolean);
      if (!sessionIds.length) return json({ sessions: [], attendance: [] });
      const attendance = [];
      for (let start = 0; start < sessionIds.length; start += 50) {
        const chunk = sessionIds.slice(start, start + 50);
        const query = new URLSearchParams({ select: 'id,session_id,device_id,display_name,role,joined_at,left_at', session_id: `in.(${chunk.join(',')})`, order: 'joined_at.asc' });
        attendance.push(...await fetchAllRows(cfg, 'meeting_attendance', query.toString()));
      }
      const registeredDevices = await fetchAllRows(cfg, 'device_registry', 'select=device_id,name,role,last_seen&order=last_seen.desc');
      const resolvedDevices = resolveDeviceAttribution(registeredDevices, [], [], attendance);
      const devicesById = new Map(resolvedDevices.map(device => [device.device_id, device]));
      for (const attendee of attendance) {
        const id = canonicalDeviceId(attendee.device_id);
        const device = id ? devicesById.get(id) : null;
        attendee.device_id = id;
        attendee.resolved_name = device?.name || attendee.display_name || '';
        attendee.resolved_role = device?.role || attendee.role || '';
      }
      return json({ sessions, attendance });
    }
    if (action === 'developer-site-analytics') {
      const data = await getDeveloperAnalytics(cfg, body.days);
      return json({ ...data, generatedAt: new Date().toISOString() });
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
    if (action === 'developer-delete-meeting-archive-bulk') {
      const sessionIds = selectedUuids(body.sessionIds, 500);
      const attendanceIds = selectedUuids(body.attendanceIds, 500);
      if (sessionIds === null || attendanceIds === null) return json({ error: 'Choose 500 or fewer attendance records at a time.' }, 400);
      if (!sessionIds.length && !attendanceIds.length) return json({ error: 'Select at least one meeting or attendance row.' }, 400);
      const archivedSessions = await fetchAllRows(cfg, 'meeting_sessions', 'select=id&status=eq.archived');
      const archivedSessionIds = new Set(archivedSessions.map(session => canonicalDeviceId(session.id)).filter(Boolean));
      const eligibleSessionIds = sessionIds.filter(id => archivedSessionIds.has(id));
      const eligibleAttendanceIds = [];
      for (let start = 0; start < attendanceIds.length; start += 100) {
        const chunk = attendanceIds.slice(start, start + 100);
        const query = new URLSearchParams({ select: 'id,session_id', id: `in.(${chunk.join(',')})` });
        const rows = await db(cfg, 'meeting_attendance', query.toString());
        for (const row of Array.isArray(rows) ? rows : []) {
          if (archivedSessionIds.has(canonicalDeviceId(row.session_id))) eligibleAttendanceIds.push(canonicalDeviceId(row.id));
        }
      }
      const deletedAttendanceCount = await deleteRowsByIds(cfg, 'meeting_attendance', eligibleAttendanceIds.filter(Boolean));
      const deletedSessionCount = await deleteRowsByIds(cfg, 'meeting_sessions', eligibleSessionIds.filter(Boolean));
      return json({ ok: true, deletedAttendanceCount, deletedSessionCount });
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
    if (action === 'developer-devices') {
      const data = await getDeveloperAnalytics(cfg, body.days);
      return json({ devices: data.devices, days: data.days, generatedAt: new Date().toISOString() });
    }
    if (action === 'developer-delete-devices-bulk' || action === 'developer-clear-devices') {
      const ids = action === 'developer-clear-devices'
        ? (await fetchAllRows(cfg, 'device_registry', 'select=device_id')).map(device => canonicalDeviceId(device.device_id)).filter(Boolean)
        : selectedUuids(body.deviceIds, 500);
      if (ids === null) return json({ error: 'Choose 500 or fewer devices at a time.' }, 400);
      if (action !== 'developer-clear-devices' && !ids.length) return json({ error: 'Select at least one device.' }, 400);
      return json({ ok: true, deletedCount: await deleteRowsByIds(cfg, 'device_registry', ids, 'device_id') });
    }
    if (action === 'developer-delete-device-visits-bulk' || action === 'developer-clear-device-visits') {
      const ids = action === 'developer-clear-device-visits'
        ? (await fetchAllRows(cfg, 'device_sessions', 'select=id')).map(session => canonicalDeviceId(session.id)).filter(Boolean)
        : selectedUuids(body.sessionIds, 500);
      if (ids === null) return json({ error: 'Choose 500 or fewer device visits at a time.' }, 400);
      if (action !== 'developer-clear-device-visits' && !ids.length) return json({ error: 'Select at least one device visit.' }, 400);
      return json({ ok: true, deletedCount: await deleteRowsByIds(cfg, 'device_sessions', ids) });
    }
    if (action === 'developer-delete-site-activity-bulk' || action === 'developer-clear-site-activity') {
      const ids = action === 'developer-clear-site-activity'
        ? (await fetchAllRows(cfg, 'site_activity_logs', 'select=id')).map(row => canonicalDeviceId(row.id)).filter(Boolean)
        : selectedUuids(body.logIds, 500);
      if (ids === null) return json({ error: 'Choose 500 or fewer activity records at a time.' }, 400);
      if (action !== 'developer-clear-site-activity' && !ids.length) return json({ error: 'Select at least one activity record.' }, 400);
      return json({ ok: true, deletedCount: await deleteRowsByIds(cfg, 'site_activity_logs', ids) });
    }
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
      const id = canonicalDeviceId(body.deviceId);
      if (!id) return json({ error: 'Invalid device id.' }, 400);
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
