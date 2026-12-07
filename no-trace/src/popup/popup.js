// Popup: the global controls save straight to chrome.storage.local.
// The background script reacts to the change; no reload of this popup is needed.
(() => {
  'use strict';

  const ALL_SITES = { origins: ['<all_urls>'] };
  const $ = (id) => document.getElementById(id);
  let settings = NT.normalize();
  let host = '';

  const save = () => chrome.storage.local.set({ settings });

  function render() {
    document.body.classList.toggle('off', !settings.enabled);
    $('enabled').checked = settings.enabled;
    const status = NT.STATUS[settings.enabled ? 'on' : 'off'];
    $('status-title').textContent = status.title;
    $('status-sub').textContent = status.sub;
    $('blockTracking').checked = settings.global.blockTracking;
    $('blockFingerprinting').checked = settings.global.blockFingerprinting;
    for (const radio of document.querySelectorAll('input[name="cookies"]')) {
      radio.checked = radio.value === settings.global.cookies;
    }

    $('site-section').hidden = !host;
    if (host) {
      const rule = NT.matchingSites(settings, host)[0];
      $('site-name').textContent = host;
      $('site-state').textContent = rule
        ? `Custom settings${rule === host ? '' : ' (from ' + rule + ')'}`
        : 'Using the settings above';
      $('site-edit').textContent = rule ? 'Edit' : 'Customize';
    }
  }

  function changed() {
    $('reload-hint').hidden = false;
    save();
    render();
  }

  $('enabled').addEventListener('change', (e) => { settings.enabled = e.target.checked; changed(); });
  for (const key of ['blockTracking', 'blockFingerprinting']) {
    $(key).addEventListener('change', (e) => { settings.global[key] = e.target.checked; changed(); });
  }
  for (const radio of document.querySelectorAll('input[name="cookies"]')) {
    radio.addEventListener('change', () => { if (radio.checked) { settings.global.cookies = radio.value; changed(); } });
  }

  // Settings open inside the panel (an embedded, compact copy of the options page).
  function showSettings(hash = '') {
    const frame = $('settingsFrame');
    const src = '../options/options.html?embed' + hash;
    // Loaded on first use only, so opening the popup stays instant.
    if (frame.getAttribute('src') !== src) frame.setAttribute('src', src);
    $('mainView').hidden = true;
    $('settingsView').hidden = false;
  }
  function showMain() {
    $('settingsView').hidden = true;
    $('mainView').hidden = false;
    $('mainView').classList.add('from-settings');
  }

  $('site-edit').addEventListener('click', () => {
    const rule = NT.matchingSites(settings, host)[0];
    showSettings('#site=' + encodeURIComponent(rule || host));
  });
  $('open-options').addEventListener('click', () => showSettings());
  $('backBtn').addEventListener('click', showMain);
  $('optionsTab').addEventListener('click', () => { chrome.runtime.openOptionsPage(); window.close(); });

  // Keep the popup in step when the embedded settings change something.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    settings = NT.normalize(changes.settings.newValue);
    render();
  });

  // Firefox leaves host permissions off until the user allows them; offer a button.
  async function checkPermission() {
    if (!chrome.permissions?.contains) return;
    $('permission').hidden = await chrome.permissions.contains(ALL_SITES);
  }
  $('grant').addEventListener('click', async () => {
    await chrome.permissions.request(ALL_SITES);
    checkPermission();
  });

  chrome.storage.local.get('settings').then((stored) => {
    settings = NT.normalize(stored.settings);
    render();
  });
  chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    host = NT.hostOf(tab?.url);
    render();
    if (tab?.id != null && host) {
      chrome.runtime.sendMessage({ type: 'nt:count', tabId: tab.id }).then((r) => {
        $('count-n').textContent = r?.count || 0;
        $('count').hidden = false;
      }).catch(() => {});
    }
  }).catch(() => {});
  render();
  checkPermission();
})();
