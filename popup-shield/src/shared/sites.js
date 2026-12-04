/*
 * Popup Shield — shared site / domain helpers.
 * Loaded by the background script, the content script, the popup and the
 * options page. Exposes a single global: `Sites`.
 */
(function (root) {
  'use strict';

  const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
  const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;

  function isIPv4(host) {
    const m = IPV4.exec(host);
    return !!m && m.slice(1).every((n) => Number(n) <= 255);
  }

  /**
   * Turn whatever the user typed ("https://www.Example.com/foo", "*.example.com",
   * "example.com:8080", "localhost") into a canonical domain ("example.com").
   * Returns null if the input is not a usable domain.
   */
  function normalizeDomain(input) {
    if (typeof input !== 'string') return null;
    let s = input.trim().toLowerCase();
    if (!s) return null;

    // Strip scheme if present.
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    // Strip credentials, path, query, fragment.
    s = s.replace(/^[^@/]*@/, '');
    s = s.split(/[/?#]/)[0];
    // Strip wildcard prefix.
    s = s.replace(/^\*\.?/, '');
    // IPv6 literals are not supported in match patterns reliably.
    if (s.startsWith('[')) return null;
    // Strip port.
    s = s.replace(/:\d*$/, '');
    // Strip trailing dot.
    s = s.replace(/\.$/, '');
    if (!s) return null;

    // Let the URL parser handle IDN -> punycode.
    let host;
    try {
      host = new URL('http://' + s + '/').hostname;
    } catch (_) {
      return null;
    }
    if (!host) return null;

    if (host.startsWith('www.') && host.length > 4 && host.indexOf('.', 4) !== -1) {
      host = host.slice(4);
    }

    if (isIPv4(host)) return host;
    const labels = host.split('.');
    if (labels.length > 1 && labels.some((l) => !LABEL.test(l))) return null;
    if (labels.length === 1 && !LABEL.test(host)) return null;
    if (host.length > 253) return null;
    return host;
  }

  /** Hostname of a URL, or '' for non-web URLs. */
  function hostOf(url) {
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      return u.hostname.toLowerCase().replace(/\.$/, '');
    } catch (_) {
      return '';
    }
  }

  /** Display-friendly site name for a URL ("www.example.com" -> "example.com"). */
  function siteOf(url) {
    const h = hostOf(url);
    if (!h) return '';
    return normalizeDomain(h) || h;
  }

  function hostMatches(host, domain) {
    if (!host || !domain) return false;
    if (host === domain) return true;
    if (isIPv4(domain)) return false;
    return host.endsWith('.' + domain);
  }

  /** The allowlist entry that covers this URL, or null. */
  function findAllowEntry(url, allowlist) {
    const host = hostOf(url);
    if (!host || !Array.isArray(allowlist)) return null;
    for (const d of allowlist) {
      if (hostMatches(host, d)) return d;
    }
    return null;
  }

  function isAllowed(url, allowlist) {
    return findAllowEntry(url, allowlist) !== null;
  }

  /** Match patterns (for content-script excludeMatches) covering a domain. */
  function toMatchPatterns(domain) {
    if (isIPv4(domain) || !domain.includes('.')) return ['*://' + domain + '/*'];
    // "*.example.com" also matches "example.com" itself.
    return ['*://*.' + domain + '/*'];
  }

  function isWebUrl(url) {
    return typeof url === 'string' && /^https?:\/\//i.test(url);
  }

  /** Same registrable-ish site (cheap heuristic: compare last two labels). */
  function sameSite(a, b) {
    const ha = hostOf(a);
    const hb = hostOf(b);
    if (!ha || !hb) return false;
    if (ha === hb) return true;
    const tail = (h) => h.split('.').slice(-2).join('.');
    return !isIPv4(ha) && !isIPv4(hb) && tail(ha) === tail(hb);
  }

  const api = {
    normalizeDomain,
    hostOf,
    siteOf,
    hostMatches,
    findAllowEntry,
    isAllowed,
    toMatchPatterns,
    isWebUrl,
    sameSite,
  };

  root.Sites = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
