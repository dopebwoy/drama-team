let deferredInstallPrompt = null;
let appWasInstalled = false;
let installGuide;

const installStyle = document.createElement('style');
installStyle.textContent = `
  [data-pwa-install][hidden] { display: none !important; }
  #dtmInstallGuide { width: min(92vw, 460px); max-width: 460px; max-height: min(86vh, 680px); overflow: auto; padding: 26px; border: 1px solid #79663f; border-radius: 18px; background: #151a21; color: #f3efe7; box-shadow: 0 24px 70px #000b; font: 16px/1.55 system-ui, sans-serif; }
  #dtmInstallGuide::backdrop { background: #05070bd9; backdrop-filter: blur(4px); }
  #dtmInstallGuide h2 { margin: 0 36px 8px 0; color: #e6c989; font-size: 1.35rem; }
  #dtmInstallGuide p { margin: 0 0 14px; color: #c4cbd3; }
  #dtmInstallGuide ol { margin: 0; padding-inline-start: 1.8rem; list-style-position: outside; }
  #dtmInstallGuide li { margin: 0; padding-inline-start: .3rem; line-height: 1.55; }
  #dtmInstallGuide li + li { margin-top: 12px; }
  #dtmInstallGuide li::marker { color: #e6c989; font-weight: 800; }
  #dtmInstallGuide .dtm-install-actions { display: grid; gap: 10px; margin-top: 20px; }
  #dtmInstallGuide .dtm-install-action { display: block; width: 100%; margin: 0; padding: 12px 16px; border: 1px solid #e6c989; border-radius: 10px; background: #e6c989; color: #17130d; font: 700 1rem system-ui, sans-serif; text-align: center; text-decoration: none; cursor: pointer; }
  #dtmInstallGuide .dtm-install-action-secondary { border-color: #79663f; background: rgba(230, 201, 137, .1); color: #f4ddb0; }
  #dtmInstallGuide .dtm-install-close { margin-top: 14px; border: 0; background: transparent; color: #c4cbd3; text-decoration: underline; text-underline-offset: 3px; }
`;
(document.head || document.documentElement).append(installStyle);

function isStandaloneApp() {
  return Boolean(window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true);
}

function hasInstalledApp() {
  try { return appWasInstalled || localStorage.getItem('dtm_pwa_installed') === 'true'; }
  catch { return appWasInstalled; }
}

function refreshInstallButtons() {
  const shouldHide = isStandaloneApp() || hasInstalledApp();
  document.querySelectorAll('[data-pwa-install]').forEach(button => { button.hidden = shouldHide; });
}

const INSTALLERS = {
  android: { href: '/downloads/Drama%20Team%20family.apk', filename: 'Drama Team family.apk' },
  windows: { href: '/downloads/Drama-Team-Setup.exe', filename: 'Drama-Team-Setup.exe' }
};

function getInstallPlatform() {
  const ua = navigator.userAgent || '';
  const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const isWindows = /Windows/i.test(ua) || /^Win/i.test(navigator.platform || '');
  return { isIOS, isAndroid, isWindows, ua };
}

function browserInstallGuide() {
  const { isIOS, ua } = getInstallPlatform();
  const isSafari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|Chrome|Chromium|OPiOS|Android/i.test(ua);
  const isInApp = /WhatsApp|Instagram|FBAN|FBAV|Line\/|TikTok|Snapchat|MicroMessenger|;\s*wv\)/i.test(ua);

  if (isInApp) return {
    message: 'This page is open inside an app browser. Open it in Chrome or Safari to install the app.',
    steps: ['Open this page in Chrome (Android) or Safari (iPhone or iPad).', 'Choose Install or Add to Home Screen from the browser menu.']
  };
  if (isIOS && isSafari) return {
    message: 'Add Drama Team Family to your Home Screen for a portable app experience.',
    steps: ['Tap the Share button ⎋ in Safari.', 'Tap “Add to Home Screen”.']
  };
  if (isIOS) return {
    message: 'To add the app on iPhone or iPad, open this page in Safari.',
    steps: ['Open this page in Safari.', 'Tap the Share button ⎋, then tap “Add to Home Screen”.']
  };
  return {
    message: 'If the install prompt is not available in this browser, open this page in Chrome, Edge, or Safari.',
    steps: ['Open the browser menu.', 'Choose Install App or Add to Home Screen.']
  };
}

