/*
 * Popup Shield — background script (Chrome and Firefox).
 *   Chrome:  MV3 service worker; loads shared/sites.js with importScripts.
 *   Firefox: non-persistent event page; manifest background.scripts loads
 *            shared/sites.js first.
 *
 * Two blocking layers work together:
 *   Layer 1 (page): content/main-world.js replaces window.open on every
 *     non-allowlisted site. Registered dynamically here so the allowlist is
 *     honoured synchronously, before any page script runs.
 *   Redirects: content/redirects.js (Navigation API) cancels cross-site navigations a
 *     page starts by itself, when "Block auto-redirects" is on. Registered the same way.
 *   Layer 2 (browser): webNavigation.onCreatedNavigationTarget sees every tab
 *     or window a page opens. Anything not explained by a real user action
 *     (Ctrl/middle click, context menu, clicking a new-tab link) is closed.
 *
 * Everything is stored locally. No network requests, no accounts, no telemetry.
 */
'use strict';

if (typeof importScripts === 'function' && typeof Sites === 'undefined') {
  importScripts('shared/sites.js');
}

// Firefox has `browser`; Chrome has `chrome` (both promise-based in MV3).
const api = typeof browser !== 'undefined' ? browser : chrome;

const HISTORY_LIMIT = 10; // Fixed by design; not user-configurable.
const MAIN_SCRIPT_ID = 'popup-shield-main';
const REDIRECT_SCRIPT_ID = 'popup-shield-redirects';
const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  showToast: true,
  strictMode: false,
  blockRedirects: false,
});

const ICONS = {
  on: { 16: '/icons/icon-16.png', 32: '/icons/icon-32.png' },
  off: { 16: '/icons/icon-off-16.png', 32: '/icons/icon-off-32.png' },
};

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------

let cache = null; // { settings, allowlist }

async function getConfig() {
  if (cache) return cache;
  const data = await api.storage.local.get(['settings', 'allowlist']);
  cache = {
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
    allowlist: Array.isArray(data.allowlist) ? data.allowlist : [],
  };
  return cache;
}

api.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.settings || changes.allowlist) {
    cache = null;
    syncMainScript();
    refreshActiveIcons();
  }
});

// Serialise read-modify-write operations so rapid events don't clobber each other.
let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn);
  queue = run.catch((err) => console.error('[Popup Shield]', err));
  return run;
}

function updateSettings(patch) {
  return serial(async () => {
    const { settings } = await getConfig();
    const next = { ...settings };
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (key in patch && typeof patch[key] === 'boolean') next[key] = patch[key];
    }
    await api.storage.local.set({ settings: next });
    cache = null;
    return next;
  });
}

function addAllow(domainInput) {
  return serial(async () => {
    const domain = Sites.normalizeDomain(domainInput);
    if (!domain) return { ok: false, error: 'invalid' };
    const { allowlist } = await getConfig();
    if (!allowlist.includes(domain)) {
      await api.storage.local.set({ allowlist: [...allowlist, domain].sort() });
      cache = null;
    }
    return { ok: true, domain };
  });
}

function removeAllow(domain) {
  return serial(async () => {
    const { allowlist } = await getConfig();
    await api.storage.local.set({ allowlist: allowlist.filter((d) => d !== domain) });
    cache = null;
    return { ok: true };
  });
}

function replaceAllowlist(list) {
  return serial(async () => {
    const clean = [...new Set((list || []).map(Sites.normalizeDomain).filter(Boolean))].sort();
    await api.storage.local.set({ allowlist: clean });
    cache = null;
    return { ok: true, count: clean.length };
  });
}

// ---------------------------------------------------------------------------
// Layer 1: dynamic MAIN-world content script honouring the allowlist
// ---------------------------------------------------------------------------

let syncing = Promise.resolve();
let lastSyncError = null;
function syncMainScript() {
  syncing = syncing.then(doSyncMainScript).then(
    () => (lastSyncError = null),
    (err) => {
      lastSyncError = String((err && err.message) || err);
      console.error('[Popup Shield] sync', err);
    }
  );
  return syncing;
}

