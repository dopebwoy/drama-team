import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import galleryMediaDelete from '../netlify/functions/gallery-media-delete.mjs';
import siteAdmin from '../netlify/functions/site-admin.mjs';
import { createManagerSession } from '../netlify/manager-session.mjs';

const envKeys = [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'B2_ENDPOINT', 'B2_REGION', 'B2_BUCKET_NAME',
  'B2_KEY_ID', 'B2_APP_KEY', 'MANAGER_SESSION_SECRET', 'DEVICE_TOKEN_SECRET', 'DTM_LOCAL_DEV'
];
const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
let originalFetch;

const photoId = 'b02d0cd9-6f12-4f85-bcf6-0e46a5c1fb70';
const videoId = '91c1664a-d1a1-4df2-8d67-c0f7bfb32633';
const storageImage = Buffer.from('test-image-bytes');
const storageThumb = Buffer.from('test-thumbnail-bytes');

function deviceToken(deviceId) {
  const expires = String(Math.floor(Date.now() / 1000) + 3600);
  const signature = createHmac('sha256', process.env.DEVICE_TOKEN_SECRET).update(`${deviceId}.${expires}`).digest('base64url');
  return `${expires}.${signature}`;
}

function setEnvironment() {
  process.env.SUPABASE_URL = 'https://test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';
  process.env.B2_ENDPOINT = 'https://s3.us-west-004.backblazeb2.com';
  process.env.B2_REGION = 'us-west-004';
  process.env.B2_BUCKET_NAME = 'private-media';
  process.env.B2_KEY_ID = 'test-b2-key-id';
  process.env.B2_APP_KEY = 'test-b2-app-key';
  process.env.MANAGER_SESSION_SECRET = 'm'.repeat(40);
  process.env.DEVICE_TOKEN_SECRET = 'd'.repeat(40);
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function b2Authorization() {
  return jsonResponse({
    accountId: 'account-id',
    authorizationToken: 'account-token',
    apiInfo: {
      storageApi: {
        apiUrl: 'https://api.test',
        downloadUrl: 'https://download.test',
        allowed: {
          capabilities: ['listFiles', 'readFiles', 'writeFiles', 'deleteFiles', 'shareFiles'],
          buckets: [{ id: 'bucket-id', name: 'private-media' }]
        }
      }
    }
  });
}

function localDeveloperRequest(action, extra = {}) {
  return new Request('http://localhost:8888/.netlify/functions/site-admin', {
    method: 'POST',
    headers: {
      Origin: 'http://localhost:8888',
      'X-DTM-Local-Developer': 'true',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action, ...extra })
  });
}

