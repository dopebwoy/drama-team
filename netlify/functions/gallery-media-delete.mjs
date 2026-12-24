import { verifyManagerSession } from '../manager-session.mjs';
import { verifyDeviceToken } from '../contributions-api.mjs';
import { authorizeB2, copyCurrentB2File, deleteB2FileVersions, getB2Config, uploadB2File } from '../b2-storage.mjs';
import { logSiteActivity } from '../site-activity.mjs';

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }
});

function getSupabaseConfig() {
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!supabaseUrl || !serviceKey) {
    throw new Error('Gallery deletion needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Netlify.');
  }

  const url = new URL(supabaseUrl);
  if (url.protocol !== 'https:') throw new Error('Supabase deletion endpoint must use HTTPS.');
  return { supabaseUrl: url.origin, serviceKey };
}

function responseMessage(payload, fallback) {
  const detail = [payload?.message, payload?.error, payload?.msg]
    .find(value => typeof value === 'string' && value.trim());
  return detail || fallback;
}

async function supabaseRequest(config, pathname, options = {}) {
  const authHeaders = config.serviceKey.startsWith('sb_secret_')
    ? {}
    : { Authorization: `Bearer ${config.serviceKey}` };
  const response = await fetch(`${config.supabaseUrl}${pathname}`, {
    ...options,
    headers: {
      apikey: config.serviceKey,
      ...authHeaders,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  const payload = text ? (() => { try { return JSON.parse(text); } catch { return null; } })() : null;
  if (!response.ok) {
    const method = (options.method || 'GET').toUpperCase();
    const resource = pathname.split('?')[0];
    const code = typeof payload?.code === 'string' ? ` ${payload.code}` : '';
    const detail = responseMessage(payload, '');
    throw new Error(`${method} ${resource} failed (${response.status}${code})${detail ? `: ${detail}` : ''}.`);
  }
  return payload;
}

async function countArchivedMediaSince(config, since, mediaType) {
  const query = new URLSearchParams({ select: 'id', deleted_at: `gte.${since}` });
  if (mediaType) query.set('media_type', `eq.${mediaType}`);
  const authHeaders = config.serviceKey.startsWith('sb_secret_')
    ? {}
    : { Authorization: `Bearer ${config.serviceKey}` };
  const response = await fetch(`${config.supabaseUrl}/rest/v1/deleted_media_archive?${query}`, {
    method: 'HEAD',
    headers: {
      apikey: config.serviceKey,
      ...authHeaders,
      Prefer: 'count=exact',
      Range: '0-0',
      'Range-Unit': 'items'
    }
  });
  if (!response.ok) throw new Error(`Archive count request failed (${response.status}).`);
  const match = response.headers.get('content-range')?.match(/\/(\d+)$/);
  if (!match) throw new Error('Archive count response did not include an exact total.');
  return Number(match[1]);
}

async function updateMassDeleteAlert(config) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const [photoCount, totalCount] = await Promise.all([
    countArchivedMediaSince(config, since, 'photo'),
    countArchivedMediaSince(config, since)
  ]);
  if (photoCount < 100) return;
  await supabaseRequest(config, '/rest/v1/site_settings?on_conflict=key&select=key,value', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({
      key: 'mass_delete_alert',
      value: { photoCount, totalCount, triggeredAt: new Date().toISOString(), acknowledged: false }
    })
  });
}

async function resolveDeletedBy(config, body) {
  const fallbackName = typeof body?.managerName === 'string'
    ? body.managerName.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80)
    : '';
  const deviceId = typeof body?.deviceId === 'string' ? body.deviceId : '';
  if (/^[0-9a-f-]{36}$/i.test(deviceId) && verifyDeviceToken(deviceId, body?.deviceToken)) {
    try {
      const query = new URLSearchParams({ select: 'name,role', device_id: `eq.${deviceId}`, limit: '1' });
      const rows = await supabaseRequest(config, `/rest/v1/device_registry?${query}`);
      const device = Array.isArray(rows) ? rows[0] : null;
      const registeredName = typeof device?.name === 'string'
        ? device.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80)
        : '';
      if (registeredName && device.role === 'umukomite') return registeredName;
    } catch (error) {
      console.warn('Could not resolve the gallery deleter from the device registry:', error.message);
    }
  }
  return fallbackName || 'Umukomite (unknown device)';
}

