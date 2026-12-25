import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import siteAdmin from '../netlify/functions/site-admin.mjs';

const secret = 'site-analytics-test-secret-has-at-least-32-characters';
const deviceId = '123e4567-e89b-42d3-a456-426614174000';
const sessionId = '7f6b60d1-93f5-4283-886b-1dfe84bc9441';

function makeDeviceToken() {
  const expires = String(Math.floor(Date.now() / 1000) + 3600);
  const signature = createHmac('sha256', secret).update(`${deviceId}.${expires}`).digest('base64url');
  return `${expires}.${signature}`;
}

function sessionRequest(event, token = makeDeviceToken(), extraHeaders = {}, requestUrl = 'http://localhost:8888/.netlify/functions/site-admin', extraBody = {}) {
  return new Request(requestUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-dtf-device-id': deviceId, 'x-dtf-device-token': token, ...extraHeaders },
    body: JSON.stringify({ action: 'device-session', event, sessionId, deviceId, deviceToken: token, displayName: 'Rugwiro', pagePath: '/store.html?tab=photos', ...extraBody })
  });
}

function saveEnvironment(t) {
  const names = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'DEVICE_TOKEN_SECRET', 'DTM_LOCAL_DEV'];
  const before = Object.fromEntries(names.map(name => [name, process.env[name]]));
  process.env.SUPABASE_URL = 'https://analytics-test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_site_analytics_test';
  process.env.DEVICE_TOKEN_SECRET = secret;
  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
    }
  });
}

const originalFetch = globalThis.fetch;

test('signed page visit start, heartbeat, and leave update duration and audit events', async t => {
  saveEnvironment(t);
  const calls = [];
  let enteredAt;
  globalThis.fetch = async (input, options = {}) => {
    const target = new URL(input);
    const method = options.method || 'GET';
    calls.push({ path: target.pathname, method, body: options.body ? JSON.parse(options.body) : null });
    if (target.pathname.endsWith('/device_registry')) return Response.json([{ name: 'Registered Name', is_blocked: false }]);
    if (target.pathname.endsWith('/device_sessions') && method === 'POST') {
      const row = JSON.parse(options.body);
      assert.equal(row.id, sessionId);
      assert.equal(row.device_id, deviceId);
      assert.equal(row.display_name, 'Rugwiro');
      assert.equal(row.page_path, '/store.html');
      assert.equal(row.location_label, 'Localhost');
      enteredAt = row.entered_at;
      return Response.json([{ id: sessionId }], { status: 201 });
    }
    if (target.pathname.endsWith('/device_sessions') && method === 'GET') return Response.json([{ entered_at: enteredAt, left_at: null }]);
    if (target.pathname.endsWith('/device_sessions') && method === 'PATCH') return new Response(null, { status: 204 });
    if (target.pathname.endsWith('/site_activity_logs')) return new Response(null, { status: 204 });
    assert.fail(`Unexpected analytics request: ${method} ${target}`);
  };

  const started = await siteAdmin(sessionRequest('start'));
  assert.equal(started.status, 200);
  assert.deepEqual((await started.json()).enteredAt, enteredAt);
  const pinged = await siteAdmin(sessionRequest('ping'));
  assert.equal(pinged.status, 200);
  const left = await siteAdmin(sessionRequest('leave'));
  assert.equal(left.status, 200);
  assert.ok((await left.json()).durationSeconds >= 0);
  const updates = calls.filter(call => call.path.endsWith('/device_sessions') && call.method === 'PATCH');
  assert.equal(updates.length, 2);
  assert.ok(updates[0].body.duration_seconds >= 0);
  assert.ok(updates[1].body.left_at);
  assert.deepEqual(calls.filter(call => call.path.endsWith('/site_activity_logs')).map(call => call.body.action_type), ['Page Visit Started', 'Page Visit Ended']);
});

test('visit sessions store Netlify city/region/country and fall back to country headers', async t => {
  saveEnvironment(t);
  const locations = [];
  globalThis.fetch = async (input, options = {}) => {
    const target = new URL(input);
    if (target.pathname.endsWith('/device_registry')) return Response.json([{ name: 'Rugwiro', is_blocked: false }]);
    if (target.pathname.endsWith('/device_sessions') && options.method === 'POST') {
      locations.push(JSON.parse(options.body).location_label);
      return Response.json([{ id: sessionId }], { status: 201 });
    }
    if (target.pathname.endsWith('/site_activity_logs')) return new Response(null, { status: 204 });
    assert.fail(`Unexpected location request: ${target}`);
  };
  const netlifyGeo = Buffer.from(JSON.stringify({ city: 'Kigali', subdivision: { name: 'Kigali City' }, country: { name: 'Rwanda', code: 'RW' } })).toString('base64');
  const remoteUrl = 'https://example.test/.netlify/functions/site-admin';
  const geoResponse = await siteAdmin(sessionRequest('start', makeDeviceToken(), { 'x-nf-geo': netlifyGeo }, remoteUrl));
  assert.equal(geoResponse.status, 200);
  assert.equal((await geoResponse.json()).locationLabel, 'Kigali, Kigali City, Rwanda');
  await siteAdmin(sessionRequest('start', makeDeviceToken(), { 'x-country': 'RW' }, remoteUrl));
  await siteAdmin(sessionRequest('start', makeDeviceToken(), { 'x-country': 'RW' }, remoteUrl, { precise_location: 'Nyabihu, Rwanda' }));
  assert.deepEqual(locations, ['Kigali, Kigali City, Rwanda', 'RW', 'Nyabihu, Rwanda']);
});

