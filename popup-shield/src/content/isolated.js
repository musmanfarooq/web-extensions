/*
 * Popup Shield — isolated content script (runs in every frame).
 *
 *  1. Relays popups blocked by the page-world script to the background.
 *  2. Tells the background about genuine user intent to open a new tab
 *     (Ctrl/Cmd/Shift/middle click, "Open link in new tab", dragging a link,
 *     clicking a target=_blank link), so those tabs are never closed.
 *  3. Blocks script-generated clicks on target=_blank links (pop-unders).
 *  4. In strict mode, blocks plain clicks on target=_blank links to other sites.
 *  5. Shows the "Popup blocked" notice (top frame only).
 */
(() => {
  'use strict';

  // Firefox has `browser`; Chrome has `chrome` (both promise-based in MV3).
  const api = typeof browser !== 'undefined' ? browser : chrome;
  const EVENT_NAME = 'popup-shield:blocked';
  const isTop = window === window.top;

  // Optimistic defaults until the background answers.
  let state = { active: true, strict: false, showToast: true };

  function send(msg) {
    try {
      return api.runtime.sendMessage(msg).catch(() => undefined);
    } catch (_) {
      // Extension was reloaded/updated: this script is orphaned.
      return Promise.resolve(undefined);
    }
  }

  function refreshState() {
    send({ type: 'getState' }).then((s) => {
      if (s && typeof s === 'object') state = s;
    });
  }
  refreshState();
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.settings || changes.allowlist)) refreshState();
  });

  // ---- 1. relay page-world reports ---------------------------------------

  let windowStart = 0;
  let windowCount = 0;
  function rateLimited() {
    const now = Date.now();
    if (now - windowStart > 1000) {
      windowStart = now;
      windowCount = 0;
    }
    return ++windowCount > 15;
  }

  function reportBlocked(url, kind) {
    if (rateLimited()) return;
    send({ type: 'blocked', url: String(url || '').slice(0, 4096), kind, frameUrl: location.href });
  }

  document.addEventListener(
    EVENT_NAME,
    (e) => {
      let data;
      try {
        data = JSON.parse(e.detail);
      } catch (_) {
        return;
      }
      if (!data || typeof data.url !== 'string') return;
      const kind =
        data.kind === 'scripted-link' || data.kind === 'redirect' ? data.kind : 'window.open';
      reportBlocked(data.url, kind);
    },
    true
  );

  // ---- 2-4. link handling ------------------------------------------------

  function pathOf(e) {
    return typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
  }

  function findLink(e) {
    for (const node of pathOf(e)) {
      if (!node || node.nodeType !== 1) continue;
      const tag = node.localName;
      if ((tag === 'a' || tag === 'area') && linkHref(node)) return node;
    }
    return null;
  }

  /** href of an HTML or SVG link, as an absolute URL. */
  function linkHref(el) {
    const h = el.href;
    if (typeof h === 'string') return h;
    if (h && typeof h.baseVal === 'string' && h.baseVal) {
      try {
        return new URL(h.baseVal, document.baseURI).href;
      } catch (_) {}
    }
    return '';
  }

  // ---- user gestures (mirrors content/main-world.js) ----------------------
  //
  // A trusted click/Enter on something really clickable (link, button,
  // [role=button], pointer cursor) that isn't an invisible or page-sized
  // overlay lets the page open ONE new tab within a second or so.

  const INTERACTIVE =
    'a[href],area[href],button,input[type="button" i],input[type="submit" i],' +
    'input[type="image" i],summary,[role="button"],[role="link"],[role="menuitem"],[onclick]';
  const GESTURE_MS = 1000;
  let gesture = null; // { t, ok, used }

  function clickableFrom(e) {
    let first = null;
    for (const node of pathOf(e)) {
      if (!node || node.nodeType !== 1) continue;
      if (node === document.body || node === document.documentElement) break;
      if (!first) first = node;
      try {
        if (node.matches(INTERACTIVE)) return node;
      } catch (_) {}
    }
    try {
      if (first && getComputedStyle(first).cursor === 'pointer') return first;
    } catch (_) {}
    return null;
  }

  function looksLikeTrap(el) {
    try {
      const r = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (vw > 0 && vh > 0 && r.width * r.height >= 0.5 * vw * vh) return true;
      const cs = getComputedStyle(el);
      if (parseFloat(cs.opacity) < 0.1 || cs.visibility === 'hidden') return true;
    } catch (_) {
      return true;
    }
    return false;
  }

  function noteGesture(e) {
    if (!e.isTrusted) return;
    if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
    if ((e.type === 'pointerdown' || e.type === 'click') && e.button !== 0) return;
    const t = Date.now();
    const el = clickableFrom(e);
    const ok = !!el && !looksLikeTrap(el);
    const starts = e.type === 'pointerdown' || e.type === 'keydown' || e.type === 'touchstart';
    if (starts || !gesture || t - gesture.t > 5000) {
      gesture = { t, ok, used: false, sent: false, aid: Math.random().toString(36).slice(2, 10) };
    }
    else {
      gesture.t = t;
      gesture.ok = ok;
    }
    // Tell the background once per gesture, on the event that activates things.
    if (ok && !gesture.sent && (e.type === 'click' || e.type === 'keydown' || e.type === 'touchend')) {
      gesture.sent = true;
      intent('', 'gesture', gesture.aid);
    }
  }

  for (const type of ['pointerdown', 'touchstart', 'keydown', 'click', 'touchend']) {
    window.addEventListener(type, noteGesture, { capture: true, passive: true });
  }

  function takeGesture() {
    const g = gesture;
    if (!g || g.used || !g.ok || Date.now() - g.t > GESTURE_MS) return false;
    g.used = true;
    return true;
  }

  function effectiveTarget(el) {
    if (el.target) return el.target;
    const base = document.querySelector('base[target]');
    return base ? base.target : '';
  }

  function targetOpensNew(target) {
    const t = (target || '').trim();
    const lower = t.toLowerCase();
    if (!t || lower === '_self' || lower === '_parent' || lower === '_top') return false;
    if (lower === '_blank') return true;
    if (window.name === t) return false;
    try {
      if (document.querySelector('iframe[name="' + CSS.escape(t) + '"],frame[name="' + CSS.escape(t) + '"]')) {
        return false;
      }
    } catch (_) {}
    return true;
  }

  function isWebHref(href) {
    return /^https?:/i.test(href);
  }

  function intent(url, how, aid) {
    send({ type: 'intent', url, how, aid });
  }

  /** Id of the click/keypress in progress, so the background can tie together
   *  everything one action reported and use it for one tab only. */
  function currentAction() {
    return gesture && Date.now() - gesture.t < GESTURE_MS ? gesture.aid : undefined;
  }

  window.addEventListener(
    'click',
    (e) => {
      if (e.button !== 0) return;
      const link = findLink(e);
      const href = link ? linkHref(link) : '';
      if (!isWebHref(href)) return;
      const modifier = e.ctrlKey || e.metaKey || e.shiftKey;
      const newCtx = modifier || targetOpensNew(effectiveTarget(link));
      if (!newCtx) return;

      if (!e.isTrusted) {
        // A script "clicked" a new-tab link. Fine right after the user clicked
        // a real button (an "open in new tab" helper); otherwise a pop-under.
        if (state.active && !takeGesture()) {
          e.preventDefault();
          reportBlocked(href, 'scripted-link');
        }
        return;
      }

      if (
        state.active &&
        state.strict &&
        !modifier &&
        !Sites.sameSite(href, location.href)
      ) {
        e.preventDefault();
        reportBlocked(href, 'link');
        return;
      }

      const how = modifier ? 'modifier-click' : 'click';
      const aid = currentAction();
      intent(href, how, aid);
      recheckHref(link, href, how, aid);
    },
    true
  );

  // Link shims (Facebook, Google, Bing, Reddit...) swap the href inside their
  // own click/contextmenu handlers, which run after ours. Look again once the
  // page's handlers are done, so the URL the browser really opens is known.
  function recheckHref(link, before, how, aid) {
    let last = before;
    const again = () => {
      const after = linkHref(link);
      if (after && after !== last && isWebHref(after)) {
        last = after;
        intent(after, how, aid);
      }
    };
    queueMicrotask(again);
    setTimeout(again, 0);
  }

  window.addEventListener(
    'auxclick',
    (e) => {
      if (!e.isTrusted || e.button !== 1) return;
      linkIntent(e, 'middle-click');
    },
    true
  );

  function linkIntent(e, how) {
    const link = findLink(e);
    const href = link ? linkHref(link) : '';
    if (!isWebHref(href)) return;
    intent(href, how);
    recheckHref(link, href, how);
  }

  // Track mousedown too: some browsers create the tab on middle mousedown.
  // Right mousedown as well: the context menu's "Open link in new tab" uses
  // whatever href the link has by then.
  window.addEventListener(
    'mousedown',
    (e) => {
      if (!e.isTrusted) return;
      if (e.button === 1) linkIntent(e, 'middle-click');
      else if (e.button === 2) linkIntent(e, 'context-menu');
    },
    true
  );

  window.addEventListener(
    'contextmenu',
    (e) => {
      if (!e.isTrusted) return;
      // No visible link (closed shadow DOM, odd markup)? Still note that the
      // user opened a menu; the background uses it for background tabs only.
      if (findLink(e)) linkIntent(e, 'context-menu');
      else intent('', 'context-menu');
    },
    true
  );

  window.addEventListener(
    'dragstart',
    (e) => {
      if (!e.isTrusted) return;
      linkIntent(e, 'drag');
    },
    true
  );

  window.addEventListener(
    'submit',
    (e) => {
      const form = e.target;
      if (!form || form.localName !== 'form') return;
      const submitter = e.submitter;
      const target = (submitter && submitter.getAttribute('formtarget')) || effectiveTarget(form);
      if (!targetOpensNew(target)) return;
      const action = (submitter && submitter.formAction) || form.action;
      if (!isWebHref(action)) return;
      if (e.isTrusted) intent(action, 'form');
      else if (state.active) {
        e.preventDefault();
        reportBlocked(action, 'scripted-link');
      }
    },
    true
  );

  // ---- 5. in-page notice (top frame only) --------------------------------

  if (!isTop) return;

  let toast = null;

  function buildToast() {
    const host = document.createElement('popup-shield-notice');
    host.style.cssText =
      'all:initial!important;position:fixed!important;z-index:2147483647!important;' +
      'right:16px!important;bottom:16px!important;display:block!important;';
    const shadow = host.attachShadow({ mode: 'closed' });
    const CSS_TEXT = `
        :host { all: initial; }
        .card {
          font: 13px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
          color: #f4f5f7; background: #1d1f27; border: 1px solid #343846;
          border-radius: 12px; box-shadow: 0 10px 30px rgba(0,0,0,.35);
          padding: 12px 14px; width: 320px; max-width: calc(100vw - 32px);
          box-sizing: border-box; display: grid; gap: 8px;
          animation: in .18s ease-out;
        }
        @keyframes in { from { transform: translateY(12px); opacity: 0; } }
        .row { display: flex; align-items: center; gap: 8px; }
        .title { font-weight: 600; flex: 1; }
        .icon { width: 18px; height: 18px; flex: none; }
        .url { color: #a9afc3; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        button {
          font: inherit; font-size: 12px; border-radius: 7px; padding: 5px 10px; cursor: pointer;
          border: 1px solid #424758; background: #2a2d38; color: #f4f5f7;
        }
        button:hover { background: #343846; }
        button.primary { background: #5b5bf0; border-color: #5b5bf0; color: #fff; }
        button.primary:hover { background: #4a4ae0; }
        .close { border: none; background: transparent; color: #a9afc3; font-size: 16px; padding: 0 4px; line-height: 1; }
        .close:hover { background: transparent; color: #fff; }
        .actions { display: flex; gap: 6px; flex-wrap: wrap; }
        .link { margin-left: auto; border: none; background: transparent; color: #8a90a6; padding: 5px 2px; }
        .link:hover { background: transparent; color: #f4f5f7; text-decoration: underline; }
        [hidden] { display: none !important; }
    `;
    // Constructable stylesheets are not blocked by a page's style-src CSP.
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS_TEXT);
      shadow.adoptedStyleSheets = [sheet];
    } catch (_) {
      const style = document.createElement('style');
      style.textContent = CSS_TEXT;
      shadow.append(style);
    }
    const tpl = document.createElement('template');
    tpl.innerHTML = `
      <div class="card" role="status" aria-live="polite">
        <div class="row">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
            <path fill="#5b5bf0" d="M12 2 4 5v6c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V5l-8-3z"/>
            <path fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" d="m9 9 6 6m0-6-6 6"/>
          </svg>
          <div class="title"></div>
          <button class="close" title="Dismiss" aria-label="Dismiss">×</button>
        </div>
        <div class="url"></div>
        <div class="actions">
          <button class="primary open">Open it</button>
          <button class="allow">Always allow this site</button>
          <button class="link mute" title="Turn off these notices (you can turn them back on in Settings)">Don't show</button>
        </div>
      </div>`;
    shadow.append(tpl.content);
    const $ = (s) => shadow.querySelector(s);
    const t = {
      host,
      title: $('.title'),
      url: $('.url'),
      open: $('.open'),
      allow: $('.allow'),
      mute: $('.mute'),
      close: $('.close'),
      actions: $('.actions'),
      count: 0,
      lastUrl: '',
      timer: 0,
      hovering: false,
    };

    const trusted = (fn) => (e) => {
      if (!e.isTrusted) return;
      e.stopPropagation();
      fn();
    };
    t.close.addEventListener('click', trusted(hideToast));
    t.open.addEventListener(
      'click',
      trusted(() => {
        if (t.lastUrl) send({ type: 'openUrl', url: t.lastUrl });
        hideToast();
      })
    );
    t.allow.addEventListener(
      'click',
      trusted(async () => {
        const res = await send({ type: 'allowSite', url: location.href });
        t.title.textContent = 'Popups allowed on ' + ((res && res.domain) || location.hostname);
        t.url.textContent = 'Reload the page to apply.';
        t.actions.replaceChildren();
        const reload = document.createElement('button');
        reload.className = 'primary';
        reload.textContent = 'Reload';
        reload.addEventListener('click', trusted(() => location.reload()));
        t.actions.append(reload);
        scheduleHide(8000);
      })
    );
    t.mute.addEventListener(
      'click',
      trusted(() => {
        send({ type: 'setSetting', key: 'showToast', value: false });
        hideToast();
      })
    );
    const card = shadow.querySelector('.card');
    card.addEventListener('mouseenter', () => {
      t.hovering = true;
      clearTimeout(t.timer);
    });
    card.addEventListener('mouseleave', () => {
      t.hovering = false;
      scheduleHide(4000);
    });
    return t;
  }

  function scheduleHide(ms) {
    if (!toast) return;
    clearTimeout(toast.timer);
    if (toast.hovering) return;
    toast.timer = setTimeout(hideToast, ms);
  }

  function hideToast() {
    if (!toast) return;
    clearTimeout(toast.timer);
    toast.host.remove();
    toast = null;
  }

  function showToast(url, kind) {
    if (!document.documentElement) return;
    if (!toast) toast = buildToast();
    toast.count += 1;
    if (kind === 'redirect') toast.redirects = (toast.redirects || 0) + 1;
    toast.title.textContent =
      toast.redirects === toast.count
        ? toast.count === 1 ? 'Redirect blocked' : toast.count + ' redirects blocked'
        : toast.count === 1 ? 'Popup blocked' : toast.count + ' popups blocked';
    if (url && isWebHref(url)) {
      toast.lastUrl = url;
      toast.url.textContent = url;
      toast.url.title = url;
      toast.open.hidden = false;
    } else if (!toast.lastUrl) {
      toast.url.textContent = 'The page tried to open a blank or script window.';
      toast.open.hidden = true;
    }
    if (!toast.host.isConnected) document.documentElement.appendChild(toast.host);
    scheduleHide(7000);
  }

  api.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'toast' && state.showToast !== false) showToast(msg.url, msg.kind);
  });
})();
