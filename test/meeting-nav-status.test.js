import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

for (const [page, buttonId] of [['umukomite.html', 'startMeetingButton'], ['store.html', 'start-meeting-button']]) {
  test(`${page} meeting navigation reflects LiveKit status and remains usable during errors`, async () => {
    const html = await readFile(path.join(projectRoot, page), 'utf8');
    const script = page === 'store.html'
      ? await readFile(path.join(projectRoot, 'store.js'), 'utf8')
      : html;
    assert.match(html, new RegExp(`id="${buttonId}"[^>]*href="meeting.html"[^>]*aria-label="Start the live meeting"[^>]*title="Start the live meeting"`));
    if (page === 'store.html') assert.match(html, /<script defer src="\.\/store\.js"><\/script>/);
    assert.match(script, /fetch\(window\.getApiUrl\("\/.netlify\/functions\/livekit-status"\)/);
    assert.match(script, /cache: "no-store"/);
    assert.match(script, /status\.active === true \|\| status\.ongoing === true \|\| participantCount > 0/);
    assert.match(script, /ongoing \? "Join Meeting" : "Start Meeting"/);
    assert.match(script, /ongoing \? "Join the live meeting" : "Start the live meeting"/);
    assert.match(script, /window\.setInterval\([\s\S]*?30000\)/);
    assert.match(script, /addEventListener\("visibilitychange"/);
    assert.match(html, /href="meeting\.html"/);
    assert.match(script, /catch \{\s*\/\/ Keep the default or last known label; the meeting button remains available\./);
  });

  test(`${page} changes its actual meeting button label for active and inactive LiveKit responses`, async () => {
    const html = await readFile(path.join(projectRoot, page), 'utf8');
    const source = page === 'store.html'
      ? await readFile(path.join(projectRoot, 'store.js'), 'utf8')
      : [...html.matchAll(/<script\b(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi)]
        .map(([, , script]) => script)
        .find(script => script.includes('checkingMeetingStatus'));
    assert.ok(source, 'meeting status page script exists');

    const button = {
      textContent: 'Start Meeting', title: 'Start the live meeting', href: 'meeting.html', disabled: false,
      attributes: {}, handlers: {},
      addEventListener(type, handler) { this.handlers[type] = handler; },
      setAttribute(name, value) { this.attributes[name] = value; }
    };
    const otherControl = { disabled: false, addEventListener() {} };
    const extraElements = new Map();
    for (const id of [
      'meetingScheduleNotice', 'scheduledMeetingCard', 'scheduledMeetingTime', 'scheduledMeetingCountdown',
      'scheduleExtensionBadge', 'meetingSchedulerDialog', 'meetingScheduleInput', 'meetingSchedulerStatus',
      'closeMeetingSchedulerButton', 'saveMeetingScheduleButton', 'cancelScheduledMeetingButton', 'meetingModerationStatus'
    ]) {
      extraElements.set(id, {
        hidden: true, textContent: '', title: '', value: '', min: '', open: false,
        dataset: {}, attributes: {}, disabled: false, handlers: {},
        addEventListener(type, handler) { this.handlers[type] = handler; },
        setAttribute(name, value) { this.attributes[name] = value; },
        showModal() { this.open = true; }, close() { this.open = false; }
      });
    }
    const documentHandlers = {};
    const intervals = [];
    let domReady;
    let meetingStatus = { active: true, ongoing: false, participantCount: 0 };
    let fetchFails = false;
    const document = {
      hidden: false,
      body: { prepend() {} },
      addEventListener(type, handler) { documentHandlers[type] = handler; },
      getElementById(id) {
        if (id === buttonId) return button;
        if (extraElements.has(id)) return extraElements.get(id);
        if (id === 'defaults' || id === 'videoDefaults') return { textContent: '' };
        return null;
      },
      createElement() { return { style: {}, setAttribute() {} }; },
      querySelectorAll() { return [otherControl]; }
    };
    const window = {
      location: { href: '' },
      supabase: undefined,
      getApiUrl: path => path,
      setInterval(handler, delay) { intervals.push({ handler, delay }); return intervals.length; }
    };
    const storage = { getItem() { return null; }, setItem() {}, removeItem() {} };
    const fetch = async url => {
      assert.equal(url, '/.netlify/functions/livekit-status');
      if (fetchFails) throw new Error('network unavailable');
      return { ok: true, json: async () => meetingStatus };
    };

    document.addEventListener = (type, handler) => {
      if (type === 'DOMContentLoaded') domReady = handler;
      else documentHandlers[type] = handler;
    };
    runInNewContext(source, { document, window, fetch, localStorage: storage, sessionStorage: storage, console });
    assert.equal(typeof domReady, 'function');
    domReady();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(button.textContent, 'Join Meeting');
    assert.equal(button.attributes['aria-label'], 'Join the live meeting');
    assert.equal(button.title, 'Join the live meeting');

    meetingStatus = { active: false, ongoing: false, participantCount: 2 };
    documentHandlers.visibilitychange();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(button.textContent, 'Join Meeting', 'a positive participant count keeps the join label active');

    meetingStatus = { active: false, ongoing: false, participantCount: 0 };
    intervals[0].handler();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(button.textContent, 'Start Meeting');
    assert.equal(button.attributes['aria-label'], 'Start the live meeting');
    assert.equal(button.title, 'Start the live meeting');

    fetchFails = true;
    documentHandlers.visibilitychange();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(button.textContent, 'Start Meeting', 'a status error retains the last known label');
    assert.equal(button.disabled, false);
    assert.equal(intervals[0].delay, 30000);
    assert.equal(button.href, 'meeting.html');
  });
}

test('meeting buttons stay enabled when the surrounding dashboard service is unavailable', async () => {
  const [manager, store] = await Promise.all([
    readFile(path.join(projectRoot, 'umukomite.html'), 'utf8'),
    readFile(path.join(projectRoot, 'store.html'), 'utf8')
  ]);
  assert.match(manager, /<a class="primary-button nav-action-link" id="startMeetingButton" href="meeting.html"/);
  assert.match(store, /<a class="input-button" id="start-meeting-button" href="meeting.html"/);
});
