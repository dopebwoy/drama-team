import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function waitForServer(child, origin) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => finish(new Error(`Dev server did not start. ${output}`)), 15000);
    const finish = (error, startupOutput = '') => {
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(startupOutput);
    };
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      if (output.includes(`Drama Team dev server: ${origin}`)) finish(null, output);
    });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    child.once('error', finish);
    child.once('exit', (code, signal) => finish(new Error(`Dev server exited (${code ?? signal}). ${output}`)));
  });
}

test('developer console signs in only through the local development origin', async () => {
  const port = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(projectRoot, 'scripts', 'dev-server.mjs')], {
    cwd: projectRoot,
    env: {
      ...process.env,
      PORT: String(port),
      DEV_MASTER_KEY: 'test-only-developer-key',
      DEVICE_TOKEN_SECRET: 'test-device-token-secret-long-enough',
      SUPABASE_URL: 'https://local-auth-test.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-only-service-role-key',
      LIVEKIT_URL: 'wss://local-auth-test.livekit.cloud',
      LIVEKIT_API_KEY: 'test-livekit-api-key',
      LIVEKIT_API_SECRET: 'test-livekit-api-secret',
      HTTPS_PROXY: 'http://proxy-test.local:8123'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    const startupOutput = await waitForServer(child, origin);
    assert.match(startupOutput, /Using outbound proxy http:\/\/proxy-test\.local:8123/);
    assert.match(startupOutput, /localhost and 127\.0\.0\.1 bypass it/);

    const pageResponse = await fetch(`${origin}/dev-secret.html`);
    const page = await pageResponse.text();
    assert.equal(pageResponse.status, 200);
    assert.doesNotMatch(page, /id="key"|id="login"/);

    const localLogin = await fetch(`${origin}/.netlify/functions/site-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ action: 'developer-login' })
    });
    const localResult = await localLogin.json();
    assert.equal(localLogin.status, 200);
    assert.match(localResult.token, /^\d+\.[\w-]+$/);

    const preflight = await fetch(`${origin}/.netlify/functions/livekit-token`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5500',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,x-device-token,x-manager-session,x-dev-token'
      }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5500');
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
    for (const header of ['content-type', 'authorization', 'x-device-token', 'x-manager-session', 'x-dev-token']) {
      assert.match(preflight.headers.get('access-control-allow-headers') || '', new RegExp(header, 'i'));
    }

    const livekitConfig = await fetch(`${origin}/.netlify/functions/livekit-token`, {
      headers: { Origin: 'http://127.0.0.1:5500' }
    });
    const livekitResult = await livekitConfig.json();
    assert.equal(livekitConfig.status, 200);
    assert.equal(livekitConfig.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5500');
    assert.equal(livekitResult.configured, true);
    assert.equal(livekitResult.serverUrl, 'wss://local-auth-test.livekit.cloud');

    const foreignOriginLogin = await fetch(`${origin}/.netlify/functions/site-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://example.invalid' },
      body: JSON.stringify({ action: 'developer-login' })
    });
    assert.equal(foreignOriginLogin.status, 401);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  }
});
