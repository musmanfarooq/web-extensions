// Background script (Chrome: service worker, Firefox: event page). Same file for both.
//  - Turns the settings into declarativeNetRequest rules: tracker blocking, tracking-parameter
//    stripping, Do-Not-Track / Global Privacy Control headers, and cookie header stripping.
//  - Sets the browser's own privacy options (third-party cookies, WebRTC IP leak, link pings).
//  - Removes cookies that slip through where the cookie mode is "block all".
//  - Tells the content scripts what to do on each page (fingerprint spoofing, document.cookie).
//  - Greys out the toolbar icon while the extension is off.
if (typeof importScripts === 'function') importScripts('defaults.js'); // Chrome service worker; Firefox lists it in the manifest

// Requests that are not page navigations.
const MAX_DYNAMIC_RULES = 5000; // Firefox's limit; Chrome allows more
const SUB_TYPES = ['sub_frame', 'stylesheet', 'script', 'image', 'font', 'object', 'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'other'];

async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return NT.normalize(settings);
}

// ----- Tracker list -----
let trackerData = null;
async function loadTrackers() {
  if (!trackerData) {
    const res = await fetch(chrome.runtime.getURL('rules/trackers.json'));
    trackerData = await res.json();
  }
  return trackerData;
}

// ----- Rules -----

/**
 * Works out where a boolean feature is on, as a list of scopes ({include, exclude}).
 * `entries` are the sites that set this feature themselves: [{ site, value }].
 * A site rule overrides its nearest broader rule, or the global value if there is none.
 */
function computeScopes(globalValue, entries) {
  const sites = entries.map((e) => e.site);
  const parentOf = (site) =>
    sites.filter((o) => o !== site && site.endsWith('.' + o)).sort((a, b) => b.length - a.length)[0] || null;
  const scopes = [];
  for (const node of [{ site: null, value: globalValue }, ...entries]) {
    if (!node.value) continue;
    const exclude = entries.filter((e) => !e.value && parentOf(e.site) === node.site).map((e) => e.site);
    scopes.push({ include: node.site ? [node.site] : null, exclude });
  }
  return scopes;
}

/** Scope a rule by the page that makes the request ("initiator") or by the request's own host. */
function withScope(condition, scope, kind) {
  const [inc, exc] = kind === 'initiator' ? ['initiatorDomains', 'excludedInitiatorDomains'] : ['requestDomains', 'excludedRequestDomains'];
  const out = { ...condition };
  if (scope.include) out[inc] = scope.include;
  if (scope.exclude.length) out[exc] = scope.exclude;
  return out;
}

const regexEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function buildRules(settings, T) {
  const rules = [];
  const add = (rule) => rules.push({ id: rules.length + 1, priority: 1, ...rule });
  const entriesFor = (feature, valueOf) =>
    Object.entries(settings.sites)
      .filter(([, v]) => v[feature] !== undefined)
      .map(([site, v]) => ({ site, value: valueOf(v[feature]) }));

  // --- Trackers ---
  const trackingScopes = computeScopes(settings.global.blockTracking, entriesFor('blockTracking', (v) => v));
  const paramChunks = [];
  for (let i = 0; i < (T.params?.length || 0); i += 10) paramChunks.push(T.params.slice(i, i + 10));
  const privacyHeaders = [
    { header: 'DNT', operation: 'set', value: '1' },
    { header: 'Sec-GPC', operation: 'set', value: '1' }
  ];

  // Firefox allows 5000 dynamic rules. Keep the other rules, then give the URL patterns what is left,
  // split across the scopes (one scope unless site rules change tracking settings).
  const OTHER_RULES_PER_SCOPE = 4 + paramChunks.length + 4;
  const pathBudget = Math.max(0, Math.floor((MAX_DYNAMIC_RULES - 60 - trackingScopes.length * OTHER_RULES_PER_SCOPE) / Math.max(1, trackingScopes.length)));

  for (const scope of trackingScopes) {
    if (T.domains?.length) {
      add({
        action: { type: 'block' },
        condition: withScope({ requestDomains: T.domains, resourceTypes: SUB_TYPES }, scope, 'initiator')
      });
    }
    // One rule per URL pattern (urlFilter has no memory limit; a big regexFilter does).
    for (const urlFilter of (T.paths || []).slice(0, pathBudget)) {
      add({
        action: { type: 'block' },
        condition: withScope({ urlFilter, resourceTypes: SUB_TYPES }, scope, 'initiator')
      });
    }
    add({
      action: { type: 'modifyHeaders', requestHeaders: privacyHeaders },
      condition: withScope({ resourceTypes: SUB_TYPES }, scope, 'initiator')
    });
    add({
      action: { type: 'modifyHeaders', requestHeaders: privacyHeaders },
      condition: withScope({ resourceTypes: ['main_frame'] }, scope, 'request')
    });
    for (const chunk of paramChunks) {
      add({
        action: { type: 'redirect', redirect: { transform: { queryTransform: { removeParams: chunk } } } },
        condition: withScope(
          { regexFilter: `^https?://[^#]*[?&](${chunk.map(regexEscape).join('|')})=`, resourceTypes: ['main_frame', 'sub_frame'] },
          scope,
          'request'
        )
      });
    }
  }

  // --- Cookies (header level) ---
  const stripCookies = {
    requestHeaders: [{ header: 'cookie', operation: 'remove' }],
    responseHeaders: [{ header: 'set-cookie', operation: 'remove' }]
  };
  const cookieScopes = (mode) =>
    computeScopes(settings.global.cookies === mode, entriesFor('cookies', (v) => v === mode));

  for (const scope of cookieScopes('block-third-party')) {
    add({
      action: { type: 'modifyHeaders', ...stripCookies },
      condition: withScope({ domainType: 'thirdParty', resourceTypes: SUB_TYPES }, scope, 'initiator')
    });
  }
  for (const scope of cookieScopes('block-all')) {
    add({
      action: { type: 'modifyHeaders', ...stripCookies },
      condition: withScope({ resourceTypes: SUB_TYPES }, scope, 'initiator')
    });
    add({
      action: { type: 'modifyHeaders', ...stripCookies },
      condition: withScope({ resourceTypes: ['main_frame'] }, scope, 'request')
    });
  }
  return rules;
}

async function syncRules(settings) {
  const dnr = chrome.declarativeNetRequest;
  const existing = await dnr.getDynamicRules();
  const addRules = settings.enabled ? buildRules(settings, await loadTrackers()) : [];
  await dnr.updateDynamicRules({ removeRuleIds: existing.map((r) => r.id), addRules });
}

// ----- Browser privacy options -----
const COOKIE_RANK = { 'allow-all': 0, 'block-third-party': 1, 'block-all': 2 };
const FIREFOX_COOKIE_BEHAVIOR = { 'allow-all': 'allow_all', 'block-third-party': 'reject_third_party', 'block-all': 'reject_all' };

async function trySet(setting, value) {
  try {
    if (setting) await setting.set({ value });
  } catch (e) {
    console.warn('NoTrace: could not change a browser privacy setting:', e?.message || e);
  }
}

async function syncPrivacy(settings) {
  const p = chrome.privacy;
  if (!p) return;
  const w = p.websites;

  if (!settings.enabled) {
    // Give control of these settings back to the browser.
    for (const s of [w.thirdPartyCookiesAllowed, w.cookieConfig, w.hyperlinkAuditingEnabled, w.trackingProtectionMode, p.network.webRTCIPHandlingPolicy]) {
      try { await s?.clear({}); } catch { /* not supported in this browser */ }
    }
    return;
  }

  // The browser setting is global, so use the loosest mode any rule asks for; the network
  // rules and content scripts then enforce the stricter modes where they apply.
  let mode = settings.global.cookies;
  for (const site of Object.values(settings.sites)) {
    if (site.cookies && COOKIE_RANK[site.cookies] < COOKIE_RANK[mode]) mode = site.cookies;
  }
  if (w.cookieConfig) await trySet(w.cookieConfig, { behavior: FIREFOX_COOKIE_BEHAVIOR[mode], nonPersistentCookies: false });
  else await trySet(w.thirdPartyCookiesAllowed, mode === 'allow-all');

  await trySet(w.hyperlinkAuditingEnabled, !settings.global.blockTracking);
  if (w.trackingProtectionMode && settings.global.blockTracking) await trySet(w.trackingProtectionMode, 'always');
  else if (w.trackingProtectionMode) await trySet(w.trackingProtectionMode, 'private_browsing');
  // Hide local network addresses from WebRTC (calls keep working).
  await trySet(p.network?.webRTCIPHandlingPolicy, settings.global.blockFingerprinting ? 'default_public_interface_only' : 'default');
}

