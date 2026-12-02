import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readProjectFile = file => readFile(path.join(projectRoot, file), 'utf8');

test('PWA manifest contains install metadata and existing any/maskable PNG icons', async () => {
  const manifest = JSON.parse(await readProjectFile('site.webmanifest'));
  assert.equal(manifest.id, '/index.html');
  assert.equal(manifest.name, 'Drama Team Family');
  assert.equal(manifest.short_name, 'DTm');
  assert.ok(manifest.description);
  assert.equal(manifest.start_url, '/index.html');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.orientation, 'portrait-primary');
  assert.ok(manifest.theme_color);
  assert.ok(manifest.background_color);

  for (const size of [192, 512]) {
    const icon = manifest.icons.find(candidate => candidate.sizes === `${size}x${size}`);
    assert.ok(icon, `missing ${size}x${size} manifest icon`);
    assert.equal(icon.type, 'image/png');
    assert.ok(icon.purpose.split(/\s+/).includes('any'));
    assert.ok(icon.purpose.split(/\s+/).includes('maskable'));
    const png = await readFile(path.join(projectRoot, icon.src.replace(/^\//, '')));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
  }
});

test('install buttons and browser guidance are wired on home and login pages', async () => {
  const [home, login, pwa] = await Promise.all([
    readProjectFile('index.html'), readProjectFile('login.html'), readProjectFile('pwa.js')
  ]);
  for (const html of [home, login]) {
    assert.match(html, /<script src="\/pwa\.js" defer><\/script>/);
    assert.match(html, /data-pwa-install hidden>Install App<\/button>/);
  }
  assert.match(pwa, /beforeinstallprompt/);
  assert.match(pwa, /event\.preventDefault\(\)/);
  assert.match(pwa, /appinstalled/);
  assert.match(pwa, /display-mode: standalone/);
  assert.match(pwa, /navigator\.standalone/);
  assert.match(pwa, /Tap the Share button ⎋ in Safari/);
  assert.match(pwa, /Add to Home Screen/);
  assert.match(pwa, /Open this page in Chrome \(Android\) or Safari \(iPhone or iPad\)/);
});

test('service worker syntax and shell include an offline navigation fallback', async () => {
  const sw = await readProjectFile('sw.js');
  const offline = await readProjectFile('offline.html');
  assert.match(sw, /\/offline\.html/);
  assert.match(sw, /\/index\.html/);
  assert.match(sw, /\/pwa\.js/);
  assert.match(sw, /cache\.match\('\/offline\.html'\)/);
  assert.match(offline, /You’re offline/);
  for (const file of ['pwa.js', 'sw.js']) {
    const result = spawnSync(process.execPath, ['--check', path.join(projectRoot, file)], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${file} did not parse: ${result.stderr}`);
  }
});
