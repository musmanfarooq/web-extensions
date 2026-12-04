/*
 * Popup Shield — page ("MAIN" world) script.
 *
 * Registered dynamically by the background script, so it is only injected on
 * sites that are NOT on the allowlist and only while protection is enabled.
 * It runs before any page script and neutralises the common ways pages open
 * popups:
 *   - window.open(...)               (including from same-origin iframes)
 *   - element.click() on a detached <a target="_blank">  (pop-under trick)
 * Blocked attempts are reported to the isolated content script, which forwards
 * them to the background for the badge, the history and the in-page notice.
 */
(() => {
  'use strict';

  const MARK = Symbol.for('popup-shield.patched');
  const GATE = Symbol.for('popup-shield.gate');
  if (window[MARK]) return;

  const EVENT_NAME = 'popup-shield:blocked';

  // Capture natives before page scripts can tamper with them.
  const { apply } = Reflect;
  const defineProperty = Object.defineProperty;
  const getDesc = Object.getOwnPropertyDescriptor;
  const CustomEventCtor = window.CustomEvent;
  const dispatchEvent = EventTarget.prototype.dispatchEvent;
  const stringify = JSON.stringify;
  const URLCtor = window.URL;
  const docRef = document;
  const querySelector = Document.prototype.querySelector;
  const cssEscape = window.CSS && window.CSS.escape;

  const patchedWindows = new WeakSet();

  // ---- user gestures --------------------------------------------------------
  //
  // A popup is allowed when it comes straight from the user's own click (or
  // Enter/Space) on something that is really clickable: a link, a button, a
  // [role=button]... One popup per click, within a second. Things that stay
  // blocked:
  //   - popups with no click at all (timed, on load, on scroll)
  //   - popups more than a second after the click
  //   - script-generated ("fake") clicks: isTrusted can't be forged
  //   - clicks on plain page background or on invisible / page-sized overlays
  //   - "click anywhere" handlers on window/document/body
  //   - a link click that opens some other site than the link points to
  //   - a second popup from the same click
  //   - pop-unders: a popup that is pushed behind the page gets closed again

  const now = Date.now;
  const GESTURE_MS = 1000;
  const POPUNDER_MS = 1500;
  const INTERACTIVE =
    'a[href],area[href],button,input[type="button" i],input[type="submit" i],' +
    'input[type="image" i],summary,[role="button"],[role="link"],[role="menuitem"],[onclick]';
  const matches = Element.prototype.matches;
  const getRect = Element.prototype.getBoundingClientRect;
  const composedPath = Event.prototype.composedPath;
  const getComputed = window.getComputedStyle;
  const nodeTypeGet = getDesc(Node.prototype, 'nodeType').get;
  const currentTargetGet = getDesc(Event.prototype, 'currentTarget').get;
  const winGetter = (name) => {
    const d = getDesc(window, name) || getDesc(Window.prototype, name);
    return d && d.get ? () => apply(d.get, window, []) : () => window[name];
  };
  const innerW = winGetter('innerWidth');
  const innerH = winGetter('innerHeight');
  const currentEvent = winGetter('event');

  let gesture = null; // { t, ok, used, linkHref }
  let lastPopup = null; // { win, url, t }

  function isElement(n) {
    try {
      return !!n && apply(nodeTypeGet, n, []) === 1;
    } catch (_) {
      return false;
    }
  }

  /** The clickable element the user hit, or null if they hit nothing clickable. */
  function clickableFrom(e) {
    let path;
    try {
      path = apply(composedPath, e, []);
    } catch (_) {
      return null;
    }
    const html = docRef.documentElement;
    const body = docRef.body;
    let first = null;
    for (const node of path) {
      if (!isElement(node)) continue;
      if (node === body || node === html) break;
      if (!first) first = node;
      try {
        if (apply(matches, node, [INTERACTIVE])) return node;
      } catch (_) {}
    }
    // Framework apps often use plain <div>s with a click handler; a pointer
    // cursor is the usual sign that something is meant to be clicked.
    try {
      if (first && apply(getComputed, window, [first]).cursor === 'pointer') return first;
    } catch (_) {}
    return null;
  }

  /** Invisible or page-covering elements are classic "click anywhere" traps. */
  function looksLikeTrap(el) {
    try {
      const r = apply(getRect, el, []);
      const vw = innerW();
      const vh = innerH();
      if (vw > 0 && vh > 0 && r.width * r.height >= 0.5 * vw * vh) return true;
      const cs = apply(getComputed, window, [el]);
      if (parseFloat(cs.opacity) < 0.1 || cs.visibility === 'hidden') return true;
    } catch (_) {
      return true;
    }
    return false;
  }

  function realLinkHref(el) {
    try {
      if (!(el instanceof HTMLAnchorElement || el instanceof HTMLAreaElement)) return '';
      const href = el.href;
      if (!/^https?:/i.test(href)) return '';
      // "#" links and same-page anchors are just buttons in disguise.
      const here = docRef.URL.split('#')[0];
      if (href.split('#')[0] === here) return '';
      return href;
    } catch (_) {
      return '';
    }
  }

  function noteGesture(e) {
    if (!e.isTrusted) return;
    const type = e.type;
    if (type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
    if ((type === 'pointerdown' || type === 'click') && e.button !== 0) return;
    const t = now();
    const el = clickableFrom(e);
    const ok = !!el && !looksLikeTrap(el);
    const starts = type === 'pointerdown' || type === 'keydown' || type === 'touchstart';
    if (starts || !gesture || t - gesture.t > 5000) {
      gesture = { t, ok, used: false, linkHref: '' };
    } else {
      gesture.t = t;
      gesture.ok = ok;
    }
    gesture.linkHref = ok ? realLinkHref(el) : '';
  }

  for (const type of ['pointerdown', 'touchstart', 'keydown', 'click', 'touchend']) {
    window.addEventListener(type, noteGesture, { capture: true, passive: true });
  }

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

  /** Should this popup (absolute URL, '' for blank) be let through? */
  function userAskedFor(url) {
    if (ownGesture(url, false)) return true;
    // A page's click handler may open the popup through a same-origin iframe's
    // window (iframe.contentWindow.open). That iframe has its own copy of this
    // script, which never saw the click: ask the parent page's copy, but only
    // while it is still handling the click.
    try {
      const parent = window.parent;
      if (parent !== window) {
        const gate = parent[GATE];
        if (gate && typeof gate.ask === 'function') return gate.ask(url) === true;
      }
    } catch (_) {
      /* cross-origin parent */
    }
    return false;
  }

  function ownGesture(url, duringEventOnly) {
    const g = gesture;
    if (!g || g.used || !g.ok || now() - g.t > GESTURE_MS) return false;
    // A handler on window/document/body/html fires wherever you click: that is
    // how "click anywhere" ad scripts work, so it doesn't count.
    try {
      const ev = currentEvent();
      if (!ev && duringEventOnly) return false;
      if (ev) {
        const ct = apply(currentTargetGet, ev, []);
        if (ct === window || ct === docRef || ct === docRef.documentElement || ct === docRef.body) {
          return false;
        }
      }
    } catch (_) {
      return false;
    }
    // Clicked a link but something else is being opened: hijack.
    if (g.linkHref && url && /^https?:/i.test(url) && !sameSiteLoose(url, g.linkHref)) return false;
    g.used = true;
    return true;
  }

  function killPopunder() {
    const p = lastPopup;
    lastPopup = null;
    if (!p) return;
    try {
      p.win.close();
    } catch (_) {}
    report(p.url, 'window.open');
  }

  function watchPopup(win, url) {
    if (!win) return;
    lastPopup = { win, url, t: now() };
    // Pop-unders push the new window behind the page: popup.blur() and/or
    // opener.focus() right after opening. The popup is still about:blank (same
    // origin) at this point, so its blur can be intercepted.
    try {
      defineProperty(win, 'blur', {
        configurable: true,
        writable: true,
        value: function blur() {
          if (lastPopup && lastPopup.win === win && now() - lastPopup.t < POPUNDER_MS) killPopunder();
        },
      });
    } catch (_) {}
  }

  function patchFocus(win) {
    try {
      const nativeFocus = win.focus;
      if (typeof nativeFocus !== 'function') return;
      defineProperty(win, 'focus', {
        configurable: true,
        writable: true,
        enumerable: true,
        value: function focus() {
          if (lastPopup && now() - lastPopup.t < POPUNDER_MS) {
            killPopunder();
            return undefined;
          }
          return apply(nativeFocus, this, arguments);
        },
      });
    } catch (_) {}
  }

  function absolutize(url, base) {
    if (url == null || url === '') return '';
    try {
      return new URLCtor(String(url), base).href;
    } catch (_) {
      return String(url);
    }
  }

  function report(url, kind) {
    try {
      const evt = new CustomEventCtor(EVENT_NAME, {
        detail: stringify({ url, kind, ts: Date.now() }),
      });
      apply(dispatchEvent, docRef, [evt]);
    } catch (_) {
      /* never let reporting break the page */
    }
  }

  function frameNamed(doc, name) {
    if (!name || !cssEscape) return null;
    try {
      return apply(querySelector, doc, [
        'iframe[name="' + cssEscape(name) + '"],frame[name="' + cssEscape(name) + '"]',
      ]);
    } catch (_) {
      return null;
    }
  }

  /** Is this `target` going to create a new browsing context? */
  function opensNewContext(win, target) {
    const t = target == null ? '' : String(target).trim();
    const lower = t.toLowerCase();
    if (lower === '_self' || lower === '_parent' || lower === '_top') return false;
    if (t && lower !== '_blank') {
      // Named target: fine if it refers to an existing frame or to ourselves.
      try {
        if (win.name === t) return false;
        if (frameNamed(win.document, t)) return false;
      } catch (_) {}
    }
    return true;
  }

  function patchWindow(win) {
    try {
      if (!win || patchedWindows.has(win)) return;
      patchedWindows.add(win);
      // A frame that runs its own copy of this script is already handled.
      if (win !== window && getDesc(win, GATE)) return;
      const nativeOpen = win.open;
      if (typeof nativeOpen !== 'function') return;

      const open = function open(url, target, features) {
        if (!opensNewContext(win, target)) {
          return apply(nativeOpen, win, arguments);
        }
        // Relative URLs resolve against the calling document; about:blank
        // frames inherit their creator's base URL.
        let base;
        try {
          base = win.document.baseURI;
          if (!/^https?:/i.test(base)) base = docRef.baseURI;
        } catch (_) {
          base = docRef.baseURI;
        }
        const abs = absolutize(url, base);
        if (userAskedFor(abs)) {
          const w = apply(nativeOpen, win, arguments);
          watchPopup(w, abs);
          return w;
        }
        report(abs, 'window.open');
        return null; // Same result as the browser's own popup blocker.
      };

      defineProperty(win, 'open', {
        value: open,
        writable: true,
        configurable: true,
        enumerable: true,
      });
      patchFocus(win);
      try {
        win[MARK] = true;
      } catch (_) {}
    } catch (_) {
      /* cross-origin or sealed window: the background layer still covers it */
    }
  }

  patchWindow(window);

  // Lets same-origin child frames ask whether this page is handling a real
  // click right now. Locked down so page scripts can't replace it; calling it
  // gives a page nothing it couldn't get from window.open in the same moment.
  try {
    defineProperty(window, GATE, {
      value: Object.freeze({ ask: (url) => ownGesture(String(url || ''), true) }),
      writable: false,
      configurable: false,
      enumerable: false,
    });
  } catch (_) {}

  // Pop-unders often grab a clean `open` from a fresh about:blank iframe.
  // Patch every same-origin frame window the page reaches via contentWindow.
  for (const Ctor of [window.HTMLIFrameElement, window.HTMLFrameElement, window.HTMLObjectElement]) {
    if (!Ctor) continue;
    const proto = Ctor.prototype;
    const desc = getDesc(proto, 'contentWindow');
    if (!desc || typeof desc.get !== 'function') continue;
    const nativeGet = desc.get;
    defineProperty(proto, 'contentWindow', {
      configurable: true,
      enumerable: desc.enumerable,
      get: function contentWindow() {
        const w = apply(nativeGet, this, []);
        if (w) patchWindow(w);
        return w;
      },
    });
    const docDesc = getDesc(proto, 'contentDocument');
    if (docDesc && typeof docDesc.get === 'function') {
      const nativeDocGet = docDesc.get;
      defineProperty(proto, 'contentDocument', {
        configurable: true,
        enumerable: docDesc.enumerable,
        get: function contentDocument() {
          const d = apply(nativeDocGet, this, []);
          if (d && d.defaultView) patchWindow(d.defaultView);
          return d;
        },
      });
    }
  }

  // Detached-anchor trick: `a = document.createElement('a'); a.target = '_blank';
  // a.href = ad; a.click()` — the click event never reaches the document, so the
  // content script can't see it. Intercept it here.
  const nativeClick = HTMLElement.prototype.click;
  const anchorTarget = getDesc(HTMLAnchorElement.prototype, 'target').get;
  const anchorHref = getDesc(HTMLAnchorElement.prototype, 'href').get;
  const isConnectedGet = getDesc(Node.prototype, 'isConnected').get;

  defineProperty(HTMLElement.prototype, 'click', {
    configurable: true,
    writable: true,
    enumerable: true,
    value: function click() {
      try {
        if (this instanceof HTMLAnchorElement && !apply(isConnectedGet, this, [])) {
          const target = apply(anchorTarget, this, []);
          const href = apply(anchorHref, this, []);
          if (href && !/^javascript:/i.test(href) && opensNewContext(window, target || '')) {
            // Legit "open in new tab" helpers do exactly this from a button's
            // click handler, so the same user-gesture rule applies.
            if (target && !userAskedFor(href)) {
              report(href, 'scripted-link');
              return undefined;
            }
          }
        }
      } catch (_) {}
      return apply(nativeClick, this, arguments);
    },
  });
})();