test('invalid page visit signatures cannot write session rows', async t => {
  saveEnvironment(t);
  globalThis.fetch = async () => assert.fail('An invalid device token must be rejected before database access.');
  const response = await siteAdmin(sessionRequest('start', 'invalid.signature'));
  assert.equal(response.status, 401);
});

test('site analytics rows are limited to the local developer console', async t => {
  saveEnvironment(t);
  process.env.DTM_LOCAL_DEV = 'true';
  let reads = 0;
  const queries = [];
  globalThis.fetch = async input => {
    const target = new URL(input);
    reads++;
    queries.push(target);
    if (target.pathname.endsWith('/device_sessions')) return Response.json([{ id: sessionId, device_id: deviceId, display_name: 'Rugwiro', location_label: 'Kigali, Rwanda' }]);
    if (target.pathname.endsWith('/site_activity_logs')) return Response.json([{ id: sessionId, actor_name: 'Rugwiro', action_type: 'Liked Group' }]);
    if (target.pathname.endsWith('/device_registry')) return Response.json([{ device_id: deviceId, name: 'Rugwiro' }]);
    assert.fail(`Unexpected analytics request: ${target}`);
  };
  const outsider = await siteAdmin(new Request('https://site.example/.netlify/functions/site-admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'developer-site-analytics' })
  }));
  assert.equal(outsider.status, 401);
  assert.equal(reads, 0);
  const localOrigin = 'http://127.0.0.1:8888';
  const local = await siteAdmin(new Request(`${localOrigin}/.netlify/functions/site-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: localOrigin, 'X-DTM-Local-Developer': 'true' },
    body: JSON.stringify({ action: 'developer-site-analytics', days: 1 })
  }));
  assert.equal(local.status, 200);
  const result = await local.json();
  assert.equal(result.days, 1);
  assert.ok(queries.every(query => query.searchParams.get('limit') === '1000'));
  assert.ok(queries.some(query => query.pathname.endsWith('/device_sessions') && query.searchParams.get('entered_at')?.startsWith('gte.')));
  assert.equal(result.sessions[0].device_id, deviceId);
  assert.equal(result.sessions[0].location_label, 'Kigali, Rwanda');
  assert.equal(result.actions[0].action_type, 'Liked Group');
  assert.equal(result.devices[0].device_id, deviceId);
  assert.equal(result.devices[0].location_label, 'Kigali, Rwanda');
});

test('analytics migration and developer dashboard provide protected table data and local-only controls', async () => {
  const [sql, guard, developer, photoWorker, store, index, login, storePage] = await Promise.all([
    readFile(new URL('../supabase/site-analytics.sql', import.meta.url), 'utf8'),
    readFile(new URL('../guard.js', import.meta.url), 'utf8'),
    readFile(new URL('../dev-secret.html', import.meta.url), 'utf8'),
    readFile(new URL('../upload-worker.js', import.meta.url), 'utf8'),
    readFile(new URL('../store.js', import.meta.url), 'utf8'),
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../login.html', import.meta.url), 'utf8'),
    readFile(new URL('../store.html', import.meta.url), 'utf8')
  ]);
  assert.match(sql, /create table if not exists public\.device_sessions/i);
  assert.match(sql, /duration_seconds integer not null/i);
  assert.match(sql, /create table if not exists public\.site_activity_logs/i);
  assert.match(sql, /alter table public\.device_sessions\s+add column if not exists location_label text/i);
  assert.match(sql, /enable row level security/i);
  assert.match(sql, /log_gallery_media_upload/);
  assert.match(photoWorker, /uploader_device_id: item\.uploaderDeviceId/);
  assert.match(store, /uploader_device_id: window\.dtfDeviceId/);
  assert.match(guard, /window\.setInterval[\s\S]*?30_000/);
  assert.match(guard, /navigator\.sendBeacon/);
  assert.match(guard, /locationCacheLifetimeMs = 30 \* 60 \* 1000/);
  assert.match(guard, /navigator\.geolocation\?\.getCurrentPosition/);
  assert.match(guard, /protectedLocationPages/);
  assert.match(guard, /showLocationPermissionWaiting\(error\?\.message, true\)/);
  assert.match(guard, /retry\.textContent = 'Retry Location'/);
  assert.doesNotMatch(guard, /location\.replace\('\/index\.html'\)/);
  assert.doesNotMatch(guard, /promptHomeLocationOnce|installLocationRequiredCard|location_required=1/);
  assert.match(developer, /Current Active Users/);
  assert.match(developer, /Visits in Selected Window/);
  assert.match(developer, /deviceVisitsTable/);
  assert.match(developer, /siteActivityTable/);
  assert.match(developer, /Archived meeting attendance/);
  assert.match(developer, /developer-site-analytics/);
  assert.match(developer, /data-analytics-days="1"/);
  assert.match(developer, /restoreSelectedMedia/);
  assert.match(developer, /clearAllDeletedMedia/);
  assert.match(developer, /📍 Location/);
  assert.doesNotMatch(developer, /<link[^>]+theme\.css/i);
  assert.doesNotMatch(index, /dtf-location-(?:required|home-note|home-button)/);
  assert.match(storePage, /data-dtf-location-protected="true"/);
  assert.match(login, /data-dtf-location-protected="true"/);
});
