import { createHash } from 'node:crypto';

function responseMessage(payload, fallback) {
  const detail = [payload?.message, payload?.error, payload?.msg]
    .find(value => typeof value === 'string' && value.trim());
  return detail || fallback;
}

export function getB2Config() {
  const config = {
    b2Endpoint: process.env.B2_ENDPOINT?.trim(),
    b2Region: process.env.B2_REGION?.trim(),
    b2Bucket: process.env.B2_BUCKET_NAME?.trim(),
    b2KeyId: process.env.B2_KEY_ID?.trim(),
    b2AppKey: process.env.B2_APP_KEY?.trim()
  };
  if (!config.b2Endpoint || !config.b2Region || !config.b2Bucket || !config.b2KeyId || !config.b2AppKey) {
    throw new Error('Deleted media archiving needs the B2 endpoint, region, bucket, and a standard application key in Netlify.');
  }

  const endpoint = new URL(config.b2Endpoint);
  if (endpoint.protocol !== 'https:' || endpoint.pathname !== '/') {
    throw new Error('B2 endpoint must be an HTTPS S3 service URL without a bucket path.');
  }
  return { ...config, b2Endpoint: endpoint.origin };
}

async function readJsonResponse(response, fallback) {
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { /* handled below */ }
  if (!response.ok) throw new Error(responseMessage(payload, fallback(response.status)));
  return payload;
}

