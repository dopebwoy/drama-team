import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tokenHandler from '../netlify/functions/livekit-token.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try {
  process.loadEnvFile(path.join(projectRoot, '.env'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
process.env.DTM_LOCAL_DEV = 'true';

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.apk': 'application/vnd.android.package-archive',
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};
const blockedRoots = new Set(['.git', '.netlify', '.vscode', 'node_modules', 'netlify', 'scripts', 'supabase', 'test']);
const blockedFiles = new Set(['package.json', 'package-lock.json', '.gitignore', 'netlify.toml']);

async function serveFunction(request, response, handler) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  let body = chunks.length ? Buffer.concat(chunks) : undefined;
  let headers = request.headers;
  const origin = `http://127.0.0.1:${port}`;
  if (
    request.method === 'POST' &&
    request.headers.host === `127.0.0.1:${port}` &&
    request.headers.origin === origin &&
    new URL(request.url, origin).pathname === '/.netlify/functions/site-admin' &&
    body
  ) {
    try {
      const payload = JSON.parse(body.toString('utf8'));
      if (payload.action === 'developer-login' && !Object.hasOwn(payload, 'developerKey')) {
        const developerKey = process.env.DEV_MASTER_KEY?.trim();
        if (developerKey) {
          payload.developerKey = developerKey;
          body = Buffer.from(JSON.stringify(payload));
          headers = { ...headers, 'content-length': String(body.length) };
        }
      }
    } catch {
      // Let the function handler report malformed JSON.
    }
  }
  const webRequest = new Request(`http://${request.headers.host}${request.url}`, {
    method: request.method,
    headers,
    ...(body ? { body } : {})
  });
  const webResponse = await handler(webRequest);
  response.writeHead(webResponse.status, Object.fromEntries(webResponse.headers.entries()));
  response.end(Buffer.from(await webResponse.arrayBuffer()));
}

const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const functionMatch = pathname.match(/^\/.netlify\/functions\/(app-download|contact-submit|contact-messages|gallery-media-delete|livekit-token|livekit-status|livekit-moderate|manager-login|push-config|push-subscribe|push-unsubscribe|contributions|site-admin)$/);
    if (functionMatch) {
      const functionModule = functionMatch[1] === 'livekit-token'
        ? { default: tokenHandler }
        : await import(`../netlify/functions/${functionMatch[1]}.mjs`);
      await serveFunction(request, response, functionModule.default);
      return;
    }
    if (pathname === '/api/livekit-token') {
      await serveFunction(request, response, tokenHandler);
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' });
      response.end('Method not allowed');
      return;
    }

    const decodedPath = decodeURIComponent(pathname);
    const publicPath = decodedPath === '/' ? '/index.html' : decodedPath;
    const segments = publicPath.split(/[\\/]+/).filter(Boolean);
    const isAssetLinksFile = publicPath === '/.well-known/assetlinks.json';
    const resolvedPath = path.resolve(projectRoot, `.${publicPath}`);
    const relativePath = path.relative(projectRoot, resolvedPath);
    if ((segments.some(segment => blockedRoots.has(segment) || segment.startsWith('.')) && !isAssetLinksFile) ||
        blockedFiles.has(path.basename(resolvedPath).toLowerCase()) ||
        relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      response.writeHead(404);
      response.end('Not found');
      return;
    }

    const fileInfo = await stat(resolvedPath);
    if (!fileInfo.isFile()) throw Object.assign(new Error('Not found'), { code: 'ENOENT' });
    const extension = path.extname(resolvedPath).toLowerCase();
    const contentType = contentTypes[extension] || 'application/octet-stream';
    const responseHeaders = { 'Content-Type': contentType, 'X-Content-Type-Options': 'nosniff' };
    if (extension === '.apk' || extension === '.exe') responseHeaders['Content-Disposition'] = 'attachment';
    response.writeHead(200, responseHeaders);
    response.end(request.method === 'HEAD' ? undefined : await readFile(resolvedPath));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof URIError) {
      response.writeHead(404);
      response.end('Not found');
      return;
    }
    console.error('Local dev server request failed:', error);
    response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Local server error');
  }
});

const port = Number(process.env.PORT || 8888);
server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  console.log(`Drama Team dev server: http://127.0.0.1:${actualPort}`);
  console.log(`LiveKit config: ${process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET ? 'ready' : 'missing server variables (see .env.example)'}`);
});