function scriptDefinition(id, file, excludeMatches, { allFrames, withFallback }) {
  const script = {
    id,
    js: [file],
    matches: ['<all_urls>'],
    runAt: 'document_start',
    allFrames,
    world: 'MAIN',
    persistAcrossSessions: true,
  };
  if (excludeMatches.length) script.excludeMatches = excludeMatches;
  if (withFallback) script.matchOriginAsFallback = true;
  return script;
}

/**
 * Bring one registered page script in line with the settings. Changes are
 * applied incrementally (register once, then update) because rapid
 * unregister/register cycles are not reliable in every browser.
 */
async function syncOne(id, file, wanted, exclude, opts) {
  const existing = await api.scripting.getRegisteredContentScripts({ ids: [id] });
  const current = existing[0];

  if (!wanted) {
    if (current) await api.scripting.unregisterContentScripts({ ids: [id] });
    return;
  }

  if (current) {
    const have = JSON.stringify([...(current.excludeMatches || [])].sort());
    if (have === JSON.stringify([...exclude].sort())) return; // already up to date
    try {
      await api.scripting.updateContentScripts([{ id, excludeMatches: exclude }]);
      return;
    } catch (_) {
      // Fall back to re-registering below.
      await api.scripting.unregisterContentScripts({ ids: [id] });
    }
  }

  try {
    await api.scripting.registerContentScripts([scriptDefinition(id, file, exclude, { ...opts, withFallback: opts.allFrames })]);
  } catch (err) {
    // Browsers that don't know matchOriginAsFallback (older Firefox).
    await api.scripting.registerContentScripts([scriptDefinition(id, file, exclude, { ...opts, withFallback: false })]);
  }
}

async function doSyncMainScript() {
  const { settings, allowlist } = await getConfig();
  const exclude = allowlist.flatMap(Sites.toMatchPatterns);
  await syncOne(MAIN_SCRIPT_ID, 'content/main-world.js', settings.enabled, exclude, { allFrames: true });
  await syncOne(
    REDIRECT_SCRIPT_ID,
    'content/redirects.js',
    settings.enabled && settings.blockRedirects,
    exclude,
    { allFrames: false }
  );
}

// ---------------------------------------------------------------------------
// Per-tab state: blocked counters (badge) and recent user intents
// ---------------------------------------------------------------------------

const tabCounts = new Map();
let countsLoaded = null;

function loadCounts() {
  if (!countsLoaded) {
    countsLoaded = api.storage.session
      .get('tabCounts')
      .then(({ tabCounts: saved }) => {
        for (const [k, v] of Object.entries(saved || {})) {
          if (!tabCounts.has(Number(k))) tabCounts.set(Number(k), v);
        }
      })
      .catch(() => {});
  }
  return countsLoaded;
}

function saveCounts() {
  api.storage.session.set({ tabCounts: Object.fromEntries(tabCounts) }).catch(() => {});
}

function setBadge(tabId) {
  const n = tabCounts.get(tabId) || 0;
  const text = n ? (n > 99 ? '99+' : String(n)) : '';
  api.action.setBadgeText({ tabId, text }).catch(() => {});
}

api.action.setBadgeBackgroundColor({ color: '#5b5bf0' }).catch(() => {});
if (api.action.setBadgeTextColor) api.action.setBadgeTextColor({ color: '#ffffff' }).catch(() => {});

/** tabId -> [{ url, how, t }] — genuine user actions that may open a new tab. */
const intents = new Map();

const INTENT_TTL = {
  'context-menu': 60000,
  drag: 60000,
  // A click/Enter on a real button or link: explains exactly one new tab.
  gesture: 1500,
  default: 4000,
};
const ttlOf = (i) => INTENT_TTL[i.how] || INTENT_TTL.default;

function stripHash(url) {
  const i = url.indexOf('#');
  return i === -1 ? url : url.slice(0, i);
}

/** tabId -> Set of action ids that already opened their one tab. */
const usedActions = new Map();

function addIntent(tabId, url, how, aid) {
  if (aid && usedActions.has(tabId) && usedActions.get(tabId).has(aid)) return;
  const now = Date.now();
  const list = (intents.get(tabId) || []).filter((i) => now - i.t < ttlOf(i));
  list.push({ url: url ? stripHash(url) : '', how, t: now, aid });
  if (list.length > 30) list.shift();
  intents.set(tabId, list);
}

