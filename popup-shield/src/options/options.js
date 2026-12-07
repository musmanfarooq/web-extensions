'use strict';

const api = typeof browser !== 'undefined' ? browser : chrome;
const $ = (id) => document.getElementById(id);
const send = (msg) => api.runtime.sendMessage(msg);
// http(s) sites only: '<all_urls>' would also demand file:// access.
const ALL_SITES = { origins: ['*://*/*'] };
// Shown inside the toolbar panel (popup.html) rather than in its own tab.
const EMBEDDED = document.documentElement.classList.contains('embed');

let state = { settings: {}, allowlist: [], stats: {} };

async function load() {
  const data = await api.storage.local.get(['settings', 'allowlist', 'stats']);
  state = {
    settings: { enabled: true, showToast: true, strictMode: false, blockRedirects: false, ...(data.settings || {}) },
    allowlist: data.allowlist || [],
    stats: data.stats || { totalBlocked: 0, since: Date.now() },
  };
}

function render() {
  for (const el of document.querySelectorAll('[data-setting]')) {
    el.checked = !!state.settings[el.dataset.setting];
  }

  const filter = $('filter').value.trim().toLowerCase();
  const list = $('allowList');
  list.replaceChildren();
  const shown = state.allowlist.filter((d) => !filter || d.includes(filter));
  for (const domain of shown) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'domain';
    name.textContent = domain;
    const rm = document.createElement('button');
    rm.className = 'remove';
    rm.type = 'button';
    rm.textContent = 'Remove';
    rm.setAttribute('aria-label', 'Remove ' + domain);
    rm.addEventListener('click', () => send({ type: 'removeAllow', domain }));
    li.append(name, rm);
    list.append(li);
  }
  const n = state.allowlist.length;
  $('allowCount').textContent = n ? '(' + n + ')' : '';
  $('allowEmpty').hidden = n > 0;
  $('filter').hidden = n < 8;
  $('clearAllow').hidden = n === 0;
  $('exportBtn').disabled = n === 0;

  $('totalBlocked').textContent = (state.stats.totalBlocked || 0).toLocaleString();
  $('since').textContent = state.stats.since
    ? 'since ' + new Date(state.stats.since).toLocaleDateString()
    : '';
}

function flash(el, text, ms = 2500) {
  el.textContent = text;
  el.hidden = false;
  clearTimeout(el._t);
  el._t = setTimeout(() => (el.hidden = true), ms);
}

async function checkPermission() {
  const granted = await api.permissions.contains(ALL_SITES);
  $('permissionBanner').hidden = granted;
}

async function renderShortcuts() {
  const ul = $('shortcuts');
  ul.replaceChildren();
  const labels = {
    _execute_action: 'Open the Popup Shield panel',
    'toggle-site': 'Allow / block popups on the current site (reloads the tab)',
  };
  const commands = await api.commands.getAll();
  for (const c of commands) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = labels[c.name] || c.description || c.name;
    const key = document.createElement('kbd');
    key.textContent = c.shortcut || 'not set';
    li.append(label, key);
    ul.append(li);
  }
  const hint = $('shortcutHint');
  if (api.runtime.getURL('').startsWith('chrome-extension:')) {
    // Chrome, Edge, Brave...
    hint.replaceChildren('Change shortcuts at ');
    const a = document.createElement('a');
    a.href = '#';
    a.textContent = 'chrome://extensions/shortcuts';
    a.addEventListener('click', (e) => {
      e.preventDefault();
      api.tabs.create({ url: 'chrome://extensions/shortcuts' });
    });
    hint.append(a, '.');
  } else if (typeof api.commands.openShortcutSettings === 'function') {
    hint.replaceChildren();
    const a = document.createElement('a');
    a.href = '#';
    a.textContent = 'Change keyboard shortcuts';
    a.addEventListener('click', (e) => {
      e.preventDefault();
      api.commands.openShortcutSettings();
    });
    hint.append(a);
  } else {
    hint.textContent =
      'Change shortcuts in about:addons → gear icon (⚙) → Manage Extension Shortcuts.';
  }
}

function parseImport(text) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const json = JSON.parse(trimmed);
    const arr = Array.isArray(json) ? json : json.allowlist;
    if (!Array.isArray(arr)) throw new Error('No "allowlist" array found in the file.');
    return arr.filter((x) => typeof x === 'string');
  }
  return trimmed
    .split(/[\r\n,]+/)
    .map((l) => l.replace(/#.*$/, '').trim())
    .filter(Boolean);
}

async function init() {
  await load();
  render();
  checkPermission();
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.remove('preload')));
  renderShortcuts();

  for (const el of document.querySelectorAll('[data-setting]')) {
    el.addEventListener('change', () =>
      send({ type: 'setSetting', key: el.dataset.setting, value: el.checked })
    );
  }

  $('grantPermission').addEventListener('click', async () => {
    await api.permissions.request(ALL_SITES).catch(() => false);
    checkPermission();
  });

  $('addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const raw = $('addInput').value;
    const domain = Sites.normalizeDomain(raw);
    if (!domain) {
      flash($('addError'), 'That doesn\'t look like a website. Try something like "example.com".');
      return;
    }
    $('addError').hidden = true;
    await send({ type: 'addAllow', domain });
    $('addInput').value = '';
  });

  $('filter').addEventListener('input', render);

  $('clearAllow').addEventListener('click', async () => {
    if (!confirm('Remove all ' + state.allowlist.length + ' allowed sites?')) return;
    await send({ type: 'replaceAllowlist', list: [] });
  });

  $('exportBtn').addEventListener('click', () => {
    const payload = {
      app: 'popup-shield',
      version: 1,
      exported: new Date().toISOString(),
      allowlist: state.allowlist,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'popup-shield-allowlist.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  $('importBtn').addEventListener('click', () => {
    // A file picker would close the toolbar panel (focus leaves it), so from
    // the panel, import in a full tab instead.
    if (EMBEDDED) {
      api.tabs.create({ url: api.runtime.getURL('options/options.html#import') });
      return;
    }
    $('importFile').click();
  });
  if (!EMBEDDED && location.hash === '#import') {
    $('allowedSites').scrollIntoView({ block: 'start' });
    $('importBtn').focus();
  }
  $('importFile').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const entries = parseImport(await file.text());
      const valid = entries.map(Sites.normalizeDomain).filter(Boolean);
      const merged = [...new Set([...state.allowlist, ...valid])];
      const added = merged.length - state.allowlist.length;
      await send({ type: 'replaceAllowlist', list: merged });
      const skipped = entries.length - valid.length;
      flash(
        $('importMsg'),
        'Imported ' + added + ' new site' + (added === 1 ? '' : 's') + (skipped ? ' (' + skipped + ' invalid skipped)' : '') + '.',
        4000
      );
    } catch (err) {
      flash($('addError'), 'Could not import: ' + err.message, 4000);
    }
  });

  $('clearHistory').addEventListener('click', async () => {
    await send({ type: 'clearHistory' });
    flash($('historyMsg'), 'History cleared.');
  });

  $('resetStats').addEventListener('click', () => send({ type: 'resetStats' }));

  api.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'local') return;
    await load();
    render();
  });
  api.permissions.onAdded.addListener(checkPermission);
  api.permissions.onRemoved.addListener(checkPermission);
}

init();
