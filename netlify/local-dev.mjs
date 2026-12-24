const LOCAL_ORIGINS = new Set([
  'http://127.0.0.1:5500',
  'http://localhost:5500',
  'http://127.0.0.1:8888',
  'http://localhost:8888'
]);

function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

export function isLocalDevRuntime() {
  return process.env.DTM_LOCAL_DEV === 'true' ||
    process.env.NETLIFY_DEV === 'true' ||
    process.env.CONTEXT === 'dev';
}

function proxyIsActive() {
  if (process.env.DTF_NO_PROXY?.trim() === '1' || process.env.NO_PROXY?.trim() === '*') return false;
  return process.env.DTM_PROXY_ACTIVE === 'true' ||
    ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'].some(name => Boolean(process.env[name]?.trim()));
}

export function upstreamProxyTimeoutMs(request) {
  if (!proxyIsActive()) return 0;
  let loopbackRequest = false;
  try { loopbackRequest = isLoopback(new URL(request?.url).hostname); } catch {}
  const local = process.env.NODE_ENV !== 'production' || isLocalDevRuntime() || loopbackRequest;
  return local ? 15_000 : 0;
}

export function upstreamProxyTimeoutSignal(request) {
  const timeout = upstreamProxyTimeoutMs(request);
  return timeout ? AbortSignal.timeout(timeout) : undefined;
}

function allowedLocalOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin || !LOCAL_ORIGINS.has(origin)) return null;
  try {
    const target = new URL(request.url);
    return isLoopback(target.hostname) ? origin : null;
  } catch {
    return null;
  }
}

export function isLocalDeveloperRequest(request) {
  return isLocalDevRuntime() && request.headers.get('x-dtm-local-developer') === 'true' && Boolean(allowedLocalOrigin(request));
}

export function localCorsPreflight(request) {
  if (request.method !== 'OPTIONS') return null;
  const origin = isLocalDevRuntime() ? allowedLocalOrigin(request) : null;
  if (!origin) return new Response(null, { status: 403 });
  return new Response(null, { status: 204, headers: corsHeaders(origin) });
}

export function withLocalCors(response, request) {
  const origin = isLocalDevRuntime() ? allowedLocalOrigin(request) : null;
  if (!origin) return response;
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(origin))) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-DTM-Local-Developer',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin'
  };
}
