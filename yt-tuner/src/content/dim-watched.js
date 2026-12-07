// Isolated-world content script: dims videos you have already watched.
// YouTube draws a red progress bar on the thumbnail of any video you have started; we read
// its width and, when it is at or above the chosen threshold, add the class `ytt-watched`
// to the whole video card (dim-watched.css lowers its opacity to 0.5).
// Works on Home, Search results and the "up next" sidebar of the watch page.
(() => {
  'use strict';

  const MARK = 'ytt-watched';
  // Pages we dim on. Each progress bar must live inside one of these.
  const SCOPES = [
    'ytd-browse[page-subtype="home"]',
    'ytd-search',
    'ytd-watch-flexy #related'
  ];
  // The progress bar's "watched" fill, in the new and the legacy thumbnail layouts.
  const PROGRESS = [
    'ytd-thumbnail-overlay-resume-playback-renderer #progress',
    '.ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment',
    'yt-thumbnail-overlay-progress-bar-view-model [style*="width"]'
  ];
  // A whole video card (several of these can be nested inside each other).
  const CARDS = [
    'ytd-rich-item-renderer', 'ytd-video-renderer', 'ytd-compact-video-renderer',
    'yt-lockup-view-model', 'ytd-rich-grid-media'
  ].join(',');
  const PROGRESS_QUERY = SCOPES.flatMap((scope) => PROGRESS.map((p) => `${scope} ${p}`)).join(',');

  let active = false;
  let threshold = 70;
  let timer = null;

  function watchedPercent(el) {
    const m = /([\d.]+)%/.exec(el.style?.width || '');
    return m ? Number(m[1]) : 0;
  }

  // The outermost card, so nested cards are not dimmed twice (0.5 x 0.5 = 0.25).
  function outerCard(el) {
    let card = el.closest(CARDS);
    while (card) {
      const parent = card.parentElement?.closest(CARDS);
      if (!parent) break;
      card = parent;
    }
    return card;
  }

  function scan() {
    timer = null;
    const keep = new Set();
    if (active) {
      for (const bar of document.querySelectorAll(PROGRESS_QUERY)) {
        if (watchedPercent(bar) < threshold) continue;
        const card = outerCard(bar);
        if (card) keep.add(card);
      }
    }
    for (const el of document.querySelectorAll(`.${MARK}`)) {
      if (!keep.has(el)) el.classList.remove(MARK);
    }
    for (const el of keep) el.classList.add(MARK);
  }

  function schedule() {
    if (!timer) timer = setTimeout(scan, 250);
  }

  YTT.onSettings((s) => {
    active = s.enabled && s.dimWatched;
    threshold = s.dimThreshold;
    schedule();
  });

  // YouTube loads and recycles cards constantly, so rescan when the page changes.
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('yt-navigate-finish', schedule);
})();
