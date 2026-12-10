// Options page: global settings plus the per-website rules.
// A website rule only stores the options the user changed; "Use global" removes the override.
(() => {
  'use strict';

  const ALL_SITES = { origins: ['<all_urls>'] };
  const $ = (id) => document.getElementById(id);
  let settings = NT.normalize();

  const COOKIE_LABELS = {
    'allow-all': 'Accept all cookies',
    'block-third-party': 'Block third-party cookies',
    'block-all': 'Block all cookies'
  };
  const SITE_FIELDS = [
    { key: 'blockTracking', label: 'Block trackers', options: [['on', 'Block'], ['off', 'Allow']] },
    { key: 'blockFingerprinting', label: 'Block fingerprinting', options: [['on', 'Block'], ['off', 'Allow']] },
    { key: 'cookies', label: 'Cookies', options: NT.COOKIE_MODES.map((m) => [m, COOKIE_LABELS[m]]) }
  ];

  const save = () => chrome.storage.local.set({ settings });

  function renderGlobal() {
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
  }

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  function globalLabel(key) {
    const v = settings.global[key];
    return key === 'cookies' ? COOKIE_LABELS[v] : v ? 'Block' : 'Allow';
  }

  function siteCard(host) {
    const rule = settings.sites[host];
    const remove = el('button', { type: 'button', className: 'danger', textContent: 'Remove' });
    remove.addEventListener('click', () => {
      delete settings.sites[host];
      save();
      renderSites();
    });
    const grid = el('div', { className: 'site-grid' });

    for (const field of SITE_FIELDS) {
      const select = el('select', { ariaLabel: `${field.label} on ${host}` });
      select.append(el('option', { value: '', textContent: `Use global (${globalLabel(field.key)})` }));
      for (const [value, text] of field.options) select.append(el('option', { value, textContent: text }));
      const current = rule[field.key];
      select.value = current === undefined ? '' : typeof current === 'boolean' ? (current ? 'on' : 'off') : current;
      select.addEventListener('change', () => {
        if (select.value === '') delete rule[field.key];
        else rule[field.key] = field.key === 'cookies' ? select.value : select.value === 'on';
        save();
      });
      grid.append(el('span', { textContent: field.label }), select);
    }

    return el('div', { className: 'site', id: 'site-' + host },
      el('div', { className: 'site-head' }, el('strong', { textContent: host }), remove),
      grid
    );
  }

  function renderSites() {
    const hosts = Object.keys(settings.sites).sort();
    $('sites').replaceChildren(...hosts.map(siteCard));
    $('no-sites').hidden = hosts.length > 0;
  }

  function showError(message) {
    $('add-error').textContent = message || '';
    $('add-error').hidden = !message;
  }

  function addSite(input) {
    const host = NT.normalizeHost(input);
    if (!host) return showError('That does not look like a website address.');
    showError('');
    if (!settings.sites[host]) {
      settings.sites[host] = {};
      save();
      renderSites();
    }
    const card = $('site-' + host);
    card?.scrollIntoView({ block: 'center' });
    card?.classList.add('flash');
    setTimeout(() => card?.classList.remove('flash'), 1500);
  }

  // Global controls
  $('enabled').addEventListener('change', (e) => { settings.enabled = e.target.checked; save(); renderGlobal(); });
  for (const key of ['blockTracking', 'blockFingerprinting']) {
    $(key).addEventListener('change', (e) => { settings.global[key] = e.target.checked; save(); renderSites(); });
  }
  for (const radio of document.querySelectorAll('input[name="cookies"]')) {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      settings.global.cookies = radio.value;
      save();
      renderSites();
    });
  }

  $('add-form').addEventListener('submit', (e) => {
    e.preventDefault();
    addSite($('add-host').value);
    if (!$('add-error').hidden) return;
    $('add-host').value = '';
  });

  $('reset').addEventListener('click', () => {
    if (!confirm('Reset all Ghostly settings and remove every website rule?')) return;
    settings = NT.normalize();
    save();
    renderGlobal();
    renderSites();
  });

  async function checkPermission() {
    if (!chrome.permissions?.contains) return;
    $('permission').hidden = await chrome.permissions.contains(ALL_SITES);
  }
  $('grant').addEventListener('click', async () => {
    await chrome.permissions.request(ALL_SITES);
    checkPermission();
  });

  // Keep this page in step if the popup changes something while it is open.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    const next = NT.normalize(changes.settings.newValue);
    if (JSON.stringify(next) === JSON.stringify(settings)) return;
    settings = next;
    renderGlobal();
    renderSites();
  });

  chrome.storage.local.get('settings').then((stored) => {
    settings = NT.normalize(stored.settings);
    renderGlobal();
    renderSites();
    // The popup links here with #site=example.com to start a rule for the current site.
    const wanted = new URLSearchParams(location.hash.slice(1)).get('site');
    if (wanted) addSite(wanted);
  });
  renderGlobal();
  renderSites();
  checkPermission();
})();
