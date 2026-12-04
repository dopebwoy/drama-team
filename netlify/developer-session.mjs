import { createHmac, timingSafeEqual } from 'node:crypto';

export function validDeveloperToken(token) {
  const secret = process.env.DEVICE_TOKEN_SECRET?.trim();
  if (!secret || typeof token !== 'string') return false;
  const [expires, signature, extra] = token.split('.');
  if (extra || !/^\d+$/.test(expires) || Number(expires) <= Date.now() / 1000) return false;
  const expected = createHmac('sha256', secret).update(`developer.${expires}`).digest('base64url');
  const suppliedBytes = Buffer.from(signature || '');
  const expectedBytes = Buffer.from(expected);
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}
