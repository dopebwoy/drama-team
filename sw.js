const CACHE_NAME = 'drama-team-shell-v11';
const APP_SHELL = [
  '/',
  '/index.html',
  '/offline.html',
  '/about.html',
  '/contact.html',
  '/contributions.html',
  '/store.html',
  '/store.css',
  '/store.js',
  '/upload-runner.js',
  '/upload-worker.js',
  '/login.html',
  '/meeting.html',
  '/404.html',
  '/pwa.js',
  '/meeting-float.js',
  '/sw.js',
  '/guard.js',
  '/theme.css',
  '/theme.js',
  '/photos/logo.png',
  '/photos/app-icon-192.png',
  '/photos/app-icon-512.png',
  '/photos/apple-touch-icon.png',
  '/site.webmanifest'
];

function isFunctionRequest(url) {
  return url.pathname.startsWith('/.netlify/functions/') || url.pathname.startsWith('/netlify/functions/');
}

function isStaticAsset(request, url) {
  return ['script', 'style', 'image', 'font', 'manifest', 'worker'].includes(request.destination) ||
    /\.(?:css|js|mjs|png|jpe?g|webp|avif|svg|ico|woff2?|ttf|otf|webmanifest)$/i.test(url.pathname);
}

async function cacheShell() {
  const cache = await caches.open(CACHE_NAME);
  const batchSize = 3;
  for (let offset = 0; offset < APP_SHELL.length; offset += batchSize) {
    const batch = APP_SHELL.slice(offset, offset + batchSize);
    await Promise.all(batch.map(async path => {
      try {
        const response = await fetch(path, { cache: 'reload' });
        if (response.ok && response.type === 'basic') await cache.put(path, response);
      } catch { /* An individual unavailable asset should not prevent worker installation. */ }
    }));
  }
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    await cacheShell();
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith('drama-team-shell-') && key !== CACHE_NAME).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/.netlify/functions/app-download' || isFunctionRequest(url)) return;
  if (/^\/downloads\/.*\.(?:apk|exe)$/i.test(url.pathname)) return;

  if (event.request.mode === 'navigate') {
    event.respondWith((async () => {
      try { return await fetch(event.request); }
      catch {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(event.request, { ignoreSearch: true });
        if (cached) return cached;
        const offline = await cache.match('/offline.html');
        return offline || new Response('You are offline. Reconnect and try again.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
        });
      }
    })());
    return;
  }

  if (!isStaticAsset(event.request, url)) return;
  const cachePromise = caches.open(CACHE_NAME);
  const refresh = cachePromise.then(cache => fetch(event.request).then(async response => {
    if (response.ok && response.type === 'basic') await cache.put(event.request, response.clone());
    return response;
  })).catch(() => null);
  event.waitUntil(refresh.then(() => undefined));
  event.respondWith((async () => {
    const cache = await cachePromise;
    const cached = await cache.match(event.request);
    if (cached) return cached;
    return await refresh || cached || Response.error();
  })());
});

const PHOTO_QUEUE_DB = 'dtm-photo-upload-queue';
const PHOTO_QUEUE_STORE = 'pending';
const PHOTO_RUNNER_LOCK_ID = '__dtm_photo_upload_runner_lock__';
const PHOTO_ITEM_LEASE_MS = 90 * 1000;
const PHOTO_ITEM_RENEW_MS = 20 * 1000;
let backgroundPhotoStopRequested = false;
const activeBackgroundPhotoRequests = new Set();
let backgroundPhotoRunPromise = null;

function openPhotoQueueDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(PHOTO_QUEUE_DB, 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open the photo upload queue.'));
  });
}

async function photoQueueTransaction(mode, operation) {
  const db = await openPhotoQueueDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(PHOTO_QUEUE_STORE, mode);
    let result;
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error || new Error('Could not update the photo upload queue.'));
    transaction.onabort = () => reject(transaction.error || new Error('The photo upload queue update was cancelled.'));
    try {
      result = operation(transaction.objectStore(PHOTO_QUEUE_STORE));
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

async function hasActivePhotoUploadRunnerLock() {
  let active = false;
  await photoQueueTransaction('readonly', store => {
    const request = store.get(PHOTO_RUNNER_LOCK_ID);
    request.onsuccess = () => { active = Number(request.result?.leaseUntil) > Date.now(); };
  });
  return active;
}

async function clearPendingPhotoUploadQueue() {
  let cleared = 0;
  while (true) {
    const ids = [];
    await photoQueueTransaction('readonly', store => {
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || ids.length >= 50) return;
        const item = cursor.value;
        if (item.id !== PHOTO_RUNNER_LOCK_ID && item.status !== 'runner-lock' && item.status !== 'failed') ids.push(item.id);
        if (ids.length < 50) cursor.continue();
      };
    });
    if (!ids.length) break;
    await photoQueueTransaction('readwrite', store => ids.forEach(id => store.delete(id)));
    cleared += ids.length;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  return cleared;
}

