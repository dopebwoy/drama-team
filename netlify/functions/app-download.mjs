import { createHash, createHmac } from 'node:crypto';
import { getB2Config } from '../b2-storage.mjs';

const INSTALLER_DOWNLOADS = Object.freeze({
  android: Object.freeze({
    key: 'installers/Drama Team family.apk',
    filename: 'Drama Team family.apk',
    contentType: 'application/vnd.android.package-archive'
  }),
  windows: Object.freeze({
    key: 'installers/Drama-Team-Setup.exe',
    filename: 'Drama-Team-Setup.exe',
    contentType: 'application/vnd.microsoft.portable-executable'
  })
});

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }
});

function awsEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function canonicalQueryString(parameters) {
  return [...parameters.entries()]
    .map(([key, value]) => [awsEncode(key), awsEncode(value)])
    .sort(([leftKey, leftValue], [rightKey, rightValue]) =>
      leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
}

function hmac(key, value, encoding) {
  return createHmac('sha256', key).update(value).digest(encoding);
}

export function createPresignedInstallerUrl(config, platform, now = new Date(), expiresInSeconds = 600) {
  const installer = INSTALLER_DOWNLOADS[platform];
  if (!installer) throw new Error('Unsupported installer platform.');
  if (!config?.b2KeyId || !config?.b2AppKey || !config?.b2Bucket || !config?.b2Region || !config?.b2Endpoint) {
    throw new Error('Backblaze installer downloads are not configured.');
  }
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > 604800) {
    throw new Error('Installer URL expiry must be between 1 and 604800 seconds.');
  }

  const endpoint = new URL(config.b2Endpoint);
  if (endpoint.protocol !== 'https:' || endpoint.pathname !== '/') {
    throw new Error('B2 endpoint must be an HTTPS S3 service URL without a bucket path.');
  }

  const canonicalUri = `/${awsEncode(config.b2Bucket)}/${installer.key.split('/').map(awsEncode).join('/')}`;
  const url = new URL(`${endpoint.origin}${canonicalUri}`);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${config.b2Region}/s3/aws4_request`;
  const parameters = new Map([
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${config.b2KeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expiresInSeconds)],
    ['X-Amz-SignedHeaders', 'host'],
    ['response-content-disposition', `attachment; filename="${installer.filename}"`],
    ['response-content-type', installer.contentType]
  ]);
  const canonicalQuery = canonicalQueryString(parameters);
  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    `host:${url.host.toLowerCase()}\n`,
    'host',
    'UNSIGNED-PAYLOAD'
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    createHash('sha256').update(canonicalRequest).digest('hex')
  ].join('\n');
  const dateKey = hmac(`AWS4${config.b2AppKey}`, dateStamp);
  const regionKey = hmac(dateKey, config.b2Region);
  const serviceKey = hmac(regionKey, 's3');
  const signingKey = hmac(serviceKey, 'aws4_request');
  const signature = hmac(signingKey, stringToSign, 'hex');

  url.search = `${canonicalQuery}&X-Amz-Signature=${signature}`;
  return url.toString();
}

export default async function handler(request) {
  if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
  const platform = new URL(request.url).searchParams.get('platform');
  if (!Object.hasOwn(INSTALLER_DOWNLOADS, platform)) return json({ error: 'Choose a supported installer platform.' }, 400);

  try {
    const signedUrl = createPresignedInstallerUrl(getB2Config(), platform);
    return new Response(null, {
      status: 302,
      headers: {
        Location: signedUrl,
        'Cache-Control': 'no-store'
      }
    });
  } catch (error) {
    console.error('Could not create a signed installer download:', error.message);
    return json({ error: 'Installer downloads are temporarily unavailable.' }, 503);
  }
}
