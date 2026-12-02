import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../netlify/functions/app-download.mjs';
import { createHash, createHmac } from 'node:crypto';

function awsEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function verifyPresignedGetSignature(url, secretKey, region) {
  const parameters = [...url.searchParams]
    .filter(([key]) => key !== 'X-Amz-Signature')
    .map(([key, value]) => [awsEncode(key), awsEncode(value)])
    .sort(([leftKey, leftValue], [rightKey, rightValue]) =>
      leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  const amzDate = url.searchParams.get('X-Amz-Date');
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const canonicalRequest = [
    'GET',
    url.pathname,
    parameters,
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
  const hmac = (key, value, encoding) => createHmac('sha256', key).update(value).digest(encoding);
  const dateKey = hmac(`AWS4${secretKey}`, dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, 's3');
  const signingKey = hmac(serviceKey, 'aws4_request');
  return hmac(signingKey, stringToSign, 'hex');
}

async function withB2Environment(callback) {
  const keys = ['B2_ENDPOINT', 'B2_REGION', 'B2_BUCKET_NAME', 'B2_KEY_ID', 'B2_APP_KEY'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, {
    B2_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
    B2_REGION: 'us-west-004',
    B2_BUCKET_NAME: 'dtm-installers',
    B2_KEY_ID: 'test-key-id',
    B2_APP_KEY: 'test-secret-application-key'
  });
  try { return await callback(); }
  finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test('app-download rejects unsupported platforms with HTTP 400', async () => {
  const response = await handler(new Request('https://dtm.example/.netlify/functions/app-download?platform=linux'));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /supported installer platform/i);
});

for (const testCase of [
  {
    platform: 'android',
    key: 'installers/Drama Team family.apk',
    filename: 'Drama Team family.apk',
    contentType: 'application/vnd.android.package-archive'
  },
  {
    platform: 'windows',
    key: 'installers/Drama-Team-Setup.exe',
    filename: 'Drama-Team-Setup.exe',
    contentType: 'application/vnd.microsoft.portable-executable'
  }
]) {
  test(`app-download creates a signed ${testCase.platform} B2 URL and returns a no-cache 302`, async () => {
    await withB2Environment(async () => {
      const response = await handler(new Request(`https://dtm.example/.netlify/functions/app-download?platform=${testCase.platform}`));
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('cache-control'), 'no-store');

      const location = response.headers.get('location');
      const signedUrl = new URL(location);
      assert.equal(signedUrl.origin, 'https://s3.us-west-004.backblazeb2.com');
      assert.equal(signedUrl.pathname, `/dtm-installers/${testCase.key.split('/').map(awsEncode).join('/')}`);
      assert.equal(signedUrl.searchParams.get('response-content-disposition'), `attachment; filename="${testCase.filename}"`);
      assert.equal(signedUrl.searchParams.get('response-content-type'), testCase.contentType);
      assert.equal(signedUrl.searchParams.get('X-Amz-Expires'), '600');
      assert.equal(signedUrl.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
      assert.match(signedUrl.searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/);
      assert.equal(signedUrl.searchParams.get('X-Amz-Signature'), verifyPresignedGetSignature(signedUrl, 'test-secret-application-key', 'us-west-004'));
      assert.equal(location.includes('test-secret-application-key'), false);
    });
  });
}

test('app-download only accepts GET requests', async () => {
  const response = await handler(new Request('https://dtm.example/.netlify/functions/app-download?platform=android', { method: 'POST' }));
  assert.equal(response.status, 405);
});
