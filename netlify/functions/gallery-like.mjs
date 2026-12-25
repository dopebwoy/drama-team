import { cleanString, db, enforceRequest, json } from '../contributions-api.mjs';
import { logSiteActivity } from '../site-activity.mjs';

export default async function handler(request) {
  if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405);

  let gate;
  try { gate = await enforceRequest(request); }
  catch (error) {
    console.error('Gallery like access check failed:', error);
    return json({ error: 'Could not verify gallery access. Please try again.' }, 503);
  }
  if (gate.error) return gate.error;
  const { cfg, deviceId } = gate;
  if (typeof deviceId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(deviceId)) {
    return json({ error: 'A registered device is required.' }, 401);
  }

  try {
    if (request.method === 'GET') {
      const groups = await db(cfg, 'rpc/gallery_group_like_summary', `p_device_id=${encodeURIComponent(deviceId)}`);
      return json({ groups: (groups || []).map(row => ({
        group_title: row.group_title,
        like_count: Number(row.like_count) || 0,
        liked_by_device: row.liked_by_device === true
      })) });
    }

    if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      return json({ error: 'Send the gallery reaction as JSON.' }, 415);
    }

    let body;
    try { body = await request.json(); }
    catch { return json({ error: 'Request body must be valid JSON.' }, 400); }
    const groupTitle = cleanString(body?.groupTitle, 255);
    if (!groupTitle) return json({ error: 'Choose a valid gallery group.' }, 400);

    const result = await db(cfg, 'rpc/toggle_gallery_group_like', '', {
      method: 'POST',
      body: JSON.stringify({ p_group_title: groupTitle, p_device_id: deviceId })
    });
    const state = Array.isArray(result) ? result[0] : result;
    if (!state || typeof state.liked !== 'boolean') {
      console.error('Gallery like toggle returned an invalid database result.');
      return json({ error: 'Could not update this gallery reaction. Please try again.' }, 502);
    }
    let actorName = 'Visitor';
    try {
      const device = (await db(cfg, 'device_registry', `select=name&device_id=eq.${deviceId}&limit=1`))?.[0];
      if (typeof device?.name === 'string' && device.name.trim()) actorName = device.name.trim().slice(0, 80);
    } catch { /* A reaction should still succeed if the optional name lookup is unavailable. */ }
    await logSiteActivity(cfg, {
      deviceId,
      actorName,
      actionType: state.liked ? 'Liked Group' : 'Unliked Group',
      targetDetail: state.group_title || groupTitle.trim(),
      pagePath: '/store.html'
    });
    return json({
      group_title: state.group_title || groupTitle.trim().toLowerCase(),
      liked: state.liked,
      like_count: Number(state.like_count) || 0
    });
  } catch (error) {
    const detail = typeof error?.message === 'string' ? error.message.trim().slice(0, 300) : '';
    console.error('Gallery group reaction failed:', error?.stack || error);
    return json({
      error: 'Could not update gallery reactions. Please try again later.',
      ...(process.env.DTM_LOCAL_DEV === 'true' && detail ? { detail } : {})
    }, 502);
  }
}
