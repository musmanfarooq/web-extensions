// MAIN-world content script (runs inside YouTube's own JavaScript context at document_start).
// Handles: videos per row, font size, watch-page sidebar size, hiding Shorts on Home.
(() => {
  'use strict';

  const CACHE_KEY = 'ytt-settings';
  // Fallback used only on the very first load, before bridge.js has cached real settings.
  const FALLBACK = { enabled: true, gridEnabled: true, videosPerRow: 5, fontScale: 100, sidebarScale: 100, hideShorts: true };

  // Master switch off = behave as if every feature were off.
  function resolve(stored) {
    const s = { ...FALLBACK, ...stored };
    if (s.enabled === false) Object.assign(s, { gridEnabled: false, fontScale: 100, sidebarScale: 100, hideShorts: false });
    return s;
  }

  let S = readCachedSettings();

  function readCachedSettings() {
    try {
      return resolve(JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'));
    } catch {
      return { ...FALLBACK };
    }
  }

  function columns() {
    const n = Math.round(Number(S.videosPerRow));
    return Number.isFinite(n) ? Math.min(12, Math.max(1, n)) : FALLBACK.videosPerRow;
  }

  // ---------------------------------------------------------------------------
  // Videos per row
  //
  // YouTube's rich grid (Home, Subscriptions, channel Videos tab) works out a column
  // count from the window width, stores it in `elementsPerRow`, and copies it into the
  // CSS variable --ytd-rich-grid-items-per-row. The count also decides how many items
  // YouTube puts in each row, so changing only the CSS is not enough. We add a getter
  // to Object.prototype so YouTube reads our number instead of its own. Shelves with
  // their own layout (Shorts, posts, games) keep YouTube's value.
  // ---------------------------------------------------------------------------
  const nativeValues = new WeakMap();
  const SPECIAL_SHELF_FLAGS = [
    'isSlimMediaShelfRenderer', 'isShortsShelf', 'isGameCardShelf',
    'isMiniGameCardShelf', 'isPostShelfRenderer', 'isLumiereShelfWithPosters'
  ];

  function flag(obj, name) {
    try {
      const v = obj[name];
      return typeof v === 'function' ? v.call(obj) : v;
    } catch {
      return false;
    }
  }

  function isSpecialShelf(obj) {
    return SPECIAL_SHELF_FLAGS.some((name) => flag(obj, name));
  }

  try {
    Object.defineProperty(Object.prototype, 'elementsPerRow', {
      configurable: true,
      get() {
        const native = nativeValues.get(this);
        if (typeof native === 'number' && S.gridEnabled && !isSpecialShelf(this)) return columns();
        return native;
      },
      set(value) {
        nativeValues.set(this, value);
      }
    });
  } catch (e) {
    console.warn('[YouTube Tweaks] grid hook unavailable', e);
  }

  // Ask existing grids to recalculate after a settings change.
  function relayoutGrids() {
    for (const el of document.querySelectorAll('ytd-rich-grid-renderer, ytd-rich-shelf-renderer')) {
      for (const target of [el, el.inst, el.polymerController]) {
        if (!target) continue;
        try { target.refreshGridLayoutNew?.(); } catch { /* not this version */ }
        try { target.resizeObserved?.(); } catch { /* not this version */ }
      }
    }
    window.dispatchEvent(new Event('resize'));
  }

  // ---------------------------------------------------------------------------
  // Stylesheet
  // ---------------------------------------------------------------------------
  const style = document.createElement('style');
  style.id = 'ytt-style';

  function buildCss() {
    const css = [];

    if (S.gridEnabled) {
      const n = columns();
      css.push(`
        /* Backup for the elementsPerRow hook: force the column variable too. */
        ytd-rich-grid-renderer { --ytd-rich-grid-items-per-row: ${n} !important; }
        /* Channel pages cap the grid width at YouTube's column count; remove the cap. */
        ytd-two-column-browse-results-renderer[page-subtype="channels"]:has(ytd-rich-grid-renderer:not([is-shorts-grid])) {
          width: calc(100% - 32px) !important;
          max-width: none !important;
        }`);
    }

    const font = Number(S.fontScale) / 100;
    if (font && font !== 1) {
      css.push(`
        /* Title + metadata text of every video card (new and legacy layouts). */
        .ytLockupMetadataViewModelTextContainer,
        ytd-rich-grid-media #details #meta,
        ytd-video-renderer .text-wrapper,
        ytd-compact-video-renderer .details,
        ytd-playlist-panel-video-renderer #meta {
          zoom: ${font};
        }`);
    }

    const side = Number(S.sidebarScale) / 100;
    if (side && side < 1) {
      css.push(`
        /* Watch page: narrower "up next" column (the player takes the freed space)... */
        ytd-watch-flexy {
          --ytd-watch-flexy-sidebar-width: ${Math.round(402 * side)}px !important;
          --ytd-watch-flexy-sidebar-min-width: ${Math.round(300 * side)}px !important;
        }
        /* ...and smaller thumbnails and text inside it. */
        ytd-watch-flexy #related { zoom: ${side}; }`);
    }

    if (S.hideShorts) {
      css.push(`
        ytd-browse[page-subtype="home"] :is(
          ytd-rich-section-renderer:has(ytd-rich-shelf-renderer[is-shorts]),
          ytd-rich-section-renderer:has(.shortsLockupViewModelHost),
          ytd-rich-item-renderer:has(.shortsLockupViewModelHost),
          ytd-rich-item-renderer:has(a[href^="/shorts/"]),
          ytd-reel-shelf-renderer
        ) { display: none !important; }`);
    }

    return css.join('\n');
  }

  function applyStyle() {
    style.textContent = buildCss();
    if (!style.isConnected) (document.head || document.documentElement).appendChild(style);
  }

  applyStyle();
  // YouTube sometimes rebuilds <head> during start-up; put the sheet back if that happens.
  new MutationObserver(() => {
    if (!style.isConnected) applyStyle();
  }).observe(document.documentElement, { childList: true });

  // ---------------------------------------------------------------------------
  // Live updates from the popup (via bridge.js)
  // ---------------------------------------------------------------------------
  document.addEventListener('ytt:settings', (e) => {
    const previous = S;
    try {
      S = resolve(JSON.parse(e.detail));
    } catch {
      return;
    }
    applyStyle();
    if (previous.gridEnabled !== S.gridEnabled || previous.videosPerRow !== S.videosPerRow) {
      relayoutGrids();
    }
    // The player sizes itself from the window, so nudge it after the sidebar changes.
    if (previous.sidebarScale !== S.sidebarScale) window.dispatchEvent(new Event('resize'));
  });
})();
