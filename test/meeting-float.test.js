import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stateKey = 'dtm_active_meeting';
const positionKey = 'dtm_meeting_float_position';
const fourHours = 4 * 60 * 60 * 1000;
const script = await readFile(path.join(projectRoot, 'meeting-float.js'), 'utf8');

function fakeElement(tagName) {
  const listeners = new Map();
  const attributes = new Map();
  const element = {
    tagName: tagName.toUpperCase(),
    className: '',
    textContent: '',
    href: '',
    style: {},
    children: [],
    parentElement: null,
    offsetWidth: tagName === 'a' ? 260 : 0,
    offsetHeight: tagName === 'a' ? 80 : 0,
    append(...children) {
      for (const child of children) { child.parentElement = this; this.children.push(child); }
    },
    appendChild(child) { this.append(child); return child; },
    addEventListener(type, handler) {
      const entries = listeners.get(type) || [];
      entries.push(handler);
      listeners.set(type, entries);
    },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    setPointerCapture() {},
    getBoundingClientRect() { return { width: this.offsetWidth, height: this.offsetHeight }; },
    querySelector(selector) {
      const className = selector.slice(1);
      const visit = node => {
        for (const child of node.children) {
          if (child.className.split(/\s+/).includes(className)) return child;
          const nested = visit(child);
          if (nested) return nested;
        }
        return null;
      };
      return visit(this);
    },
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter(child => child !== this);
      this.parentElement = null;
    },
    dispatch(type, values = {}) {
      const event = {
        pointerId: 1,
        clientX: 0,
        clientY: 0,
        button: 0,
        pointerType: 'mouse',
        prevented: false,
        stopped: false,
        preventDefault() { this.prevented = true; },
        stopPropagation() { this.stopped = true; },
        ...values
      };
      for (const handler of listeners.get(type) || []) handler(event);
      return event;
    }
  };
  return element;
}

function loadFloat(stateValue, { width = 390, height = 844, storedPosition = null } = {}) {
  const values = new Map();
  if (stateValue !== undefined) values.set(stateKey, JSON.stringify(stateValue));
  if (storedPosition) values.set(positionKey, JSON.stringify(storedPosition));
  const timers = new Map();
  const windowEvents = new Map();
  const body = fakeElement('body');
  const head = fakeElement('head');
  const document = { body, head, createElement: tag => fakeElement(tag) };
  const window = {
    innerWidth: width,
    innerHeight: height,
    addEventListener(type, handler) { windowEvents.set(type, handler); },
    setTimeout(handler, delay) { const id = timers.size + 1; timers.set(id, { handler, delay }); return id; }
  };
  const localStorage = {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); }
  };
  class TestBroadcastChannel {
    static instances = [];
    constructor(name) { this.name = name; this.messages = []; this.listeners = {}; TestBroadcastChannel.instances.push(this); }
    addEventListener(type, handler) { this.listeners[type] = handler; }
    postMessage(message) { this.messages.push(message); }
  }
  runInNewContext(script, {
    document, window, localStorage, BroadcastChannel: TestBroadcastChannel,
    clearTimeout: id => timers.delete(id), Date, Math, JSON, Number, Set, console
  });
  return { body, head, values, timers, windowEvents, localStorage, TestBroadcastChannel };
}

function state(overrides = {}) {
  return {
    active: true,
    roomName: 'drama-team-family',
    userName: 'Aline Family',
    role: 'umukomite',
    joinedAt: new Date().toISOString(),
    ...overrides
  };
}

function floatingCard(body) {
  return body.children.find(child => child.className === 'dtm-live-meeting-float') || null;
}

function readPosition(card) {
  const [, x, y] = card.style.transform.match(/translate3d\((-?[\d.]+)px, (-?[\d.]+)px, 0\)/);
  return { x: Number(x), y: Number(y) };
}