test.beforeEach(() => {
  originalFetch = globalThis.fetch;
  setEnvironment();
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

test('photo deletion archives original and thumbnail before removing Supabase storage and row', async () => {
  const sequence = [];
  let archiveRecord;
  let massDeleteAlert;
  const uploaded = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/site_activity_logs')) return new Response(null, { status: 204 });
    if (url.hostname === 'api.backblazeb2.com') return b2Authorization();
    if (url.hostname === 'api.test' && url.pathname.endsWith('/b2_get_upload_url')) {
      return jsonResponse({ uploadUrl: `https://upload.test/${uploaded.length + 1}`, authorizationToken: 'upload-token' });
    }
    if (url.hostname === 'upload.test') {
      uploaded.push({ key: decodeURIComponent(init.headers['X-Bz-File-Name']), contentType: init.headers['Content-Type'], bytes: Buffer.from(init.body) });
      sequence.push('b2-upload');
      return jsonResponse({ fileId: `archive-file-${uploaded.length}` });
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/site_settings' && init.method === 'POST') {
      massDeleteAlert = JSON.parse(init.body).value;
      return jsonResponse(null, 201);
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/site_settings') return jsonResponse([{ value: 0 }]);
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/device_registry') return jsonResponse([{ name: 'Latest Registry Name', role: 'umukomite' }]);
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/deleted_media_archive' && init.method === 'HEAD') {
      const count = url.searchParams.has('media_type') ? 100 : 130;
      return new Response(null, { status: 200, headers: { 'content-range': `0-0/${count}` } });
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/photos' && init.method !== 'DELETE') {
      return jsonResponse([{
        id: photoId,
        file_name: 'Lake morning.jpg',
        group_title: 'Field trip',
        storage_path: `${photoId}-lake.jpg`,
        uploaded_by: 'anonymous',
        file_size: storageImage.length,
        created_at: '2026-01-02T03:04:05Z'
      }]);
    }
    if (url.hostname === 'test.supabase.co' && url.pathname.startsWith('/storage/v1/object/photos/')) {
      sequence.push(url.pathname.endsWith('.thumb.webp') ? 'download-thumb' : 'download-original');
      if (url.pathname.endsWith('.thumb.webp')) return new Response(storageThumb, { headers: { 'Content-Type': 'image/webp' } });
      return new Response(storageImage, { headers: { 'Content-Type': 'image/jpeg' } });
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/deleted_media_archive' && !init.method) return jsonResponse([]);
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/deleted_media_archive' && init.method === 'POST') {
      archiveRecord = JSON.parse(init.body);
      sequence.push('archive-row');
      return jsonResponse([{ id: archiveRecord.id }]);
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/storage/v1/object/photos' && init.method === 'DELETE') {
      sequence.push('remove-storage');
      assert.deepEqual(JSON.parse(init.body).prefixes, [`${photoId}-lake.jpg`, `${photoId}-lake.jpg.thumb.webp`]);
      return jsonResponse({});
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/photos' && init.method === 'DELETE') {
      sequence.push('remove-row');
      return jsonResponse([{ id: photoId }]);
    }
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  const response = await galleryMediaDelete(new Request('http://localhost/.netlify/functions/gallery-media-delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mediaType: 'photo', ids: [photoId], sessionToken: createManagerSession('Test Manager'),
      deviceId: photoId, deviceToken: deviceToken(photoId), managerName: 'Stale Client Name'
    })
  }));
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(result, { deletedIds: [photoId], failed: [] });
  assert.equal(uploaded.length, 2);
  assert.equal(uploaded[0].bytes.toString(), storageImage.toString());
  assert.equal(uploaded[1].bytes.toString(), storageThumb.toString());
  assert.equal(archiveRecord.media_type, 'photo');
  assert.equal(archiveRecord.original_id, photoId);
  assert.equal(archiveRecord.title, 'Lake morning.jpg');
  assert.equal(archiveRecord.group_title, 'Field trip');
  assert.equal(archiveRecord.uploader_name, 'anonymous');
  assert.equal(archiveRecord.deleted_by, 'Latest Registry Name');
  assert.match(archiveRecord.b2_media_key, /^deleted-archive\/photos\/[0-9a-f-]+\/original$/);
  assert.match(archiveRecord.b2_thumb_key, /^deleted-archive\/photos\/[0-9a-f-]+\/thumbnail\.webp$/);
  assert.ok(sequence.indexOf('archive-row') < sequence.indexOf('remove-storage'));
  assert.ok(sequence.indexOf('remove-storage') < sequence.indexOf('remove-row'));
  assert.equal(massDeleteAlert.photoCount, 100);
  assert.equal(massDeleteAlert.totalCount, 130);
  assert.equal(massDeleteAlert.acknowledged, false);
  assert.ok(Number.isFinite(Date.parse(massDeleteAlert.triggeredAt)));
});

test('photo delete keeps its Supabase files and row when B2 archiving fails', async () => {
  const sequence = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/site_activity_logs')) return new Response(null, { status: 204 });
    if (url.hostname === 'api.backblazeb2.com') return b2Authorization();
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/site_settings') return jsonResponse([{ value: 0 }]);
    if (url.hostname === 'api.test' && url.pathname.endsWith('/b2_get_upload_url')) {
      return jsonResponse({ uploadUrl: 'https://upload.test/fail', authorizationToken: 'upload-token' });
    }
    if (url.hostname === 'upload.test') return jsonResponse({ message: 'Backblaze upload refused.' }, 403);
    if (url.hostname === 'api.test' && url.pathname.endsWith('/b2_list_file_versions')) return jsonResponse({ files: [] });
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/photos' && init.method !== 'DELETE') {
      return jsonResponse([{ id: photoId, file_name: 'Keep me.jpg', storage_path: `${photoId}-keep.jpg`, created_at: '2026-01-02T03:04:05Z' }]);
    }
    if (url.hostname === 'test.supabase.co' && url.pathname.startsWith('/storage/v1/object/photos/')) {
      sequence.push('download-storage');
      if (url.pathname.endsWith('.thumb.webp')) return new Response(null, { status: 404 });
      return new Response(storageImage, { headers: { 'Content-Type': 'image/jpeg' } });
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/deleted_media_archive' && !init.method) return jsonResponse([]);
    if (url.hostname === 'test.supabase.co' && url.pathname === '/storage/v1/object/photos' && init.method === 'DELETE') sequence.push('remove-storage');
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/photos' && init.method === 'DELETE') sequence.push('remove-row');
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/deleted_media_archive' && init.method === 'POST') sequence.push('insert-archive');
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  const response = await galleryMediaDelete(new Request('http://localhost/.netlify/functions/gallery-media-delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mediaType: 'photo', ids: [photoId], sessionToken: createManagerSession('Test Manager') })
  }));
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(result.deletedIds, []);
  assert.equal(result.failed[0].id, photoId);
  assert.match(result.failed[0].error, /Backblaze upload refused/);
  assert.deepEqual(sequence, ['download-storage', 'download-storage']);
});

