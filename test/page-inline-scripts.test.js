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
  assert.match(serviceWorker, /drama-team-shell-v11/);
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/gi)].map(([, src]) => src);
  const order = ['/pwa.js', '/meeting-float.js', '/upload-runner.js', '/guard.js', '@supabase/supabase-js@2', './store.js']
    .map(script => scripts.findIndex(src => src.includes(script)));
  assert.ok(order.every((index, position) => index >= 0 && (position === 0 || index > order[position - 1])), 'deferred scripts keep their existing execution order');
  const result = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: source, encoding: 'utf8' });
  assert.equal(result.status, 0, `store.js did not parse: ${result.stderr}`);
});

test('mobile Reels action rail stacks icon-only download, likes, and comments', async () => {
  const [html, css, source] = await Promise.all([
    readFile(path.join(projectRoot, 'store.html'), 'utf8'),
    readFile(path.join(projectRoot, 'store.css'), 'utf8'),
    readFile(path.join(projectRoot, 'store.js'), 'utf8')
  ]);
  const rail = html.match(/<div class="modal-action-rail" id="modalActionRail"[\s\S]*?<\/div>/)?.[0] || '';
  assert.ok(rail.indexOf('id="downloadImage"') < rail.indexOf('id="modalGroupLike"'));
  assert.ok(rail.indexOf('id="modalGroupLike"') < rail.indexOf('id="modalGroupComments"'));
  assert.match(rail, /class="download-icon" aria-hidden="true">📥<\/span>/u);
  assert.match(rail, /class="download-label">Download<\/span>/);
  assert.match(css, /\.modal\.is-reels-viewer \.modal-action-rail\s*\{[\s\S]*?flex-direction:\s*column/);
  assert.match(css, /\.modal\.is-reels-viewer \.media-download-button\s*\{\s*order:\s*0/);
  assert.match(css, /\.modal\.is-reels-viewer \.modal-group-like\s*\{\s*order:\s*1/);
  assert.match(css, /\.modal\.is-reels-viewer \.gallery-comment-button\s*\{\s*order:\s*2/);
  assert.match(css, /\.modal\.is-reels-viewer \.download-label\s*\{\s*display:\s*none/);
  assert.match(source, /function syncModalActionRailOrder\(isReelsViewer\)/);
  assert.match(source, /\[downloadImageButton, modalGroupLikeButton, modalGroupCommentsButton\]/);
});

test('Reels videos autoplay with a muted fallback and the viewer loads shared group comments', async () => {
  const [html, css, source, server] = await Promise.all([
    readFile(path.join(projectRoot, 'store.html'), 'utf8'),
    readFile(path.join(projectRoot, 'store.css'), 'utf8'),
    readFile(path.join(projectRoot, 'store.js'), 'utf8'),
    readFile(path.join(projectRoot, 'scripts/dev-server.mjs'), 'utf8')
  ]);
  assert.match(html, /id="zoomedVideo" controls autoplay playsinline hidden/);
  assert.match(html, /id="videoUnmuteButton"[^>]*hidden/);
  assert.match(html, /id="galleryCommentDrawer" class="gallery-comment-drawer"[^>]*hidden/);
  assert.match(html, /id="galleryCommentText"[^>]*maxlength="1000"[^>]*required/);
  assert.match(css, /\.gallery-comment-drawer\s*\{[\s\S]*?animation:\s*gallery-comments-rise/);
  assert.match(css, /\.gallery-comment-list\s*\{[\s\S]*?overflow-y:\s*auto/);
  assert.match(source, /zoomedVideo\.playsInline = true/);
  assert.match(source, /zoomedVideo\.muted = true;[\s\S]*?await zoomedVideo\.play\(\)/);
  assert.match(source, /zoomedVideo\.pause\(\)/);
  assert.match(source, /gallery-comment\?\$\{query\}/);
  assert.match(source, /gallery-comment"\), \{[\s\S]*?method: "POST"/);
  assert.match(server, /'gallery-comment'/);
});

test('gallery comment drawer supports owner controls, replies, edited labels, and nested reply styling', async () => {
  const [html, css, source] = await Promise.all([
    readFile(path.join(projectRoot, 'store.html'), 'utf8'),
    readFile(path.join(projectRoot, 'store.css'), 'utf8'),
    readFile(path.join(projectRoot, 'store.js'), 'utf8')
  ]);
  assert.match(html, /id="galleryCommentReplyBanner"[^>]*hidden/);
  assert.match(html, /id="galleryCommentReplyAuthor"/);
  assert.match(html, /id="cancelGalleryCommentReply"/);
  assert.match(source, /"X-Device-Id": deviceId[\s\S]*?"X-Device-Token": deviceToken/);
  assert.match(source, /headers: likeRequestHeaders\(\),[\s\S]*?cache: "no-store"/);
  assert.match(source, /parent_id: parentId/);
  assert.match(source, /const rootComment = parentId \? displayedGroupComments\.find/);
  assert.match(source, /replyParentId = replyTarget\.id[\s\S]*?galleryCommentText\.focus\(\{ preventScroll: true \}\)/);
  assert.match(source, /commentsByParent\.set\(parentId, replies\)/);
  assert.match(source, /if \(comment\.is_owner === true\)[\s\S]*?makeAction\("Edit"[\s\S]*?makeAction\("Delete"/);
  assert.match(source, /comment\.updated_at[\s\S]*?\(edited\)/);
  assert.match(source, /mutateGalleryComment\("PATCH"/);
  assert.match(source, /mutateGalleryComment\("DELETE"/);
  assert.match(css, /\.gallery-comment-replies\s*\{[\s\S]*?border-left:\s*2px solid/);
});

test('store file-input upload dependencies are defined and deferred scripts load them in order', async () => {
  const [html, source] = await Promise.all([
    readFile(path.join(projectRoot, 'store.html'), 'utf8'),
    readFile(path.join(projectRoot, 'store.js'), 'utf8')
  ]);
  const handlerMatch = source.match(/input\.addEventListener\("change", async event => \{([\s\S]*?)\n        \}\);\s*\n\s*function getViewerItems/);
  assert.ok(handlerMatch, 'store.js has a discoverable file-input upload handler');
  const handler = handlerMatch[1];
  const localDependencies = [
    'showMessage',
    'requireUploadTitle',
    'resolveGroupTitle',
    'getUploadKind',
    'normalizeUploadFile',
    'preparePhotoQueueItem',
    'processPhotoQueue',
    'uploadVideo',
    'loadVideos',
    'flushPendingPhotoGalleryRefresh',
    'getPhotoQueueCount',
    'schedulePhotoProgressHide'
  ];

  for (const dependency of localDependencies) {
    assert.match(handler, new RegExp(`\\b${dependency}\\s*\\(`), `${dependency} is called by the upload handler`);
    assert.match(source, new RegExp(`(?:async\\s+)?function\\s+${dependency}\\s*\\(`), `${dependency} is defined in store.js`);
  }

  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/gi)];
  const runnerIndex = scripts.findIndex(([, src]) => src === '/upload-runner.js');
  const storeIndex = scripts.findIndex(([, src]) => src === './store.js');
  assert.ok(runnerIndex >= 0 && storeIndex > runnerIndex, 'upload-runner.js loads before store.js');
  assert.match(scripts[runnerIndex][0], /\bdefer\b/);
  assert.match(scripts[storeIndex][0], /\bdefer\b/);
  assert.match(html, /id="input"/);
  assert.match(source, /pendingPhotoGroupTitle = title;\s*input\.accept = "image\/\*";\s*input\.click\(\)/, 'the group Add images action uses the same file-input handler');
});

test('photo queue uploads use a bounded worker pool and aggregate batch progress', async () => {
  const [source, worker, html, css] = await Promise.all([
    readFile(path.join(projectRoot, 'store.js'), 'utf8'),
    readFile(path.join(projectRoot, 'upload-worker.js'), 'utf8'),
    readFile(path.join(projectRoot, 'store.html'), 'utf8'),
    readFile(path.join(projectRoot, 'store.css'), 'utf8')
  ]);
  assert.match(worker, /const workerCount = Math\.max\(1, Math\.min\(6, Number\(requestedConcurrency\) \|\| 4\)\)/);
  assert.match(worker, /await Promise\.all\(Array\.from\(\{ length: Math\.min\(workerCount, total\) \}, \(\) => uploadWorker\(\)\)\)/);
  assert.match(worker, /request\.upload\.addEventListener\('progress'/);
  assert.match(worker, /items\.push\(\{ id: item\.id, fileName: item\.fileName \|\| 'Photo', createdAt: item\.createdAt \|\| 0 \}\)/);
  assert.doesNotMatch(worker, /items\.push\(cursor\.value\)/);
  assert.match(worker, /progressByPhoto\.reduce\(\(sum, value\) => sum \+ value, 0\)/);
  assert.match(worker, /percent,\s*completed,/);
  assert.match(source, /if \(uploadState\.phase === "complete"\) requestPhotoGalleryRefresh\(\)/);
  assert.match(source, /if \(!photoGalleryRefreshPending \|\| photoBatchBusy \|\| photoQueueRunning\) return;/);
  assert.match(html, /<progress id="videoProgress" max="100" value="0" aria-label="Overall upload progress">/);
  assert.match(html, /id="stopPhotoUpload"[^>]*>Stop upload/);
  assert.match(css, /#videoUploadStatus \{[\s\S]*?flex-wrap: wrap;[\s\S]*?max-width: 100%/);
  assert.match(css, /#videoProgressText \{[\s\S]*?min-width: 0;[\s\S]*?overflow-wrap: anywhere/);
});

test('photo uploads normalize compressed images and keep permanent failures out of auto-resume', async () => {
  const [source, worker, serviceWorker, html, css] = await Promise.all([
    readFile(path.join(projectRoot, 'store.js'), 'utf8'),
    readFile(path.join(projectRoot, 'upload-worker.js'), 'utf8'),
    readFile(path.join(projectRoot, 'sw.js'), 'utf8'),
    readFile(path.join(projectRoot, 'store.html'), 'utf8'),
    readFile(path.join(projectRoot, 'store.css'), 'utf8')
  ]);
  assert.match(source, /canvas\.toBlob\(resolve, "image\/jpeg", 0\.85\)/);
  assert.match(source, /file\.name\.replace\(\/\(\?:\\\.\(\?:jpe\?g\|png\|gif\|webp\|heic\|heif\|avif\|bmp\)\)\+\$\/i, ""\)/);
  assert.match(source, /new File\(\[optimized\], `\$\{baseName\}\.jpg`, \{\s*type: "image\/jpeg"/);
  assert.match(worker, /function isPermanentPhotoUploadError\(error\)/);
  assert.match(worker, /item\.status = 'failed'/);
  assert.match(source, /cursor\.value\.status !== "failed"/);
  assert.match(worker, /request\.setRequestHeader\('Content-Type', contentType\)/);
  assert.match(worker, /request\.setRequestHeader\('cache-control', cacheControl\)/);
  assert.match(worker, /request\.setRequestHeader\('x-upsert', 'true'\)/);
  assert.match(worker, /group_title: item\.groupTitle,[\s\S]*?storage_path: item\.storagePath,[\s\S]*?uploaded_by: 'anonymous',[\s\S]*?file_hash: item\.fileHash,[\s\S]*?file_size: item\.fileSize/);
  assert.match(serviceWorker, /function isPermanentPhotoUploadError\(error\)/);
  assert.match(serviceWorker, /cursor\.value\.status !== 'failed'/);
  assert.match(html, /id="retryFailedPhotos"/);
  assert.match(html, /id="clearFailedPhotos"/);
  assert.match(html, /id="photoQueueFailureSummary"/);
  assert.match(css, /\.photo-queue-actions button/);
});

test('photo uploads continue across pages with one shared runner, stop controls, and bounded IndexedDB cleanup', async () => {
  const [runner, worker, serviceWorker] = await Promise.all([
    readFile(path.join(projectRoot, 'upload-runner.js'), 'utf8'),
    readFile(path.join(projectRoot, 'upload-worker.js'), 'utf8'),
    readFile(path.join(projectRoot, 'sw.js'), 'utf8')
  ]);
  for (const page of ['store.html', 'contributions.html', 'meeting.html', 'about.html', 'contact.html', 'umukomite.html']) {
    const html = await readFile(path.join(projectRoot, page), 'utf8');
    assert.match(html, /<script src="\/upload-runner\.js" defer><\/script>/, `${page} loads the shared upload runner`);
  }
  assert.match(runner, /new SharedWorker\('\/upload-worker\.js'/);
  assert.match(runner, /new BroadcastChannel\('dtm-photo-upload-runner'\)/);
  assert.match(runner, /localStorage\.setItem\(LEADER_KEY/);
  assert.match(runner, /\$\{message\.uploaded \|\| 0\}\/\$\{message\.total \|\| 0\} uploaded/);
  assert.match(runner, /\$\{Number\(message\.percent\) \|\| 0\}%/);
  assert.match(runner, /HIDE_DELAY_MS = 2500/);
  assert.match(worker, /request\.onupgradeneeded = \(\) => \{/);
  assert.match(runner, /target\?\.postMessage\(\{ type: 'dtm-photo-upload-stop' \}\)/);
  assert.match(worker, /request\.abort\(\)/);
  assert.match(worker, /await clearPendingPhotoQueue\(\)/);
  assert.match(worker, /ITEM_LEASE_RENEW_MS = 20 \* 1000/);
  assert.match(serviceWorker, /PHOTO_ITEM_RENEW_MS = 20 \* 1000/);
  assert.match(serviceWorker, /'\/upload-runner\.js'/);
  assert.match(serviceWorker, /'\/upload-worker\.js'/);
  assert.match(serviceWorker, /drama-team-shell-v11/);
  for (const file of ['upload-runner.js', 'upload-worker.js']) {
    const result = spawnSync(process.execPath, ['--check', path.join(projectRoot, file)], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${file} did not parse: ${result.stderr}`);
  }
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
  assert.match(source, /fetch\(window\.getApiUrl\("\/\.netlify\/functions\/gallery-group-rename"\)/);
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
  assert.match(guard, /function isLocalDevHost\(\)/);
  assert.match(guard, /if \(controller\.signal\.aborted\)[\s\S]*?timeoutError\.name = 'AbortError'/);
  assert.match(guard, /if \(\(aborted \|\| isLocalDevHost\(\)\) && hasValidCachedAccess\(\)\) return;/);
  assert.match(guard, /isLocalDevHost\(\) && hasValidCachedAccess\(\)/);
});

test('guard location errors stay on the protected page with retry', async () => {
  const guard = await readFile(path.join(projectRoot, 'guard.js'), 'utf8');
  assert.match(guard, /enableHighAccuracy: false, timeout: 20000, maximumAge: 1800000/);
  assert.match(guard, /catch \(error\) \{\s*showLocationPermissionWaiting\(error\?\.message, true\);\s*return false;\s*\}/);
  assert.match(guard, /retry\.textContent = 'Retry Location'/);
  assert.match(guard, /retry\.onclick = retryLocation/);
  assert.match(guard, /navigator\.permissions\?\.query\(\{ name: 'geolocation' \}\)/);
  assert.match(guard, /permissionStatus\.onchange = \(\) =>/);
  assert.match(guard, /permissionStatus\.state !== 'denied'/);
  assert.match(guard, /permissionStatus\?\.state === 'denied'/);
  assert.match(guard, /Tap the lock or info icon in your browser address bar, set Location to Allow, then click Retry Location again\./);
  assert.match(guard, /await attemptLocationUnlock\(\)/);
  assert.doesNotMatch(guard, /redirectForLocationPermission|location\.replace\('\/index\.html'\)/);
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
