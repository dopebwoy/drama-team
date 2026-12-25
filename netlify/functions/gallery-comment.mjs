import { cleanString, db, enforceRequest, json } from '../contributions-api.mjs';
import { logSiteActivity } from '../site-activity.mjs';

const deviceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const commentPageSize = 1000;
const commentColumns = 'id,group_title,device_id,author_name,comment_text,created_at,parent_id,updated_at';

function normalizeGroupTitle(value) {
  return cleanString(value, 255).toLowerCase();
}

function presentComment(row, currentDeviceId) {
  const { device_id: ownerDeviceId, ...comment } = row;
  return {
    ...comment,
    is_owner: String(ownerDeviceId || '').trim().toLowerCase() === String(currentDeviceId || '').trim().toLowerCase()
  };
}

async function groupCommentSummary(cfg, groupTitle) {
  const query = groupTitle ? `p_group_title=${encodeURIComponent(groupTitle)}` : '';
  const rows = await db(cfg, 'rpc/gallery_group_comment_summary', query);
  return (rows || []).map(row => ({
    group_title: row.group_title,
    comment_count: Number(row.comment_count) || 0
  }));
}

async function commentsForGroup(cfg, groupTitle, currentDeviceId) {
  const comments = [];
  for (let offset = 0; ; offset += commentPageSize) {
    const query = new URLSearchParams({
      select: commentColumns,
      group_title: `eq.${groupTitle}`,
      order: 'created_at.asc,id.asc',
      limit: String(commentPageSize),
      offset: String(offset)
    });
    const page = await db(cfg, 'gallery_group_comments', query.toString());
    if (!Array.isArray(page)) throw new Error('Supabase returned an invalid gallery comments list.');
    comments.push(...page.map(comment => presentComment(comment, currentDeviceId)));
    if (page.length < commentPageSize) return comments;
  }
}

async function findComment(cfg, commentId) {
  const query = new URLSearchParams({
    select: 'id,group_title,device_id,parent_id,author_name',
    id: `eq.${commentId}`,
    limit: '1'
  });
  const rows = await db(cfg, 'gallery_group_comments', query.toString());
  return Array.isArray(rows) ? rows[0] : null;
}

async function readJsonBody(request) {
  if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    return { error: json({ error: 'Send the gallery comment as JSON.' }, 415) };
  }
  try { return { body: await request.json() }; }
  catch { return { error: json({ error: 'Request body must be valid JSON.' }, 400) }; }
}

async function refreshedCommentCount(cfg, groupTitle) {
  try { return (await groupCommentSummary(cfg, groupTitle))[0]?.comment_count ?? null; }
  catch (error) {
    console.warn('Could not refresh gallery comment count:', error?.message || error);
    return null;
  }
}

