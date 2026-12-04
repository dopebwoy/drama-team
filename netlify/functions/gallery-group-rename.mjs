import { verifyManagerSession } from '../manager-session.mjs';

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});

export default async function handler(request) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
  if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    return json({ error: 'Send the group rename request as JSON.' }, 415);
  }

  let body;
  try { body = await request.json(); }
  catch { return json({ error: 'Request body must be valid JSON.' }, 400); }

  let managerSession = null;
  try {
    const token = body?.sessionToken || request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    managerSession = await verifyManagerSession(token);
  } catch { managerSession = null; }
  if (!managerSession) return json({ error: 'A valid Umukomite sign-in is required to rename gallery groups.' }, 401);

  const oldTitle = typeof body.oldTitle === 'string' ? body.oldTitle.trim() : '';
  const newTitle = typeof body.newTitle === 'string' ? body.newTitle.trim() : '';
  if (!oldTitle || oldTitle.length > 255) return json({ error: 'Choose a valid existing group title.' }, 400);
  if (!newTitle || newTitle.length > 255) return json({ error: 'The new group title must contain 1 to 255 characters.' }, 400);

  const rawUrl = process.env.SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!rawUrl || !serviceKey) return json({ error: 'Gallery group renaming is not configured on the server.' }, 503);

  let supabaseUrl;
  try {
    supabaseUrl = new URL(rawUrl);
    if (supabaseUrl.protocol !== 'https:') throw new Error('HTTPS is required.');
  } catch {
    return json({ error: 'Gallery group renaming is not configured correctly.' }, 503);
  }

  try {
    const response = await fetch(`${supabaseUrl.origin}/rest/v1/rpc/rename_gallery_group`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        ...(serviceKey.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${serviceKey}` }),
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ p_old_title: oldTitle, p_new_title: newTitle })
    });
    const text = await response.text();
    let result = null;
    try { result = text ? JSON.parse(text) : null; } catch { /* Return a stable message below. */ }
    if (!response.ok) {
      console.error(`Supabase group rename failed with HTTP ${response.status}.`);
      return json({ error: 'Could not rename the group. Check the gallery group database setup and try again.' }, 502);
    }
    return json({
      ok: true,
      photos: Number(result?.photos) || 0,
      videos: Number(result?.videos) || 0
    });
  } catch (error) {
    console.error('Could not rename gallery group:', error);
    return json({ error: 'Could not reach the gallery database to rename this group.' }, 502);
  }
}