function ensureInstallModal() {
  if (!installGuide) {
    installGuide = document.createElement('dialog');
    installGuide.id = 'dtmInstallGuide';
    installGuide.setAttribute('aria-labelledby', 'dtmInstallGuideTitle');
    const title = document.createElement('h2');
    title.id = 'dtmInstallGuideTitle';
    const message = document.createElement('p');
    message.id = 'dtmInstallGuideMessage';
    const steps = document.createElement('ol');
    steps.id = 'dtmInstallGuideSteps';
    const actions = document.createElement('div');
    actions.className = 'dtm-install-actions';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'dtm-install-close';
    close.textContent = 'Close';
    close.addEventListener('click', () => installGuide.close());
    installGuide.addEventListener('click', event => { if (event.target === installGuide) installGuide.close(); });
    installGuide.append(title, message, steps, actions, close);
    installGuide._title = title;
    installGuide._message = message;
    installGuide._steps = steps;
    installGuide._actions = actions;
    installGuide._close = close;
    document.body.append(installGuide);
  }
  return installGuide;
}

function showInstallModal({ title = 'Install Drama Team Family', message, steps = [], actions = [] }) {
  const modal = ensureInstallModal();
  modal._title.textContent = title;
  modal._message.textContent = message;
  modal._steps.replaceChildren(...steps.map(text => {
    const item = document.createElement('li');
    item.textContent = text;
    return item;
  }));
  modal._actions.replaceChildren(...actions.map(action => {
    const element = document.createElement(action.href ? 'a' : 'button');
    element.className = `dtm-install-action${action.secondary ? ' dtm-install-action-secondary' : ''}`;
    element.textContent = action.label;
    if (action.href) {
      element.href = action.href;
      element.download = action.download;
    } else {
      element.type = 'button';
      element.addEventListener('click', action.onClick);
    }
    return element;
  }));
  modal.showModal();
  return modal;
}

function showInstallGuide() {
  const guide = browserInstallGuide();
  return showInstallModal({
    title: 'Install Drama Team Family',
    message: guide.message,
    steps: guide.steps
  });
}

function triggerInstallerDownload(installer) {
  const link = document.createElement('a');
  link.href = installer.href;
  link.download = installer.filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}

function runDeferredInstallPrompt() {
  if (!deferredInstallPrompt) return Promise.resolve(false);
  const promptEvent = deferredInstallPrompt;
  deferredInstallPrompt = null;
  let promptResult;
  try {
    promptResult = promptEvent.prompt();
  } catch (error) {
    console.warn('Could not open the native app install prompt:', error);
    return Promise.resolve(false);
  }
  return Promise.resolve(promptResult)
    .then(() => promptEvent.userChoice)
    .then(choice => {
      if (choice?.outcome === 'accepted') {
        appWasInstalled = true;
        try { localStorage.setItem('dtm_pwa_installed', 'true'); } catch { /* The install event still hides the current page button. */ }
        refreshInstallButtons();
      }
      return choice?.outcome === 'accepted';
    })
    .catch(error => {
      console.warn('Could not read the native app install choice:', error);
      return false;
    });
}