test('video deletion copies B2 original and Supabase thumbnail before deleting the originals', async () => {
  const sequence = [];
  let archiveRecord;
  let copyRequest;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/site_activity_logs')) return new Response(null, { status: 204 });
    if (url.hostname === 'api.backblazeb2.com') return b2Authorization();
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/site_settings') return jsonResponse([{ value: 0 }]);
    if (url.hostname === 'api.test' && url.pathname.endsWith('/b2_list_file_versions')) {
      const body = JSON.parse(init.body);
      return jsonResponse({ files: [{ action: 'upload', fileId: 'original-video-file-id', fileName: body.prefix, contentType: 'video/mp4', contentLength: '987654' }] });
    }
    if (url.hostname === 'api.test' && url.pathname.endsWith('/b2_copy_file')) {
      copyRequest = JSON.parse(init.body);
      sequence.push('copy-video');
      return jsonResponse({ action: 'copy', fileId: 'archived-video-file-id', fileName: copyRequest.fileName, contentType: 'video/mp4', contentLength: '987654' });
    }
    if (url.hostname === 'api.test' && url.pathname.endsWith('/b2_get_upload_url')) {
      return jsonResponse({ uploadUrl: 'https://upload.test/video-thumb', authorizationToken: 'upload-token' });
    }
    if (url.hostname === 'upload.test') {
      sequence.push('upload-thumb');
      return jsonResponse({ fileId: 'archived-thumb-file-id' });
    }
    if (url.hostname === 'api.test' && url.pathname.endsWith('/b2_delete_file_version')) {
      sequence.push('delete-b2-original');
      return jsonResponse({});
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/videos' && init.method !== 'DELETE') {
      return jsonResponse([{
        id: videoId,
        title: 'Festival dance',
        group_title: 'School festival',
        file_key: `videos/${videoId}.mp4`,
        thumbnail_path: `video-thumbnails/${videoId}.webp`,
        created_at: '2026-02-03T04:05:06Z'
      }]);
    }
    if (url.hostname === 'test.supabase.co' && url.pathname.startsWith('/storage/v1/object/photos/')) {
      sequence.push('download-thumb');
      return new Response(storageThumb, { headers: { 'Content-Type': 'image/webp' } });
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/deleted_media_archive' && !init.method) return jsonResponse([]);
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/deleted_media_archive' && init.method === 'HEAD') {
      const count = url.searchParams.has('media_type') ? 99 : 120;
      return new Response(null, { status: 200, headers: { 'content-range': `0-0/${count}` } });
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/deleted_media_archive' && init.method === 'POST') {
      archiveRecord = JSON.parse(init.body);
      sequence.push('archive-row');
      return jsonResponse([{ id: archiveRecord.id }]);
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/storage/v1/object/photos' && init.method === 'DELETE') {
      sequence.push('remove-thumb');
      assert.deepEqual(JSON.parse(init.body).prefixes, [`video-thumbnails/${videoId}.webp`]);
      return jsonResponse({});
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/videos' && init.method === 'DELETE') {
      sequence.push('remove-row');
      return jsonResponse([{ id: videoId }]);
    }
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  const response = await galleryMediaDelete(new Request('http://localhost/.netlify/functions/gallery-media-delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mediaType: 'video', ids: [videoId], sessionToken: createManagerSession('Test Manager'), managerName: 'Passed Manager Name' })
  }));
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(result, { deletedIds: [videoId], failed: [] });
  assert.equal(copyRequest.sourceFileId, 'original-video-file-id');
  assert.equal(copyRequest.metadataDirective, 'COPY');
  assert.match(copyRequest.fileName, /^deleted-archive\/videos\/[0-9a-f-]+\/original\.mp4$/);
  assert.equal(archiveRecord.media_type, 'video');
  assert.equal(archiveRecord.deleted_by, 'Passed Manager Name');
  assert.equal(archiveRecord.mime_type, 'video/mp4');
  assert.equal(archiveRecord.file_size, 987654);
  assert.match(archiveRecord.b2_thumb_key, /^deleted-archive\/thumbs\/[0-9a-f-]+\.webp$/);
  assert.ok(sequence.indexOf('copy-video') < sequence.indexOf('archive-row'));
  assert.ok(sequence.indexOf('archive-row') < sequence.indexOf('delete-b2-original'));
  assert.ok(sequence.indexOf('delete-b2-original') < sequence.indexOf('remove-thumb'));
  assert.ok(sequence.indexOf('remove-thumb') < sequence.indexOf('remove-row'));
});

