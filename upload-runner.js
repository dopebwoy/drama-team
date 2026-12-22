(function () {
  'use strict';

  const LEADER_KEY = 'dtm_photo_upload_runner_leader';
  const LEADER_LEASE_MS = 12000;
  const LEADER_RENEW_MS = 4000;
  const HIDE_DELAY_MS = 2500;
  const clientId = crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`;
  const localStatus = document.getElementById('videoUploadStatus');
  let leader = false;
  let leaderTimer = 0;
  let hideTimer = 0;
  let wakeLock = null;
  let workerPort = null;
  let workerClientId = '';
  let workerAvailable = false;
  let initialStatusReceived = false;
  let latestState = { phase: 'idle', active: false, uploaded: 0, total: 0, percent: 0 };
  const startWaiters = new Map();
  const broadcastChannel = 'BroadcastChannel' in window
    ? new BroadcastChannel('dtm-photo-upload-runner')
    : null;

  function readLeaderLease() {
    try {
      const lease = JSON.parse(localStorage.getItem(LEADER_KEY) || 'null');
      return lease && Number(lease.expiresAt) > Date.now() ? lease : null;
    } catch { return null; }
  }

  function releaseWakeLock() {
    if (!wakeLock) return;
    const lock = wakeLock;
    wakeLock = null;
    void lock.release().catch(() => {});
  }

  async function requestWakeLock() {
    if (!leader || document.hidden || !navigator.wakeLock?.request || wakeLock) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; }, { once: true });
    } catch { /* A wake lock is an optional aid; uploads continue without it. */ }
  }

  function postWorker(message) {
    if (workerPort) {
      workerPort.postMessage(message);
      return true;
    }
    return false;
  }

  function getFloatingPill() {
    let pill = document.getElementById('dtmPhotoUploadPill');
    if (pill || localStatus || !document.body) return pill;

    const style = document.createElement('style');
    style.textContent = `
      #dtmPhotoUploadPill { position: fixed; right: 12px; bottom: calc(env(safe-area-inset-bottom, 0px) + 12px); z-index: 12000; display: flex; align-items: center; gap: 9px; width: min(390px, calc(100vw - 24px)); padding: 10px 12px; border: 1px solid #45515d; border-radius: 12px; background: #111820; color: #f3efe7; box-shadow: 0 6px 18px #0007; font: 600 13px/1.3 system-ui, sans-serif; }
      #dtmPhotoUploadPill[hidden] { display: none !important; }
      #dtmPhotoUploadPill progress { flex: 0 1 82px; width: 82px; min-width: 48px; accent-color: #8ac9a5; }
      #dtmPhotoUploadPill span { min-width: 0; flex: 1 1 auto; overflow-wrap: anywhere; }
      #dtmPhotoUploadPill button { flex: 0 0 auto; min-height: 40px; padding: 8px 10px; border: 1px solid #719680; border-radius: 8px; background: #253b30; color: #fff; font: 700 12px/1.2 system-ui, sans-serif; cursor: pointer; }
      #dtmPhotoUploadPill button:focus-visible { outline: 2px solid #b5e2c5; outline-offset: 2px; }
      @media (max-width: 420px) { #dtmPhotoUploadPill { gap: 6px; padding: 8px; font-size: 12px; } #dtmPhotoUploadPill progress { flex-basis: 54px; width: 54px; } #dtmPhotoUploadPill button { padding: 7px; } }
    `;
    document.head.append(style);

    pill = document.createElement('div');
    pill.id = 'dtmPhotoUploadPill';
    pill.setAttribute('role', 'status');
    pill.setAttribute('aria-live', 'polite');
    pill.hidden = true;
    const progress = document.createElement('progress');
    progress.max = 100;
    progress.value = 0;
    progress.setAttribute('aria-label', 'Photo upload progress');
    const text = document.createElement('span');
    const stop = document.createElement('button');
    stop.type = 'button';
    stop.textContent = 'Stop upload';
    stop.addEventListener('click', stopUploads);
    pill.append(progress, text, stop);
    document.body.append(pill);
    return pill;
  }

  function setLocalProgress(message) {
    const progress = document.getElementById('videoProgress');
    const text = document.getElementById('videoProgressText');
    const stop = document.getElementById('stopPhotoUpload');
    if (!localStatus || !progress || !text) return;
    if (message.active) {
      progress.removeAttribute('hidden');
      text.removeAttribute('hidden');
    }
    progress.value = Number(message.percent) || 0;
    if (message.phase === 'complete') {
      text.textContent = `${message.uploaded || 0}/${message.total || 0} uploaded${message.failed ? ` · ${message.failed} failed` : ''}`;
    } else if (message.phase === 'stopped') {
      text.textContent = message.total
        ? `${message.uploaded || 0}/${message.total} uploaded · stopped`
        : 'Upload stopped · pending photos cleared';
    } else if (message.phase === 'error') {
      text.textContent = window.formatFriendlyError?.(message.message) || message.message || 'Photo upload needs attention.';
    } else {
      text.textContent = `${message.uploaded || 0}/${message.total || 0} uploaded · ${Number(message.percent) || 0}%`;
      if (message.message) text.textContent += ` · ${message.message}`;
    }
    if (stop) {
      stop.hidden = !message.active;
      stop.disabled = message.phase === 'stopping';
    }
    localStatus.hidden = !(message.active || ['complete', 'stopped', 'error'].includes(message.phase));
  }

  function setFloatingProgress(message) {
    if (localStatus) return;
    if (!message.active && !['complete', 'stopped', 'error'].includes(message.phase)) return;
    const pill = getFloatingPill();
    if (!pill) return;
    const progress = pill.querySelector('progress');
    const text = pill.querySelector('span');
    const stop = pill.querySelector('button');
    progress.value = Number(message.percent) || 0;
    if (message.phase === 'complete') {
      text.textContent = `${message.uploaded || 0}/${message.total || 0} uploaded${message.failed ? ` · ${message.failed} failed` : ''}`;
    } else if (message.phase === 'stopped') {
      text.textContent = message.total
        ? `${message.uploaded || 0}/${message.total} uploaded · stopped`
        : 'Upload stopped · pending photos cleared';
    } else if (message.phase === 'error') {
      text.textContent = window.formatFriendlyError?.(message.message) || message.message || 'Photo upload needs attention.';
    } else {
      text.textContent = `${message.uploaded || 0}/${message.total || 0} uploaded · ${Number(message.percent) || 0}%`;
      if (message.message) text.textContent += ` · ${message.message}`;
    }
    stop.hidden = !message.active;
    stop.disabled = message.phase === 'stopping';
    pill.hidden = !(message.active || ['complete', 'stopped', 'error'].includes(message.phase));
  }

  function dispatchState(message) {
    latestState = message;
    if (hideTimer) clearTimeout(hideTimer);
    setLocalProgress(message);
    setFloatingProgress(message);
    window.dispatchEvent(new CustomEvent('dtm-photo-upload-state', { detail: message }));
    if (['idle', 'complete', 'stopped', 'error'].includes(message.phase)) {
      for (const [resolve, timer] of startWaiters) {
        clearTimeout(timer);
        resolve(message);
      }
      startWaiters.clear();
      releaseWakeLock();
      hideTimer = window.setTimeout(() => {
        if (latestState.active) return;
        if (localStatus) {
          const progress = document.getElementById('videoProgress');
          const text = document.getElementById('videoProgressText');
          const stop = document.getElementById('stopPhotoUpload');
          const hasFailedActions = !document.getElementById('photoQueueActions')?.hidden;
          progress?.setAttribute('hidden', '');
          text?.setAttribute('hidden', '');
          stop?.setAttribute('hidden', '');
          if (progress) progress.value = 0;
          if (text && !hasFailedActions) text.textContent = '';
          if (!hasFailedActions) localStatus.hidden = true;
        }
        const pill = document.getElementById('dtmPhotoUploadPill');
        if (pill) {
          pill.hidden = true;
          const progress = pill.querySelector('progress');
          const text = pill.querySelector('span');
          if (progress) progress.value = 0;
          if (text) text.textContent = '';
          if (!localStatus) pill.remove();
        }
      }, HIDE_DELAY_MS);
    } else if (message.active && message.phase !== 'stopping') {
      void requestWakeLock();
    }
  }

  function sendStart() {
    if (workerAvailable) {
      postWorker({ type: 'start', concurrency: getUploadConcurrency() });
      return;
    }
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.ready.then(registration => {
        const target = navigator.serviceWorker.controller || registration.active;
        target?.postMessage({ type: 'dtm-photo-upload-start', concurrency: getUploadConcurrency() });
      }).catch(() => {});
    }
  }

  function requestStart() {
    if (leader) {
      sendStart();
      return;
    }
    broadcastChannel?.postMessage({ type: 'start-request' });
    if (!readLeaderLease()) {
      tryBecomeLeader();
      if (leader) sendStart();
    }
  }

  function startUploads() {
    return new Promise(resolve => {
      const timer = window.setTimeout(() => {
        if (!startWaiters.has(resolve)) return;
        startWaiters.delete(resolve);
        resolve({ uploaded: 0, duplicates: 0, failures: [] });
      }, 900000);
      startWaiters.set(resolve, timer);
      requestStart();
      if (!workerAvailable && !('serviceWorker' in navigator)) {
        dispatchState({ phase: 'error', active: false, message: 'Background photo uploads are not supported in this browser.' });
      }
    });
  }

  function stopUploads() {
    releaseWakeLock();
    dispatchState({ ...latestState, phase: 'stopping', active: true, message: 'Stopping upload…' });
    if (workerAvailable) postWorker({ type: 'stop' });
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.ready.then(registration => {
        const target = navigator.serviceWorker.controller || registration.active;
        target?.postMessage({ type: 'dtm-photo-upload-stop' });
      }).catch(() => {});
    }
  }

  function getUploadConcurrency() {
    const deviceMemory = Number(navigator.deviceMemory) || 0;
    const mobile = window.matchMedia?.('(max-width: 768px)')?.matches || Number(navigator.maxTouchPoints) > 0;
    return mobile || (deviceMemory > 0 && deviceMemory <= 2) ? 4 : 5;
  }

  function writeLeaderLease() {
    try { localStorage.setItem(LEADER_KEY, JSON.stringify({ owner: clientId, expiresAt: Date.now() + LEADER_LEASE_MS })); }
    catch { /* SharedWorker and IndexedDB item leases remain authoritative when storage is unavailable. */ }
  }

  function renewLeaderLease() {
    if (!leader) return;
    const lease = readLeaderLease();
    if (lease && lease.owner !== clientId) {
      leader = false;
      clearInterval(leaderTimer);
      leaderTimer = 0;
      releaseWakeLock();
      return;
    }
    writeLeaderLease();
  }

  function tryBecomeLeader() {
    if (document.hidden || leader) return leader;
    const lease = readLeaderLease();
    if (lease && lease.owner !== clientId) return false;
    leader = true;
    writeLeaderLease();
    if (!leaderTimer) leaderTimer = window.setInterval(renewLeaderLease, LEADER_RENEW_MS);
    broadcastChannel?.postMessage({ type: 'leader-active' });
    if (workerAvailable) {
      initialStatusReceived = false;
      postWorker({ type: 'status' });
    }
    else requestStart();
    return true;
  }

  function releaseLeader() {
    if (!leader) return;
    leader = false;
    if (leaderTimer) clearInterval(leaderTimer);
    leaderTimer = 0;
    releaseWakeLock();
    try {
      if (readLeaderLease()?.owner === clientId) localStorage.removeItem(LEADER_KEY);
    } catch { /* Another visible page can claim the lease after its expiry. */ }
    broadcastChannel?.postMessage({ type: 'leader-released' });
  }

  function onWorkerMessage(event) {
    const message = event.data || {};
    if (message.clientId) workerClientId = message.clientId;
    if (message.type === 'state') {
      dispatchState(message);
      if (leader && message.phase === 'idle' && !initialStatusReceived) {
        initialStatusReceived = true;
        sendStart();
      }
      return;
    }
    if (message.type === 'dtm-photo-upload-complete') {
      dispatchState({ phase: 'complete', active: false, total: message.total || 0, uploaded: message.uploaded || 0, percent: 100, failed: message.failed || 0 });
      return;
    }
    if (message.type === 'dtm-photo-upload-progress') {
      dispatchState(message);
    }
  }

  function initializeWorker() {
    if (typeof SharedWorker !== 'function') return false;
    try {
      const worker = new SharedWorker('/upload-worker.js', { name: 'dtm-photo-upload-worker' });
      workerPort = worker.port;
      workerAvailable = true;
      workerPort.addEventListener('message', onWorkerMessage);
      workerPort.start();
      return true;
    } catch (error) {
      console.warn('Shared photo upload worker is unavailable:', error);
      workerAvailable = false;
      return false;
    }
  }

  if (broadcastChannel) {
    broadcastChannel.addEventListener('message', event => {
      if (event.data?.type === 'start-request' && leader) sendStart();
      if (event.data?.type === 'leader-released') tryBecomeLeader();
    });
  }
  window.addEventListener('storage', event => {
    if (event.key === LEADER_KEY && !readLeaderLease()) tryBecomeLeader();
  });
  window.addEventListener('online', requestStart);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) releaseLeader();
    else if (tryBecomeLeader() && latestState.active) void requestWakeLock();
  });
  window.addEventListener('pagehide', () => {
    if (workerPort) workerPort.postMessage({ type: 'disconnect', clientId: workerClientId });
    releaseLeader();
    releaseWakeLock();
  }, { once: true });
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', event => {
      if (event.data?.type === 'dtm-photo-upload-complete') onWorkerMessage({ data: event.data });
      if (event.data?.type === 'dtm-photo-upload-progress') onWorkerMessage({ data: event.data });
      if (event.data?.type === 'dtm-photo-upload-stopped') onWorkerMessage({ data: { ...event.data, phase: 'stopped' } });
    });
  }
  document.getElementById('stopPhotoUpload')?.addEventListener('click', stopUploads);

  initializeWorker();
  tryBecomeLeader();

  window.DtmUploadRunner = Object.freeze({
    start: startUploads,
    stop: stopUploads,
    getState: () => ({ ...latestState }),
    isAvailable: () => workerAvailable
  });
})();
