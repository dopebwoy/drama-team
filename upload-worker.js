const PHOTO_QUEUE_DB = 'dtm-photo-upload-queue';
const PHOTO_QUEUE_STORE = 'pending';
const RUNNER_LOCK_ID = '__dtm_photo_upload_runner_lock__';
const RUNNER_LOCK_MS = 15000;
const ITEM_LEASE_MS = 90 * 1000;
const ITEM_LEASE_RENEW_MS = 20 * 1000;

const ports = new Map();
const activeRequests = new Set();
const activeMetadataRequests = new Set();
let activeRun = null;
let stopRequested = false;
let retryTimer = 0;
let lockRenewTimer = 0;
let workerOwner = '';
let state = { type: 'state', phase: 'idle', active: false, total: 0, uploaded: 0, percent: 0 };
let terminalAt = 0;

function openPhotoQueueDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(PHOTO_QUEUE_DB, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(PHOTO_QUEUE_STORE)) {
        request.result.createObjectStore(PHOTO_QUEUE_STORE, { keyPath: 'id' });
      }
    };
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
    try { result = operation(transaction.objectStore(PHOTO_QUEUE_STORE)); }
    catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

function post(port, nextState) {
  try { port.postMessage(nextState); } catch { /* A page may navigate while a status update is sent. */ }
}

function broadcast(nextState) {
  state = { type: 'state', ...nextState };
  if (!state.active) terminalAt = Date.now();
  for (const port of ports.values()) post(port, state);
}

function currentState() {
  if (!state.active && terminalAt && Date.now() - terminalAt > 2500) {
    return { type: 'state', phase: 'idle', active: false, total: 0, uploaded: 0, percent: 0 };
  }
  return state;
}

async function getPendingPhotoBatch() {
  const items = [];
  await photoQueueTransaction('readonly', store => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const item = cursor.value;
      if (item.id !== RUNNER_LOCK_ID && item.status !== 'failed' && item.status !== 'runner-lock') {
        items.push({ id: item.id, fileName: item.fileName || 'Photo', createdAt: item.createdAt || 0 });
      }
      cursor.continue();
    };
  });
  return items.sort((a, b) => a.createdAt - b.createdAt);
}

async function getQueueCounts() {
  const counts = { pending: 0, failed: 0 };
  await photoQueueTransaction('readonly', store => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const item = cursor.value;
      if (item.id !== RUNNER_LOCK_ID && item.status !== 'runner-lock') {
        if (item.status === 'failed') counts.failed++;
        else counts.pending++;
      }
      cursor.continue();
    };
  });
  return counts;
}

async function acquireRunnerLock() {
  workerOwner = crypto.randomUUID();
  let acquired = false;
  await photoQueueTransaction('readwrite', store => {
    const request = store.get(RUNNER_LOCK_ID);
    request.onsuccess = () => {
      const existing = request.result;
      if (existing && existing.leaseUntil > Date.now() && existing.owner !== workerOwner) return;
      store.put({
        id: RUNNER_LOCK_ID,
        status: 'runner-lock',
        owner: workerOwner,
        leaseUntil: Date.now() + RUNNER_LOCK_MS
      });
      acquired = true;
    };
  });
  return acquired;
}

async function renewRunnerLock() {
  if (!workerOwner) return;
  await photoQueueTransaction('readwrite', store => {
    const request = store.get(RUNNER_LOCK_ID);
    request.onsuccess = () => {
      const lock = request.result;
      if (lock?.owner !== workerOwner) return;
      lock.leaseUntil = Date.now() + RUNNER_LOCK_MS;
      store.put(lock);
    };
  });
}

async function releaseRunnerLock() {
  if (!workerOwner) return;
  const owner = workerOwner;
  workerOwner = '';
  await photoQueueTransaction('readwrite', store => {
    const request = store.get(RUNNER_LOCK_ID);
    request.onsuccess = () => {
      if (request.result?.owner === owner) store.delete(RUNNER_LOCK_ID);
    };
  });
}

