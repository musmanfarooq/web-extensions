/*
 * Popup Shield — auto-redirect blocker (page "MAIN" world, top frame only).
 *
 * Registered dynamically by the background script, only while protection and
 * the "Block auto-redirects" setting are on, and never on allowlisted sites.
 *
 * Uses the Navigation API: its `navigate` event fires for every navigation the
 * page starts itself (location.href = ..., location.assign/replace, meta
 * refresh, form.submit(), an iframe navigating the top page...) before it
 * happens, and can be cancelled. A navigation is cancelled only when ALL of
 * these are true:
 *   - the user didn't start it (no click on a link, typing, back/forward, reload)
 *   - it leaves the current site (same-site redirects, e.g. a login that sends
 *     you on to /dashboard, are always fine)
 *   - the user didn't click or press Enter/Space on something really clickable
 *     within the last few seconds (a button whose handler sets location.href)
 *
 * Not covered: server-side redirects (HTTP 301/302): they happen before any page
 * script runs, and legitimate sites use them constantly.
 */
(() => {
  'use strict';

  const nav = window.navigation;
  if (window !== window.top || !nav || typeof nav.addEventListener !== 'function') return;

  const MARK = Symbol.for('popup-shield.redirects');
  if (window[MARK]) return;
  try {
    window[MARK] = true;
  } catch (_) {}

  const EVENT_NAME = 'popup-shield:blocked';
  const ACTIVITY_MS = 5000; // how long a real click excuses a script-started navigation
  const INTERACTIVE =
    'a[href],area[href],button,input[type="button" i],input[type="submit" i],' +
    'input[type="image" i],summary,[role="button"],[role="link"],[role="menuitem"],[onclick]';

  const { apply } = Reflect;
  const now = Date.now;
  const URLCtor = window.URL;
  const matches = Element.prototype.matches;
  const getRect = Element.prototype.getBoundingClientRect;
  const composedPath = Event.prototype.composedPath;
  const getComputed = window.getComputedStyle;
  const dispatchEvent = EventTarget.prototype.dispatchEvent;
  const CustomEventCtor = window.CustomEvent;
  const docRef = document;

  // ---- real user activity ---------------------------------------------------

  let lastGoodClick = 0;

  function looksLikeTrap(el) {
    try {
      const r = apply(getRect, el, []);
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (vw > 0 && vh > 0 && r.width * r.height >= 0.5 * vw * vh) return true;
      const cs = apply(getComputed, window, [el]);
      if (parseFloat(cs.opacity) < 0.1 || cs.visibility === 'hidden') return true;
    } catch (_) {
      return true;
    }
    return false;
  }

  function clickableFrom(e) {
    let path;
    try {
      path = apply(composedPath, e, []);
    } catch (_) {
      return null;
    }
    let first = null;
    for (const node of path) {
      if (!node || node.nodeType !== 1) continue;
      if (node === docRef.body || node === docRef.documentElement) break;
      if (!first) first = node;
      try {
        if (apply(matches, node, [INTERACTIVE])) return node;
      } catch (_) {}
    }
    try {
      if (first && apply(getComputed, window, [first]).cursor === 'pointer') return first;
    } catch (_) {}
    return null;
  }

  function noteActivity(e) {
    if (!e.isTrusted) return;
    if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
    if ((e.type === 'pointerdown' || e.type === 'click') && e.button !== 0) return;
    const el = clickableFrom(e);
    if (el && !looksLikeTrap(el)) lastGoodClick = now();
  }
  for (const type of ['pointerdown', 'touchstart', 'keydown', 'click', 'touchend']) {
    window.addEventListener(type, noteActivity, { capture: true, passive: true });
  }

  // ---- the check --------------------------------------------------------------

  function hostKey(url) {
    try {
      return new URLCtor(url).hostname.toLowerCase().replace(/^www\./, '');
    } catch (_) {
      return '';
    }
  }
  function sameSiteLoose(a, b) {
    const ha = hostKey(a);
    const hb = hostKey(b);
    if (!ha || !hb) return false;
    return ha === hb || ha.endsWith('.' + hb) || hb.endsWith('.' + ha);
  }

  function report(url) {
    try {
      const evt = new CustomEventCtor(EVENT_NAME, {
        detail: JSON.stringify({ url, kind: 'redirect', ts: now() }),
      });
      apply(dispatchEvent, docRef, [evt]);
    } catch (_) {}
  }

  nav.addEventListener('navigate', (e) => {
    try {
      if (!e.cancelable || e.userInitiated || e.hashChange || e.downloadRequest != null) return;
      if (e.navigationType === 'traverse' || e.navigationType === 'reload') return;
      const dest = e.destination;
      if (!dest || dest.sameDocument) return;
      const url = dest.url;
      if (!/^https?:/i.test(url)) return;
      if (sameSiteLoose(url, location.href)) return;
      if (now() - lastGoodClick < ACTIVITY_MS) return;
      e.preventDefault();
      report(url);
    } catch (_) {
      /* never break navigation because of a bug here */
    }
  });
})();