/**
 * A click opens one tab: once it has, forget it (and the extra entries the same
 * click produced, e.g. the href before and after a link shim rewrote it), so it
 * can't excuse a popup a moment later. Right-click and drag stay usable: the
 * user may pick "Open in new tab" and "Open in new window" for the same link.
 */
function consumeAction(tabId, list, used) {
  if (used.how === 'context-menu' || used.how === 'drag') return;
  if (used.aid) {
    // Reports of the same click that are still in flight get dropped on arrival.
    const set = usedActions.get(tabId) || new Set();
    set.add(used.aid);
    if (set.size > 50) set.delete(set.values().next().value);
    usedActions.set(tabId, set);
  }
  for (let k = list.length - 1; k >= 0; k--) {
    const i = list[k];
    if (i === used) list.splice(k, 1);
    else if (used.aid ? i.aid === used.aid : i.url && i.how === used.how && Math.abs(i.t - used.t) < 250) list.splice(k, 1);
  }
}

function hasIntent(tabId, url) {
  const list = intents.get(tabId);
  if (!list) return false;
  const now = Date.now();
  const target = stripHash(url || '');
  for (const i of list) {
    if (!i.url) continue;
    const age = now - i.t;
    if (age > ttlOf(i)) continue;
    // Small rewrites right after the action (tracking parameters, www.):
    // accept the same site. Bigger rewrites are caught by the content script
    // re-reading the href, and clicks by the gesture rule below.
    if (i.url === target || (age < 2000 && Sites.sameSite(i.url, target))) {
      consumeAction(tabId, list, i);
      return true;
    }
  }
  // A real click on a button/link a moment ago explains one new tab, whatever
  // its URL (the page layer already applied the stricter checks).
  const g = list.find((i) => !i.url && i.how === 'gesture' && now - i.t < INTENT_TTL.gesture);
  if (g) {
    consumeAction(tabId, list, g);
    return true;
  }
  return false;
}

/**
 * Fallback for right-clicks where the content script couldn't see a link
 * (closed shadow DOM, unusual markup): "Open link in new tab" opens a tab in
 * the background of the same window, which page scripts can't do. One such
 * right-click excuses one background tab.
 */
async function isUserBackgroundTab(tabId, sourceTab) {
  const list = intents.get(sourceTab.id);
  if (!list) return false;
  const now = Date.now();
  const idx = list.findIndex((i) => i.how === 'context-menu' && !i.url && now - i.t < INTENT_TTL['context-menu']);
  if (idx === -1) return false;
  try {
    const t = await api.tabs.get(tabId);
    if (t.active || t.windowId !== sourceTab.windowId) return false;
  } catch (_) {
    return false;
  }
  list.splice(idx, 1);
  return true;
}

// ---------------------------------------------------------------------------
// Recording a blocked popup
// ---------------------------------------------------------------------------

const KIND_LABELS = new Set(['window.open', 'scripted-link', 'link', 'new-tab', 'redirect']);

function recordBlocked({ tab, url, kind }) {
  return serial(async () => {
    await loadCounts();
    const tabId = tab.id;
    tabCounts.set(tabId, (tabCounts.get(tabId) || 0) + 1);
    saveCounts();
    setBadge(tabId);

    const { settings } = await getConfig();
    const data = await api.storage.local.get(['history', 'stats']);
    const stats = { totalBlocked: 0, since: Date.now(), ...(data.stats || {}) };
    stats.totalBlocked += 1;
    const patch = { stats };

    // Incognito popups are never written to disk.
    if (Sites.isWebUrl(url) && !tab.incognito) {
      const history = (Array.isArray(data.history) ? data.history : []).filter((h) => h.url !== url);
      history.unshift({
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        url,
        sourceUrl: Sites.isWebUrl(tab.url) ? tab.url : '',
        sourceTitle: (tab.title || '').slice(0, 200),
        kind: KIND_LABELS.has(kind) ? kind : 'window.open',
        time: Date.now(),
      });
      patch.history = history.slice(0, HISTORY_LIMIT);
    }
    await api.storage.local.set(patch);

    if (settings.showToast) {
      api.tabs.sendMessage(tabId, { type: 'toast', url, kind }, { frameId: 0 }).catch(() => {});
    }
  });
}

/** Is protection active for a top-level page URL? */
async function isActiveFor(url) {
  const { settings, allowlist } = await getConfig();
  if (!settings.enabled) return false;
  if (!Sites.isWebUrl(url)) return false;
  return !Sites.isAllowed(url, allowlist);
}