// ----- Cookie backstop for "block all" -----
// Anything that still manages to set a cookie on a host whose mode is "block all" gets deleted.
chrome.cookies?.onChanged.addListener(async ({ removed, cookie }) => {
  if (removed) return;
  const settings = await loadSettings();
  if (!settings.enabled) return;
  const host = cookie.domain.replace(/^\./, '');
  if (NT.effective(settings, host).cookies !== 'block-all') return;
  const url = `http${cookie.secure ? 's' : ''}://${host}${cookie.path}`;
  chrome.cookies.remove({ url, name: cookie.name, storeId: cookie.storeId }).catch(() => {});
});

// ----- Per-page configuration for the content scripts -----
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== 'nt:config') return false;
  loadSettings().then(
    (settings) => sendResponse(configFor(settings, sender)),
    () => sendResponse(null)
  );
  return true;
});

function configFor(settings, sender) {
  if (!settings.enabled) return { fp: false, cookies: false };
  const frameHost = NT.hostOf(sender.url);
  const topHost = NT.hostOf(sender.tab?.url) || frameHost;
  const eff = NT.effective(settings, topHost);
  const thirdPartyFrame = sender.frameId > 0 && NT.siteOf(frameHost) !== NT.siteOf(topHost);
  return {
    fp: eff.blockFingerprinting,
    cookies: eff.cookies === 'block-all' || (eff.cookies === 'block-third-party' && thirdPartyFrame)
  };
}

// ----- Blocked counter (toolbar badge, per tab) -----
// Counts blocked tracker requests plus fingerprinting / cookie attempts reported by the page.
// Resets when the tab starts a new page load.
const tabCounts = new Map();
let countsLoaded = null;

function loadCounts() {
  if (!countsLoaded) {
    countsLoaded = chrome.storage.session
      .get('tabCounts')
      .then(({ tabCounts: saved }) => {
        for (const [k, v] of Object.entries(saved || {})) if (!tabCounts.has(Number(k))) tabCounts.set(Number(k), v);
      })
      .catch(() => {});
  }
  return countsLoaded;
}

const saveCounts = () => chrome.storage.session.set({ tabCounts: Object.fromEntries(tabCounts) }).catch(() => {});

async function setBadge(tabId) {
  const { enabled } = await loadSettings();
  const n = enabled ? tabCounts.get(tabId) || 0 : 0;
  chrome.action.setBadgeText({ tabId, text: n ? (n > 99 ? '99+' : String(n)) : '' }).catch(() => {});
}

async function countBlocked(tabId, amount = 1) {
  if (tabId == null || tabId < 0) return;
  await loadCounts();
  tabCounts.set(tabId, (tabCounts.get(tabId) || 0) + amount);
  saveCounts();
  setBadge(tabId);
}

chrome.action.setBadgeBackgroundColor({ color: '#2563eb' }).catch(() => {});
chrome.action.setBadgeTextColor?.({ color: '#ffffff' }).catch(() => {});

