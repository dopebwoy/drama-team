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
    const finish = error => {
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    };
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      if (output.includes(`Drama Team dev server: ${origin}`)) finish();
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
      SUPABASE_SERVICE_ROLE_KEY: 'test-only-service-role-key'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await waitForServer(child, origin);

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
