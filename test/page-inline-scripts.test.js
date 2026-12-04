import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pages = ['index.html', 'login.html', 'store.html', 'meeting.html', 'about.html', 'contact.html', 'umukomite.html', 'manager.html', 'contributions.html', 'dev-secret.html', '404.html'];

for (const page of pages) {
  test(`${page} inline scripts parse`, async () => {
    const html = await readFile(path.join(projectRoot, page), 'utf8');
    const scriptTags = html.matchAll(/<script\b(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi);
    let index = 0;
    for (const [, attributes, source] of scriptTags) {
      if (/\btype\s*=\s*["']application\/(?:ld\+)?json["']/i.test(attributes)) continue;
      index++;
      const result = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: source, encoding: 'utf8' });
      assert.equal(result.status, 0, `${page}:inline-${index} did not parse: ${result.stderr}`);
    }
  });
}

test('store page loads its cacheable stylesheet and deferred page script', async () => {
  const [html, css, source, serviceWorker] = await Promise.all([
    readFile(path.join(projectRoot, 'store.html'), 'utf8'),
    readFile(path.join(projectRoot, 'store.css'), 'utf8'),
    readFile(path.join(projectRoot, 'store.js'), 'utf8'),
    readFile(path.join(projectRoot, 'sw.js'), 'utf8')
  ]);
  assert.match(html, /<link rel="stylesheet" href="\.\/store\.css">/);
  assert.match(html, /<script defer src="\.\/store\.js"><\/script>/);
  assert.doesNotMatch(html, /<style\b|<script\b(?![^>]*\bsrc=)/i);
  assert.match(css, /@media \(max-width: 768px\)/);
  assert.match(serviceWorker, /['"]\/store\.css['"]/);
  assert.match(serviceWorker, /['"]\/store\.js['"]/);
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/gi)].map(([, src]) => src);
  const order = ['/pwa.js', '/meeting-float.js', '/guard.js', '@supabase/supabase-js@2', './store.js']
    .map(script => scripts.findIndex(src => src.includes(script)));
  assert.ok(order.every((index, position) => index >= 0 && (position === 0 || index > order[position - 1])), 'deferred scripts keep their existing execution order');
  const result = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: source, encoding: 'utf8' });
  assert.equal(result.status, 0, `store.js did not parse: ${result.stderr}`);
});

test('guard timeout aborts are silent while cached access remains valid', async () => {
  const guard = await readFile(path.join(projectRoot, 'guard.js'), 'utf8');
  assert.match(guard, /function hasValidCachedAccess\(\)/);
  assert.match(guard, /if \(controller\.signal\.aborted\)[\s\S]*?timeoutError\.name = 'AbortError'/);
  assert.match(guard, /if \(aborted && hasValidCachedAccess\(\)\) return;/);
});

test('Latest upload cards prefer upload titles and only request lazy thumbnails', async () => {
  const html = await readFile(path.join(projectRoot, 'index.html'), 'utf8');
  assert.match(html, /select\("file_name, group_title, storage_path, created_at"\)/);
  assert.match(html, /select\("title, group_title, thumbnail_path, created_at"\)/);
  assert.match(html, /photo\.group_title \|\| ""\)\.trim\(\) \|\| String\(photo\.file_name/);
  assert.match(html, /video\.group_title \|\| ""\)\.trim\(\) \|\| String\(video\.title/);
  assert.match(html, /image\.src = storageUrl\(client, `\$\{upload\.storage_path\}\.thumb\.webp`\)/);
  assert.match(html, /image\.src = storageUrl\(client, upload\.thumbnail_path\)/);
  assert.match(html, /image\.loading = "lazy"/);
  assert.match(html, /image\.decoding = "async"/);
  assert.doesNotMatch(html, /dataset\.originalUrl|validateLatestCards|getVideoWatchUrl/);
});
