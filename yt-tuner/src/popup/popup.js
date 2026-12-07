// Popup: every control saves to chrome.storage.local straight away.
// The YouTube tab picks up the change through bridge.js, so no reload is needed
// (except for ad blocking, which has to be active before YouTube's scripts run).
(() => {
  'use strict';

  const YT_ORIGIN = { origins: ['https://www.youtube.com/*', 'https://returnyoutubedislikeapi.com/*'] };
  const inputs = [...document.querySelectorAll('[data-key]')];
  const hasAdblock = (chrome.runtime.getManifest().content_scripts || [])
    .some((cs) => (cs.js || []).some((file) => file.startsWith('adblock/')));
  let settings = YTT.normalize();

  function render() {
    for (const input of inputs) {
      const key = input.dataset.key;
      if (input.type === 'checkbox') {
        input.checked = settings[key];
      } else {
        const limits = YTT.LIMITS[key];
        Object.assign(input, { min: limits.min, max: limits.max, step: limits.step });
        input.value = settings[key];
        showValue(input);
      }
    }
    document.body.classList.toggle('off', !settings.enabled);
    for (const row of document.querySelectorAll('[data-depends]')) {
      row.classList.toggle('disabled', !settings[row.dataset.depends]);
    }
  }

  function showValue(input) {
    const out = document.querySelector(`output[data-for="${input.dataset.key}"]`);
    if (out) out.textContent = input.value + (out.dataset.suffix || '');
  }

  // Save slider changes at most every 120 ms while dragging, so YouTube keeps up.
  const pending = {};
  let timer = null;
  function save(key, value) {
    settings[key] = value;
    pending[key] = value;
    clearTimeout(timer);
    timer = setTimeout(() => {
      chrome.storage.local.set({ ...pending });
      for (const k of Object.keys(pending)) delete pending[k];
    }, 120);
  }

  for (const input of inputs) {
    const key = input.dataset.key;
    input.addEventListener('input', () => {
      if (input.type === 'checkbox') {
        save(key, input.checked);
        if (key === 'adblock' || key === 'enabled') document.getElementById('adblock-hint').hidden = false;
        render();
      } else {
        showValue(input);
        save(key, Number(input.value));
      }
    });
  }

  document.getElementById('reset').addEventListener('click', async () => {
    const adblockBefore = settings.adblock && settings.enabled;
    await chrome.storage.local.clear();
    settings = YTT.normalize();
    if ((settings.adblock && settings.enabled) !== adblockBefore) document.getElementById('adblock-hint').hidden = false;
    render();
  });

  // Firefox can leave host permissions off until the user allows them; offer a button.
  async function checkPermission() {
    if (!chrome.permissions?.contains) return;
    const granted = await chrome.permissions.contains(YT_ORIGIN);
    document.getElementById('permission').hidden = granted;
  }
  document.getElementById('grant').addEventListener('click', async () => {
    await chrome.permissions.request(YT_ORIGIN);
    checkPermission();
  });

  document.getElementById('adblock-section').hidden = !hasAdblock;

  chrome.storage.local.get(null).then((stored) => {
    settings = YTT.normalize(stored);
    render();
  });
  render();
  checkPermission();
})();
