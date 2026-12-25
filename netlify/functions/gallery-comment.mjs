import { cleanString, db, enforceRequest, json } from '../contributions-api.mjs';
import { logSiteActivity } from '../site-activity.mjs';

const deviceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const commentPageSize = 1000;

function normalizeGroupTitle(value) {
  const title = cleanString(value, 255).toLowerCase();
  return title && title.length <= 255 ? title : '';
}

async function groupCommentSummary(cfg, groupTitle) {
  const query = groupTitle ? `p_group_title=${encodeURIComponent(groupTitle)}` : '';
  const rows = await db(cfg, 'rpc/gallery_group_comment_summary', query);
  return (rows || []).map(row => ({
    group_title: row.group_title,
    comment_count: Number(row.comment_count) || 0
  }));
}

async function commentsForGroup(cfg, groupTitle) {
  const comments = [];
  for (let offset = 0; ; offset += commentPageSize) {
    const query = new URLSearchParams({
      select: 'id,group_title,author_name,comment_text,created_at',
      group_title: `eq.${groupTitle}`,
      order: 'created_at.asc,id.asc',
      limit: String(commentPageSize),
      offset: String(offset)
    });
    const page = await db(cfg, 'gallery_group_comments', query.toString());
    if (!Array.isArray(page)) throw new Error('Supabase returned an invalid gallery comments list.');
    comments.push(...page);
    if (page.length < commentPageSize) return comments;
  }
}

export default async function handler(request) {
  if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405);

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

  try {
    if (request.method === 'GET') {
      const url = new URL(request.url);
      if (!url.searchParams.has('groupTitle')) return json({ groups: await groupCommentSummary(cfg) });
      const groupTitle = normalizeGroupTitle(url.searchParams.get('groupTitle'));
      if (!groupTitle) return json({ error: 'Choose a valid gallery group.' }, 400);

      const [comments, summary] = await Promise.all([
        commentsForGroup(cfg, groupTitle),
        groupCommentSummary(cfg, groupTitle)
      ]);
      return json({
        group_title: groupTitle,
        comments,
        comment_count: summary[0]?.comment_count || 0
      });
    }

    if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      return json({ error: 'Send the gallery comment as JSON.' }, 415);
    }
    let body;
    try { body = await request.json(); }
    catch { return json({ error: 'Request body must be valid JSON.' }, 400); }

    const groupTitle = normalizeGroupTitle(body?.groupTitle);
    const commentText = cleanString(body?.commentText, 1000);
    if (!groupTitle) return json({ error: 'Choose a valid gallery group.' }, 400);
    if (!commentText) return json({ error: 'Write a comment before sending.' }, 400);

    let authorName = cleanString(body?.authorName, 80);
    if (!authorName) authorName = cleanString(device?.name, 80) || 'Member';
    const inserted = await db(cfg, 'gallery_group_comments', 'select=id,group_title,author_name,comment_text,created_at', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        group_title: groupTitle,
        device_id: deviceId,
        author_name: authorName,
        comment_text: commentText
      })
    });
    const comment = Array.isArray(inserted) ? inserted[0] : inserted;
    if (!comment?.id) {
      console.error('Gallery comment insert returned an invalid database result.');
      return json({ error: 'Could not save this comment. Please try again.' }, 502);
    }

    await logSiteActivity(cfg, {
      deviceId,
      actorName: authorName,
      actionType: 'Commented on Group',
      targetDetail: groupTitle,
      pagePath: '/store.html'
    });

    let commentCount = null;
    try { commentCount = (await groupCommentSummary(cfg, groupTitle))[0]?.comment_count ?? null; }
    catch (error) { console.warn('Could not refresh gallery comment count:', error?.message || error); }
    return json({ comment, comment_count: commentCount }, 201);
  } catch (error) {
    const detail = typeof error?.message === 'string' ? error.message.trim().slice(0, 300) : '';
    console.error('Gallery group comment request failed:', error?.stack || error);
    return json({
      error: 'Could not load or save gallery comments. Please try again later.',
      ...(process.env.DTM_LOCAL_DEV === 'true' && detail ? { detail } : {})
    }, 502);
  }
}
