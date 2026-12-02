import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readProjectFile = file => readFile(path.join(projectRoot, file), 'utf8');

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toLowerCase();
    this.children = [];
    this.listeners = new Map();
    this.textContent = '';
    this.hidden = false;
    this.open = false;
  }

  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(name, callback) {
    const callbacks = this.listeners.get(name) || [];
    callbacks.push(callback);
    this.listeners.set(name, callbacks);
  }
  dispatch(name, event = {}) {
    let result;
    for (const callback of this.listeners.get(name) || []) result = callback({ target: this, ...event });
    return result;
  }
  click() { this.clicked = true; return this.dispatch('click'); }
  remove() { this.removed = true; }
  showModal() { this.open = true; }
  close() { this.open = false; }
}

function descendants(element) {
  return element.children.flatMap(child => [child, ...descendants(child)]);
}

async function createInstallHarness({ userAgent, platform = '', maxTouchPoints = 0 }) {
  const nodes = [];
  const windowListeners = new Map();
  const button = new FakeElement('button');
  const document = {
    readyState: 'complete',
    head: new FakeElement('head'),
    documentElement: new FakeElement('html'),
    body: new FakeElement('body'),
    createElement(tag) {
      const element = new FakeElement(tag);
      nodes.push(element);
      return element;
    },
    querySelectorAll(selector) { return selector === '[data-pwa-install]' ? [button] : []; },
    addEventListener() {}
  };
  const window = {
    matchMedia: () => ({ matches: false }),
    addEventListener(name, callback) {
      const callbacks = windowListeners.get(name) || [];
      callbacks.push(callback);
      windowListeners.set(name, callbacks);
    }
  };
  const navigator = { userAgent, platform, maxTouchPoints };
  const localStorage = { getItem: () => null, setItem() {} };
  const source = await readProjectFile('pwa.js');
  vm.runInNewContext(source, { document, window, navigator, localStorage, console });

  return {
    button,
    nodes,
    windowEvent(name, event) {
      for (const callback of windowListeners.get(name) || []) callback(event);
    },
    modal() { return nodes.find(node => node.tagName === 'dialog'); },
    descendants
  };
}

function nativePromptEvent() {
  const prompt = { calls: 0 };
  return {
    prompt,
    event: {
      preventDefault() { this.prevented = true; },
      prompt() { prompt.calls += 1; return Promise.resolve(); },
      userChoice: Promise.resolve({ outcome: 'dismissed' })
    }
  };
}

test('Android without a native prompt starts the APK download and shows a manual download action', async () => {
  const app = await createInstallHarness({ userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile Safari/537.36' });
  const result = app.button.click();
  const started = app.nodes.find(node => node.tagName === 'a' && node.clicked);
  const manualLink = app.descendants(app.modal()).find(node => node.tagName === 'a');
  assert.equal(started.href, '/.netlify/functions/app-download?platform=android');
  assert.equal(started.download, 'Drama Team family.apk');
  assert.equal(manualLink.textContent, 'Download APK Again');
  assert.equal(manualLink.href, '/.netlify/functions/app-download?platform=android');
  assert.equal(manualLink.download, 'Drama Team family.apk');
  assert.match(app.modal()._message.textContent, /download finishes/i);
  assert.equal(app.modal()._steps.children.length, 3);
  assert.match(app.modal()._steps.children[2].textContent, /Allow from this source/);
  assert.equal(result, app.modal());
});

test('Android prioritizes APK download and offers an available browser PWA prompt secondarily', async () => {
  const app = await createInstallHarness({ userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile Safari/537.36' });
  const native = nativePromptEvent();
  app.windowEvent('beforeinstallprompt', native.event);
  app.button.click();
  assert.equal(native.prompt.calls, 0);
  assert.ok(app.nodes.some(node => node.tagName === 'a' && node.clicked && node.href === '/.netlify/functions/app-download?platform=android'));
  const browserInstall = app.descendants(app.modal()).find(node => node.tagName === 'button' && node.textContent === 'Install as a browser app');
  assert.ok(browserInstall);
  browserInstall.click();
  assert.equal(native.prompt.calls, 1);
});

test('Windows starts the EXE download and shows a manual installer link', async () => {
  const app = await createInstallHarness({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140 Safari/537.36', platform: 'Win32' });
  const native = nativePromptEvent();
  app.windowEvent('beforeinstallprompt', native.event);
  app.button.click();
  const started = app.nodes.find(node => node.tagName === 'a' && node.clicked);
  const actions = app.descendants(app.modal());
  assert.equal(started.href, '/.netlify/functions/app-download?platform=windows');
  assert.equal(started.download, 'Drama-Team-Setup.exe');
  assert.ok(actions.some(node => node.tagName === 'a' && node.textContent === 'Download Windows Installer (.exe)' && node.href === '/.netlify/functions/app-download?platform=windows' && node.download === 'Drama-Team-Setup.exe'));
  assert.equal(native.prompt.calls, 0);
});

test('iOS keeps the Share then Add to Home Screen guidance without starting a file download', async () => {
  const app = await createInstallHarness({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1' });
  app.button.click();
  const modal = app.modal();
  const steps = modal._steps.children.map(item => item.textContent);
  assert.match(steps[0], /Share button/);
  assert.match(steps[1], /Add to Home Screen/);
  assert.equal(app.nodes.some(node => node.tagName === 'a' && node.clicked), false);
});

test('installer upload mappings are correct and local binaries stay out of Git', async () => {
  const uploadScript = await readProjectFile('scripts/upload-installers-b2.mjs');
  const gitignore = await readProjectFile('.gitignore');
  const serviceWorker = await readProjectFile('sw.js');
  const apk = 'downloads/Drama Team family.apk';
  const exe = 'downloads/Drama-Team-Setup.exe';
  assert.ok((await stat(path.join(projectRoot, 'downloads/.gitkeep'))).isFile());
  assert.match(uploadScript, /filename: 'Drama Team family\.apk'[\s\S]*?key: 'installers\/Drama Team family\.apk'[\s\S]*?application\/vnd\.android\.package-archive/);
  assert.match(uploadScript, /filename: 'Drama-Team-Setup\.exe'[\s\S]*?key: 'installers\/Drama-Team-Setup\.exe'[\s\S]*?application\/vnd\.microsoft\.portable-executable/);
  assert.match(gitignore, /^downloads\/\*\.apk$/m);
  assert.match(gitignore, /^downloads\/\*\.exe$/m);
  for (const file of [apk, exe]) {
    const ignored = spawnSync('git', ['check-ignore', '--quiet', '--', file], { cwd: projectRoot });
    assert.equal(ignored.status, 0, `${file} should stay local and be ignored by Git`);
  }
  assert.ok(serviceWorker.includes("url.pathname === '/.netlify/functions/app-download'"));
});

test('install modal ordered list has aligned markers and consistent step spacing', async () => {
  const source = await readProjectFile('pwa.js');
  assert.match(source, /#dtmInstallGuide ol \{[^}]*padding-inline-start: 1\.8rem;[^}]*list-style-position: outside;/);
  assert.match(source, /#dtmInstallGuide li \{[^}]*line-height: 1\.55;/);
  assert.match(source, /#dtmInstallGuide li \+ li \{ margin-top: 12px; \}/);
});