test('developer archive grid signs thumbnails only and signs original media on the view action', async () => {
  process.env.DTM_LOCAL_DEV = 'true';
  const archiveItem = {
    id: '6c0b5bb1-1250-41f6-a24d-3ff7f1ce1dc2',
    media_type: 'photo',
    original_id: photoId,
    title: 'Archived photo',
    group_title: 'Memories',
    uploader_name: 'anonymous',
    deleted_by: 'Previous Manager',
    b2_media_key: 'deleted-archive/photos/archive-id/original',
    b2_thumb_key: 'deleted-archive/photos/archive-id/thumbnail.webp',
    mime_type: 'image/jpeg',
    file_size: 1234,
    original_created_at: '2026-01-01T00:00:00Z',
    deleted_at: '2026-03-01T00:00:00Z'
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.backblazeb2.com') return b2Authorization();
    if (url.hostname === 'api.test' && url.pathname.endsWith('/b2_get_download_authorization')) {
      assert.deepEqual(JSON.parse(init.body), {
        bucketId: 'bucket-id', fileNamePrefix: 'deleted-archive/', validDurationInSeconds: 300, b2ContentDisposition: 'inline'
      });
      return jsonResponse({ authorizationToken: 'short-lived-download-token' });
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/deleted_media_archive') return jsonResponse([archiveItem]);
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  const unauthenticated = await siteAdmin(new Request('https://site.example/.netlify/functions/site-admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'developer-deleted-media-archive' })
  }));
  assert.equal(unauthenticated.status, 401);

  const response = await siteAdmin(localDeveloperRequest('developer-deleted-media-archive'));
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].deleted_by, 'Previous Manager');
  assert.equal(result.items[0].hasMedia, true);
  assert.equal(Object.hasOwn(result.items[0], 'mediaUrl'), false);
  assert.equal(Object.hasOwn(result.items[0], 'b2_media_key'), false);
  assert.equal(Object.hasOwn(result.items[0], 'b2_thumb_key'), false);
  assert.match(result.items[0].thumbnailUrl, /thumbnail\.webp\?/);
  assert.match(result.items[0].thumbnailUrl, /Authorization=short-lived-download-token/);
  assert.ok(result.items[0].thumbnailUrlExpiresAt > Date.now());

  const viewResponse = await siteAdmin(localDeveloperRequest('developer-deleted-media-archive-view', { archiveId: archiveItem.id }));
  const viewResult = await viewResponse.json();
  assert.equal(viewResponse.status, 200);
  assert.match(viewResult.mediaUrl, /^https:\/\/download\.test\/file\/private-media\/deleted-archive\/photos\/archive-id\/original\?/);
  assert.match(viewResult.thumbnailUrl, /thumbnail\.webp\?/);
  assert.ok(viewResult.signedUrlExpiresAt > Date.now());

  const developerHtml = await readFile(new URL('../dev-secret.html', import.meta.url), 'utf8');
  const gridStart = developerHtml.indexOf('async function refreshDeletedMediaArchive()');
  const gridEnd = developerHtml.indexOf('async function refreshMeetingParticipants()', gridStart);
  const gridCode = developerHtml.slice(gridStart, gridEnd);
  assert.match(gridCode, /secureArchiveUrl\(item\.thumbnailUrl\)/);
  assert.match(gridCode, /preview\.loading = 'lazy'/);
  assert.match(gridCode, /preview\.decoding = 'async'/);
  assert.doesNotMatch(gridCode, /item\.mediaUrl|createElement\('video'\)/);
  assert.match(gridCode, /developer-deleted-media-archive-view/);
});