test('floating card renders live status and participant details from local state only', () => {
  const env = loadFloat(state());
  const card = floatingCard(env.body);
  assert.ok(card);
  assert.equal(card.href, 'meeting.html');
  assert.equal(card.querySelector('.dtm-live-meeting-float__title').textContent, 'Live Meeting');
  assert.equal(card.querySelector('.dtm-live-meeting-float__person').textContent, 'Aline Family · Umukomite');
  assert.equal(card.querySelector('.dtm-live-meeting-float__return').textContent, 'Tap to return');
  assert.match(env.head.children[0].textContent, /position: fixed[\s\S]*(?:touch-action: none[\s\S]*transform: translate3d|transform: translate3d[\s\S]*touch-action: none)/);
  assert.doesNotMatch(script, /\bfetch\s*\(|setInterval|RTCPeerConnection|createLocalTracks/);
  assert.equal(env.TestBroadcastChannel.instances[0].name, 'dtm_meeting_state');
});

test('BroadcastChannel updates and storage removals synchronize the card without polling', () => {
  const env = loadFloat(state());
  const channel = env.TestBroadcastChannel.instances[0];
  channel.listeners.message({ data: state({ userName: 'New participant', role: 'umufamiliye' }) });
  assert.equal(floatingCard(env.body).querySelector('.dtm-live-meeting-float__person').textContent, 'New participant · Umufamiliye');
  env.windowEvents.get('storage')({ key: stateKey, newValue: null });
  assert.equal(floatingCard(env.body), null);
});

test('dragging clamps the card to the viewport, persists its position, and suppresses the drag click', () => {
  const env = loadFloat(state(), { width: 390, height: 844 });
  const card = floatingCard(env.body);
  card.dispatch('pointerdown', { clientX: 100, clientY: 100 });
  card.dispatch('pointermove', { clientX: 2100, clientY: 2100 });
  const clamped = readPosition(card);
  assert.deepEqual(clamped, { x: 120, y: 754 });
  card.dispatch('pointerup', { clientX: 2100, clientY: 2100 });
  assert.deepEqual(JSON.parse(env.values.get(positionKey)), clamped);
  const click = card.dispatch('click');
  assert.equal(click.prevented, true);
});

test('movement of six pixels is a tap, while movement over six pixels is a drag', () => {
  const env = loadFloat(state());
  const card = floatingCard(env.body);
  const before = card.style.transform;
  card.dispatch('pointerdown', { clientX: 10, clientY: 10 });
  card.dispatch('pointermove', { clientX: 16, clientY: 10 });
  card.dispatch('pointerup', { clientX: 16, clientY: 10 });
  assert.equal(card.style.transform, before);
  assert.equal(card.dispatch('click').prevented, false);

  card.dispatch('pointerdown', { clientX: 10, clientY: 10 });
  card.dispatch('pointermove', { clientX: 17, clientY: 10 });
  card.dispatch('pointerup', { clientX: 17, clientY: 10 });
  assert.equal(card.dispatch('click').prevented, true);
});

test('saved positions are clamped after a viewport resize', () => {
  const env = loadFloat(state(), { width: 320, height: 600, storedPosition: { x: 900, y: 900 } });
  const card = floatingCard(env.body);
  assert.deepEqual(readPosition(card), { x: 50, y: 510 });
});

test('meeting state older than four hours is removed without rendering a card', () => {
  const env = loadFloat(state({ joinedAt: new Date(Date.now() - fourHours - 1000).toISOString() }));
  assert.equal(floatingCard(env.body), null);
  assert.equal(env.values.has(stateKey), false);
});

test('every requested non-meeting page includes the floating script, but meeting.html does not', async () => {
  const pages = ['index.html', 'store.html', 'umukomite.html', 'contributions.html', 'contact.html', 'about.html', 'login.html', 'manager.html', 'terms.html'];
  for (const page of pages) {
    const html = await readFile(path.join(projectRoot, page), 'utf8');
    assert.match(html, /<script src="\/meeting-float\.js" defer><\/script>/, `${page} includes the shared card script`);
  }
  const meetingPage = await readFile(path.join(projectRoot, 'meeting.html'), 'utf8');
  assert.doesNotMatch(meetingPage, /meeting-float\.js/);
});

test('meeting page broadcasts active and cleared state and opens site navigation in a new tab during calls', async () => {
  const html = await readFile(path.join(projectRoot, 'meeting.html'), 'utf8');
  assert.match(html, /new BroadcastChannel\('dtm_meeting_state'\)/);
  assert.match(html, /activeMeetingStorageKey = 'dtm_active_meeting'/);
  assert.match(html, /active: true,[\s\S]*?roomName: data\.roomName,[\s\S]*?userName:[\s\S]*?role: data\.role \|\| requestedRole,[\s\S]*?joinedAt: new Date\(\)\.toISOString\(\)/);
  assert.match(html, /localStorage\.setItem\(activeMeetingStorageKey, JSON\.stringify\(state\)\)/);
  assert.match(html, /localStorage\.removeItem\(activeMeetingStorageKey\)/);
  assert.match(html, /clearActiveMeetingState\(\)/);
  assert.match(html, /setMeetingPageLinksOpenInNewTab\(true\)/);
  assert.match(html, /link\.setAttribute\('target', '_blank'\)/);
  assert.match(html, /rel\.add\('noopener'\)/);
  assert.match(html, /if \(publishedMeetingState \|\| wasModeratorRemoved\)[\s\S]*?clearActiveMeetingState\(\)/);
});
