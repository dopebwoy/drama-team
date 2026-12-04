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
  assert.match(serviceWorker, /drama-team-shell-v8/);
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/gi)].map(([, src]) => src);
  const order = ['/pwa.js', '/meeting-float.js', '/guard.js', '@supabase/supabase-js@2', './store.js']
    .map(script => scripts.findIndex(src => src.includes(script)));
  assert.ok(order.every((index, position) => index >= 0 && (position === 0 || index > order[position - 1])), 'deferred scripts keep their existing execution order');
  const result = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: source, encoding: 'utf8' });
  assert.equal(result.status, 0, `store.js did not parse: ${result.stderr}`);
});

test('photo queue uploads use a bounded worker pool and aggregate batch progress', async () => {
  const [source, html, css] = await Promise.all([
    readFile(path.join(projectRoot, 'store.js'), 'utf8'),
    readFile(path.join(projectRoot, 'store.html'), 'utf8'),
    readFile(path.join(projectRoot, 'store.css'), 'utf8')
  ]);
  assert.match(source, /if \(mobileViewport \|\| touchDevice \|\| \(deviceMemory > 0 && deviceMemory <= 2\)\) return 4;\s*return 5;/);
  assert.match(source, /const workerCount = Math\.min\(getPhotoUploadConcurrency\(\), queue\.length\)/);
  assert.match(source, /await Promise\.all\(Array\.from\(\{ length: workerCount \}, \(\) => uploadWorker\(\)\)\)/);
  assert.match(source, /request\.upload\.addEventListener\("progress"/);
  assert.match(source, /items\.push\(\{\s*id: cursor\.value\.id,[\s\S]*?createdAt: cursor\.value\.createdAt\s*\}\)/);
  assert.doesNotMatch(source, /items\.push\(cursor\.value\)/);
  assert.match(source, /totalPhotoProgress \+= nextProgress - previousProgress/);
  assert.match(source, /Uploading photos: \$\{completed\} \/ \$\{queue\.length\} complete \(\$\{videoProgress\.value\}%\)/);
  assert.match(source, /if \(uploaded\) sortGallery\(sortSelect\.value\)/);
  assert.match(source, /if \(photoGalleryRefreshPending\) flushPendingPhotoGalleryRefresh\(\);/);
  assert.match(source, /if \(photoBatchBusy \|\| photoQueueRunning\) return;/);
  assert.match(source, /event\.data\?\.type === "dtm-photo-upload-complete"\) requestPhotoGalleryRefresh\(\)/);
  assert.doesNotMatch(source, /for \(let offset = 0; offset < queue\.length; offset\+\+\) \{\s*if \(!navigator\.onLine\) break;[\s\S]*?uploadQueuedPhoto/);
  assert.match(html, /<progress id="videoProgress" max="100" value="0" aria-label="Overall upload progress">/);
  assert.match(css, /#videoUploadStatus \{[\s\S]*?flex-wrap: wrap;[\s\S]*?max-width: 100%/);
  assert.match(css, /#videoProgressText \{[\s\S]*?min-width: 0;[\s\S]*?overflow-wrap: anywhere/);
});

test('photo uploads normalize compressed images and keep permanent failures out of auto-resume', async () => {
  const [source, worker, html, css] = await Promise.all([
    readFile(path.join(projectRoot, 'store.js'), 'utf8'),
    readFile(path.join(projectRoot, 'sw.js'), 'utf8'),
    readFile(path.join(projectRoot, 'store.html'), 'utf8'),
    readFile(path.join(projectRoot, 'store.css'), 'utf8')
  ]);
  assert.match(source, /canvas\.toBlob\(resolve, "image\/jpeg", 0\.85\)/);
  assert.match(source, /file\.name\.replace\(\/\(\?:\\\.\(\?:jpe\?g\|png\|gif\|webp\|heic\|heif\|avif\|bmp\)\)\+\$\/i, ""\)/);
  assert.match(source, /new File\(\[optimized\], `\$\{baseName\}\.jpg`, \{\s*type: "image\/jpeg"/);
  assert.match(source, /function isPermanentPhotoUploadError\(error\)/);
  assert.match(source, /item\.status = "failed"/);
  assert.match(source, /cursor\.value\.status !== "failed"/);
  assert.match(source, /request\.setRequestHeader\("Content-Type", contentType\)/);
  assert.match(source, /request\.setRequestHeader\("cache-control", cacheControl\)/);
  assert.match(source, /request\.setRequestHeader\("x-upsert", "true"\)/);
  assert.match(source, /group_title: item\.groupTitle,[\s\S]*?storage_path: item\.storagePath,[\s\S]*?uploaded_by: "anonymous",[\s\S]*?file_hash: item\.fileHash,[\s\S]*?file_size: item\.fileSize/);
  assert.match(worker, /function isPermanentPhotoUploadError\(error\)/);
  assert.match(worker, /cursor\.value\.status !== 'failed'/);
  assert.match(html, /id="retryFailedPhotos"/);
  assert.match(html, /id="clearFailedPhotos"/);
  assert.match(css, /\.photo-queue-actions button/);
});

test('gallery group actions offer image upload and authorized whole-group rename', async () => {
  const [source, css, sql] = await Promise.all([
    readFile(path.join(projectRoot, 'store.js'), 'utf8'),
    readFile(path.join(projectRoot, 'store.css'), 'utf8'),
    readFile(path.join(projectRoot, 'supabase/gallery-groups.sql'), 'utf8')
  ]);
  assert.match(source, /menuButton\.setAttribute\("aria-label", "Group actions"\)/);
  assert.match(source, /addImages\.textContent = "Add images"/);
  assert.match(source, /rename\.textContent = "Rename"/);
  assert.match(source, /fetch\("\/\.netlify\/functions\/gallery-group-rename"/);
  assert.match(source, /event\.key !== "Escape"/);
  assert.match(css, /\.media-group-actions-menu/);
  assert.match(css, /\.media-group-actions-trigger[\s\S]*?width: 44px/);
  assert.match(sql, /security definer[\s\S]*?set search_path = pg_catalog, public/);
  assert.match(sql, /where lower\(btrim\(group_title\)\) = lower\(clean_old_title\)/);
  assert.match(sql, /grant execute on function public\.rename_gallery_group\(text, text\) to service_role/i);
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
