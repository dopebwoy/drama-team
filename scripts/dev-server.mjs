import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getGlobalDispatcher, ProxyAgent, setGlobalDispatcher } from 'undici';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try {
  process.loadEnvFile(path.join(projectRoot, '.env'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

function normalizeProxyUrl(value) {
  let candidate = String(value || '').trim();
  if (!candidate) return '';
  if (candidate.includes(';') || /^(?:https?)=/i.test(candidate)) {
    const entries = new Map();
    for (const entry of candidate.split(';')) {
      const match = entry.trim().match(/^([^=]+)=(.+)$/);
      if (match) entries.set(match[1].trim().toLowerCase(), match[2].trim());
    }
    candidate = entries.get('https') || entries.get('http') || entries.values().next().value || candidate;
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `http://${candidate}`;
  try {
    const parsed = new URL(candidate);
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function activeWindowsProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const result = execFileSync('reg.exe', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
    ], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const enabled = /^\s*ProxyEnable\s+REG_DWORD\s+0x0*1\s*$/im.test(result);
    const proxy = /^\s*ProxyServer\s+REG_SZ\s+(.+?)\s*$/im.exec(result)?.[1];
    return enabled ? normalizeProxyUrl(proxy) : '';
  } catch {
    return '';
  }
}

const proxyEnvironment = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']
  .find(name => normalizeProxyUrl(process.env[name]));
const proxyDisabled = process.env.DTF_NO_PROXY?.trim() === '1' || process.env.NO_PROXY?.trim() === '*';
const proxyUrl = proxyDisabled
  ? ''
  : normalizeProxyUrl(process.env[proxyEnvironment]) || activeWindowsProxy();
process.env.DTM_PROXY_ACTIVE = proxyUrl ? 'true' : 'false';

if (proxyUrl) {
  const directDispatcher = getGlobalDispatcher();
  const proxyDispatcher = new ProxyAgent({ uri: proxyUrl, connect: { timeout: 20_000 } });
  setGlobalDispatcher(proxyDispatcher);
  const nativeFetch = globalThis.fetch.bind(globalThis);
  const retryableProxyErrorCodes = new Set([
    'UND_ERR_CONNECT_TIMEOUT',
    'ECONNREFUSED',
    'ECONNRESET'
  ]);
  function proxyErrorCode(error) {
    const pending = [error];
    const visited = new Set();
    while (pending.length) {
      const current = pending.pop();
      if (!current || (typeof current !== 'object' && typeof current !== 'function') || visited.has(current)) continue;
      visited.add(current);
      if (retryableProxyErrorCodes.has(current.code)) return current.code;
      if (current.name === 'TimeoutError') return 'TimeoutError';
      if (current.cause) pending.push(current.cause);
      if (Array.isArray(current.errors)) pending.push(...current.errors);
    }
    return '';
  }
  globalThis.fetch = async (input, init) => {
    const inputUrl = input instanceof Request ? input.url : String(input);
    let hostname = '';
    try { hostname = new URL(inputUrl).hostname; } catch { /* Keep normal fetch behavior for invalid/relative input. */ }
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') {
      return nativeFetch(input, { ...(init || {}), dispatcher: directDispatcher });
    }

    const request = new Request(input, init);
    const retryRequest = request.clone();
    const dispatcher = init?.dispatcher || proxyDispatcher;
    try {
      return await nativeFetch(request, { dispatcher });
    } catch (error) {
      const code = proxyErrorCode(error);
      if (dispatcher !== proxyDispatcher || !code) throw error;
      console.warn(`Outbound proxy request to ${hostname || 'the remote host'} failed (${code}); retrying once without the proxy.`);
      return nativeFetch(retryRequest, { dispatcher: directDispatcher });
    }
  };
  const proxyOrigin = new URL(proxyUrl).origin;
  console.log(`Using outbound proxy ${proxyOrigin}; localhost and 127.0.0.1 bypass it (${proxyEnvironment || 'Windows system proxy'}).`);
} else if (proxyDisabled) {
  console.log('Outbound proxy disabled by DTF_NO_PROXY=1 or NO_PROXY=*; requests will connect directly.');
}
process.env.DTM_LOCAL_DEV = 'true';

// Keep this list in sync with the callable Netlify functions. The scheduled
// send-quarterly-reminders function is intentionally not an HTTP endpoint.
const functionRoutes = new Set([
  'app-download',
  'contact-submit',
  'contact-messages',
  'gallery-group-rename',
  'gallery-like',
  'gallery-media-delete',
  'livekit-token',
  'livekit-status',
  'livekit-moderate',
  'meeting-chat',
  'manager-login',
  'push-config',
  'push-subscribe',
  'push-unsubscribe',
  'contributions',
  'site-admin'
]);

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
const liveServerOrigins = new Set(['http://127.0.0.1:5500', 'http://localhost:5500']);
const functionCorsMethods = 'GET, POST, OPTIONS';
const functionCorsHeaderNames = [
  'Content-Type',
  'Authorization',
  'X-Device-Token',
  'X-Manager-Session',
  'X-Dev-Token',
  'X-DTM-Local-Developer',
  'X-DTF-Device-ID',
  'X-DTF-Device-Token'
].join(', ');

function addFunctionCorsHeaders(request, headers) {
  const origin = request.headers.origin;
  if (!liveServerOrigins.has(origin)) return headers;
  headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Methods', functionCorsMethods);
  headers.set('Access-Control-Allow-Headers', functionCorsHeaderNames);
  headers.set('Access-Control-Max-Age', '600');
  const vary = headers.get('Vary');
  headers.set('Vary', vary ? `${vary}, Origin` : 'Origin');
  return headers;
}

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
  const responseHeaders = addFunctionCorsHeaders(request, new Headers(webResponse.headers));
  response.writeHead(webResponse.status, Object.fromEntries(responseHeaders.entries()));
  response.end(Buffer.from(await webResponse.arrayBuffer()));
}

const server = createServer(async (request, response) => {
  let requestPathname = '';
  try {
    const pathname = requestPathname = new URL(request.url, 'http://localhost').pathname;
    const functionName = pathname === '/api/livekit-token'
      ? 'livekit-token'
      : pathname.match(/^\/\.netlify\/functions\/([a-z0-9-]+)$/i)?.[1];
    if (request.method === 'OPTIONS' && pathname.startsWith('/.netlify/functions/')) {
      const origin = request.headers.origin;
      if (!liveServerOrigins.has(origin)) {
        response.writeHead(403);
        response.end();
        return;
      }
      const preflightHeaders = addFunctionCorsHeaders(request, new Headers());
      response.writeHead(204, Object.fromEntries(preflightHeaders.entries()));
      response.end();
      return;
    }
    if (functionName && functionRoutes.has(functionName)) {
      // Import functions only after .env has populated process.env above.
      const functionModule = await import(`../netlify/functions/${functionName}.mjs`);
      await serveFunction(request, response, functionModule.default);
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
    const message = typeof error?.message === 'string' ? error.message.trim().slice(0, 240) : '';
    const errorHeaders = addFunctionCorsHeaders(request, new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }));
    if (!requestPathname.startsWith('/.netlify/functions/')) {
      errorHeaders.delete('Access-Control-Allow-Origin');
      errorHeaders.delete('Access-Control-Allow-Methods');
      errorHeaders.delete('Access-Control-Allow-Headers');
      errorHeaders.delete('Access-Control-Max-Age');
      errorHeaders.delete('Vary');
    }
    response.writeHead(500, Object.fromEntries(errorHeaders.entries()));
    response.end(JSON.stringify({ error: message || 'Local server or database configuration error.' }));
  }
});

const port = Number(process.env.PORT || 8888);
server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  console.log(`Drama Team dev server: http://127.0.0.1:${actualPort}`);
  console.log(`LiveKit config: ${process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET ? 'ready' : 'missing server variables (see .env.example)'}`);
});
