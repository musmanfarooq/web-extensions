// Isolated-world content script: shows dislike counts on watch pages.
// Counts are estimates from Return YouTube Dislike (https://returnyoutubedislike.com),
// fetched by background.js. Shorts are skipped because YouTube removed their dislike button.
//
// YouTube re-renders the like/dislike buttons often (reactive framework), so this script:
//  - only adds one <span> to the button and leaves YouTube's classes alone; dislikes.css widens the
//    icon-only button whenever our span is inside it,
//  - watches the button and puts the span back immediately if YouTube removes it,
//  - retries failed lookups.
// Open the browser console and filter by "[YouTube Tweaks]" to see what it's doing.
(() => {
  'use strict';

  const LOG = '[YouTube Tweaks]';
  const MARK = 'ytt-dislike-count';
  // Places YouTube has used for the watch-page like/dislike pair (newest first).
  const DISLIKE_BUTTON_SELECTORS = [
    'ytd-watch-metadata dislike-button-view-model button',
    '#top-level-buttons-computed dislike-button-view-model button',
    'ytd-menu-renderer dislike-button-view-model button',
    '#segmented-dislike-button button',
    'ytd-segmented-like-dislike-button-renderer #segmented-dislike-button button',
    'dislike-button-view-model button'
  ];
  const RETRY_DELAYS_MS = [2000, 5000, 15000];

  let enabled = true;
  let videoId = null;    // video the current count belongs to
  let label = null;      // formatted count, e.g. "12K"
  let attempts = 0;      // failed lookups for this video
  let retryAt = 0;       // time of the next retry, if a lookup failed
  let loading = false;
  let observed = null;   // button currently being watched
  let warnedMissing = false;
  let shownSince = 0;

  const observer = new MutationObserver(() => render());

  function currentVideoId() {
    if (location.pathname !== '/watch') return null;
    const id = new URLSearchParams(location.search).get('v');
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  }

  function format(n) {
    try {
      return new Intl.NumberFormat(document.documentElement.lang || undefined, {
        notation: 'compact',
        maximumFractionDigits: 1
      }).format(n);
    } catch {
      return String(n);
    }
  }

  function isVisible(el) {
    return el.getClientRects().length > 0 && !el.closest('[hidden]');
  }

  function findDislikeButton() {
    for (const selector of DISLIKE_BUTTON_SELECTORS) {
      for (const el of document.querySelectorAll(selector)) {
        if (isVisible(el) && !el.closest('ytd-reel-video-renderer, ytd-shorts')) return el;
      }
    }
    return null;
  }

  function removeCounts() {
    for (const el of document.querySelectorAll(`.${MARK}`)) el.remove();
  }

  function watch(button) {
    if (observed === button) return;
    observer.disconnect();
    observed = button;
    // Watch the button's host so we notice YouTube swapping the button or its contents.
    const host = button.closest('dislike-button-view-model, #segmented-dislike-button') || button;
    observer.observe(host, { childList: true, subtree: true });
  }

  // Put the count inside the dislike button. Safe to call often; does nothing if already right.
  function render() {
    if (!enabled || label === null || videoId !== currentVideoId()) return;
    const button = findDislikeButton();
    if (!button) {
      if (!warnedMissing && Date.now() - shownSince > 10000) {
        warnedMissing = true;
        console.warn(LOG, 'dislike button not found on this page; YouTube may have changed its layout');
      }
      return;
    }
    watch(button);

    let span = button.querySelector(`.${MARK}`);
    if (!span) {
      span = document.createElement('span');
      // YouTube's own text class gives it the right font; ours lets dislikes.css size the button.
      span.className = `ytSpecButtonShapeNextButtonTextContent ${MARK}`;
      span.title = 'Estimated dislikes, from Return YouTube Dislike (returnyoutubedislike.com)';
      // Insert after the icon (before YouTube's touch-feedback overlay, if any).
      const feedback = button.querySelector(':scope > yt-touch-feedback-shape, :scope > .ytSpecTouchFeedbackShapeHost');
      button.insertBefore(span, feedback);
    }
    if (span.textContent !== label) span.textContent = label;
  }

  async function lookup(id) {
    loading = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'ytt:votes', videoId: id });
      if (videoId !== id) return; // user already moved on
      if (res && typeof res.dislikes === 'number') {
        label = format(res.dislikes);
        console.info(LOG, `dislikes for ${id}: ${res.dislikes}`);
        render();
      } else {
        throw new Error(res?.error || 'empty response from background script');
      }
    } catch (e) {
      if (videoId !== id) return;
      const delay = RETRY_DELAYS_MS[attempts++];
      retryAt = delay ? Date.now() + delay : Infinity;
      console.warn(LOG, `dislike lookup failed for ${id}:`, e?.message || e, delay ? `(retrying in ${delay / 1000}s)` : '(giving up)');
    } finally {
      loading = false;
    }
  }

  function update() {
    const id = enabled ? currentVideoId() : null;

    if (id !== videoId) {
      videoId = id;
      label = null;
      attempts = 0;
      retryAt = 0;
      warnedMissing = false;
      shownSince = Date.now();
      removeCounts();
      if (!id) {
        observer.disconnect();
        observed = null;
        return;
      }
    }
    if (!id) return;

    if (label !== null) render();
    else if (!loading && Date.now() >= retryAt) lookup(id);
  }

  YTT.onSettings((s) => {
    const want = s.enabled && s.dislikes;
    if (enabled === want) return;
    enabled = want;
    videoId = null;
    label = null;
    removeCounts();
    update();
  });

  // YouTube is a single-page app: catch navigation by event and by a light 500 ms check.
  document.addEventListener('yt-navigate-finish', update);
  setInterval(update, 500);
})();
