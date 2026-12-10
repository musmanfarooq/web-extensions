// Rebuilds src/rules/trackers.json from public filter lists plus tools/trackers-base.json
// (the hand-picked entries, tracking parameters and URL patterns).
//   node tools/update-lists.mjs
// Sources: EasyPrivacy and EasyList (easylist.to, CC BY-SA 3.0 / GPLv3), Peter Lowe's ad
// server list (pgl.yoyo.org), AdGuard tracking servers (GPLv3). See the README for credits.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCES = {
  easyprivacy: 'https://easylist.to/easylist/easyprivacy.txt',
  easylist: 'https://easylist.to/easylist/easylist.txt',
  adguardTracking: 'https://raw.githubusercontent.com/AdguardTeam/AdguardFilters/master/SpywareFilter/sections/tracking_servers.txt',
  peterLowe: 'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=nohtml&showintro=0&mimetype=plaintext'
};
const MAX_PATHS = 3000; // keeps the rule count inside Firefox's dynamic-rule limit

// Hosts that must never be blocked wholesale: breaking these breaks the web.
const NEVER = new Set(`google.com gstatic.com googleapis.com googleusercontent.com youtube.com ytimg.com ggpht.com
facebook.com fbcdn.net instagram.com whatsapp.com twitter.com twimg.com x.com linkedin.com licdn.com microsoft.com live.com
office.com office365.com bing.com msn.com apple.com icloud.com amazon.com amazonaws.com cloudfront.net cloudflare.com
cloudflare.net akamaihd.net akamai.net akamaized.net fastly.net fastlylb.net azureedge.net jsdelivr.net unpkg.com cdnjs.com
github.com githubusercontent.com github.io gitlab.com wikipedia.org wikimedia.org mozilla.org mozilla.net firefox.com
paypal.com paypalobjects.com stripe.com stripe.network braintreegateway.com recaptcha.net hcaptcha.com cloudflarestream.com
bootstrapcdn.com jquery.com typekit.net fontawesome.com netflix.com nflxvideo.net spotify.com scdn.co reddit.com redd.it
redditmedia.com redditstatic.com discord.com discordapp.com slack.com slack-edge.com zoom.us dropbox.com yahoo.com yimg.com
gravatar.com wp.com wordpress.com wordpress.org shopify.com shopifycdn.com cdn.shopify.com twitch.tv ttvnw.net jtvnw.net
vimeo.com vimeocdn.com tiktok.com tiktokcdn.com pinterest.com pinimg.com ebay.com ebaystatic.com ebayimg.com
adobe.com typekit.com sentry.io stackoverflow.com stackexchange.com sstatic.net medium.com imgur.com`.split(/\s+/));

const OK_OPTIONS = new Set(['third-party', '3p', 'script', 'image', 'xmlhttprequest', 'xhr', 'ping', 'other', 'subdocument', 'stylesheet', 'media', 'font', 'object', 'websocket', 'important']);
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

function optionsOk(opts) {
  if (!opts) return true;
  return opts.split(',').every((o) => OK_OPTIONS.has(o.trim()));
}

/** ABP-syntax list -> { domains, paths } for the simple, safe-to-convert rules only. */
function parseAbp(text) {
  const domains = new Set();
  const paths = new Set();
  for (let line of text.split('\n')) {
    line = line.trim();
    if (!line || line[0] === '!' || line[0] === '[' || line.startsWith('@@') || line.includes('##') || line.includes('#@#') || line.includes('#?#') || line.includes('#$#') || line.includes('#%#')) continue;
    if (!line.startsWith('||')) continue;
    const at = line.lastIndexOf('$');
    const pattern = at > 0 ? line.slice(2, at) : line.slice(2);
    if (!optionsOk(at > 0 ? line.slice(at + 1) : '')) continue;

    let m = pattern.match(/^([a-z0-9.-]+)\^?$/);
    if (m && HOST_RE.test(m[1])) { domains.add(m[1]); continue; }
    m = pattern.match(/^([a-z0-9.-]+)(\/[a-z0-9_\-./?=&%]+)(\^?)$/i);
    if (m && HOST_RE.test(m[1].toLowerCase())) paths.add(`||${m[1].toLowerCase()}${m[2]}${m[3]}`);
  }
  return { domains, paths };
}

const parseHosts = (text) =>
  new Set(text.split('\n').map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('#') && HOST_RE.test(l)));

const base = JSON.parse(readFileSync(join(ROOT, 'tools', 'trackers-base.json'), 'utf8'));
const domains = new Set(base.domains);
const paths = new Set(base.paths);
const stats = {};

for (const [name, url] of Object.entries(SOURCES)) {
  const text = await fetchText(url);
  if (name === 'peterLowe') {
    const h = parseHosts(text);
    h.forEach((d) => domains.add(d));
    stats[name] = { domains: h.size };
  } else {
    const r = parseAbp(text);
    r.domains.forEach((d) => domains.add(d));
    r.paths.forEach((p) => paths.add(p));
    stats[name] = { domains: r.domains.size, paths: r.paths.size };
  }
}

// Drop never-block hosts, then drop subdomains of hosts already listed (they are covered).
const kept = [...domains].filter((d) => !NEVER.has(d)).sort();
const keptSet = new Set(kept);
const finalDomains = kept.filter((d) => {
  const parts = d.split('.');
  for (let i = 1; i < parts.length - 1; i++) if (keptSet.has(parts.slice(i).join('.'))) return false;
  return true;
});

// Paths: skip ones under a host that is already blocked outright or never-blocked; keep the
// hand-picked ones first, then list order, up to the cap.
const domainCovered = (host) => {
  const parts = host.split('.');
  for (let i = 0; i < parts.length - 1; i++) if (keptSet.has(parts.slice(i).join('.'))) return true;
  return false;
};
const hostOfPath = (p) => p.slice(2).split('/')[0];
const finalPaths = [...paths]
  .filter((p) => base.paths.includes(p) || !domainCovered(hostOfPath(p)))
  .slice(0, MAX_PATHS);

const out = {
  _comment: 'Generated by tools/update-lists.mjs from EasyPrivacy, EasyList, Peter Lowe and AdGuard lists plus tools/trackers-base.json. Do not edit by hand.',
  generated: new Date().toISOString().slice(0, 10),
  domains: finalDomains,
  paths: finalPaths,
  params: base.params
};
writeFileSync(join(ROOT, 'src', 'rules', 'trackers.json'), JSON.stringify(out));
console.log(stats);
console.log(`Wrote ${finalDomains.length} domains, ${finalPaths.length} URL patterns, ${base.params.length} parameters`);