async function notifyPhotoUploadClients(message) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  clients.forEach(client => client.postMessage(message));
}

async function getPendingPhotoUploadBatch(limit = 2) {
  let items = [];
  await photoQueueTransaction('readonly', store => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor || items.length >= limit) return;
      if (cursor.value.id !== PHOTO_RUNNER_LOCK_ID && cursor.value.status !== 'runner-lock' && cursor.value.status !== 'failed') items.push(cursor.value);
      if (items.length < limit) cursor.continue();
    };
  });
  return items.sort((a, b) => a.createdAt - b.createdAt);
}

async function getPendingPhotoUploadCount() {
  let count = 0;
  await photoQueueTransaction('readonly', store => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (cursor.value.id !== PHOTO_RUNNER_LOCK_ID && cursor.value.status !== 'runner-lock' && cursor.value.status !== 'failed') count++;
      cursor.continue();
    };
  });
  return count;
}

async function claimPendingPhotoUpload(id) {
  let claimed = null;
  const leaseToken = crypto.randomUUID();
  await photoQueueTransaction('readwrite', store => {
    const request = store.get(id);
    request.onsuccess = () => {
      const item = request.result;
      if (!item || item.id === PHOTO_RUNNER_LOCK_ID || item.status === 'runner-lock' || item.status === 'failed' || item.leaseUntil > Date.now()) return;
      item.leaseUntil = Date.now() + PHOTO_ITEM_LEASE_MS;
      item.leaseToken = leaseToken;
      store.put(item);
      claimed = { ...item, leaseToken };
    };
  });
  return claimed;
}

async function renewPendingPhotoUpload(id, leaseToken) {
  await photoQueueTransaction('readwrite', store => {
    const request = store.get(id);
    request.onsuccess = () => {
      const item = request.result;
      if (!item || item.leaseToken !== leaseToken) return;
      item.leaseUntil = Date.now() + PHOTO_ITEM_LEASE_MS;
      store.put(item);
    };
  });
}

async function releasePendingPhotoUpload(id, leaseToken) {
  await photoQueueTransaction('readwrite', store => {
    const request = store.get(id);
    request.onsuccess = () => {
      const item = request.result;
      if (!item || item.leaseToken !== leaseToken) return;
      item.leaseUntil = 0;
      delete item.leaseToken;
      store.put(item);
    };
  });
}

async function markPendingPhotoUploadFailed(id, leaseToken, error) {
  await photoQueueTransaction('readwrite', store => {
    const request = store.get(id);
    request.onsuccess = () => {
      const item = request.result;
      if (!item || item.leaseToken !== leaseToken) return;
      item.status = 'failed';
      item.failedAt = Date.now();
      item.failureReason = String(error?.message || error || 'Upload rejected.').slice(0, 500);
      item.failureStatus = Number(error?.status || error?.statusCode) || null;
      item.leaseUntil = 0;
      delete item.leaseToken;
      store.put(item);
    };
  });
}

function isPermanentPhotoUploadError(error) {
  const status = Number(error?.status || error?.statusCode);
  return status === 400 || status === 403 ||
    /row-level security policy|violates row level security|permission denied|invalid (?:mime|content[- ]type|file|path|filename)|unsupported (?:mime|content[- ]type)/i.test(String(error?.message || error));
}

async function deletePendingPhotoUpload(id) {
  await photoQueueTransaction('readwrite', store => store.delete(id));
}

function photoUploadHeaders(item, extra = {}) {
  return {
    apikey: item.publishableKey,
    Authorization: `Bearer ${item.publishableKey}`,
    ...extra
  };
}