test('developer permanent delete removes every B2 version for media and thumbnail before the archive row', async () => {
  process.env.DTM_LOCAL_DEV = 'true';
  const archiveId = '6c0b5bb1-1250-41f6-a24d-3ff7f1ce1dc2';
  const archiveItem = {
    id: archiveId,
    b2_media_key: 'deleted-archive/videos/archive-id/original.mp4',
    b2_thumb_key: 'deleted-archive/thumbs/archive-id.webp'
  };
  const sequence = [];
  const deletedKeys = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.backblazeb2.com') return b2Authorization();
    if (url.hostname === 'api.test' && url.pathname.endsWith('/b2_list_file_versions')) {
      const key = JSON.parse(init.body).prefix;
      return jsonResponse({ files: [{ fileName: key, fileId: `${key}-version-1` }, { fileName: key, fileId: `${key}-version-2` }] });
    }
    if (url.hostname === 'api.test' && url.pathname.endsWith('/b2_delete_file_version')) {
      const body = JSON.parse(init.body);
      sequence.push('delete-file-version');
      deletedKeys.push(body.fileName);
      return jsonResponse({});
    }
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/deleted_media_archive' && !init.method) return jsonResponse([archiveItem]);
    if (url.hostname === 'test.supabase.co' && url.pathname === '/rest/v1/deleted_media_archive' && init.method === 'DELETE') {
      sequence.push('delete-archive-row');
      return jsonResponse([{ id: archiveId }]);
    }
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  const response = await siteAdmin(localDeveloperRequest('developer-delete-archived-media', { archiveId }));
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(new Set(deletedKeys), new Set([archiveItem.b2_media_key, archiveItem.b2_thumb_key]));
  assert.equal(deletedKeys.length, 4);
  assert.equal(sequence.at(-1), 'delete-archive-row');
});

test('developer mass-deletion alert can be read and dismissed without exposing it to manager endpoints', async () => {
  process.env.DTM_LOCAL_DEV = 'true';
  let alert = { photoCount: 104, totalCount: 137, triggeredAt: '2026-12-02T12:00:00.000Z', acknowledged: false };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname !== 'test.supabase.co' || url.pathname !== '/rest/v1/site_settings') throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
    if (init.method === 'POST') {
      const saved = JSON.parse(init.body);
      assert.equal(saved.key, 'mass_delete_alert');
      alert = saved.value;
      return jsonResponse(null, 201);
    }
    if (url.searchParams.get('key') === 'eq.umukomite_session_version') return jsonResponse([{ value: 0 }]);
    if (url.searchParams.get('key') === 'in.(site_paused,whatsapp_group_url)') return jsonResponse([{ key: 'site_paused', value: false }, { key: 'whatsapp_group_url', value: null }]);
    if (url.searchParams.get('key') === 'eq.mass_delete_alert') return jsonResponse([{ value: alert }]);
    return jsonResponse([{ value: alert }]);
  };

  const first = await siteAdmin(localDeveloperRequest('developer-mass-delete-alert'));
  assert.deepEqual(await first.json(), { alert });
  const dismissed = await siteAdmin(localDeveloperRequest('developer-dismiss-mass-delete-alert'));
  assert.equal(dismissed.status, 200);
  assert.equal(alert.acknowledged, true);
  const refreshed = await siteAdmin(localDeveloperRequest('developer-mass-delete-alert'));
  assert.deepEqual(await refreshed.json(), { alert: null });

  const managerState = await siteAdmin(new Request('https://site.example/.netlify/functions/site-admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'manager-state', sessionToken: createManagerSession('Test Manager') })
  }));
  const managerStateBody = await managerState.json();
  assert.equal(managerState.status, 200);
  assert.deepEqual(managerStateBody, { paused: false, whatsappUrl: null });

  const developerHtml = await readFile(new URL('../dev-secret.html', import.meta.url), 'utf8');
  assert.match(developerHtml, /\.mass-delete-alert\[hidden\]\s*\{\s*display:\s*none\s*!important\s*;?/);
  assert.match(developerHtml, /Mass Deletion Warning: \$\{photoCount\} pictures deleted in the last 24 hours \(\$\{totalCount\} total media items\)\. Triggered at \$\{messageTime\}\./);
  const dismissHandler = developerHtml.indexOf("document.getElementById('dismissMassDeleteAlert').onclick");
  const hideAlert = developerHtml.indexOf('panel.hidden = true;', dismissHandler);
  const sendDismissal = developerHtml.indexOf("await call('developer-dismiss-mass-delete-alert')", dismissHandler);
  assert.ok(dismissHandler >= 0 && hideAlert > dismissHandler && hideAlert < sendDismissal);
});