// Is this URL one our tracker rules block? (Other blockers fail requests the same way.)
let _set = null, _paths = null;
function isTrackerUrl(url, T) {
  let u;
  try { u = new URL(url); } catch { return false; }
  _set ||= new Set(T.domains);
  const parts = u.hostname.split('.');
  for (let i = 0; i < parts.length - 1; i++) if (_set.has(parts.slice(i).join('.'))) return true;
  // "||host/path^" patterns, parsed once
  _paths ||= (T.paths || []).map((p) => {
    const caret = p.endsWith('^');
    const body = p.slice(2, caret ? -1 : undefined);
    const slash = body.indexOf('/');
    return { host: body.slice(0, slash), rest: body.slice(slash), caret };
  });
  const tail = u.pathname + u.search;
  return _paths.some(({ host, rest, caret }) =>
    (u.hostname === host || u.hostname.endsWith('.' + host)) && tail.startsWith(rest) &&
    (!caret || tail.length === rest.length || /[^\w.%-]/.test(tail[rest.length])));
}

// Network blocks: a request our rules block ends in an error that the webRequest API reports.
chrome.webRequest.onErrorOccurred.addListener(
  async (d) => {
    if (d.tabId < 0 || !/BLOCKED_BY_CLIENT|NS_ERROR_ABORT|NS_ERROR_BLOCKED_BY_POLICY/.test(d.error)) return;
    const [settings, T] = await Promise.all([loadSettings(), loadTrackers()]);
    if (settings.enabled && isTrackerUrl(d.url, T)) countBlocked(d.tabId);
  },
  { urls: ['<all_urls>'] }
);

// Page-reported hits (canvas, WebGL, audio, device lists, cookie access).
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'nt:hit' || !sender.tab) return false;
  loadSettings().then((settings) => {
    const cfg = configFor(settings, sender);
    if (msg.kind === 'cookies' ? cfg.cookies : cfg.fp) countBlocked(sender.tab.id);
  });
  return false;
});

// The popup asks for the count of the tab it was opened on.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'nt:count') return false;
  loadCounts().then(() => sendResponse({ count: tabCounts.get(msg.tabId) || 0 }));
  return true;
});

// Reset before the new page's requests start; browsers clear tab badges on commit, so re-apply then.
chrome.webNavigation.onBeforeNavigate.addListener(async (d) => {
  if (d.frameId !== 0) return;
  await loadCounts();
  if (tabCounts.delete(d.tabId)) saveCounts();
});
chrome.webNavigation.onCommitted.addListener(async (d) => {
  if (d.frameId !== 0) return;
  await loadCounts();
  setBadge(d.tabId);
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await loadCounts();
  if (tabCounts.delete(tabId)) saveCounts();
});

// ----- Toolbar icon: grey (and no badge) while the extension is switched off -----
const ICONS = {
  on: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' },
  off: { 16: 'icons/icon-off-16.png', 32: 'icons/icon-off-32.png' }
};

async function syncIcon(settings) {
  const on = settings.enabled;
  await chrome.action.setIcon({ path: on ? ICONS.on : ICONS.off }).catch(() => {});
  chrome.action.setTitle({ title: on ? 'NoTrace' : 'NoTrace (off)' }).catch(() => {});
  if (!on) {
    // Hide badges on every tab; they come back from the stored counts when switched on again.
    for (const tab of await chrome.tabs.query({})) chrome.action.setBadgeText({ tabId: tab.id, text: '' }).catch(() => {});
  } else {
    await loadCounts();
    for (const tabId of tabCounts.keys()) setBadge(tabId);
  }
}

// ----- Keep everything in step with the settings -----
let queue = Promise.resolve();
function syncAll() {
  queue = queue
    .then(async () => {
      const settings = await loadSettings();
      // The icon comes first and every step runs on its own, so one failing step
      // (for example a rejected network rule) can't leave the icon out of date.
      for (const step of [syncIcon, syncRules, syncPrivacy]) {
        try { await step(settings); } catch (e) { console.error(`NoTrace ${step.name} failed:`, e); }
      }
    })
    .catch((e) => console.error('NoTrace sync failed:', e));
  return queue;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) syncAll();
});
chrome.runtime.onInstalled.addListener(syncAll);
chrome.runtime.onStartup?.addListener(syncAll);
loadSettings().then(syncIcon); // also whenever the worker / event page wakes up