export async function b2Request(auth, path, body) {
  const response = await fetch(`${auth.apiUrl}${path}`, {
    method: 'POST',
    headers: {
      Authorization: auth.token,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  return readJsonResponse(response, status => `Backblaze request failed (${status}).`);
}

export function assertB2KeysAllowed(auth, fileKeys) {
  const prefix = auth.namePrefix;
  if (!prefix) return;
  for (const fileKey of fileKeys) {
    if (typeof fileKey !== 'string' || !fileKey.startsWith(prefix)) {
      throw new Error(`The Netlify B2 key prefix does not allow ${fileKey || 'this file'}. Use a bucket-scoped key that allows both gallery and deleted-archive/ files.`);
    }
  }
}

export async function authorizeB2(config, { requiredCapabilities = [], fileKeys = [] } = {}) {
  const basic = Buffer.from(`${config.b2KeyId}:${config.b2AppKey}`).toString('base64');
  const response = await fetch('https://api.backblazeb2.com/b2api/v4/b2_authorize_account', {
    headers: { Authorization: `Basic ${basic}` }
  });
  const payload = await readJsonResponse(response, status => `Could not authorize the Backblaze key (${status}).`);
  const storageApi = payload?.apiInfo?.storageApi;
  const allowed = storageApi?.allowed;
  if (!storageApi?.apiUrl || !storageApi?.downloadUrl || !Array.isArray(allowed?.capabilities)) {
    throw new Error('Backblaze returned incomplete storage authorization details.');
  }

  const missing = requiredCapabilities.filter(capability => !allowed.capabilities.includes(capability));
  if (missing.length) {
    throw new Error(`The Netlify B2 key needs ${missing.join(', ')} capabilities for the gallery and deleted-archive/ files.`);
  }

  const allowedBuckets = Array.isArray(allowed.buckets) ? allowed.buckets : [];
  let bucket = allowedBuckets.find(item => item.name === config.b2Bucket);
  if (!bucket && allowedBuckets.length === 1 && !allowedBuckets[0].name) bucket = allowedBuckets[0];
  if (!bucket && allowed.capabilities.includes('listBuckets')) {
    const listed = await b2Request({ apiUrl: storageApi.apiUrl, token: payload.authorizationToken }, '/b2api/v4/b2_list_buckets', {
      accountId: payload.accountId,
      bucketName: config.b2Bucket
    });
    bucket = (listed.buckets || []).find(item => item.bucketName === config.b2Bucket);
  }
  const bucketId = bucket?.id || bucket?.bucketId;
  if (!bucketId) {
    throw new Error('The Netlify B2 key must be scoped to the configured bucket, or include listBuckets so its bucket ID can be resolved.');
  }

  const auth = {
    apiUrl: storageApi.apiUrl.replace(/\/$/, ''),
    downloadUrl: storageApi.downloadUrl.replace(/\/$/, ''),
    token: payload.authorizationToken,
    bucketId,
    bucketName: config.b2Bucket,
    namePrefix: allowed.namePrefix || ''
  };
  assertB2KeysAllowed(auth, fileKeys);
  return auth;
}

export async function listB2FileVersions(auth, fileKey) {
  assertB2KeysAllowed(auth, [fileKey]);
  const versions = [];
  let startFileName = fileKey;
  let startFileId;
  const seenCursors = new Set();

  for (let page = 0; page < 100; page++) {
    const body = {
      bucketId: auth.bucketId,
      prefix: fileKey,
      startFileName,
      maxFileCount: 1000
    };
    if (startFileId) body.startFileId = startFileId;
    const listed = await b2Request(auth, '/b2api/v4/b2_list_file_versions', body);
    for (const version of listed.files || []) {
      if (version.fileName === fileKey && version.fileId) versions.push(version);
    }

    if (!listed.nextFileName || listed.nextFileName !== fileKey || !listed.nextFileId) break;
    const cursor = `${listed.nextFileName}\n${listed.nextFileId}`;
    if (seenCursors.has(cursor)) throw new Error('Backblaze returned a repeated file-version cursor; deletion stopped safely.');
    seenCursors.add(cursor);
    startFileName = listed.nextFileName;
    startFileId = listed.nextFileId;
    if (page === 99) throw new Error('This B2 object has too many versions to safely delete in one request.');
  }
  return versions;
}

export async function deleteB2FileVersions(auth, fileKey) {
  const versions = await listB2FileVersions(auth, fileKey);
  for (const version of versions) {
    await b2Request(auth, '/b2api/v4/b2_delete_file_version', {
      fileName: fileKey,
      fileId: version.fileId
    });
  }
}

export async function copyCurrentB2File(auth, sourceKey, destinationKey) {
  assertB2KeysAllowed(auth, [sourceKey, destinationKey]);
  const versions = await listB2FileVersions(auth, sourceKey);
  const current = versions[0];
  if (!current?.fileId || !['upload', 'copy'].includes(current.action)) {
    throw new Error('The original B2 video file could not be found; its record was kept.');
  }
  const copied = await b2Request(auth, '/b2api/v4/b2_copy_file', {
    sourceFileId: current.fileId,
    fileName: destinationKey,
    metadataDirective: 'COPY'
  });
  return {
    ...copied,
    sourceContentType: current.contentType,
    sourceContentLength: current.contentLength
  };
}

export async function uploadB2File(auth, fileKey, bytes, contentType) {
  assertB2KeysAllowed(auth, [fileKey]);
  const upload = await b2Request(auth, '/b2api/v4/b2_get_upload_url', { bucketId: auth.bucketId });
  const response = await fetch(upload.uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: upload.authorizationToken,
      'X-Bz-File-Name': encodeURIComponent(fileKey).replace(/%2F/gi, '/'),
      'Content-Type': contentType || 'application/octet-stream',
      'Content-Length': String(bytes.byteLength),
      'X-Bz-Content-Sha1': createHash('sha1').update(bytes).digest('hex')
    },
    body: bytes
  });
  return readJsonResponse(response, status => `Could not upload the archived file to Backblaze (${status}).`);
}

export async function getB2DownloadAuthorization(auth, fileNamePrefix, validDurationInSeconds = 300) {
  assertB2KeysAllowed(auth, [fileNamePrefix]);
  return b2Request(auth, '/b2api/v4/b2_get_download_authorization', {
    bucketId: auth.bucketId,
    fileNamePrefix,
    validDurationInSeconds,
    b2ContentDisposition: 'inline'
  });
}

export function makeB2DownloadUrl(auth, fileKey, downloadToken) {
  if (typeof fileKey !== 'string' || !fileKey.startsWith('deleted-archive/') || fileKey.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Invalid deleted archive file key.');
  }
  const path = `/file/${encodeURIComponent(auth.bucketName)}/${fileKey.split('/').map(encodeURIComponent).join('/')}`;
  const url = new URL(path, auth.downloadUrl);
  url.searchParams.set('Authorization', downloadToken);
  url.searchParams.set('b2ContentDisposition', 'inline');
  return url.toString();
}
