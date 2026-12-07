// Isolated-world content script. The page-world script (fingerprint.js) cannot read
// extension storage, so this relays the per-page configuration from the background script.
(() => {
  'use strict';
  const EV_CFG = '__nt_cfg_7c1e';
  const EV_READY = '__nt_ready_7c1e';
  const EV_HIT = '__nt_hit_7c1e';

  async function push() {
    try {
      const cfg = await chrome.runtime.sendMessage({ type: 'nt:config' });
      if (cfg) window.dispatchEvent(new CustomEvent(EV_CFG, { detail: JSON.stringify(cfg) }));
    } catch {
      /* extension was reloaded or is starting up */
    }
  }

  // The page script reports each kind of blocked fingerprinting/cookie access once.
  window.addEventListener(EV_HIT, (e) => {
    if (typeof e.detail === 'string') chrome.runtime.sendMessage({ type: 'nt:hit', kind: e.detail.slice(0, 20) }).catch(() => {});
  });

  window.addEventListener(EV_READY, push); // page script loaded after us
  push();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) push();
  });
})();
