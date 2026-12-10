// Settings model shared by the background script, popup and options page.
// Loaded as a plain script and exposes a global called NT.
//
// Stored under the "settings" key in chrome.storage.local:
//   {
//     enabled: true,
//     global: { blockTracking, blockFingerprinting, cookies },
//     sites:  { "example.com": { blockTracking?, blockFingerprinting?, cookies? } }
//   }
// A site entry only holds the options the user overrode; anything missing falls back
// to the global value. A rule for "example.com" also covers its subdomains, and a more
// specific rule (shop.example.com) wins over a broader one.
(() => {
  'use strict';

  const COOKIE_MODES = ['allow-all', 'block-third-party', 'block-all'];
  const FEATURES = ['blockTracking', 'blockFingerprinting', 'cookies'];

  const DEFAULTS = Object.freeze({
    enabled: true,
    global: Object.freeze({
      blockTracking: true,
      blockFingerprinting: true,
      cookies: 'block-third-party'
    }),
    sites: Object.freeze({})
  });

  const isBool = (v) => typeof v === 'boolean';
  const isMode = (v) => COOKIE_MODES.includes(v);

  /** "https://www.Example.com:8080/a?b" or "example.com" -> "example.com"; null if invalid. */
  function normalizeHost(input) {
    let host = String(input ?? '').trim().toLowerCase();
    if (!host) return null;
    try {
      host = new URL(host.includes('://') ? host : `https://${host}`).hostname;
    } catch {
      return null;
    }
    host = host.replace(/^www\./, '').replace(/\.$/, '');
    if (host !== 'localhost' && !/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]{2,}$/.test(host) && !/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
      return null;
    }
    return host;
  }

  /** Fills in missing or invalid values so the rest of the code can trust the shape. */
  function normalize(raw) {
    const g = raw?.global || {};
    const out = {
      enabled: isBool(raw?.enabled) ? raw.enabled : DEFAULTS.enabled,
      global: {
        blockTracking: isBool(g.blockTracking) ? g.blockTracking : DEFAULTS.global.blockTracking,
        blockFingerprinting: isBool(g.blockFingerprinting) ? g.blockFingerprinting : DEFAULTS.global.blockFingerprinting,
        cookies: isMode(g.cookies) ? g.cookies : DEFAULTS.global.cookies
      },
      sites: {}
    };
    for (const [key, value] of Object.entries(raw?.sites || {})) {
      const host = normalizeHost(key);
      if (!host) continue;
      const site = {};
      if (isBool(value?.blockTracking)) site.blockTracking = value.blockTracking;
      if (isBool(value?.blockFingerprinting)) site.blockFingerprinting = value.blockFingerprinting;
      if (isMode(value?.cookies)) site.cookies = value.cookies;
      out.sites[host] = site;
    }
    return out;
  }

  /** Site rules that cover `host`, most specific first. */
  function matchingSites(settings, host) {
    if (!host) return [];
    return Object.keys(settings.sites)
      .filter((site) => host === site || host.endsWith('.' + site))
      .sort((a, b) => b.length - a.length);
  }

  /** The settings that apply on `host`: site overrides on top of the global values. */
  function effective(settings, host) {
    const matches = matchingSites(settings, host);
    const out = { ...settings.global, site: matches[0] || null };
    for (const feature of FEATURES) {
      for (const site of matches) {
        if (settings.sites[site][feature] !== undefined) {
          out[feature] = settings.sites[site][feature];
          break;
        }
      }
    }
    return out;
  }

  const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);

  /** Rough "same site" key: last two labels (three for co.uk-style endings). No public-suffix list. */
  function siteOf(host) {
    if (!host) return '';
    const parts = host.split('.');
    if (parts.length <= 2 || /^\d+$/.test(parts[parts.length - 1])) return host;
    const last = parts[parts.length - 1];
    const take = last.length === 2 && SECOND_LEVEL.has(parts[parts.length - 2]) ? 3 : 2;
    return parts.slice(-take).join('.');
  }

  function hostOf(url) {
    try {
      const u = new URL(url);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname.replace(/^www\./, '') : '';
    } catch {
      return '';
    }
  }

  const STATUS = {
    on: { title: 'Protection on', sub: 'Trackers, fingerprinting and cookies are being blocked.' },
    off: { title: 'Protection off', sub: 'Ghostly is switched off. Nothing is being blocked.' }
  };

  globalThis.NT = { STATUS, COOKIE_MODES, FEATURES, DEFAULTS, normalize, normalizeHost, matchingSites, effective, siteOf, hostOf };
})();
