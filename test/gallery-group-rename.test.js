import test from 'node:test';
import assert from 'node:assert/strict';
import galleryGroupRename from '../netlify/functions/gallery-group-rename.mjs';
import { createManagerSession } from '../netlify/manager-session.mjs';

test('gallery group rename requires an Umukomite session and renames both media tables via the protected RPC', async () => {
  const envKeys = ['MANAGER_SESSION_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];
  const previousEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const previousFetch = globalThis.fetch;
  let rpcBody;
  let rpcHeaders;
  try {
    process.env.MANAGER_SESSION_SECRET = 'manager-session-secret-for-gallery-rename-test';
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_gallery_rename_test';
    globalThis.fetch = async (url, options = {}) => {
      if (String(url).includes('/rest/v1/site_settings?')) return new Response('[]', { status: 200 });
      assert.equal(String(url), 'https://example.supabase.co/rest/v1/rpc/rename_gallery_group');
      rpcBody = JSON.parse(options.body);
      rpcHeaders = options.headers;
      return new Response(JSON.stringify({ photos: 4, videos: 2 }), { status: 200 });
    };

    const unauthorized = await galleryGroupRename(new Request('http://localhost/.netlify/functions/gallery-group-rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldTitle: 'Camp', newTitle: 'Summer Camp' })
    }));
    assert.equal(unauthorized.status, 401);

    const response = await galleryGroupRename(new Request('http://localhost/.netlify/functions/gallery-group-rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldTitle: 'Camp', newTitle: 'Summer Camp', sessionToken: createManagerSession('Test Umukomite') })
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, photos: 4, videos: 2 });
    assert.deepEqual(rpcBody, { p_old_title: 'Camp', p_new_title: 'Summer Camp' });
    assert.equal(rpcHeaders.apikey, 'sb_secret_gallery_rename_test');
    assert.equal(rpcHeaders.Authorization, undefined);
  } finally {
    globalThis.fetch = previousFetch;
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
});