function openUrl(url, tab) {
  if (!Sites.isWebUrl(url)) return Promise.resolve(false);
  const opts = { url, active: true };
  if (tab && tab.id >= 0) {
    opts.openerTabId = tab.id;
    opts.windowId = tab.windowId;
    opts.index = tab.index + 1;
  }
  return api.tabs.create(opts).then(
    () => true,
    () => api.tabs.create({ url, active: true }).then(() => true)
  );
}

// ---------------------------------------------------------------------------
// Layer 2: close new tabs/windows the user didn't ask for
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

api.webNavigation.onCreatedNavigationTarget.addListener(async (details) => {
  const { sourceTabId, tabId, url } = details;
  let source;
  try {
    source = await api.tabs.get(sourceTabId);
  } catch (_) {
    return;
  }
  if (!(await isActiveFor(source.url))) return;
  if (hasIntent(sourceTabId, url)) return;

  // The intent message can race the tab creation; give it a moment.
  await sleep(200);
  if (hasIntent(sourceTabId, url)) return;
  if (await isUserBackgroundTab(tabId, source)) return;
  if (!(await isActiveFor(source.url))) return;

  try {
    await api.tabs.remove(tabId);
  } catch (_) {
    return; // Already gone.
  }
  await recordBlocked({ tab: source, url, kind: 'new-tab' });
});

// ---------------------------------------------------------------------------
// Toolbar icon reflects whether the current site is protected
// ---------------------------------------------------------------------------

async function updateIcon(tabId, url) {
  const { settings, allowlist } = await getConfig();
  const web = Sites.isWebUrl(url);
  const allowed = web && Sites.isAllowed(url, allowlist);
  const on = settings.enabled && !allowed;
  let title = 'Popup Shield';
  if (!settings.enabled) title += ' — paused everywhere';
  else if (allowed) title += ' — popups allowed on ' + Sites.siteOf(url);
  else if (web) title += ' — blocking popups on ' + Sites.siteOf(url);
  api.action.setIcon({ tabId, path: on ? ICONS.on : ICONS.off }).catch(() => {});
  api.action.setTitle({ tabId, title }).catch(() => {});
}

async function refreshActiveIcons() {
  const tabs = await api.tabs.query({ active: true });
  for (const t of tabs) updateIcon(t.id, t.url || '');
}

api.tabs.onActivated.addListener(({ tabId }) => {
  api.tabs.get(tabId).then((t) => updateIcon(tabId, t.url || ''), () => {});
});

api.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.url || info.status === 'loading') updateIcon(tabId, tab.url || '');
});

api.tabs.onRemoved.addListener((tabId) => {
  intents.delete(tabId);
  usedActions.delete(tabId);
  if (tabCounts.delete(tabId)) saveCounts();
});

api.webNavigation.onCommitted.addListener(async (d) => {
  if (d.frameId !== 0) return;
  await loadCounts();
  if (tabCounts.has(d.tabId)) {
    tabCounts.delete(d.tabId);
    saveCounts();
  }
  setBadge(d.tabId);
});

// ---------------------------------------------------------------------------
// Messages from content scripts, popup and options page
// ---------------------------------------------------------------------------

let blockedChain = Promise.resolve();

