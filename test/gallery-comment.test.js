import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import handler from '../netlify/functions/gallery-comment.mjs';

const secret = 'gallery-comment-test-secret-with-at-least-32-characters';
const deviceId = '123e4567-e89b-42d3-a456-426614174000';

function deviceToken() {
  const expires = String(Math.floor(Date.now() / 1000) + 3600);
  const signature = createHmac('sha256', secret).update(`${deviceId}.${expires}`).digest('base64url');
  return `${expires}.${signature}`;
}

function request(method, { groupTitle, body, withDevice = true } = {}) {
  const url = new URL('https://example.test/.netlify/functions/gallery-comment');
  if (groupTitle !== undefined) url.searchParams.set('groupTitle', groupTitle);
  return new Request(url, {
    method,
    headers: {
      ...(withDevice ? { 'x-dtf-device-id': deviceId, 'x-dtf-device-token': deviceToken() } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

function setTestEnvironment(t) {
  const previousFetch = globalThis.fetch;
  const previousEnv = {
    url: process.env.SUPABASE_URL,
    key: process.env.SUPABASE_SERVICE_ROLE_KEY,
    secret: process.env.DEVICE_TOKEN_SECRET
  };
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_gallery_comment_test';
  process.env.DEVICE_TOKEN_SECRET = secret;
  t.after(() => {
    globalThis.fetch = previousFetch;
    for (const [key, value] of Object.entries({
      SUPABASE_URL: previousEnv.url,
      SUPABASE_SERVICE_ROLE_KEY: previousEnv.key,
      DEVICE_TOKEN_SECRET: previousEnv.secret
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

test('gallery-comment GET verifies device and returns comments with the shared group count', async t => {
  setTestEnvironment(t);
  globalThis.fetch = async url => {
    const target = new URL(url);
    if (target.pathname.endsWith('/site_settings')) return Response.json([{ value: false }]);
    if (target.pathname.endsWith('/device_registry')) return Response.json([{ is_blocked: false, is_banned_from_meet: false }]);
    if (target.pathname.endsWith('/rpc/gallery_group_comment_summary')) {
      assert.equal(target.searchParams.get('p_group_title'), 'summer gathering');
      return Response.json([{ group_title: 'summer gathering', comment_count: 2 }]);
    }
    if (target.pathname.endsWith('/gallery_group_comments')) {
      assert.equal(target.searchParams.get('group_title'), 'eq.summer gathering');
      assert.equal(target.searchParams.get('order'), 'created_at.asc,id.asc');
      return Response.json([{
        id: 'd31a2d96-351d-4d08-9f0e-938bcf90c1ad',
        group_title: 'summer gathering',
        device_id: ` ${deviceId.toUpperCase()} `,
        author_name: 'Amina',
        comment_text: 'Beautiful day!',
        created_at: '2026-01-01T10:00:00.000Z',
        parent_id: null,
        updated_at: null
      }]);
    }
    assert.fail(`Unexpected backend request: ${target}`);
  };

  const response = await handler(request('GET', { groupTitle: ' Summer Gathering ' }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    group_title: 'summer gathering',
    comments: [{
      id: 'd31a2d96-351d-4d08-9f0e-938bcf90c1ad',
      group_title: 'summer gathering',
      author_name: 'Amina',
      comment_text: 'Beautiful day!',
      created_at: '2026-01-01T10:00:00.000Z',
      parent_id: null,
      updated_at: null,
      is_owner: true
    }],
    comment_count: 2
  });
});

test('gallery-comment POST normalizes the group, validates the message, and logs the activity', async t => {
  setTestEnvironment(t);
  let inserted;
  let activity;
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(url);
    if (target.pathname.endsWith('/site_settings')) return Response.json([{ value: false }]);
    if (target.pathname.endsWith('/device_registry')) return Response.json([{ is_blocked: false, is_banned_from_meet: false }]);
    if (target.pathname.endsWith('/gallery_group_comments') && options.method === 'POST') {
      inserted = JSON.parse(options.body);
      assert.equal(options.headers.Prefer, 'return=representation');
      return Response.json([{
        id: 'd31a2d96-351d-4d08-9f0e-938bcf90c1ad',
        group_title: inserted.group_title,
        device_id: inserted.device_id,
        author_name: inserted.author_name,
        comment_text: inserted.comment_text,
        created_at: '2026-01-01T10:00:00.000Z',
        parent_id: inserted.parent_id,
        updated_at: null
      }], { status: 201 });
    }
    if (target.pathname.endsWith('/gallery_group_comments')) {
      return Response.json([{
        id: 'd31a2d96-351d-4d08-9f0e-938bcf90c1ad',
        group_title: 'summer gathering',
        device_id: deviceId,
        parent_id: null
      }]);
    }
    if (target.pathname.endsWith('/site_activity_logs')) {
      activity = JSON.parse(options.body);
      return new Response(null, { status: 204 });
    }
    if (target.pathname.endsWith('/rpc/gallery_group_comment_summary')) {
      return Response.json([{ group_title: 'summer gathering', comment_count: 3 }]);
    }
    assert.fail(`Unexpected backend request: ${target}`);
  };

  const wrongGroup = await handler(request('POST', {
    body: {
      groupTitle: 'Different Group',
      authorName: 'Amina',
      commentText: 'I agree!',
      parent_id: 'd31a2d96-351d-4d08-9f0e-938bcf90c1ad'
    }
  }));
  assert.equal(wrongGroup.status, 400);

  const response = await handler(request('POST', {
    body: { groupTitle: ' Summer Gathering ', authorName: 'Amina', commentText: '  Beautiful day!  ' }
  }));
  assert.equal(response.status, 201);
  assert.deepEqual(inserted, {
    group_title: 'summer gathering',
    device_id: deviceId,
    author_name: 'Amina',
    comment_text: 'Beautiful day!',
    parent_id: null
  });
  assert.equal(activity.action_type, 'Commented on Group');
  assert.equal(activity.target_detail, 'summer gathering');
  assert.equal(activity.device_id, deviceId);
  assert.deepEqual(await response.json(), {
    comment: {
      id: 'd31a2d96-351d-4d08-9f0e-938bcf90c1ad',
      group_title: 'summer gathering',
      author_name: 'Amina',
      comment_text: 'Beautiful day!',
      created_at: '2026-01-01T10:00:00.000Z',
      parent_id: null,
      updated_at: null,
      is_owner: true
    },
    comment_count: 3
  });
});

test('gallery-comment POST accepts a reply only when its parent belongs to the same group', async t => {
  setTestEnvironment(t);
  let inserted;
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(url);
    if (target.pathname.endsWith('/site_settings')) return Response.json([{ value: false }]);
    if (target.pathname.endsWith('/device_registry')) return Response.json([{ is_blocked: false, is_banned_from_meet: false }]);
    if (target.pathname.endsWith('/gallery_group_comments') && options.method === 'POST') {
      inserted = JSON.parse(options.body);
      return Response.json([{
        id: 'f339310d-3bf0-40b7-bf5f-fbe8ff06c9a0',
        ...inserted,
        author_name: inserted.author_name,
        created_at: '2026-01-01T10:01:00.000Z',
        updated_at: null
      }], { status: 201 });
    }
    if (target.pathname.endsWith('/gallery_group_comments')) {
      const parentId = 'd31a2d96-351d-4d08-9f0e-938bcf90c1ad';
      assert.equal(target.searchParams.get('id'), `eq.${parentId}`);
      return Response.json([{ id: parentId, group_title: 'summer gathering', device_id: deviceId, parent_id: null }]);
    }
    if (target.pathname.endsWith('/site_activity_logs')) return new Response(null, { status: 204 });
    if (target.pathname.endsWith('/rpc/gallery_group_comment_summary')) return Response.json([{ group_title: 'summer gathering', comment_count: 3 }]);
    assert.fail(`Unexpected backend request: ${target}`);
  };

  const response = await handler(request('POST', {
    body: {
      groupTitle: 'Summer Gathering',
      authorName: 'Amina',
      commentText: 'I agree!',
      parent_id: 'd31a2d96-351d-4d08-9f0e-938bcf90c1ad'
    }
  }));
  assert.equal(response.status, 201);
  assert.equal(inserted.parent_id, 'd31a2d96-351d-4d08-9f0e-938bcf90c1ad');
  assert.equal((await response.json()).comment.is_owner, true);
});

test('gallery-comment edits and deletes are restricted to the comment owner', async t => {
  setTestEnvironment(t);
  const commentId = 'd31a2d96-351d-4d08-9f0e-938bcf90c1ad';
  const otherDeviceId = '123e4567-e89b-42d3-a456-426614174001';
  let ownerId = otherDeviceId;
  const activity = [];
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(url);
    if (target.pathname.endsWith('/site_settings')) return Response.json([{ value: false }]);
    if (target.pathname.endsWith('/device_registry')) return Response.json([{ is_blocked: false, is_banned_from_meet: false }]);
    if (target.pathname.endsWith('/gallery_group_comments') && !options.method) {
      return Response.json([{ id: commentId, group_title: 'summer gathering', device_id: ownerId, author_name: 'Amina', parent_id: null }]);
    }
    if (target.pathname.endsWith('/gallery_group_comments') && options.method === 'PATCH') {
      assert.equal(target.searchParams.get('device_id'), `eq.${deviceId}`);
      assert.equal(JSON.parse(options.body).comment_text, 'Edited comment');
      return Response.json([{
        id: commentId,
        group_title: 'summer gathering',
        device_id: deviceId,
        author_name: 'Amina',
        comment_text: 'Edited comment',
        created_at: '2026-01-01T10:00:00.000Z',
        parent_id: null,
        updated_at: '2026-01-01T10:05:00.000Z'
      }]);
    }
    if (target.pathname.endsWith('/gallery_group_comments') && options.method === 'DELETE') {
      assert.equal(target.searchParams.get('device_id'), `eq.${deviceId}`);
      return Response.json([{ id: commentId }]);
    }
    if (target.pathname.endsWith('/site_activity_logs')) {
      activity.push(JSON.parse(options.body));
      return new Response(null, { status: 204 });
    }
    if (target.pathname.endsWith('/rpc/gallery_group_comment_summary')) return Response.json([{ group_title: 'summer gathering', comment_count: 0 }]);
    assert.fail(`Unexpected backend request: ${target}`);
  };

  const denied = await handler(request('PATCH', { body: { commentId, commentText: 'Not the owner' } }));
  assert.equal(denied.status, 403);
  const deniedDelete = await handler(request('DELETE', { body: { commentId } }));
  assert.equal(deniedDelete.status, 403);

  ownerId = deviceId;
  const edited = await handler(request('PUT', { body: { commentId, commentText: 'Edited comment' } }));
  assert.equal(edited.status, 200);
  const editedBody = await edited.json();
  assert.equal(editedBody.comment.updated_at, '2026-01-01T10:05:00.000Z');
  assert.equal(editedBody.comment.is_owner, true);
  assert.equal(Object.hasOwn(editedBody.comment, 'device_id'), false);

  const deleted = await handler(request('DELETE', { body: { commentId } }));
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true, comment_id: commentId, comment_count: 0 });
  assert.deepEqual(activity.map(row => row.action_type), ['Edited Group Comment', 'Deleted Group Comment']);
});

test('gallery-comment rejects unverified devices and the comments migration applies normalized RLS storage', async t => {
  setTestEnvironment(t);
  globalThis.fetch = async url => {
    assert.ok(String(url).endsWith('/site_settings?select=value&key=eq.site_paused&limit=1'));
    return Response.json([{ value: false }]);
  };
  const response = await handler(request('GET', { withDevice: false }));
  assert.equal(response.status, 401);
  const options = await handler(new Request('https://example.test/.netlify/functions/gallery-comment', { method: 'OPTIONS' }));
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('allow'), 'GET, POST, PATCH, PUT, DELETE, OPTIONS');

  const sql = await readFile(new URL('../supabase/gallery-comments.sql', import.meta.url), 'utf8');
  assert.match(sql, /create table if not exists public\.gallery_group_comments/i);
  assert.match(sql, /add column if not exists parent_id uuid/i);
  assert.match(sql, /add column if not exists updated_at timestamptz/i);
  assert.match(sql, /references public\.gallery_group_comments\(id\) on delete cascade/i);
  assert.match(sql, /new\.updated_at := now\(\)/i);
  assert.match(sql, /group_title = lower\(btrim\(group_title\)\)/i);
  assert.match(sql, /alter table public\.gallery_group_comments enable row level security/i);
  assert.match(sql, /grant all on public\.gallery_group_comments to service_role/i);
  assert.match(sql, /create or replace function public\.gallery_group_comment_summary/i);
  assert.match(sql, /count\(\*\)::bigint as comment_count/i);
  const server = await readFile(new URL('../scripts/dev-server.mjs', import.meta.url), 'utf8');
  assert.match(server, /'gallery-comment'/);
  assert.match(server, /GET, POST, PATCH, PUT, DELETE, OPTIONS/);
});
