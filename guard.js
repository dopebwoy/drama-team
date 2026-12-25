(() => {
  // Match theme.js: only an explicit saved light choice may opt into light mode.
  let initialTheme = 'dark';
  try {
    if (localStorage.getItem('dtf_theme') === 'light') initialTheme = 'light';
  } catch { /* Keep dark mode when storage is unavailable. */ }
  document.documentElement.dataset.dtfTheme = initialTheme;
  document.documentElement.style.colorScheme = initialTheme;

  const loadingStyle = document.createElement('style');
  loadingStyle.textContent = '@keyframes dtf-button-spin{to{transform:rotate(360deg)}}.dtf-button-spinner{display:inline-block;width:16px;height:16px;flex:0 0 16px;box-sizing:border-box;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;vertical-align:-3px;animation:dtf-button-spin .7s linear infinite}.dtf-button-loading-content{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:1em}button[aria-busy="true"]{cursor:wait}';
  (document.head || document.documentElement).append(loadingStyle);
  function errorDetails(error) {
    if (typeof error === 'string') return error;
    if (!error || typeof error !== 'object') return String(error || '');
    for (const key of ['error', 'message', 'details', 'hint']) {
      if (typeof error[key] === 'string' && error[key].trim()) return error[key].trim();
    }
    return '';
  }
  function readableErrorDetail(detail) {
    if (!detail) return '';
    let clean = String(detail).split(/\n\s*at\s|\n(?:Error|TypeError|ReferenceError):/)[0].trim();
    try {
      const parsed = JSON.parse(clean);
      clean = errorDetails(parsed);
    } catch { /* Keep a readable server or browser message. */ }
    if (!clean || /^\s*[\[{]/.test(clean) || /\b(?:stack trace|\n\s*at\s+[\w.$<>]+\s*\()/i.test(clean)) return '';
    return clean.length <= 220 ? clean : `${clean.slice(0, 217)}...`;
  }
  window.formatFriendlyError = function(error, response) {
    const detail = errorDetails(error);
    const status = Number(response?.status || error?.status || error?.statusCode || error?.response?.status || /\b(?:http\s*)?(401|403|408|404|504)\b/i.exec(detail)?.[1]) || 0;
    const combined = `${detail} ${error?.code || ''} ${error?.name || ''}`.toLowerCase();
    if (error?.paused === true || /(?:site|website) (?:is )?paused|temporarily paused|maintenance mode/.test(combined)) {
      return 'The site is temporarily paused by administrators. Please check back later.';
    }
    if (status === 403 || error?.blocked === true || error?.bannedFromMeet === true || /blocked|forbidden|banned from|permission denied|row-level security/.test(combined)) {
      return 'You are blocked from accessing this feature on this site.';
    }
    if (status === 401 || /unauthori[sz]ed|session (?:has )?expired|invalid session|expired token|invalid jwt|jwt expired|missing jwt/.test(combined)) {
      return 'Your session has expired. Please sign in again.';
    }
    if (status === 408 || status === 504 || /timed? ?out|timeout|slow response|aborted without reason|signal is aborted/.test(combined) || (error?.name === 'AbortError' && !/stop|cancel/i.test(detail))) {
      return 'Your internet connection seems very slow or weak. Please try again.';
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return 'No internet connection. Please check your network and try again.';
    }
    if (/failed to fetch|networkerror|network request failed|load failed|\boffline\b|internet connection/.test(combined)) {
      const host = typeof location !== 'undefined' ? location.hostname : '';
      if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1') {
        return 'Could not reach the local server or database. Check that the dev server is running and that .env is configured.';
      }
      return 'The server could not be reached. Please try again.';
    }
    const readableDetail = readableErrorDetail(detail);
    if (readableDetail) return readableDetail;
    if (/livekit|websocket|signaling|room connection/.test(combined)) {
      return 'The live meeting connection could not be completed. Please check your internet connection and try again.';
    }
    if (/supabase|postgrest|sqlstate|row-level security|database error|storage api|cors error/.test(combined)) {
      return 'The requested information could not be saved or loaded. Please try again.';
    }
    if (/syntaxerror|unexpected token|not valid json|json parse|invalid json/.test(combined)) {
      return 'The server sent an unreadable response. Please try again.';
    }
    if (status >= 500) return 'The service is temporarily unavailable. Please try again later.';
    if (status === 404) return 'The requested information could not be found.';
    if (status >= 400) return 'Your request could not be completed. Please check the information and try again.';
    return 'Something went wrong. Please try again.';
  };
  window.dtfErrorMessage = (error, response) => window.formatFriendlyError(error, response);
  window.dtfResponseError = (error, response) => {
    const failure = new Error(window.formatFriendlyError(error, response));
    if (response?.status) failure.status = response.status;
    return failure;
  };
  window.getApiUrl = function(path) {
    const isLiveServer = typeof location !== 'undefined'
      && location.port === '5500'
      && ['localhost', '127.0.0.1'].includes(location.hostname);
    if (!isLiveServer || path == null) return path;
    const inputUrl = path instanceof Request ? path.url : path instanceof URL ? path.href : String(path);
    try {
      const url = new URL(inputUrl, location.href);
      const isLiveServerOrigin = ['http://localhost:5500', 'http://127.0.0.1:5500'].includes(url.origin);
      if (!isLiveServerOrigin || !url.pathname.startsWith('/.netlify/functions/')) return path;
      return `http://127.0.0.1:8888${url.pathname}${url.search}${url.hash}`;
    } catch {
      return path;
    }
  };
  const nativeFetch = window.fetch?.bind(window);
  if (nativeFetch && !window.__dtfFriendlyFetchInstalled) {
    window.__dtfFriendlyFetchInstalled = true;
    window.fetch = (input, init) => {
      const resolvedInput = window.getApiUrl(input);
      const routedInput = resolvedInput === input
        ? input
        : input instanceof Request ? new Request(resolvedInput, input) : resolvedInput;
      return nativeFetch(routedInput, init).catch(error => {
        if (error?.name === 'AbortError' && !/timed? ?out/i.test(error?.message || '')) throw error;
        const friendly = window.formatFriendlyError(error);
        const wrapped = new Error(friendly, { cause: error });
        wrapped.name = error?.name || 'Error';
        throw wrapped;
      });
    };
  }
  window.withButtonLoading = async function(button, asyncFn, loadingLabel = 'Loading...') {
    if (!button || button.dataset.dtfLoading === 'true') return;
    const originalHTML = button.innerHTML;
    const originalDisabled = button.disabled;
    const hadAriaBusy = button.hasAttribute('aria-busy');
    const originalAriaBusy = button.getAttribute('aria-busy');
    button.dataset.dtfLoading = 'true';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    const content = document.createElement('span');
    content.className = 'dtf-button-loading-content';
    const spinner = document.createElement('span');
    spinner.className = 'dtf-button-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.textContent = loadingLabel;
    content.append(spinner, label);
    button.replaceChildren(content);
    try { return await asyncFn(); }
    catch (error) {
      if (error && typeof error === 'object') error.message = window.formatFriendlyError(error);
      throw error;
    }
    finally {
      button.innerHTML = originalHTML;
      button.disabled = originalDisabled;
      if (hadAriaBusy) button.setAttribute('aria-busy', originalAriaBusy);
      else button.removeAttribute('aria-busy');
      delete button.dataset.dtfLoading;
    }
  };
  const pageName = location.pathname.split('/').pop() || 'index.html';
  const managerSessionKey = 'dtm_manager_session';
  const managerLastPageKey = 'dtm_manager_last_page';
  const managerPageNames = new Set(['umukomite.html', 'manager.html']);
  const protectedLocationPages = new Set(['store.html', 'login.html', 'contributions.html', 'meeting.html', 'umukomite.html', 'manager.html']);
  const locationCacheKey = 'dtf_precise_location';
  const locationCacheLifetimeMs = 30 * 60 * 1000;
  const locationDeniedInstructions = 'Tap the lock or info icon in your browser address bar, set Location to Allow, then click Retry Location again.';
  let permissionStatus;
  let locationHelperText;
  let locationUnlockInProgress = false;
  function getManagerSessionToken() {
    const persistentToken = localStorage.getItem(managerSessionKey);
    if (persistentToken) return persistentToken;
    const legacyToken = sessionStorage.getItem(managerSessionKey);
    if (legacyToken) localStorage.setItem(managerSessionKey, legacyToken);
    return legacyToken;
  }
  function clearManagerSession() {
    localStorage.removeItem(managerSessionKey);
    sessionStorage.removeItem(managerSessionKey);
    localStorage.removeItem(managerLastPageKey);
    sessionStorage.removeItem('dtf_site_access_cache');
  }
  let managerSessionRedirecting = false;
  function rejectManagerSession() {
    clearManagerSession();
    if ((managerPageNames.has(pageName) || pageName === 'meeting.html') && !managerSessionRedirecting) {
      managerSessionRedirecting = true;
      location.replace('login.html?role=umukomite');
    }
  }
  window.dtmManagerSessionToken = getManagerSessionToken;
  window.dtmClearManagerSession = clearManagerSession;
  window.dtmManagerSessionRejected = rejectManagerSession;
  const currentManagerToken = getManagerSessionToken();
  if (currentManagerToken && managerPageNames.has(pageName)) localStorage.setItem(managerLastPageKey, pageName);
  const sensitivePages = protectedLocationPages;
  const isSensitivePage = sensitivePages.has(pageName);
  const idKey = 'dtf_device_id';
  let deviceId = localStorage.getItem(idKey);
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    localStorage.setItem(idKey, deviceId);
  }
  const tokenKey = 'dtf_device_token';
  const cacheKey = 'dtf_site_access_cache';
  const cacheLifetimeMs = 2 * 60 * 1000;
  let accessLocked = false;
  let verifyingScreen;
  function currentIdentity() {
    const name = localStorage.getItem('name') || sessionStorage.getItem('dtm_name') || 'Visitor';
    const role = getManagerSessionToken() ? 'umukomite' : 'member';
    return `${deviceId}|${name}|${role}`;
  }
  function readFreshCache() {
    const cache = readCachedAccess();
    const age = Date.now() - Number(cache?.checkedAt);
    return cache && age >= 0 && age < cacheLifetimeMs ? cache : null;
  }
  function readCachedAccess() {
    try {
      const cache = JSON.parse(sessionStorage.getItem(cacheKey) || 'null');
      if (cache?.identity === currentIdentity() && cache.state) return cache;
      if (cache) sessionStorage.removeItem(cacheKey);
    } catch { try { sessionStorage.removeItem(cacheKey); } catch {} }
    return null;
  }
  function writeCache(state) {
    try { sessionStorage.setItem(cacheKey, JSON.stringify({ checkedAt: Date.now(), identity: currentIdentity(), state })); }
    catch { /* Access checks still work when storage is unavailable. */ }
  }
  function hasValidCachedAccess() {
    const state = (readFreshCache() || readCachedAccess())?.state;
    return Boolean(state && state.blocked !== true && state.paused !== true && !(pageName === 'meeting.html' && state.bannedFromMeet === true));
  }
  function isLocalDevHost() {
    return typeof location !== 'undefined' && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);
  }
  function readPreciseLocation() {
    try {
      const value = JSON.parse(localStorage.getItem(locationCacheKey) || 'null');
      const age = Date.now() - Number(value?.grantedAt);
      return value && age >= 0 && age < locationCacheLifetimeMs ? value : null;
    } catch { return null; }
  }
  function geocodeCoordinates(latitude, longitude) {
    const endpoint = window.dtfReverseGeocodeEndpoint || 'https://nominatim.openstreetmap.org/reverse';
    const url = new URL(endpoint);
    url.search = new URLSearchParams({ format: 'jsonv2', zoom: '14', addressdetails: '1', 'accept-language': 'en', lat: String(latitude), lon: String(longitude) }).toString();
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    return fetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal }).then(async response => {
      if (!response.ok) return '';
      const data = await response.json().catch(() => ({}));
      const address = data.address || {};
      const place = address.suburb || address.neighbourhood || address.city_district || address.town || address.village || address.city || address.county || '';
      const city = address.city || address.town || address.village || address.municipality || address.state_district || '';
      const district = address.city_district || address.county || '';
      const country = address.country || '';
      const parts = [];
      for (const item of [place, city, district, country]) {
        const value = typeof item === 'string' ? item.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
        if (value && !parts.some(existing => existing.toLowerCase() === value.toLowerCase())) parts.push(value);
      }
      return parts.join(', ').slice(0, 200);
    }).catch(() => '').finally(() => window.clearTimeout(timeout));
  }
  function requestPreciseLocation() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation?.getCurrentPosition) { reject(new Error('Location is unavailable in this browser.')); return; }
      navigator.geolocation.getCurrentPosition(async position => {
        try {
          const latitude = Number(position.coords.latitude);
          const longitude = Number(position.coords.longitude);
          if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180) {
            reject(new Error('The browser returned an invalid location.')); return;
          }
          const label = await geocodeCoordinates(latitude, longitude);
          const value = { grantedAt: Date.now(), label };
          localStorage.setItem(locationCacheKey, JSON.stringify(value));
          resolve(value);
        } catch (error) { reject(error); }
      }, error => {
        const detail = error?.code === 1 ? 'Location permission was denied. Allow location in your browser settings to continue.'
          : error?.code === 3 ? 'Location could not be determined in time. Please try again.'
            : 'Location could not be determined. Please check your device settings and try again.';
        reject(Object.assign(new Error(detail), { code: error?.code }));
      }, { enableHighAccuracy: false, timeout: 20000, maximumAge: 1800000 });
    });
  }
  async function listenForLocationPermissionChanges() {
    try {
      permissionStatus = await navigator.permissions?.query({ name: 'geolocation' });
      if (!permissionStatus) return;
      permissionStatus.onchange = () => {
        if (permissionStatus.state !== 'denied') void attemptLocationUnlock();
      };
    } catch {
      permissionStatus = undefined;
    }
  }
  async function attemptLocationUnlock() {
    if (locationUnlockInProgress) return;
    locationUnlockInProgress = true;
    try {
      await requestPreciseLocation();
      await initializePageAccess();
    } catch (error) {
      const message = permissionStatus?.state === 'denied' ? locationDeniedInstructions : error?.message;
      showLocationPermissionWaiting(message, true);
    } finally {
      locationUnlockInProgress = false;
    }
  }
  async function retryLocation() {
    if (permissionStatus?.state === 'denied' && locationHelperText) {
      locationHelperText.textContent = locationDeniedInstructions;
    }
    await attemptLocationUnlock();
  }
  async function ensureProtectedLocation() {
    if (!protectedLocationPages.has(pageName)) return true;
    if (readPreciseLocation()) return true;
    void listenForLocationPermissionChanges();
    showLocationPermissionWaiting();
    try { await requestPreciseLocation(); return true; }
    catch (error) {
      showLocationPermissionWaiting(error?.message, true);
      return false;
    }
  }
  async function guardFetch(url, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try { return await fetch(url, { ...options, signal: controller.signal }); }
    catch (error) {
      if (controller.signal.aborted) {
        const timeoutError = new Error('Access check timed out');
        timeoutError.name = 'AbortError';
        throw timeoutError;
      }
      throw error;
    }
    finally { clearTimeout(timeout); }
  }
  const accessStyle = document.createElement('style');
  accessStyle.textContent = 'html.dtf-access-pending body>*:not(#dtf-access-verifying){visibility:hidden!important}#dtf-access-verifying{position:fixed;top:8px;right:8px;z-index:2147483646;display:flex;align-items:center;pointer-events:none;color:#f3efe7;font:12px/1.4 system-ui,sans-serif}.dtf-access-verifying-card{display:flex;align-items:center;gap:8px;padding:7px 10px;border:1px solid #303943;border-radius:10px;background:#161b22ef;box-shadow:0 1px 3px #0003}.dtf-access-verifying-card .dtf-button-spinner{width:16px;height:16px;flex-basis:16px;border-width:2px;color:#22c55e}html[data-dtf-theme="light"] .dtf-access-verifying-card{background:#fff;color:#17241b;border-color:#d3e0d6}.dtf-location-card{margin:14px auto;padding:18px;border:1px solid #4f46e5;border-radius:14px;background:#0f152b;color:#fff;box-shadow:0 12px 30px #080b1888}.dtf-location-card h2{margin:0 0 6px}.dtf-location-card p{margin:7px 0;color:#d5daf1}.dtf-location-card select,.dtf-location-card button{margin:4px;padding:9px 12px;border:1px solid #6366f1;border-radius:8px;font:inherit}.dtf-location-card select{background:#090d1c;color:#fff}.dtf-location-card button{background:#4f46e5;color:#fff;font-weight:700;cursor:pointer}.dtf-location-card button:disabled{opacity:.6}.dtf-location-card a{color:#c7d2fe}.dtf-location-card [role=alert]{color:#fecaca}';
  (document.head || document.documentElement).append(accessStyle);
  const locationPromptStyle = document.createElement('style');
  locationPromptStyle.textContent = '.dtf-location-prompt-screen{inset:0!important;top:0!important;display:grid!important;place-items:center;pointer-events:auto!important;padding:24px;background:#06070c;color:#fff}.dtf-location-prompt-card{width:min(100%,520px);padding:24px;border:1px solid #243056;border-radius:16px;background:#0f152b;box-shadow:0 24px 70px #0008;font:16px/1.5 system-ui,sans-serif}.dtf-location-prompt-card h1{margin:0 0 10px;font-size:1.4rem}.dtf-location-prompt-card p{margin:0 0 14px;color:#d5daf1}.dtf-location-prompt-card a{color:#c7d2fe}';
  (document.head || document.documentElement).append(locationPromptStyle);
  function showVerifying() {
    document.documentElement.classList.add('dtf-access-pending');
    const attach = () => {
      if (verifyingScreen?.isConnected || !document.body || !document.documentElement.classList.contains('dtf-access-pending')) return;
      verifyingScreen = document.createElement('main');
      verifyingScreen.id = 'dtf-access-verifying';
      verifyingScreen.setAttribute('role', 'status');
      verifyingScreen.setAttribute('aria-live', 'polite');
      const card = document.createElement('div');
      card.className = 'dtf-access-verifying-card';
      const spinner = document.createElement('span'); spinner.className = 'dtf-button-spinner'; spinner.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span'); label.textContent = 'Verifying access...';
      card.append(spinner, label); verifyingScreen.append(card); document.body.append(verifyingScreen);
    };
    if (document.body) attach();
    else document.addEventListener('DOMContentLoaded', attach, { once: true });
  }
  function showLocationPermissionWaiting(message = '', allowRetry = false) {
    showVerifying();
    const fill = () => {
      if (!verifyingScreen?.isConnected) return;
      verifyingScreen.dataset.locationPrompt = 'true';
      verifyingScreen.className = 'dtf-location-prompt-screen';
      const card = document.createElement('section'); card.className = 'dtf-location-prompt-card';
      const title = document.createElement('h1'); title.textContent = 'Location is required to continue';
      card.append(title);
      if (message) {
        const detail = document.createElement('p');
        detail.textContent = message;
        card.append(detail);
      }
      if (allowRetry) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = 'Retry Location';
        retry.onclick = retryLocation;
        card.append(retry);
      }
      locationHelperText = card.querySelector('p');
      const credit = document.createElement('small'); credit.append(document.createTextNode('Reverse lookup by '));
      const link = document.createElement('a'); link.href = 'https://www.openstreetmap.org/copyright'; link.target = '_blank'; link.rel = 'noopener'; link.textContent = '© OpenStreetMap contributors'; credit.append(link);
      card.append(credit); verifyingScreen.replaceChildren(card);
    };
    if (verifyingScreen?.isConnected) fill();
    else document.addEventListener('DOMContentLoaded', fill, { once: true });
  }
  const revealPage = () => {
    document.documentElement.classList.remove('dtf-access-pending');
    if (verifyingScreen?.isConnected) verifyingScreen.remove();
    document.documentElement.style.visibility = 'visible';
  };
  const blocked = document.createElement('main');
  blocked.hidden = true;
  blocked.setAttribute('role', 'alert');
  blocked.style.cssText = 'position:fixed;inset:12px 12px auto;z-index:1000;background:#17241b;color:#dcfce7;border:1px solid #166534;border-radius:10px;padding:10px 14px;text-align:left;font:14px/1.4 system-ui,sans-serif;box-shadow:0 1px 3px rgba(0,0,0,.18)';
  const attachOverlay = () => { if (!blocked.isConnected && document.body) document.body.append(blocked); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attachOverlay, { once: true }); else attachOverlay();
  function show(message, kind = 'error') {
    message = window.formatFriendlyError(message);
    revealPage();
    attachOverlay();
    blocked.replaceChildren();
    const panel = document.createElement('div');
    const heading = document.createElement('h1'); heading.textContent = message;
    const detail = document.createElement('p'); detail.textContent = kind === 'warning'
      ? 'The site could not verify its access settings. You can continue viewing this page, but protected actions may be unavailable.'
      : 'Please contact Drama Team Family for help.';
    panel.append(heading, detail); blocked.append(panel); blocked.hidden = false;
    blocked.style.cssText = 'position:fixed;inset:12px 12px auto;z-index:1000;background:#17241b;color:#dcfce7;border:1px solid #166534;border-radius:10px;padding:10px 14px;text-align:left;font:14px/1.4 system-ui,sans-serif;box-shadow:0 1px 3px rgba(0,0,0,.18)';
    heading.style.cssText = 'font:700 15px/1.3 system-ui,sans-serif;margin:0 0 4px';
    detail.style.cssText = 'margin:0';
  }
  function lockPage(message, detailText = 'This page is unavailable on this device. Contact Drama Team Family if you think this is a mistake.') {
    accessLocked = true;
    const lock = document.createElement('main');
    lock.setAttribute('role', 'alert');
    lock.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;background:#0d1117;color:#f3efe7;text-align:center;padding:24px;font:18px Georgia,serif';
    const panel = document.createElement('div');
    const heading = document.createElement('h1'); heading.textContent = message;
    const detail = document.createElement('p'); detail.textContent = detailText;
    panel.append(heading, detail); lock.append(panel);
    const replacePage = () => {
      if (verifyingScreen?.isConnected) verifyingScreen.remove();
      document.body.replaceChildren(lock);
      document.documentElement.classList.remove('dtf-access-pending');
      document.documentElement.style.visibility = 'visible';
    };
    if (document.body) replacePage();
    else {
      document.documentElement.classList.add('dtf-access-pending');
      document.addEventListener('DOMContentLoaded', replacePage, { once: true });
    }
  }
  let trackedSessionId = crypto.randomUUID();
  let trackedSessionStarted = false;
  let trackedSessionLeaving = false;
  let trackedSessionHeartbeat = 0;
  async function sendTrackedSessionEvent(event, keepalive = false) {
    const deviceToken = localStorage.getItem(tokenKey) || '';
    if (!deviceToken) return false;
    const payload = {
      action: 'device-session', event, sessionId: trackedSessionId,
      deviceId, deviceToken,
      displayName: localStorage.getItem('name') || sessionStorage.getItem('dtm_name') || 'Visitor',
      pagePath: location.pathname || '/',
      precise_location: readPreciseLocation()?.label || null
    };
    const response = await fetch(window.getApiUrl('/.netlify/functions/site-admin'), {
      method: 'POST', keepalive,
      headers: { 'Content-Type': 'application/json', 'x-dtf-device-id': deviceId, 'x-dtf-device-token': deviceToken },
      body: JSON.stringify(payload)
    });
    if ([401, 403].includes(response.status)) {
      trackedSessionLeaving = true;
      if (trackedSessionHeartbeat) window.clearInterval(trackedSessionHeartbeat);
      trackedSessionHeartbeat = 0;
    }
    return response.ok;
  }
  async function startTrackedPageSession() {
    if (trackedSessionStarted || trackedSessionLeaving || pageName === 'dev-secret.html') return;
    try {
      trackedSessionStarted = await sendTrackedSessionEvent('start');
      if (!trackedSessionStarted) { window.setTimeout(startTrackedPageSession, 30_000); return; }
      if (trackedSessionLeaving) {
        void sendTrackedSessionEvent('leave', true).catch(() => {});
        return;
      }
      if (!trackedSessionHeartbeat) {
        trackedSessionHeartbeat = window.setInterval(() => {
          if (!trackedSessionLeaving) void sendTrackedSessionEvent('ping').catch(() => {});
        }, 30_000);
      }
    } catch {
      window.setTimeout(startTrackedPageSession, 30_000);
    }
  }
  async function registerLoginPageForTracking() {
    try {
      const name = localStorage.getItem('name') || sessionStorage.getItem('dtm_name') || 'Visitor';
      const role = getManagerSessionToken() ? 'umukomite' : 'member';
      const response = await guardFetch(window.getApiUrl('/.netlify/functions/site-admin'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'register-device', deviceId, name, role })
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok && result.token && result.blocked !== true) {
        localStorage.setItem(tokenKey, result.token);
        void startTrackedPageSession();
      }
    } catch { /* Login remains usable when analytics or device registration is unavailable. */ }
  }
  function leaveTrackedPageSession() {
    if (trackedSessionLeaving) return;
    trackedSessionLeaving = true;
    if (trackedSessionHeartbeat) window.clearInterval(trackedSessionHeartbeat);
    trackedSessionHeartbeat = 0;
    if (!trackedSessionStarted) return;
    const payload = JSON.stringify({
      action: 'device-session', event: 'leave', sessionId: trackedSessionId,
      deviceId, deviceToken: localStorage.getItem(tokenKey) || '',
      displayName: localStorage.getItem('name') || sessionStorage.getItem('dtm_name') || 'Visitor',
      pagePath: location.pathname || '/',
      precise_location: readPreciseLocation()?.label || null
    });
    const blob = new Blob([payload], { type: 'application/json' });
    const sent = navigator.sendBeacon?.(window.getApiUrl('/.netlify/functions/site-admin'), blob) === true;
    if (!sent) {
      void fetch(window.getApiUrl('/.netlify/functions/site-admin'), {
        method: 'POST', keepalive: true,
        headers: { 'Content-Type': 'application/json' }, body: payload
      }).catch(() => {});
    }
  }
  window.addEventListener('pagehide', leaveTrackedPageSession);
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    trackedSessionId = crypto.randomUUID();
    trackedSessionStarted = false;
    trackedSessionLeaving = false;
    void startTrackedPageSession();
  });
  function deniedMessage(state) {
    if (state.paused) return 'The site is temporarily paused by administrators. Please check back later.';
    if (state.blocked) return 'You are blocked from accessing this feature on this site.';
    if (state.bannedFromMeet && pageName === 'meeting.html') return 'You are blocked from accessing live meetings on this site.';
    return '';
  }
  function applyState(state) {
    const denied = deniedMessage(state);
    if (denied) { lockPage(denied); return false; }
    document.querySelectorAll('[data-whatsapp-link]').forEach(link => {
      link.hidden = !state.whatsappUrl;
      if (state.whatsappUrl) link.href = state.whatsappUrl;
    });
    revealPage();
    return true;
  }
  async function resumeManagerFromIndex() {
    const token = getManagerSessionToken();
    if (!token) return;
    try {
      const response = await guardFetch(window.getApiUrl('/.netlify/functions/site-admin'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'manager-state', sessionToken: token })
      });
      if (response.status === 401) {
        clearManagerSession();
        return;
      }
      if (!response.ok) return;
      const lastPage = localStorage.getItem(managerLastPageKey);
      const destination = managerPageNames.has(lastPage) ? lastPage : 'umukomite.html';
      localStorage.setItem(managerLastPageKey, destination);
      location.replace(destination);
    } catch {
      // Keep the homepage available if the server cannot validate the manager session right now.
    }
  }
  async function validateManagerSession() {
    const token = getManagerSessionToken();
    if (!token) { rejectManagerSession(); return false; }
    try {
      const response = await guardFetch(window.getApiUrl('/.netlify/functions/site-admin'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'manager-state', sessionToken: token })
      });
      if (response.status === 401) { rejectManagerSession(); return false; }
      return response.ok;
    } catch { return false; }
  }
  async function refresh() {
    try {
      const name = localStorage.getItem('name') || sessionStorage.getItem('dtm_name') || 'Visitor';
      const role = getManagerSessionToken() ? 'umukomite' : 'member';
      let token = localStorage.getItem(tokenKey);
      if (!token) {
        const res = await guardFetch(window.getApiUrl('/.netlify/functions/site-admin'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'register-device', deviceId, name, role }) });
        const result = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (result.blocked || (pageName === 'meeting.html' && result.bannedFromMeet)) {
            const state = { blocked: result.blocked === true, paused: result.paused === true, bannedFromMeet: result.bannedFromMeet === true, whatsappUrl: null };
            lockPage(deniedMessage(state));
          } else show(window.formatFriendlyError(result.error || `Device check failed (${res.status}).`, res), 'warning');
          return;
        }
        token = result.token; localStorage.setItem(tokenKey, token);
        if (result.blocked || (pageName === 'meeting.html' && result.bannedFromMeet)) {
          const state = { blocked: result.blocked === true, paused: false, bannedFromMeet: result.bannedFromMeet === true, whatsappUrl: null };
          writeCache(state); lockPage(deniedMessage(state)); return;
        }
      }
      let res = await guardFetch(window.getApiUrl(`/.netlify/functions/site-admin?action=status&deviceId=${encodeURIComponent(deviceId)}`), { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (res.status === 401 && token) {
        const refreshResponse = await guardFetch(window.getApiUrl('/.netlify/functions/site-admin'), { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({action:'register-device',deviceId,name,role}) });
        const refreshed = await refreshResponse.json().catch(() => ({}));
        if (!refreshResponse.ok) {
          if (refreshed.blocked || (pageName === 'meeting.html' && refreshed.bannedFromMeet)) {
            const state = { blocked: refreshed.blocked === true, paused: refreshed.paused === true, bannedFromMeet: refreshed.bannedFromMeet === true, whatsappUrl: null };
            lockPage(deniedMessage(state));
          } else show(window.formatFriendlyError(refreshed.error || `Device check failed (${refreshResponse.status}).`, refreshResponse), 'warning');
          return;
        }
        token = refreshed.token; localStorage.setItem(tokenKey,token);
        if (refreshed.blocked || (pageName === 'meeting.html' && refreshed.bannedFromMeet)) {
          const state = { blocked: refreshed.blocked === true, paused: false, bannedFromMeet: refreshed.bannedFromMeet === true, whatsappUrl: null };
          writeCache(state); lockPage(deniedMessage(state)); return;
        }
        res = await guardFetch(window.getApiUrl(`/.netlify/functions/site-admin?action=status&deviceId=${encodeURIComponent(deviceId)}`), { headers:{Authorization:`Bearer ${token}`} });
      }
      if (!res.ok) {
        const error = await res.json().catch(() => ({}));
        if (error.blocked || error.paused || (pageName === 'meeting.html' && error.bannedFromMeet)) {
          const state = { blocked: error.blocked === true, paused: error.paused === true, bannedFromMeet: error.bannedFromMeet === true, whatsappUrl: null };
          lockPage(deniedMessage(state));
        } else if (!(isLocalDevHost() && hasValidCachedAccess())) {
          show(window.formatFriendlyError(error.error || `Site status check failed (${res.status}).`, res), 'warning');
        }
        return;
      }
      const state = await res.json();
      const safeState = { blocked: Boolean(state.blocked), paused: Boolean(state.paused), bannedFromMeet: Boolean(state.bannedFromMeet), whatsappUrl: state.whatsappUrl || null };
      writeCache(safeState);
      if (accessLocked && !deniedMessage(state)) { location.reload(); return; }
      applyState(state);
      void startTrackedPageSession();
    } catch (error) {
      const aborted = error?.name === 'AbortError' || /signal is aborted|aborted without reason/i.test(error?.message || '');
      if ((aborted || isLocalDevHost()) && hasValidCachedAccess()) return;
      show(window.formatFriendlyError(error), 'warning');
    }
  }
  window.dtfDeviceId = deviceId;
  window.dtfDeviceToken = () => localStorage.getItem(tokenKey) || '';
  async function initializePageAccess() {
    if (!await ensureProtectedLocation()) return;
    const managerPage = managerPageNames.has(pageName);
    if (managerPage) {
      if (!currentManagerToken) rejectManagerSession();
      else {
        const cachedAccess = readFreshCache() || readCachedAccess();
        if (cachedAccess) applyState(cachedAccess.state);
        else showVerifying();
        let managerCheckInProgress = false;
        const verifyManagerAccess = async () => {
          if (managerCheckInProgress || managerSessionRedirecting || document.hidden) return;
          managerCheckInProgress = true;
          try {
            const accessCheck = refresh();
            const managerIsValid = await validateManagerSession();
            if (!managerIsValid) {
              if (!managerSessionRedirecting) show('Could not verify the manager session. Protected actions may be unavailable.', 'warning');
              return;
            }
            blocked.hidden = true;
            await accessCheck;
          } finally { managerCheckInProgress = false; }
        };
        void verifyManagerAccess();
        window.setInterval(verifyManagerAccess, 30000);
        document.addEventListener('visibilitychange', () => { if (!document.hidden) void verifyManagerAccess(); });
      }
    } else if (pageName !== 'dev-secret.html') {
      const cachedAccess = readFreshCache() || readCachedAccess();
      if (pageName === 'login.html') {
        if (cachedAccess) applyState(cachedAccess.state); else revealPage();
        void registerLoginPageForTracking();
      } else {
        if (cachedAccess) applyState(cachedAccess.state);
        else if (isSensitivePage) showVerifying();
        else revealPage();
        void refresh();
      }
    } else revealPage();
    if (pageName === 'index.html') {
      void resumeManagerFromIndex();
    } else if (!managerPage && pageName !== 'dev-secret.html' && currentManagerToken) void validateManagerSession();
  }
  void initializePageAccess();
})();