async function claimPhotoQueueItem(id) {
  let result = { kind: 'missing' };
  const leaseToken = crypto.randomUUID();
  await photoQueueTransaction('readwrite', store => {
    const request = store.get(id);
    request.onsuccess = () => {
      const item = request.result;
      if (!item) return;
      if (item.status === 'failed') {
        result = { kind: 'failed' };
        return;
      }
      if (item.leaseUntil > Date.now()) {
        result = { kind: 'busy' };
        return;
      }
      item.leaseUntil = Date.now() + ITEM_LEASE_MS;
      item.leaseToken = leaseToken;
      store.put(item);
      result = { kind: 'claimed', item: { ...item, leaseToken } };
    };
  });
  return result;
}

async function renewPhotoQueueItem(id, leaseToken) {
  await photoQueueTransaction('readwrite', store => {
    const request = store.get(id);
    request.onsuccess = () => {
      const item = request.result;
      if (!item || item.leaseToken !== leaseToken) return;
      item.leaseUntil = Date.now() + ITEM_LEASE_MS;
      store.put(item);
    };
  });
}

async function releasePhotoQueueItem(id, leaseToken) {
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

async function markPhotoQueueItemFailed(id, leaseToken, error) {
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

function photoUploadHeaders(item, extra = {}) {
  return {
    apikey: item.publishableKey,
    Authorization: `Bearer ${item.publishableKey}`,
    ...extra
  };
}

async function fetchPhotoMetadata(url, options) {
  if (stopRequested) throw new DOMException('Upload stopped.', 'AbortError');
  const controller = new AbortController();
  activeMetadataRequests.add(controller);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    activeMetadataRequests.delete(controller);
  }
}

async function findPhotoByHash(item) {
  const baseUrl = String(item.supabaseUrl || '').replace(/\/$/, '');
  const query = new URLSearchParams({ select: 'id', file_hash: `eq.${item.fileHash}`, limit: '1' });
  const response = await fetchPhotoMetadata(`${baseUrl}/rest/v1/photos?${query}`, {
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
  const baseUrl = String(item.supabaseUrl || '').replace(/\/$/, '');
  const encodedPath = String(path).split('/').map(encodeURIComponent).join('/');
  return `${baseUrl}/storage/v1/object/photos/${encodedPath}`;
}

function uploadPhotoObject(item, path, blob, contentType, cacheControl, onProgress) {
  const url = photoObjectUrl(item, path);
  return new Promise((resolve, reject) => {
    if (stopRequested) {
      reject(new DOMException('Upload stopped.', 'AbortError'));
      return;
    }
    const request = new XMLHttpRequest();
    activeRequests.add(request);
    const finish = () => activeRequests.delete(request);
    request.open('POST', url);
    request.setRequestHeader('apikey', item.publishableKey);
    request.setRequestHeader('Authorization', `Bearer ${item.publishableKey}`);
    request.setRequestHeader('Content-Type', contentType);
    request.setRequestHeader('cache-control', cacheControl);
    request.setRequestHeader('x-upsert', 'true');
    request.upload.addEventListener('progress', event => {
      if (event.lengthComputable) onProgress(event.loaded, event.total);
    });
    request.addEventListener('load', () => {
      finish();
      if (request.status >= 200 && request.status < 300) {
        resolve();
        return;
      }
      let message = '';
      try {
        const result = JSON.parse(request.responseText);
        message = result.message || result.error || '';
      } catch { /* Use the HTTP status when the response is not JSON. */ }
      const error = new Error(message || `Photo storage upload failed (${request.status}).`);
      error.status = request.status;
      reject(error);
    });
    request.addEventListener('error', () => {
      finish();
      reject(new Error('Photo upload failed. Check your connection and try again.'));
    });
    request.addEventListener('abort', () => {
      finish();
      reject(new DOMException('Photo upload was cancelled.', 'AbortError'));
    });
    try { request.send(blob); }
    catch (error) { finish(); reject(error); }
  });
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

async function uploadQueuedPhoto(item, onProgress) {
  if (!item.supabaseUrl || !item.publishableKey || !item.file || !item.thumbnail) {
    throw new Error('A queued photo is missing its upload data.');
  }
  const existing = await findPhotoByHash(item);
  if (stopRequested) throw new DOMException('Upload stopped.', 'AbortError');
  if (existing) return { duplicate: true };

  const totalBytes = item.file.size + item.thumbnail.size;
  await uploadPhotoObject(item, item.storagePath, item.file, item.fileType, '3600', (loaded, total) => {
    onProgress(loaded / Math.max(1, totalBytes), loaded, total);
  });
  await uploadPhotoObject(item, item.thumbnailPath, item.thumbnail, 'image/webp', '31536000', (loaded, total) => {
    onProgress((item.file.size + loaded) / Math.max(1, totalBytes), loaded, total);
  });
  if (stopRequested) throw new DOMException('Upload stopped.', 'AbortError');
  onProgress(1, 1, 1);

  const baseUrl = String(item.supabaseUrl).replace(/\/$/, '');
  const response = await fetchPhotoMetadata(`${baseUrl}/rest/v1/photos`, {
    method: 'POST',
    headers: photoUploadHeaders(item, { 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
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
  if (response.status === 409 && await findPhotoByHash(item)) return { duplicate: true };
  if (!response.ok) {
    const message = await response.text();
    const error = new Error(message || `Could not save the photo gallery record (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return { duplicate: false };
}

async function clearPendingPhotoQueue() {
  let cleared = 0;
  while (true) {
    const ids = [];
    await photoQueueTransaction('readonly', store => {
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || ids.length >= 50) return;
        const item = cursor.value;
        if (item.id !== RUNNER_LOCK_ID && item.status !== 'runner-lock' && item.status !== 'failed') ids.push(item.id);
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

function publishProgress(progressByPhoto, completedByPhoto, total, data = {}) {
  const byteProgress = progressByPhoto.reduce((sum, value) => sum + value, 0);
  const percent = total ? Math.min(100, Math.floor((byteProgress / total) * 100)) : 100;
  const completed = completedByPhoto.reduce((sum, value) => sum + value, 0);
  broadcast({
    phase: 'uploading',
    active: true,
    total,
    percent,
    completed,
    ...data
  });
}

function markPhotoComplete(progressByPhoto, completedByPhoto, offset, total, data) {
  if (completedByPhoto[offset]) return;
  completedByPhoto[offset] = 1;
  progressByPhoto[offset] = 1;
  publishProgress(progressByPhoto, completedByPhoto, total, data);
}

function scheduleRetry(delay, concurrency) {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    retryTimer = 0;
    void startPhotoUploadRun(concurrency);
  }, delay);
}

async function startPhotoUploadRun(concurrency = 4) {
  if (activeRun) return activeRun;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = 0;
  }
  stopRequested = false;
  activeRun = runPhotoUploadBatch(concurrency).catch(error => {
    console.error('Photo upload runner failed:', error);
    broadcast({ phase: 'error', active: false, total: state.total || 0, uploaded: state.uploaded || 0, percent: state.percent || 0, message: error.message });
  }).finally(() => { activeRun = null; });
  return activeRun;
}

async function runPhotoUploadBatch(requestedConcurrency) {
  if (!await acquireRunnerLock()) {
    if (stopRequested) {
      broadcast({ phase: 'stopped', active: false, total: state.total || 0, uploaded: state.uploaded || 0, percent: 0, message: 'Upload stopped; pending photos cleared.' });
      return;
    }
    const counts = await getQueueCounts().catch(() => ({ pending: 0, failed: 0 }));
    broadcast({
      ...currentState(),
      phase: 'waiting',
      active: counts.pending > 0,
      total: counts.pending,
      message: 'Another upload tab is finishing its current batch.'
    });
    scheduleRetry(RUNNER_LOCK_MS + 250, requestedConcurrency);
    return;
  }
  lockRenewTimer = setInterval(() => {
    void renewRunnerLock().catch(error => console.warn('Could not renew the shared photo upload lock:', error));
  }, 5000);

  let pendingRetry = false;
  let queue;
  try { queue = await getPendingPhotoBatch(); }
  catch (error) {
    await finishRunnerLock();
    throw error;
  }
  if (stopRequested) {
    broadcast({ phase: 'stopped', active: false, total: 0, uploaded: 0, percent: 0, message: 'Upload stopped; pending photos cleared.' });
    await finishRunnerLock();
    return;
  }
  if (!queue.length) {
    broadcast({ phase: 'idle', active: false, total: 0, uploaded: 0, percent: 0 });
    await finishRunnerLock();
    return;
  }

  const total = queue.length;
  const progressByPhoto = new Float64Array(total);
  const completedByPhoto = new Uint8Array(total);
  const failures = [];
  let uploaded = 0;
  let duplicates = 0;
  let permanentFailures = 0;
  let transientFailures = 0;
  let nextOffset = 0;
  const workerCount = Math.max(1, Math.min(6, Number(requestedConcurrency) || 4));

  function updateProgress(offset, fraction) {
    progressByPhoto[offset] = Math.max(progressByPhoto[offset], Math.min(1, Math.max(0, fraction)));
    publishProgress(progressByPhoto, completedByPhoto, total, { uploaded, duplicates, failures: [...failures] });
  }

  broadcast({ phase: 'uploading', active: true, total, uploaded: 0, duplicates: 0, failed: 0, percent: 0, completed: 0 });

  async function uploadWorker() {
    while (!stopRequested) {
      const offset = nextOffset++;
      if (offset >= total) return;
      let claim;
      while (!stopRequested) {
        claim = await claimPhotoQueueItem(queue[offset].id);
        if (claim.kind !== 'busy') break;
        await new Promise(resolve => setTimeout(resolve, 600));
      }
      if (stopRequested) return;
      if (claim.kind === 'missing') {
        uploaded++;
        markPhotoComplete(progressByPhoto, completedByPhoto, offset, total, { uploaded, duplicates });
        continue;
      }
      if (claim.kind === 'failed') {
        failures.push(`${queue[offset].fileName}: already marked failed`);
        permanentFailures++;
        markPhotoComplete(progressByPhoto, completedByPhoto, offset, total, { uploaded, duplicates, failed: permanentFailures });
        continue;
      }

      const item = claim.item;
      const leaseHeartbeat = setInterval(() => {
        void renewPhotoQueueItem(item.id, item.leaseToken).catch(error => console.warn('Could not renew a photo upload lease:', error));
      }, ITEM_LEASE_RENEW_MS);
      try {
        const result = await uploadQueuedPhoto(item, fraction => updateProgress(offset, fraction));
        if (stopRequested) return;
        await photoQueueTransaction('readwrite', store => store.delete(item.id));
        uploaded++;
        if (result.duplicate) duplicates++;
        markPhotoComplete(progressByPhoto, completedByPhoto, offset, total, { uploaded, duplicates, failed: permanentFailures });
      } catch (error) {
        if (stopRequested) return;
        failures.push(`${item.fileName}: ${error.message}`);
        if (isPermanentPhotoUploadError(error)) {
          await markPhotoQueueItemFailed(item.id, item.leaseToken, error);
          permanentFailures++;
          markPhotoComplete(progressByPhoto, completedByPhoto, offset, total, { uploaded, duplicates, failed: permanentFailures, failures: [...failures] });
        } else {
          transientFailures++;
          pendingRetry = true;
          await releasePhotoQueueItem(item.id, item.leaseToken);
          broadcast({
            phase: 'uploading', active: true, total, uploaded, duplicates, failed: permanentFailures,
            percent: Math.floor((progressByPhoto.reduce((sum, value) => sum + value, 0) / total) * 100),
            completed: completedByPhoto.reduce((sum, value) => sum + value, 0),
            message: 'Connection interrupted; queued photos will retry.'
          });
        }
      } finally {
        clearInterval(leaseHeartbeat);
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(workerCount, total) }, () => uploadWorker()));
    if (stopRequested) {
      broadcast({ phase: 'stopped', active: false, total, uploaded, duplicates, failed: permanentFailures, percent: 0, message: 'Upload stopped; pending photos cleared.' });
      return;
    }
    const remaining = await getQueueCounts();
    if (remaining.pending) {
      const phase = pendingRetry || transientFailures ? 'waiting' : 'uploading';
      const nextState = {
        phase,
        active: true,
        total,
        uploaded,
        duplicates,
        failed: permanentFailures + remaining.failed,
        percent: pendingRetry ? Math.floor((progressByPhoto.reduce((sum, value) => sum + value, 0) / total) * 100) : 100,
        completed: completedByPhoto.reduce((sum, value) => sum + value, 0),
        message: pendingRetry ? 'Connection interrupted; queued photos will retry.' : 'More photos are queued.'
      };
      broadcast(nextState);
      await finishRunnerLock();
      scheduleRetry(pendingRetry ? 30000 : 50, requestedConcurrency);
      return;
    }
    broadcast({
      phase: 'complete',
      active: false,
      total,
      uploaded,
      duplicates,
      failed: permanentFailures + remaining.failed,
      percent: 100,
      completed: total,
      failures
    });
  } finally {
    if (lockRenewTimer) clearInterval(lockRenewTimer);
    lockRenewTimer = 0;
    if (workerOwner) await releaseRunnerLock();
  }
}

async function finishRunnerLock() {
  if (lockRenewTimer) clearInterval(lockRenewTimer);
  lockRenewTimer = 0;
  if (workerOwner) await releaseRunnerLock();
}

async function stopPhotoUploadRun() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = 0;
  const previousState = currentState();
  stopRequested = true;
  broadcast({ ...currentState(), phase: 'stopping', active: true, message: 'Stopping upload…' });
  for (const request of activeRequests) {
    try { request.abort(); } catch { /* A transfer may already have completed. */ }
  }
  for (const controller of activeMetadataRequests) {
    try { controller.abort(); } catch { /* Metadata checks may already have completed. */ }
  }
  const cleared = await clearPendingPhotoQueue();
  if (!activeRun) {
    broadcast({
      phase: 'stopped',
      active: false,
      total: previousState.active ? previousState.total || 0 : 0,
      uploaded: previousState.active ? previousState.uploaded || 0 : 0,
      percent: 0,
      cleared,
      message: 'Upload stopped; pending photos cleared.'
    });
    await finishRunnerLock();
  }
}

function handleMessage(port, event) {
  const message = event.data || {};
  if (message.type === 'status') {
    post(port, currentState());
    return;
  }
  if (message.type === 'start') {
    if (state.active && activeRun) {
      post(port, state);
      return;
    }
    void startPhotoUploadRun(message.concurrency);
    return;
  }
  if (message.type === 'stop') {
    void stopPhotoUploadRun().catch(error => {
      console.error('Could not stop queued photo uploads:', error);
      broadcast({ phase: 'error', active: false, total: state.total || 0, uploaded: state.uploaded || 0, percent: state.percent || 0, message: error.message });
    });
    return;
  }
  if (message.type === 'disconnect') {
    for (const [clientId, clientPort] of ports) {
      if (clientPort === port && (!message.clientId || clientId === message.clientId)) ports.delete(clientId);
    }
    try { port.close(); } catch { /* The page is already closed. */ }
  }
}

self.onconnect = event => {
  const port = event.ports[0];
  const clientId = crypto.randomUUID();
  ports.set(clientId, port);
  port.addEventListener('message', messageEvent => handleMessage(port, messageEvent));
  port.start();
  post(port, { ...currentState(), clientId });
};
