import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fetch as undiciFetch, ProxyAgent } from 'undici';

test('dev server uses npm undici fetch with its matching ProxyAgent dispatcher', async () => {
  const source = await readFile(new URL('../scripts/dev-server.mjs', import.meta.url), 'utf8');
  assert.match(source, /fetch as undiciFetch[\s\S]*ProxyAgent/);
  assert.match(source, /const nativeFetch = undiciFetch/);

  let receivedUrl = '';
  const proxy = createServer((request, response) => {
    receivedUrl = request.url;
    response.writeHead(200, { 'Content-Type': 'text/plain' });
    response.end('proxy response');
  });
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });

  const address = proxy.address();
  const dispatcher = new ProxyAgent({ uri: `http://127.0.0.1:${address.port}`, proxyTunnel: false });
  try {
    const response = await undiciFetch('http://upstream.invalid/proxy-agent-check', { dispatcher });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'proxy response');
    assert.equal(receivedUrl, 'http://upstream.invalid/proxy-agent-check');
  } finally {
    await dispatcher.close();
    await new Promise((resolve, reject) => proxy.close(error => error ? reject(error) : resolve()));
  }
});
