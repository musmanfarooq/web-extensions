'use strict';

const api = typeof browser !== 'undefined' ? browser : chrome;
const HISTORY_LIMIT = 10;
const $ = (id) => document.getElementById(id);

let tab = null;
let state = { settings: {}, allowlist: [], history: [], stats: {} };
let changedSiteThisSession = false;

const send = (msg) => api.runtime.sendMessage(msg);

function timeAgo(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return m + ' min ago';
  const h = Math.round(m / 60);
  if (h < 24) return h + ' h ago';
  const d = Math.round(h / 24);
  if (d < 7) return d + ' d ago';
  return new Date(ts).toLocaleDateString();
}

const KIND_TEXT = {
  'window.open': 'script popup',
  'scripted-link': 'pop-under link',
  link: 'new-tab link',
  'new-tab': 'new tab',
  redirect: 'auto-redirect',
};

async function load() {
  const data = await api.storage.local.get(['settings', 'allowlist', 'history', 'stats']);
  state = {
    settings: { enabled: true, showToast: true, strictMode: false, blockRedirects: false, ...(data.settings || {}) },
    allowlist: data.allowlist || [],
    history: data.history || [],
    stats: data.stats || { totalBlocked: 0 },
  };
}

async function render() {
  const { settings, allowlist, history, stats } = state;
  document.body.classList.toggle('paused', !settings.enabled);
  $('enabled').checked = !!settings.enabled;

  // Current site card
  const url = (tab && tab.url) || '';
  const web = Sites.isWebUrl(url);
  const entry = web ? Sites.findAllowEntry(url, allowlist) : null;
  const status = $('siteStatus');
  const toggle = $('toggleSite');
  $('siteName').textContent = web ? Sites.siteOf(url) : 'This page';
  $('siteName').title = web ? Sites.hostOf(url) : '';
  status.className = 'site-status';
  toggle.hidden = !web;
  toggle.classList.remove('secondary');

  if (!web) {
    status.textContent = "Browser pages can't open popups";
    toggle.textContent = 'Allow popups on this site';
  } else if (entry) {
    status.classList.add('allowed');
    status.textContent =
      entry === Sites.siteOf(url) ? 'Popups allowed (on your allowlist)' : 'Popups allowed via ' + entry;
    toggle.textContent = entry === Sites.siteOf(url) ? 'Block popups on this site' : 'Remove ' + entry + ' from allowlist';
  } else if (!settings.enabled) {
    status.textContent = 'Protection is paused everywhere';
    toggle.textContent = 'Allow popups on this site';
    toggle.classList.add('secondary');
  } else {
    status.classList.add('on');
    status.textContent = 'Blocking popups';
    toggle.textContent = 'Allow popups on this site';
    toggle.classList.add('secondary');
  }
  $('reload').hidden = !(changedSiteThisSession && web);

  if (tab) {
    const { count } = (await send({ type: 'getTabCount', tabId: tab.id })) || { count: 0 };
    $('tabCount').textContent = count;
  }

  // History
  const list = $('historyList');
  list.replaceChildren();
  const tpl = $('historyItem');
  for (const item of history.slice(0, HISTORY_LIMIT)) {
    const li = tpl.content.firstElementChild.cloneNode(true);
    const urlEl = li.querySelector('.item-url');
    let host = '';
    let rest = item.url;
    try {
      const u = new URL(item.url);
      host = u.host;
      rest = (u.pathname === '/' ? '' : u.pathname) + u.search;
    } catch (_) {}
    const b = document.createElement('b');
    b.textContent = host || item.url;
    const span = document.createElement('span');
    span.className = 'path';
    span.textContent = host ? rest : '';
    urlEl.append(b, span);
    urlEl.title = item.url;

    const from = item.sourceUrl ? Sites.siteOf(item.sourceUrl) : '';
    li.querySelector('.item-meta').textContent = [
      from && 'from ' + from,
      KIND_TEXT[item.kind] || 'popup',
      timeAgo(item.time),
    ]
      .filter(Boolean)
      .join(' · ');
    li.querySelector('.item-meta').title = item.sourceTitle || item.sourceUrl || '';

    li.querySelector('.open').addEventListener('click', async () => {
      await send({ type: 'openHistory', id: item.id });
      window.close();
    });
    const copyBtn = li.querySelector('.copy');
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(item.url);
        copyBtn.classList.add('done');
        copyBtn.title = 'Copied!';
        setTimeout(() => {
          copyBtn.classList.remove('done');
          copyBtn.title = 'Copy link';
        }, 1200);
      } catch (_) {}
    });
    li.querySelector('.remove').addEventListener('click', () => send({ type: 'removeHistory', id: item.id }));
    list.append(li);
  }
  const n = Math.min(history.length, HISTORY_LIMIT);
  $('historyCap').textContent = n + ' / ' + HISTORY_LIMIT;
  $('historyEmpty').hidden = n > 0;
  $('clearHistory').hidden = n === 0;

  const total = stats.totalBlocked || 0;
  $('total').textContent = total
    ? total.toLocaleString() + ' popup' + (total === 1 ? '' : 's') + ' blocked so far'
    : 'No popups blocked yet';
}

async function checkPermission() {
  const granted = await api.permissions.contains({ origins: ['*://*/*'] });
  $('permBanner').hidden = granted;
}

async function init() {
  [tab] = await api.tabs.query({ active: true, currentWindow: true });
  checkPermission();
  // permissions.request must be called directly from the click handler.
  $('grantPerm').addEventListener('click', () => {
    api.permissions.request({ origins: ['*://*/*'] }).then(checkPermission, checkPermission);
  });
  await load();
  await render();
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.remove('preload')));

  $('enabled').addEventListener('change', (e) =>
    send({ type: 'setSetting', key: 'enabled', value: e.target.checked })
  );

  $('toggleSite').addEventListener('click', async () => {
    const url = tab && tab.url;
    if (!Sites.isWebUrl(url)) return;
    const entry = Sites.findAllowEntry(url, state.allowlist);
    if (entry) await send({ type: 'removeAllow', domain: entry });
    else await send({ type: 'addAllow', domain: Sites.hostOf(url) });
    changedSiteThisSession = true;
  });

  $('reload').addEventListener('click', () => {
    if (tab) api.tabs.reload(tab.id);
    window.close();
  });

  $('clearHistory').addEventListener('click', () => send({ type: 'clearHistory' }));
  // Settings open inside the panel instead of a separate tab.
  $('openOptions').addEventListener('click', showSettings);
  $('backBtn').addEventListener('click', showMain);
  $('optionsTab').addEventListener('click', () => {
    api.runtime.openOptionsPage();
    window.close();
  });

  api.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'local') return;
    await load();
    render();
  });
}

function showSettings(e) {
  const frame = $('settingsFrame');
  // Loaded on first use only, so opening the panel stays instant.
  if (!frame.getAttribute('src')) frame.src = '../options/options.html?embed';
  $('mainView').hidden = true;
  $('mainView').classList.remove('from-settings');
  $('settingsView').hidden = false;
  // Move focus for keyboard users only (detail is 0 for Enter/Space).
  if (e && e.detail === 0) $('backBtn').focus();
}

function showMain(e) {
  $('settingsView').hidden = true;
  $('mainView').hidden = false;
  $('mainView').classList.add('from-settings');
  if (e && e.detail === 0) $('openOptions').focus();
}

init();