export default async function handler(request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { Allow: 'GET, POST, PATCH, PUT, DELETE, OPTIONS' } });
  if (!['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method)) {
    return new Response(JSON.stringify({ error: 'Method not allowed.' }), {
      status: 405,
      headers: { Allow: 'GET, POST, PATCH, PUT, DELETE, OPTIONS', 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }

  let gate;
  try { gate = await enforceRequest(request); }
  catch (error) {
    console.error('Gallery comment access check failed:', error);
    return json({ error: 'Could not verify gallery access. Please try again.' }, 503);
  }
  if (gate.error) return gate.error;
  const { cfg, device, deviceId } = gate;
  if (typeof deviceId !== 'string' || !deviceIdPattern.test(deviceId)) {
    return json({ error: 'A registered device is required.' }, 401);
  }
  const currentDeviceId = deviceId.toLowerCase();

  try {
    if (request.method === 'GET') {
      const url = new URL(request.url);
      if (!url.searchParams.has('groupTitle')) return json({ groups: await groupCommentSummary(cfg) });
      const groupTitle = normalizeGroupTitle(url.searchParams.get('groupTitle'));
      if (!groupTitle) return json({ error: 'Choose a valid gallery group.' }, 400);

      const [comments, summary] = await Promise.all([
        commentsForGroup(cfg, groupTitle, currentDeviceId),
        groupCommentSummary(cfg, groupTitle)
      ]);
      return json({
        group_title: groupTitle,
        comments,
        comment_count: summary[0]?.comment_count || 0
      });
    }

    let body = {};
    if (request.method !== 'DELETE' || request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      const parsed = await readJsonBody(request);
      if (parsed.error) return parsed.error;
      body = parsed.body || {};
    }
    const groupTitle = normalizeGroupTitle(body.groupTitle);

    if (request.method === 'POST') {
      const commentText = cleanString(body.commentText, 1000);
      if (!groupTitle) return json({ error: 'Choose a valid gallery group.' }, 400);
      if (!commentText) return json({ error: 'Write a comment before sending.' }, 400);

      const rawParentId = body.parent_id ?? body.parentId ?? null;
      const parentId = rawParentId === null || rawParentId === '' ? null : String(rawParentId).trim();
      if (parentId && !deviceIdPattern.test(parentId)) return json({ error: 'Choose a valid comment to reply to.' }, 400);
      if (parentId) {
        const parent = await findComment(cfg, parentId);
        if (!parent) return json({ error: 'The comment you are replying to no longer exists.' }, 404);
        if (parent.group_title !== groupTitle) return json({ error: 'Replies must stay in the same gallery group.' }, 400);
      }

      const authorName = cleanString(body.authorName, 80) || cleanString(device?.name, 80) || 'Member';
      const inserted = await db(cfg, 'gallery_group_comments', `select=${commentColumns}`, {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          group_title: groupTitle,
          device_id: currentDeviceId,
          author_name: authorName,
          comment_text: commentText,
          parent_id: parentId
        })
      });
      const row = Array.isArray(inserted) ? inserted[0] : inserted;
      if (!row?.id) {
        console.error('Gallery comment insert returned an invalid database result.');
        return json({ error: 'Could not save this comment. Please try again.' }, 502);
      }

      await logSiteActivity(cfg, {
        deviceId: currentDeviceId,
        actorName: authorName,
        actionType: parentId ? 'Replied to Group Comment' : 'Commented on Group',
        targetDetail: groupTitle,
        pagePath: '/store.html'
      });
      return json({ comment: presentComment(row, currentDeviceId), comment_count: await refreshedCommentCount(cfg, groupTitle) }, 201);
    }

    const url = new URL(request.url);
    const commentId = String(body.commentId ?? body.comment_id ?? url.searchParams.get('commentId') ?? '').trim();
    if (!deviceIdPattern.test(commentId)) return json({ error: 'Choose a valid comment.' }, 400);
    const existing = await findComment(cfg, commentId);
    if (!existing) return json({ error: 'This comment no longer exists.' }, 404);
    if (String(existing.device_id).toLowerCase() !== currentDeviceId) {
      return json({ error: 'Only the comment author can change this comment.' }, 403);
    }

    const query = new URLSearchParams({
      id: `eq.${commentId}`,
      device_id: `eq.${currentDeviceId}`,
      select: commentColumns
    });

    if (request.method === 'PATCH' || request.method === 'PUT') {
      const commentText = cleanString(body.commentText, 1000);
      if (!commentText) return json({ error: 'Write a comment before saving.' }, 400);
      const updated = await db(cfg, 'gallery_group_comments', query.toString(), {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ comment_text: commentText })
      });
      const row = Array.isArray(updated) ? updated[0] : updated;
      if (!row?.id) return json({ error: 'This comment could not be updated. It may have been deleted.' }, 404);
      await logSiteActivity(cfg, {
        deviceId: currentDeviceId,
        actorName: cleanString(row.author_name, 80) || 'Member',
        actionType: 'Edited Group Comment',
        targetDetail: existing.group_title,
        pagePath: '/store.html'
      });
      return json({ comment: presentComment(row, currentDeviceId), comment_count: await refreshedCommentCount(cfg, existing.group_title) });
    }

    const deleted = await db(cfg, 'gallery_group_comments', query.toString(), {
      method: 'DELETE',
      headers: { Prefer: 'return=representation' }
    });
    if (!Array.isArray(deleted) || !deleted.length) {
      return json({ error: 'This comment could not be deleted. It may have already been removed.' }, 404);
    }
    await logSiteActivity(cfg, {
      deviceId: currentDeviceId,
      actorName: cleanString(existing.author_name, 80) || cleanString(device?.name, 80) || 'Member',
      actionType: 'Deleted Group Comment',
      targetDetail: existing.group_title,
      pagePath: '/store.html'
    });
    return json({ deleted: true, comment_id: commentId, comment_count: await refreshedCommentCount(cfg, existing.group_title) });
  } catch (error) {
    const detail = typeof error?.message === 'string' ? error.message.trim().slice(0, 300) : '';
    console.error('Gallery group comment request failed:', error?.stack || error);
    return json({
      error: 'Could not load or save gallery comments. Please try again later.',
      ...(process.env.DTM_LOCAL_DEV === 'true' && detail ? { detail } : {})
    }, 502);
  }
}