async function removePhotoStorage(config, paths) {
  if (!paths.length) return;
  const response = await supabaseRequest(config, '/storage/v1/object/photos', {
    method: 'DELETE',
    body: JSON.stringify({ prefixes: paths })
  });
  return response;
}

function supabaseStorageHeaders(config) {
  return {
    apikey: config.serviceKey,
    ...(config.serviceKey.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${config.serviceKey}` })
  };
}

function encodeStoragePath(storagePath) {
  if (typeof storagePath !== 'string' || !storagePath || storagePath.startsWith('/') || storagePath.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('The photo has an invalid Supabase Storage path; its record was kept.');
  }
  return storagePath.split('/').map(encodeURIComponent).join('/');
}

async function downloadPhotoStorage(config, storagePath, { optional = false } = {}) {
  const response = await fetch(`${config.supabaseUrl}/storage/v1/object/photos/${encodeStoragePath(storagePath)}`, {
    headers: supabaseStorageHeaders(config)
  });
  if (optional && response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Could not download a photo archive file from Supabase Storage (${response.status}).`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  return {
    bytes,
    contentType: response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
  };
}

async function insertArchiveRecord(config, record) {
  const inserted = await supabaseRequest(config, '/rest/v1/deleted_media_archive?select=id', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(record)
  });
  if (!Array.isArray(inserted) || !inserted.length) throw new Error('The deleted media archive record was not saved.');
  return inserted[0];
}

async function findExistingArchive(config, mediaType, originalId) {
  const query = new URLSearchParams({
    select: 'id,b2_media_key,b2_thumb_key,deleted_by',
    media_type: `eq.${mediaType}`,
    original_id: `eq.${originalId}`,
    order: 'deleted_at.desc',
    limit: '1'
  });
  const rows = await supabaseRequest(config, `/rest/v1/deleted_media_archive?${query}`);
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function recordArchiveDeleterIfMissing(config, archive, deletedBy) {
  if (!archive?.id || archive.deleted_by || !deletedBy) return;
  const query = new URLSearchParams({ id: `eq.${archive.id}`, deleted_by: 'is.null' });
  await supabaseRequest(config, `/rest/v1/deleted_media_archive?${query}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ deleted_by: deletedBy })
  });
}

async function cleanupArchiveFiles(auth, keys) {
  for (const key of keys.filter(Boolean)) {
    try { await deleteB2FileVersions(auth, key); }
    catch (error) { console.warn('Could not clean up an incomplete B2 archive upload:', error.message); }
  }
}

async function deletePhoto(config, auth, id, { skipStorage = false, deletedBy } = {}) {
  const query = new URLSearchParams({ select: 'id,file_name,group_title,storage_path,uploaded_by,file_size,created_at', id: `eq.${id}` });
  const rows = await supabaseRequest(config, `/rest/v1/photos?${query}`);
  const photo = Array.isArray(rows) ? rows[0] : null;
  if (!photo) return;

  const existingArchive = await findExistingArchive(config, 'photo', String(photo.id));
  await recordArchiveDeleterIfMissing(config, existingArchive, deletedBy);
  const original = existingArchive || !photo.storage_path
    ? null
    : await downloadPhotoStorage(config, photo.storage_path, { optional: skipStorage });
  if (!original && !skipStorage) throw new Error('The original photo is unavailable in Supabase Storage; its record was kept.');
  const thumbnailPath = `${photo.storage_path}.thumb.webp`;
  const thumbnail = existingArchive || !photo.storage_path ? null : await downloadPhotoStorage(config, thumbnailPath, { optional: true });
  let archived = existingArchive;
  if (!archived) {
    const archiveId = crypto.randomUUID();
    const mediaKey = original ? `deleted-archive/photos/${archiveId}/original` : null;
    const thumbKey = thumbnail ? `deleted-archive/photos/${archiveId}/thumbnail.webp` : null;
    const uploadedKeys = [];
    try {
      if (original) {
        uploadedKeys.push(mediaKey);
        await uploadB2File(auth, mediaKey, original.bytes, original.contentType);
      }
      if (thumbnail) {
        uploadedKeys.push(thumbKey);
        await uploadB2File(auth, thumbKey, thumbnail.bytes, thumbnail.contentType);
      }
      archived = await insertArchiveRecord(config, {
        id: archiveId,
        media_type: 'photo',
        original_id: String(photo.id),
        title: photo.file_name || null,
        group_title: photo.group_title || null,
        uploader_name: photo.uploaded_by || null,
        deleted_by: deletedBy || 'Umukomite (unknown device)',
        b2_media_key: mediaKey,
        b2_thumb_key: thumbKey,
        mime_type: original?.contentType || null,
        file_size: original ? original.bytes.length : (Number(photo.file_size) > 0 ? Number(photo.file_size) : null),
        original_created_at: photo.created_at || null
      });
    } catch (error) {
      await cleanupArchiveFiles(auth, uploadedKeys);
      throw error;
    }
  }

  const paths = photo.storage_path ? [photo.storage_path, thumbnailPath] : [];
  await removePhotoStorage(config, paths);

  const deleteQuery = new URLSearchParams({ id: `eq.${id}`, select: 'id' });
  const deleted = await supabaseRequest(config, `/rest/v1/photos?${deleteQuery}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=representation' }
  });
  if (!Array.isArray(deleted) || deleted.length === 0) {
    throw new Error('The photo record was not removed from Supabase. Refresh and retry.');
  }
}

async function deleteVideo(config, auth, id, { deletedBy } = {}) {
  const query = new URLSearchParams({ select: 'id,title,group_title,file_key,thumbnail_path,created_at', id: `eq.${id}` });
  const rows = await supabaseRequest(config, `/rest/v1/videos?${query}`);
  const video = Array.isArray(rows) ? rows[0] : null;
  if (!video) return;
  if (typeof video.file_key !== 'string' || !/^videos\/[0-9a-f-]{36}(?:\.[a-z0-9]{1,10})?$/i.test(video.file_key)) {
    throw new Error('The video has an invalid B2 file key; its record was kept.');
  }

  const validThumbnailPath = typeof video.thumbnail_path === 'string' && /^video-thumbnails\/[0-9a-f-]{36}\.(?:jpg|webp)$/i.test(video.thumbnail_path)
    ? video.thumbnail_path
    : null;
  const existingArchive = await findExistingArchive(config, 'video', String(video.id));
  await recordArchiveDeleterIfMissing(config, existingArchive, deletedBy);
  let archived = existingArchive;
  if (!archived) {
    const archiveId = crypto.randomUUID();
    const extension = video.file_key.match(/\.([a-z0-9]{1,10})$/i)?.[1]?.toLowerCase() || 'bin';
    const mediaKey = `deleted-archive/videos/${archiveId}/original.${extension}`;
    const thumbKey = validThumbnailPath ? `deleted-archive/thumbs/${archiveId}.${validThumbnailPath.split('.').pop().toLowerCase()}` : null;
    const uploadedKeys = [];
    try {
      uploadedKeys.push(mediaKey);
      const copied = await copyCurrentB2File(auth, video.file_key, mediaKey);
      const thumbnail = validThumbnailPath ? await downloadPhotoStorage(config, validThumbnailPath, { optional: true }) : null;
      if (thumbnail) {
        uploadedKeys.push(thumbKey);
        await uploadB2File(auth, thumbKey, thumbnail.bytes, thumbnail.contentType);
      }
      archived = await insertArchiveRecord(config, {
        id: archiveId,
        media_type: 'video',
        original_id: String(video.id),
        title: video.title || null,
        group_title: video.group_title || null,
        uploader_name: null,
        deleted_by: deletedBy || 'Umukomite (unknown device)',
        b2_media_key: mediaKey,
        b2_thumb_key: thumbnail ? thumbKey : null,
        mime_type: copied?.sourceContentType || copied?.contentType || 'application/octet-stream',
        file_size: Number.isSafeInteger(Number(copied?.sourceContentLength)) ? Number(copied.sourceContentLength) : null,
        original_created_at: video.created_at || null
      });
    } catch (error) {
      await cleanupArchiveFiles(auth, uploadedKeys);
      throw error;
    }
  }

  await deleteB2FileVersions(auth, video.file_key);
  if (validThumbnailPath) await removePhotoStorage(config, [validThumbnailPath]);

  const deleteQuery = new URLSearchParams({ id: `eq.${id}`, select: 'id' });
  const deleted = await supabaseRequest(config, `/rest/v1/videos?${deleteQuery}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=representation' }
  });
  if (!Array.isArray(deleted) || deleted.length === 0) {
    throw new Error('The video file was removed, but its database record remains. Retry to finish cleanup.');
  }
}

export default async function handler(request) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);

  let body;
  try { body = await request.json(); }
  catch { return json({ error: 'Request body must be valid JSON.' }, 400); }

  if (!await verifyManagerSession(body?.sessionToken)) {
    return json({ error: 'A valid Umukomite sign-in is required.' }, 401);
  }

  const mediaType = body?.mediaType;
  const ids = Array.isArray(body?.ids)
    ? [...new Set(body.ids
        .map(id => typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? String(id) : id)
        .filter(id => typeof id === 'string' && (/^[0-9a-f-]{36}$/i.test(id) || /^\d{1,20}$/.test(id))))]
    : [];
  if (!['photo', 'video'].includes(mediaType) || !ids.length || ids.length > 50) {
    return json({ error: 'Choose up to 50 valid gallery items to delete.' }, 400);
  }

  let config;
  let b2Config;
  let b2Auth;
  try {
    config = getSupabaseConfig();
    b2Config = getB2Config();
    b2Auth = await authorizeB2(b2Config, {
      requiredCapabilities: ['listFiles', 'readFiles', 'writeFiles', 'deleteFiles']
    });
  }
  catch (error) { return json({ error: error.message }, 503); }

  const deletedBy = await resolveDeletedBy(config, body);
  const activityDeviceId = typeof body.deviceId === 'string' && verifyDeviceToken(body.deviceId, body.deviceToken) ? body.deviceId : null;
  const deletedIds = [];
  const failed = [];
  for (const id of ids) {
    try {
      if (mediaType === 'photo') await deletePhoto(config, b2Auth, id, { skipStorage: body.skipStorage === true, deletedBy });
      else await deleteVideo(config, b2Auth, id, { deletedBy });
      deletedIds.push(id);
      await logSiteActivity(config, {
        deviceId: activityDeviceId,
        actorName: deletedBy,
        actionType: mediaType === 'video' ? 'Deleted Video' : 'Deleted Photo',
        targetDetail: `Media ID ${id}`,
        pagePath: '/umukomite.html'
      });
      try { await updateMassDeleteAlert(config); }
      catch (error) { console.warn('Could not update the developer mass-deletion alert:', error.message); }
    } catch (error) {
      console.error(`Gallery ${mediaType} deletion failed:`, error.message);
      failed.push({ id, error: error.message || 'Could not delete this item.' });
    }
  }

  return json({ deletedIds, failed });
}
