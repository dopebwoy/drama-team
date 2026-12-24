import { createManagerSessionWithVersion } from '../manager-session.mjs';
import { config, db, verifyDeviceToken } from '../contributions-api.mjs';
import { timingSafeEqual } from 'node:crypto';
import { logSiteActivity } from '../site-activity.mjs';

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});

export default async function handler(request) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);

  let body;
  try { body = await request.json(); }
  catch { return json({ error: 'Request body must be valid JSON.' }, 400); }

  const name = typeof body?.name === 'string' ? body.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  let cfg = null;
  let expectedPassword = null;
  let sessionVersion = 0;
  try {
    cfg = config();
    const rows = await db(cfg, 'site_settings', 'select=key,value&key=in.(umukomite_password,umukomite_session_version)');
    const stored = rows?.find(row => row.key === 'umukomite_password')?.value;
    if (typeof stored === 'string' && stored.trim()) expectedPassword = stored;
    const savedVersion = rows?.find(row => row.key === 'umukomite_session_version')?.value;
    if (savedVersion !== undefined) {
      sessionVersion = Number(savedVersion);
      if (!Number.isSafeInteger(sessionVersion) || sessionVersion < 0) throw new Error('The manager session version setting is invalid.');
    }
  } catch (error) {
    if (process.env.SUPABASE_URL?.trim() && process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
      console.error('Could not read the configured Umukomite password:', error.message);
      return json({ error: 'Manager password settings could not be read from Supabase.' }, 503);
    }
  }
  if (expectedPassword === null) expectedPassword = process.env.UMUKOMITE_PASSWORD?.trim() || null;
  const expectedBytes = expectedPassword === null ? Buffer.alloc(0) : Buffer.from(expectedPassword);
  const suppliedBytes = Buffer.from(password);
  const passwordValid = expectedPassword !== null && suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
  if (!name || !passwordValid) {
    return json({ error: 'Incorrect Umukomite name or password.' }, 401);
  }

  try {
    const sessionToken = createManagerSessionWithVersion(name, 8 * 60 * 60, sessionVersion);
    const deviceId = typeof body.deviceId === 'string' && verifyDeviceToken(body.deviceId, body.deviceToken) ? body.deviceId : null;
    await logSiteActivity(cfg, { deviceId, actorName: name, actionType: 'Umukomite Login', targetDetail: 'Manager session started', pagePath: '/login.html' });
    return json({ name, sessionToken, expiresIn: 8 * 60 * 60 });
  } catch (error) {
    console.error('Could not issue manager session:', error.message);
    return json({ error: 'Manager sign-in could not be completed.' }, 503);
  }
}
