import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import handler from '../netlify/functions/gallery-like.mjs';

const secret = 'gallery-like-test-secret-with-at-least-32-characters';
const deviceId = '123e4567-e89b-42d3-a456-426614174000';

function deviceToken() {
  const expires = String(Math.floor(Date.now() / 1000) + 3600);
  const signature = createHmac('sha256', secret).update(`${deviceId}.${expires}`).digest('base64url');
  return `${expires}.${signature}`;
}

function request(method, body) {
  return new Request('https://example.test/.netlify/functions/gallery-like', {
    method,
    headers: {
      'x-dtf-device-id': deviceId,
      'x-dtf-device-token': deviceToken(),
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

test('gallery-like GET returns shared totals and current-device reaction state', async t => {
  const previousFetch = globalThis.fetch;
  const previousEnv = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY, secret: process.env.DEVICE_TOKEN_SECRET };
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_gallery_like_test';
  process.env.DEVICE_TOKEN_SECRET = secret;
  globalThis.fetch = async url => {
    const target = new URL(url);
    if (target.pathname.endsWith('/site_settings')) return Response.json([{ value: false }]);
    if (target.pathname.endsWith('/device_registry')) return Response.json([{ is_blocked: false, is_banned_from_meet: false }]);
    if (target.pathname.endsWith('/rpc/gallery_group_like_summary')) {
      assert.equal(target.searchParams.get('p_device_id'), deviceId);
      return Response.json([{ group_title: 'summer gathering', like_count: 7, liked_by_device: true }]);
    }
    assert.fail(`Unexpected backend request: ${target}`);
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
    for (const [key, value] of Object.entries({ SUPABASE_URL: previousEnv.url, SUPABASE_SERVICE_ROLE_KEY: previousEnv.key, DEVICE_TOKEN_SECRET: previousEnv.secret })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  const response = await handler(request('GET'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    groups: [{ group_title: 'summer gathering', like_count: 7, liked_by_device: true }]
  });
});

test('gallery-like POST verifies the device and returns the atomic toggle result', async t => {
  const previousFetch = globalThis.fetch;
  const previousEnv = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY, secret: process.env.DEVICE_TOKEN_SECRET };
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_gallery_like_test';
  process.env.DEVICE_TOKEN_SECRET = secret;
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(url);
    if (target.pathname.endsWith('/site_settings')) return Response.json([{ value: false }]);
    if (target.pathname.endsWith('/device_registry')) return Response.json([{ is_blocked: false, is_banned_from_meet: false }]);
    if (target.pathname.endsWith('/rpc/toggle_gallery_group_like')) {
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), { p_group_title: 'Summer Gathering', p_device_id: deviceId });
      return Response.json([{ group_title: 'summer gathering', liked: true, like_count: 8 }]);
    }
    if (target.pathname.endsWith('/site_activity_logs')) {
      const logged = JSON.parse(options.body);
      assert.equal(logged.device_id, deviceId);
      assert.equal(logged.action_type, 'Liked Group');
      assert.equal(logged.target_detail, 'summer gathering');
      return new Response(null, { status: 204 });
    }
    assert.fail(`Unexpected backend request: ${target}`);
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
    for (const [key, value] of Object.entries({ SUPABASE_URL: previousEnv.url, SUPABASE_SERVICE_ROLE_KEY: previousEnv.key, DEVICE_TOKEN_SECRET: previousEnv.secret })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  const response = await handler(request('POST', { groupTitle: 'Summer Gathering' }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { group_title: 'summer gathering', liked: true, like_count: 8 });
});

test('gallery likes migration enforces one reaction per device and uses the shared activity log schema', async () => {
  const sql = await readFile(new URL('../supabase/gallery-likes.sql', import.meta.url), 'utf8');
  assert.match(sql, /unique\s*\(group_title,\s*device_id\)/i);
  assert.match(sql, /alter column device_id type uuid using device_id::uuid/i);
  assert.match(sql, /drop function if exists public\.toggle_gallery_group_like\(text,\s*text\)/i);
  assert.match(sql, /#variable_conflict use_column/i);
  assert.match(sql, /on conflict on constraint gallery_group_likes_group_device_unique/i);
  assert.match(sql, /alter table public\.gallery_group_likes enable row level security/i);
  assert.match(sql, /create or replace function public\.toggle_gallery_group_like/i);
  assert.match(sql, /create table if not exists public\.site_activity_logs/i);
  assert.doesNotMatch(sql, /insert into public\.site_activity_log\s*\(/i);
});

test('gallery-like seed normalizes existing group titles and safely skips seeded groups', async () => {
  const sql = await readFile(new URL('../supabase/seed-gallery-likes.sql', import.meta.url), 'utf8');
  assert.match(sql, /lower\(btrim\(photos\.group_title\)\)/i);
  assert.match(sql, /lower\(btrim\(videos\.group_title\)\)/i);
  assert.match(sql, /left join public\.gallery_group_likes as likes[\s\S]*?having count\(likes\.id\) < 10/i);
  assert.match(sql, /12 \+ floor\(random\(\) \* 17\)/i);
  assert.match(sql, /cross join lateral generate_series\(1, seeds\.like_count\)/i);
  assert.match(sql, /on conflict on constraint gallery_group_likes_group_device_unique do nothing/i);
  assert.match(sql, /pg_advisory_xact_lock/i);
});
