import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const guardSource = await readFile(new URL('../guard.js', import.meta.url), 'utf8');
const helperMatch = guardSource.match(/window\.getApiUrl = function\(path\) \{[\s\S]*?\n  \};/);
assert.ok(helperMatch, 'guard.js exposes window.getApiUrl');

function createApiUrlHelper(hostname, port) {
  const window = {};
  const location = { hostname, port, href: `http://${hostname}:${port}/index.html` };
  runInNewContext(helperMatch[0], { window, location, URL, Request });
  return window.getApiUrl;
}

test('Live Server API paths target the local functions server and keep the query string', () => {
  const getApiUrl = createApiUrlHelper('localhost', '5500');
  assert.equal(
    getApiUrl('/.netlify/functions/site-admin?action=status&deviceId=abc'),
    'http://127.0.0.1:8888/.netlify/functions/site-admin?action=status&deviceId=abc'
  );
  assert.equal(
    getApiUrl('http://127.0.0.1:5500/.netlify/functions/livekit-token'),
    'http://127.0.0.1:8888/.netlify/functions/livekit-token'
  );
  assert.equal(getApiUrl('/photos/logo.png'), '/photos/logo.png');
});

test('the normal dev server origin keeps same-origin function paths', () => {
  const getApiUrl = createApiUrlHelper('127.0.0.1', '8888');
  assert.equal(getApiUrl('/.netlify/functions/livekit-status'), '/.netlify/functions/livekit-status');
});