async function findPhotoByHash(item) {
  const baseUrl = item.supabaseUrl.replace(/\/$/, '');
  const query = new URLSearchParams({
    select: 'id',
    file_hash: `eq.${item.fileHash}`,
    limit: '1'
  });
  const response = await fetch(`${baseUrl}/rest/v1/photos?${query}`, {
    headers: photoUploadHeaders(item, { Accept: 'application/json' }),
    cache: 'no-store'
  });
  if (!response.ok) {
    const error = new Error(`Could not check for duplicate photo (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return (await response.json())[0] || null;
}

function photoObjectUrl(item, path) {
  const baseUrl = item.supabaseUrl.replace(/\/$/, '');
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  return `${baseUrl}/storage/v1/object/photos/${encodedPath}`;
}

async function uploadPhotoObjectInBackground(item, path, blob, contentType, cacheControl) {
  if (backgroundPhotoStopRequested) throw new DOMException('Upload stopped.', 'AbortError');
  const controller = new AbortController();
  activeBackgroundPhotoRequests.add(controller);
  let response;
  try {
    response = await fetch(photoObjectUrl(item, path), {
      method: 'POST',
      headers: photoUploadHeaders(item, {
        'Content-Type': contentType,
        'cache-control': cacheControl,
        'x-upsert': 'true'
      }),
      body: blob,
      signal: controller.signal
    });
  } finally {
    activeBackgroundPhotoRequests.delete(controller);
  }
  if (!response.ok) {
    const message = await response.text();
    const error = new Error(message || `Photo storage upload failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
}

function photoFileNameWithTitle(fileName, title) {
  const extension = String(fileName).match(/(\.[^./\\]+)$/)?.[1] || '';
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) return fileName;
  const baseTitle = extension && cleanTitle.toLowerCase().endsWith(extension.toLowerCase())
    ? cleanTitle.slice(0, -extension.length)
    : cleanTitle;
  return `${baseTitle}${extension}`;
}

async function deleteBackgroundPhotoObject(item, path) {
  const response = await fetch(photoObjectUrl(item, path), {
    method: 'DELETE',
    headers: photoUploadHeaders(item)
  });
  if (!response.ok) throw new Error(`Could not remove duplicate photo object (${response.status}).`);
}

async function uploadPendingPhotoInBackground(item) {
  if (!item.supabaseUrl || !item.publishableKey || !item.file || !item.thumbnail) {
    throw new Error('A queued photo is missing its upload data.');
  }
  if (await findPhotoByHash(item)) return;

  await uploadPhotoObjectInBackground(item, item.storagePath, item.file, item.fileType, '3600');
  await uploadPhotoObjectInBackground(item, item.thumbnailPath, item.thumbnail, 'image/webp', '31536000');
  const baseUrl = item.supabaseUrl.replace(/\/$/, '');
  const response = await fetch(`${baseUrl}/rest/v1/photos`, {
    method: 'POST',
    headers: photoUploadHeaders(item, {
      'Content-Type': 'application/json',
      Prefer: 'return=minimal'
    }),
    body: JSON.stringify({
      file_name: photoFileNameWithTitle(item.fileName, item.displayTitle),
      group_title: item.groupTitle,
      storage_path: item.storagePath,
      uploaded_by: 'anonymous',
      file_hash: item.fileHash,
      file_size: item.fileSize,
      uploader_device_id: item.uploaderDeviceId || null,
      uploader_display_name: item.uploaderDisplayName || 'Gallery uploader'
    })
  });
  if (response.status === 409) {
    if (await findPhotoByHash(item)) {
      const cleanup = await Promise.allSettled([
        deleteBackgroundPhotoObject(item, item.storagePath),
        deleteBackgroundPhotoObject(item, item.thumbnailPath)
      ]);
      cleanup.filter(result => result.status === 'rejected')
        .forEach(result => console.warn('Could not clean up duplicate photo storage:', result.reason));
      return;
    }
  }
  if (!response.ok) {
    const message = await response.text();
    const error = new Error(message || `Could not save the photo gallery record (${response.status}).`);
    error.status = response.status;
    throw error;
  }
}

async function resumePendingPhotoUploads({ drain = false } = {}) {
  if (await hasActivePhotoUploadRunnerLock()) return;
  if (backgroundPhotoRunPromise) return backgroundPhotoRunPromise;
  backgroundPhotoStopRequested = false;
  backgroundPhotoRunPromise = (async () => {
    const total = await getPendingPhotoUploadCount();
    let uploaded = 0;
    let failures = 0;
    let permanentFailures = 0;
    let processedBatch = false;

    while (!backgroundPhotoStopRequested) {
      const queue = await getPendingPhotoUploadBatch(2);
      if (!queue.length) break;
      processedBatch = true;
      for (const queuedItem of queue) {
        if (backgroundPhotoStopRequested) break;
        const item = await claimPendingPhotoUpload(queuedItem.id);
        if (!item) continue;
        const leaseHeartbeat = setInterval(() => {
          void renewPendingPhotoUpload(item.id, item.leaseToken).catch(error => console.warn('Could not renew a background photo upload lease:', error));
        }, PHOTO_ITEM_RENEW_MS);
        try {
          await uploadPendingPhotoInBackground(item);
          if (backgroundPhotoStopRequested) break;
          await deletePendingPhotoUpload(item.id);
          uploaded++;
          await notifyPhotoUploadClients({
            type: 'dtm-photo-upload-progress',
            phase: 'uploading',
            active: true,
            total,
            uploaded,
            percent: total ? Math.min(100, Math.floor(uploaded / total * 100)) : 100
          });
        } catch (error) {
          if (backgroundPhotoStopRequested) break;
          console.error(`Background photo upload failed for ${item.fileName}:`, error);
          if (isPermanentPhotoUploadError(error)) {
            try {
              await markPendingPhotoUploadFailed(item.id, item.leaseToken, error);
              permanentFailures++;
            } catch (markError) {
              failures++;
              console.error(`Could not mark the rejected photo queue item ${item.id} as failed:`, markError);
              try { await releasePendingPhotoUpload(item.id, item.leaseToken); }
              catch (releaseError) { console.error(`Could not release the photo upload queue item ${item.id}:`, releaseError); }
            }
          } else {
            failures++;
            try { await releasePendingPhotoUpload(item.id, item.leaseToken); }
            catch (releaseError) { console.error(`Could not release the photo upload queue item ${item.id}:`, releaseError); }
          }
        } finally {
          clearInterval(leaseHeartbeat);
        }
      }
      if (!drain) break;
    }

    if (backgroundPhotoStopRequested) {
      await notifyPhotoUploadClients({ type: 'dtm-photo-upload-stopped', phase: 'stopped', active: false, total, uploaded, percent: 0 });
      return;
    }
    const remaining = await getPendingPhotoUploadCount();
    if (processedBatch || !remaining) {
      await notifyPhotoUploadClients({
        type: 'dtm-photo-upload-complete',
        phase: 'complete',
        active: false,
        total,
        uploaded,
        failed: permanentFailures + failures,
        percent: remaining ? (total ? Math.min(100, Math.floor(uploaded / total * 100)) : 100) : 100
      });
    }
    if (failures) throw new Error(`${failures} background photo upload${failures === 1 ? '' : 's'} need another retry.`);
    if (remaining && !drain) throw new Error('More photo uploads remain queued for the next background batch.');
  })();
  try { return await backgroundPhotoRunPromise; }
  finally { backgroundPhotoRunPromise = null; }
}

self.addEventListener('message', event => {
  const message = event.data || {};
  if (message.type === 'dtm-photo-upload-start') {
    backgroundPhotoStopRequested = false;
    event.waitUntil(resumePendingPhotoUploads({ drain: true }));
    return;
  }
  if (message.type === 'dtm-photo-upload-stop') {
    backgroundPhotoStopRequested = true;
    activeBackgroundPhotoRequests.forEach(controller => controller.abort());
    event.waitUntil((async () => {
      await clearPendingPhotoUploadQueue();
      if (!backgroundPhotoRunPromise) {
        await notifyPhotoUploadClients({ type: 'dtm-photo-upload-stopped', phase: 'stopped', active: false, total: 0, uploaded: 0, percent: 0 });
      }
    })());
  }
});

self.addEventListener('sync', event => {
  if (event.tag === 'dtm-photo-upload') event.waitUntil(resumePendingPhotoUploads());
});

self.addEventListener('push', event => {
  let payload = {};
  try { payload = event.data?.json() || {}; } catch { /* Use the default message. */ }
  event.waitUntil(self.registration.showNotification(payload.title || 'Drama Team Family', {
    body: payload.body || 'There may be something new on our website. Come and have a look!',
    icon: '/photos/logo.png',
    badge: '/photos/logo.png',
    tag: payload.tag || 'dtm-quarterly-reminder',
    data: { url: payload.url || '/index.html' }
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/index.html', self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find(client => client.url.startsWith(self.location.origin));
    if (existing) {
      await existing.navigate(target);
      return existing.focus();
    }
    return self.clients.openWindow(target);
  })());
});