const handlers = {
  async getState(msg, sender) {
    const { settings } = await getConfig();
    const tabUrl = sender.tab ? sender.tab.url : '';
    return {
      active: await isActiveFor(tabUrl),
      strict: settings.strictMode,
      showToast: settings.showToast,
    };
  },

  async intent(msg, sender) {
    if (!sender.tab || typeof msg.url !== 'string') return;
    const how = String(msg.how || 'click');
    if (!msg.url && how !== 'gesture' && how !== 'context-menu') return;
    const aid = typeof msg.aid === 'string' ? msg.aid.slice(0, 16) : undefined;
    addIntent(sender.tab.id, msg.url.slice(0, 4096), how, aid);
  },

  blocked(msg, sender) {
    const tab = sender.tab;
    if (!tab || typeof msg.url !== 'string') return undefined;
    // Chain synchronously so a burst of reports lands in history in order.
    const step = blockedChain.then(async () => {
      if (!(await isActiveFor(tab.url))) {
        // Stale page script (site was just allowlisted or protection paused):
        // let the popup through after all.
        await openUrl(msg.url, tab);
        return;
      }
      await recordBlocked({ tab, url: msg.url, kind: msg.kind });
    });
    blockedChain = step.catch(() => {});
    return step;
  },

  async openUrl(msg, sender) {
    return { ok: await openUrl(msg.url, sender.tab || (await activeTab())) };
  },

  async openHistory(msg) {
    const { history = [] } = await api.storage.local.get('history');
    const item = history.find((h) => h.id === msg.id);
    if (!item) return { ok: false };
    return { ok: await openUrl(item.url, await activeTab()) };
  },

  async removeHistory(msg) {
    return serial(async () => {
      const { history = [] } = await api.storage.local.get('history');
      await api.storage.local.set({ history: history.filter((h) => h.id !== msg.id) });
      return { ok: true };
    });
  },

  async clearHistory() {
    return serial(async () => {
      await api.storage.local.set({ history: [] });
      return { ok: true };
    });
  },

  async allowSite(msg, sender) {
    const url = sender.tab ? sender.tab.url : msg.url;
    return addAllow(Sites.hostOf(url) || msg.url);
  },

  async addAllow(msg) {
    return addAllow(msg.domain);
  },

  async removeAllow(msg) {
    return removeAllow(msg.domain);
  },

  async replaceAllowlist(msg) {
    return replaceAllowlist(msg.list);
  },

  async setSetting(msg) {
    return updateSettings({ [msg.key]: msg.value });
  },

  async getTabCount(msg) {
    await loadCounts();
    return { count: tabCounts.get(msg.tabId) || 0 };
  },

  async resetStats() {
    return serial(async () => {
      await api.storage.local.set({ stats: { totalBlocked: 0, since: Date.now() } });
      return { ok: true };
    });
  },
};

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = msg && Object.prototype.hasOwnProperty.call(handlers, msg.type) && handlers[msg.type];
  if (!handler) return false;
  // Only our own pages may use the management messages.
  const fromExtensionPage = !sender.tab || (sender.url || '').startsWith(api.runtime.getURL(''));
  const contentAllowed = ['getState', 'intent', 'blocked', 'openUrl', 'allowSite', 'setSetting'];
  if (!fromExtensionPage && !contentAllowed.includes(msg.type)) return false;
  if (!fromExtensionPage && msg.type === 'setSetting' && msg.key !== 'showToast') return false;

  Promise.resolve(handler(msg, sender)).then(
    (res) => sendResponse(res),
    (err) => {
      console.error('[Popup Shield]', msg.type, err);
      sendResponse({ ok: false, error: String(err && err.message) });
    }
  );
  return true;
});

async function activeTab() {
  const [tab] = await api.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

// ---------------------------------------------------------------------------
// Keyboard shortcut: toggle the current site
// ---------------------------------------------------------------------------

api.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-site') return;
  const tab = await activeTab();
  if (!tab || !Sites.isWebUrl(tab.url)) return;
  const { allowlist } = await getConfig();
  const entry = Sites.findAllowEntry(tab.url, allowlist);
  if (entry) await removeAllow(entry);
  else await addAllow(Sites.hostOf(tab.url));
  api.tabs.reload(tab.id).catch(() => {});
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

api.runtime.onInstalled.addListener(async ({ reason }) => {
  const data = await api.storage.local.get(['settings', 'allowlist', 'history', 'stats']);
  const patch = {};
  if (!data.settings) patch.settings = { ...DEFAULT_SETTINGS };
  if (!Array.isArray(data.allowlist)) patch.allowlist = [];
  if (!Array.isArray(data.history)) patch.history = [];
  if (!data.stats) patch.stats = { totalBlocked: 0, since: Date.now() };
  if (Object.keys(patch).length) await api.storage.local.set(patch);
  cache = null;
  await syncMainScript();
  refreshActiveIcons();

  // Website access can be withheld by the user (Firefox by default for MV3,
  // Chrome via "site access" settings). Without it nothing can be blocked.
  const granted = await api.permissions.contains({ origins: ['*://*/*'] });
  if (!granted && reason === 'install') api.runtime.openOptionsPage();
});

api.runtime.onStartup.addListener(() => {
  syncMainScript();
  refreshActiveIcons();
});
