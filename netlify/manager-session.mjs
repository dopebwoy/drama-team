import { createHmac, timingSafeEqual } from 'node:crypto';

function sessionSecret() {
  const secret = process.env.MANAGER_SESSION_SECRET?.trim();
  if (!secret || secret.length < 32) throw new Error('MANAGER_SESSION_SECRET must contain at least 32 characters.');
  return secret;
}

function sign(value) {
  return createHmac('sha256', sessionSecret()).update(value).digest('base64url');
}

function constantTimeEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createManagerSession(name, lifetimeSeconds = 8 * 60 * 60) {
  return createManagerSessionWithVersion(name, lifetimeSeconds, 0);
}

export function createManagerSessionWithVersion(name, lifetimeSeconds = 8 * 60 * 60, sessionVersion = 0) {
  if (!Number.isSafeInteger(sessionVersion) || sessionVersion < 0) throw new Error('Manager session version must be a non-negative integer.');
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ role: 'umukomite', name, iat: now, exp: now + lifetimeSeconds, sessionVersion })).toString('base64url');
  const unsigned = `${header}.${payload}`;
  return `${unsigned}.${sign(unsigned)}`;
}

export async function getManagerSessionVersion() {
  const rawUrl = process.env.SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!rawUrl || !serviceKey) return 0;
  const supabaseUrl = new URL(rawUrl);
  if (supabaseUrl.protocol !== 'https:') throw new Error('Supabase session settings require HTTPS.');
  const query = new URLSearchParams({ select: 'value', key: 'eq.umukomite_session_version', limit: '1' });
  const response = await fetch(`${supabaseUrl.origin}/rest/v1/site_settings?${query}`, {
    headers: {
      apikey: serviceKey,
      ...(serviceKey.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${serviceKey}` })
    }
  });
  if (!response.ok) throw new Error(`Could not verify the manager session version (${response.status}).`);
  const rows = await response.json();
  const storedVersion = Array.isArray(rows) && rows.length ? Number(rows[0]?.value) : 0;
  if (!Number.isSafeInteger(storedVersion) || storedVersion < 0) throw new Error('The manager session version setting is invalid.');
  return storedVersion;
}

export async function verifyManagerSession(token) {
  if (typeof token !== 'string') return null;
  const [header, payload, signature, extra] = token.split('.');
  if (!header || !payload || !signature || extra !== undefined) return null;
  try {
    if (!constantTimeEqual(signature, sign(`${header}.${payload}`))) return null;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (claims.role !== 'umukomite' || typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000) || !Number.isSafeInteger(claims.sessionVersion) || claims.sessionVersion < 0) return null;
    if (claims.sessionVersion !== await getManagerSessionVersion()) return null;
    return claims;
  } catch { return null; }
}

export function isManagerPasswordValid(candidate) {
  const expected = process.env.UMUKOMITE_PASSWORD?.trim();
  if (!expected || typeof candidate !== 'string') return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
