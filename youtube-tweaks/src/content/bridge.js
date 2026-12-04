// Isolated-world content script.
// Reads settings from extension storage and hands them to the MAIN-world scripts
// (page.js and, in Firefox, ad-page.js), which cannot use extension APIs themselves.
//
// Hand-off works two ways:
//  1. A copy is cached in youtube.com's localStorage, so MAIN-world scripts can read it
//     synchronously at document_start, before YouTube builds the page.
//  2. A "ytt:settings" DOM event delivers live changes made in the popup.
(() => {
  const CACHE_KEY = 'ytt-settings';
  const listeners = [];

  YTT.settings = YTT.normalize();
  YTT.onSettings = (fn) => {
    listeners.push(fn);
    fn(YTT.settings);
  };

  function publish(settings) {
    YTT.settings = settings;
    const json = JSON.stringify(settings);
    try { localStorage.setItem(CACHE_KEY, json); } catch { /* storage disabled */ }
    document.dispatchEvent(new CustomEvent('ytt:settings', { detail: json }));
    for (const fn of listeners) {
      try { fn(settings); } catch (e) { console.error('[YouTube Tweaks]', e); }
    }
  }

  async function load() {
    const stored = await chrome.storage.local.get(null);
    publish(YTT.normalize(stored));
  }

  chrome.storage.onChanged.addListener((_changes, area) => {
    if (area === 'local') load();
  });

  load();
})();
