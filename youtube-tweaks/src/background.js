// Background script (Chrome: service worker, Firefox: event page). Same file for both.
//  - Fetches dislike counts from the Return YouTube Dislike API (content scripts can't,
//    because of YouTube's CORS rules) and caches them.
//  - In the Firefox build, turns the ad-blocking network rules on or off to match the setting.

const RYD_API = 'https://returnyoutubedislikeapi.com/votes?videoId=';
const CACHE_TTL_MS = 30 * 60 * 1000; // RYD itself only refreshes every few days
const cache = new Map(); // videoId -> { at, data }

async function getVotes(videoId) {
  if (!/^[\w-]{11}$/.test(videoId)) throw new Error('bad video id');

  const hit = cache.get(videoId);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;

  const res = await fetch(RYD_API + encodeURIComponent(videoId));
  if (!res.ok) throw new Error(`RYD HTTP ${res.status}`); // 429 = rate limited, 404 = unknown video
  const json = await res.json();
  const data = { likes: json.likes, dislikes: json.dislikes };

  cache.set(videoId, { at: Date.now(), data });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return data;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'ytt:votes') return false;
  getVotes(msg.videoId).then(sendResponse, (err) => sendResponse({ error: String(err?.message || err) }));
  return true; // keep the channel open for the async reply
});

// ----- Ad-blocking network rules (on or off with the "Block ads" setting) -----
const hasAdRules = !!chrome.runtime.getManifest().declarative_net_request && !!chrome.declarativeNetRequest;

async function syncAdRules() {
  if (!hasAdRules) return;
  const { adblock, enabled } = await chrome.storage.local.get(['adblock', 'enabled']);
  const on = adblock !== false && enabled !== false;
  await chrome.declarativeNetRequest.updateEnabledRulesets(
    on ? { enableRulesetIds: ['ads'] } : { disableRulesetIds: ['ads'] }
  );
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ('adblock' in changes || 'enabled' in changes)) syncAdRules();
});
chrome.runtime.onStartup?.addListener(syncAdRules);
chrome.runtime.onInstalled.addListener(syncAdRules);

// ----- Toolbar icon: grey while the extension is switched off -----
const ICONS = {
  on: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' },
  off: { 16: 'icons/icon-off-16.png', 32: 'icons/icon-off-32.png' }
};

async function syncIcon() {
  const { enabled } = await chrome.storage.local.get('enabled');
  const on = enabled !== false;
  chrome.action.setIcon({ path: on ? ICONS.on : ICONS.off }).catch(() => {});
  chrome.action.setTitle({ title: on ? 'YouTube Tweaks' : 'YouTube Tweaks (off)' }).catch(() => {});
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && 'enabled' in changes) syncIcon();
});
chrome.runtime.onStartup?.addListener(syncIcon);
chrome.runtime.onInstalled.addListener(syncIcon);
syncIcon(); // also whenever the worker / event page wakes up