function installApp() {
  const { isAndroid, isIOS, isWindows } = getInstallPlatform();

  if (isIOS) return showInstallGuide();

  if (isAndroid) {
    if (deferredInstallPrompt) {
      const prompt = runDeferredInstallPrompt();
      showInstallModal({
        title: 'Install on Android',
        message: 'The browser install prompt is opening. You can also download the Android APK directly.',
        actions: [{
          label: 'Download Android APK directly',
          href: INSTALLERS.android.href,
          download: INSTALLERS.android.filename,
          secondary: true
        }]
      });
      return prompt;
    }

    triggerInstallerDownload(INSTALLERS.android);
    return showInstallModal({
      title: 'Android APK download started',
      message: 'Your Android installer download has started. If Android prompts you, allow this browser to install apps, then open the downloaded APK.',
      steps: ['Open the downloaded “Drama Team family.apk” file to install the app.'],
      actions: [{
        label: 'Download Android APK',
        href: INSTALLERS.android.href,
        download: INSTALLERS.android.filename
      }]
    });
  }

  if (isWindows) {
    triggerInstallerDownload(INSTALLERS.windows);
    const actions = [{
      label: 'Download Windows Installer (.exe)',
      href: INSTALLERS.windows.href,
      download: INSTALLERS.windows.filename
    }];
    if (deferredInstallPrompt) {
      actions.push({
        label: 'Install as a browser app',
        secondary: true,
        onClick: () => {
          installGuide.close();
          void runDeferredInstallPrompt();
        }
      });
    }
    return showInstallModal({
      title: 'Windows installer download started',
      message: 'Your Windows installer download has started.',
      steps: ['Open “Drama-Team-Setup.exe” from your downloads to install the app.'],
      actions
    });
  }

  if (deferredInstallPrompt) return runDeferredInstallPrompt();
  return showInstallGuide();
}

function initializeInstallButtons() {
  document.querySelectorAll('[data-pwa-install]').forEach(button => {
    button.addEventListener('click', installApp);
  });
  refreshInstallButtons();
}

window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  deferredInstallPrompt = event;
  refreshInstallButtons();
});

window.addEventListener('appinstalled', () => {
  appWasInstalled = true;
  try { localStorage.setItem('dtm_pwa_installed', 'true'); } catch { /* Keep the in-memory installed state. */ }
  deferredInstallPrompt = null;
  refreshInstallButtons();
});

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initializeInstallButtons, { once: true });
else initializeInstallButtons();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(error => {
      console.warn('Could not register the Drama Team app worker:', error);
    });
  });
}

function addCalendarMonths(date, months) {
  const nextDate = new Date(date);
  const originalDay = nextDate.getDate();
  nextDate.setDate(1);
  nextDate.setMonth(nextDate.getMonth() + months);
  const lastDay = new Date(nextDate.getFullYear(), nextDate.getMonth() + 1, 0).getDate();
  nextDate.setDate(Math.min(originalDay, lastDay));
  return nextDate;
}

function showSiteVisitReminder() {
  const reminderKey = 'dtm_next_site_visit_reminder_at';
  const now = new Date();

  try {
    if (localStorage.getItem('dtm_push_reminders_enabled') === 'true') return;

    const nextReminderAt = Number(localStorage.getItem(reminderKey));
    if (!nextReminderAt) {
      localStorage.setItem(reminderKey, String(addCalendarMonths(now, 3).getTime()));
      return;
    }
    if (now.getTime() < nextReminderAt) return;

    localStorage.setItem(reminderKey, String(addCalendarMonths(now, 3).getTime()));
  } catch (error) {
    console.warn('Could not schedule the site visit reminder:', error);
    return;
  }

  const reminder = document.createElement('aside');
  reminder.setAttribute('role', 'status');
  reminder.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:1200;width:min(520px,94vw);display:flex;align-items:center;gap:14px;padding:14px 16px;border:1px solid #3d6951;border-radius:12px;background:#14221a;color:#f3fff7;box-shadow:0 8px 28px rgba(0,0,0,.45);font:14px/1.4 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;';

  const message = document.createElement('span');
  message.textContent = 'There may be something new on the Drama Team Family website. Come and have a look!';

  const galleryLink = document.createElement('a');
  galleryLink.href = '/index.html';
  galleryLink.textContent = 'Visit';
  galleryLink.style.cssText = 'flex:0 0 auto;color:#d7f5df;font-weight:700;';

  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', 'Dismiss reminder');
  closeButton.textContent = '×';
  closeButton.style.cssText = 'flex:0 0 auto;margin-left:auto;border:0;background:transparent;color:#f3fff7;font-size:22px;line-height:1;cursor:pointer;';
  closeButton.addEventListener('click', () => reminder.remove());

  reminder.append(message, galleryLink, closeButton);
  document.body.appendChild(reminder);
}

window.addEventListener('DOMContentLoaded', showSiteVisitReminder, { once: true });
