import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import managerLogin from '../netlify/functions/manager-login.mjs';
import siteAdmin from '../netlify/functions/site-admin.mjs';

const envKeys = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'DEVICE_TOKEN_SECRET', 'MANAGER_SESSION_SECRET', 'UMUKOMITE_PASSWORD'];
const priorEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
const priorFetch = globalThis.fetch;
const deviceId = 'b02d0cd9-6f12-4f85-bcf6-0e46a5c1fb70';

test('a repeat manager login saves the newly entered name and role to the existing device row', async () => {
  process.env.SUPABASE_URL = 'https://manager-name-test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'manager-name-test-service-key';
  process.env.DEVICE_TOKEN_SECRET = 'device-name-test-signing-secret-32-chars';
  process.env.MANAGER_SESSION_SECRET = 'manager-name-test-session-secret-32-chars';
  process.env.UMUKOMITE_PASSWORD = 'manager-name-test-password';
  let device = { device_id: deviceId, name: 'Old Manager Name', role: 'member', is_blocked: false, is_banned_from_meet: false };

  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/site_activity_logs')) return new Response(null, { status: 204 });
    if (url.pathname === '/rest/v1/site_settings') {
      return new Response(JSON.stringify([
        { key: 'umukomite_password', value: 'manager-name-test-password' },
        { key: 'umukomite_session_version', value: 0 }
      ]), { status: 200 });
    }
    if (url.pathname === '/rest/v1/device_registry' && options.method === 'POST') {
      assert.equal(url.searchParams.get('on_conflict'), 'device_id');
      const update = JSON.parse(options.body);
      device = { ...device, ...update };
      return new Response(JSON.stringify([{ is_blocked: device.is_blocked, is_banned_from_meet: device.is_banned_from_meet }]), { status: 201 });
    }
    throw new Error(`Unexpected request ${options.method || 'GET'} ${url}`);
  };

  try {
    const login = await managerLogin(new Request('http://localhost/.netlify/functions/manager-login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Manager Name', password: 'manager-name-test-password' })
    }));
    const loginBody = await login.json();
    assert.equal(login.status, 200);
    assert.equal(loginBody.name, 'New Manager Name');
    assert.equal(JSON.parse(Buffer.from(loginBody.sessionToken.split('.')[1], 'base64url').toString()).name, 'New Manager Name');

    const registered = await siteAdmin(new Request('http://localhost/.netlify/functions/site-admin', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'register-device', deviceId, name: loginBody.name, role: 'umukomite' })
    }));
    assert.equal(registered.status, 200);
    assert.equal(device.name, 'New Manager Name');
    assert.equal(device.role, 'umukomite');

    const loginPage = await readFile(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../login.html'), 'utf8');
    assert.match(loginPage, /localStorage\.setItem\('name', name\)/);
    assert.match(loginPage, /await recordLogin\(name, role\)/);
    assert.match(loginPage, /finishLogin\(managerName, 'umukomite', 'umukomite\.html'\)/);
  } finally {
    globalThis.fetch = priorFetch;
    for (const key of envKeys) {
      if (priorEnv[key] === undefined) delete process.env[key];
      else process.env[key] = priorEnv[key];
    }
  }
});
