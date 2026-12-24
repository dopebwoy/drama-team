(() => {
  // Pages can start fetching from inline scripts before deferred guard.js runs.
  // Keep the API URL resolver available as soon as this head script executes.
  window.getApiUrl = window.getApiUrl || function(path) {
    const isLiveServer = typeof location !== 'undefined'
      && location.port === '5500'
      && ['localhost', '127.0.0.1'].includes(location.hostname);
    if (!isLiveServer || path == null) return path;
    const inputUrl = path instanceof Request ? path.url : path instanceof URL ? path.href : String(path);
    try {
      const url = new URL(inputUrl, location.href);
      const isLiveServerOrigin = ['http://localhost:5500', 'http://127.0.0.1:5500'].includes(url.origin);
      if (!isLiveServerOrigin || !url.pathname.startsWith('/.netlify/functions/')) return path;
      return `http://127.0.0.1:8888${url.pathname}${url.search}${url.hash}`;
    } catch {
      return path;
    }
  };
  const key = 'dtf_theme';
  let theme = 'dark';
  try {
    const saved = localStorage.getItem(key);
    if (saved === 'light' || saved === 'dark') theme = saved;
  } catch { /* Keep the default dark theme when storage is unavailable. */ }

  const applyTheme = (value, persist = true) => {
    theme = value === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.dtfTheme = theme;
    document.documentElement.style.colorScheme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#0d1510' : '#f3f7f4');
    if (persist) try { localStorage.setItem(key, theme); } catch { /* Theme remains active for this page. */ }
    const toggle = document.getElementById('dtfThemeToggle');
    if (toggle) {
      const next = theme === 'dark' ? 'light' : 'dark';
      toggle.textContent = next === 'light' ? '☀️ Light mode' : '🌙 Dark mode';
      toggle.setAttribute('aria-label', `Switch to ${next} mode`);
      toggle.setAttribute('aria-pressed', String(theme === 'light'));
    }
  };

  applyTheme(theme);
  window.dtfSetTheme = applyTheme;
  window.dtfGetTheme = () => theme;
  window.addEventListener('storage', event => {
    if (event.key === key) applyTheme(event.newValue, false);
  });

  document.addEventListener('DOMContentLoaded', () => {
    applyTheme(theme, false);
    const toggle = document.getElementById('dtfThemeToggle');
    if (!toggle) return;
    toggle.addEventListener('click', () => applyTheme(theme === 'dark' ? 'light' : 'dark'));
  }, { once: true });
})();
