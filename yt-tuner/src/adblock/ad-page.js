// Personal-use YouTube ad blocker (shared by the Chrome and Firefox builds).
// MAIN-world content script, runs at document_start before any YouTube script.
//
// Layers:
//  1. Remove the ad list (adPlacements / adSlots / playerAds) from every player
//     response before the player reads it: the initial page data, JSON.parse,
//     fetch() and XHR. This is the method uBlock Origin relies on, and because no
//     ad is ever scheduled it also avoids the "Experiencing interruptions?" wait.
//  2. Remove the anti-adblock pop-up data and disable the "abnormality detected" callback.
//  3. Skip ads that still get through, including ones stitched into the video
//     stream (SSAP), by clicking Skip or jumping to the end of the ad.
//  4. If YouTube shows its "ad blockers are not allowed" error, reload the video once.
//  5. Hide page ads (feed, masthead, sidebar, search, merch) with CSS.
// Requests to ad servers are also blocked separately by adblock/rules.json.
(() => {
  'use strict';

  try {
    const cached = JSON.parse(localStorage.getItem('ytt-settings') || '{}');
    if (cached.adblock === false || cached.enabled === false) return;
  } catch { /* use default: enabled */ }

  const AD_KEYS = ['adPlacements', 'adSlots', 'playerAds'];
  const AD_MARKERS = /"(adPlacements|adSlots|playerAds|enforcementMessageViewModel|isAd)"/;
  const AD_URLS = /\/youtubei\/v1\/(player|get_watch|reel\/reel_watch_sequence)|\/playlist\?list=|\/watch\?/;

  // ---------------------------------------------------------------------------
  // 1 + 2. Response pruning
  // ---------------------------------------------------------------------------
  function prunePlayerResponse(pr) {
    if (!pr || typeof pr !== 'object') return;
    for (const key of AD_KEYS) {
      if (key in pr) delete pr[key];
    }
    const renderers = pr.auxiliaryUi?.messageRenderers;
    if (renderers?.enforcementMessageViewModel) delete renderers.enforcementMessageViewModel;
  }

  function prune(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 3) return obj;
    if (Array.isArray(obj)) {
      for (const item of obj) prune(item, depth + 1);
      return obj;
    }
    prunePlayerResponse(obj);
    if (obj.playerResponse) prunePlayerResponse(obj.playerResponse);
    if (obj.response?.playerResponse) prunePlayerResponse(obj.response.playerResponse);
    const prefetch = obj.endpoint?.watchEndpoint?.unserializedPrefetchData?.playerResponse;
    if (prefetch) prunePlayerResponse(prefetch);
    // Ads in the Shorts feed
    if (Array.isArray(obj.entries)) {
      obj.entries = obj.entries.filter((e) => !e?.command?.reelWatchEndpoint?.adClientParams?.isAd);
    }
    return obj;
  }

  // Page data embedded in the HTML: window.ytInitialPlayerResponse = {...}
  let initialPlayerResponse;
  try {
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true,
      get: () => initialPlayerResponse,
      set: (value) => { initialPlayerResponse = prune(value); }
    });
  } catch { /* already defined */ }

  // JSON.parse (used for embedded data and some responses). A Proxy keeps
  // the function looking native to YouTube's checks.
  JSON.parse = new Proxy(JSON.parse, {
    apply(target, thisArg, args) {
      const result = Reflect.apply(target, thisArg, args);
      try { prune(result); } catch { /* never break the page */ }
      return result;
    }
  });

  // fetch(): YouTube loads player data with POST /youtubei/v1/player etc.
  window.fetch = new Proxy(window.fetch, {
    apply(target, thisArg, args) {
      const input = args[0];
      const url = typeof input === 'string' ? input : input?.url || String(input);
      const promise = Reflect.apply(target, thisArg, args);
      if (!AD_URLS.test(url)) return promise;

      return promise.then(async (res) => {
        try {
          const type = res.headers.get('content-type') || '';
          if (!res.ok || !type.includes('json')) return res;
          const text = await res.clone().text();
          if (!AD_MARKERS.test(text)) return res;
          const body = JSON.stringify(prune(JSON.parse(text)));
          const clean = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
          Object.defineProperty(clean, 'url', { value: res.url });
          return clean;
        } catch {
          return res;
        }
      });
    }
  });

  // XMLHttpRequest: same responses, older code paths.
  const xhrUrls = new WeakMap();
  const xhrCache = new WeakMap();
  const XHR = XMLHttpRequest.prototype;
  XHR.open = new Proxy(XHR.open, {
    apply(target, xhr, args) {
      xhrUrls.set(xhr, String(args[1] || ''));
      xhrCache.delete(xhr);
      return Reflect.apply(target, xhr, args);
    }
  });

  function cleanedXhrText(xhr, raw) {
    if (xhr.readyState !== 4 || typeof raw !== 'string' || !AD_URLS.test(xhrUrls.get(xhr) || '')) return raw;
    if (!xhrCache.has(xhr)) {
      let text = raw;
      if (AD_MARKERS.test(raw)) {
        try { text = JSON.stringify(prune(JSON.parse(raw))); } catch { /* not JSON */ }
      }
      xhrCache.set(xhr, text);
    }
    return xhrCache.get(xhr);
  }

  for (const prop of ['responseText', 'response']) {
    const desc = Object.getOwnPropertyDescriptor(XHR, prop);
    if (!desc?.get) continue;
    Object.defineProperty(XHR, prop, {
      ...desc,
      get() {
        const raw = desc.get.call(this);
        if (prop === 'response' && this.responseType && this.responseType !== 'text') {
          // JSON response type: prune the parsed object in place.
          if (this.responseType === 'json' && AD_URLS.test(xhrUrls.get(this) || '')) {
            try { prune(raw); } catch { /* ignore */ }
          }
          return raw;
        }
        return cleanedXhrText(this, raw);
      }
    });
  }

  // YouTube's anti-adblock code registers an "onAbnormalityDetected" promise callback.
  // Replace that one callback with a no-op (technique taken from uBlock Origin's filters).
  Promise.prototype.then = new Proxy(Promise.prototype.then, {
    apply(target, thisArg, args) {
      const cb = args[0];
      if (typeof cb === 'function') {
        try {
          if (Function.prototype.toString.call(cb).includes('onAbnormalityDetected')) args[0] = () => {};
        } catch { /* ignore */ }
      }
      return Reflect.apply(target, thisArg, args);
    }
  });

  // ---------------------------------------------------------------------------
  // 3 + 4. Player watchdog: skip leftover ads, recover from the anti-adblock error
  // ---------------------------------------------------------------------------
  const SKIP_BUTTONS = '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button-slot button';
  let recoveredVideo = null;

  function watchdog() {
    const player = document.getElementById('movie_player');
    if (!player) return;

    if (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting')) {
      document.querySelector(SKIP_BUTTONS)?.click();

      let stitched = false;
      try { stitched = !!player.getStatsForNerds?.()?.debug_info?.startsWith?.('SSAP, AD'); } catch { /* ignore */ }

      if (stitched) {
        // Ad is part of the video stream: jump to the end of the ad's own timeline.
        const progress = player.getProgressState?.();
        if (progress?.duration > 0) player.seekTo?.(progress.duration);
      } else {
        // Separate ad video: jump to its end. Only if its length differs from the real
        // video's, so a lingering "ad-showing" class can never skip the content itself.
        const video = player.querySelector('video');
        const contentLength = Number(player.getPlayerResponse?.()?.videoDetails?.lengthSeconds) || 0;
        if (video && Number.isFinite(video.duration) && video.duration > 0 &&
            Math.abs(video.duration - contentLength) > 2 &&
            video.currentTime < video.duration - 0.1) {
          video.currentTime = video.duration;
        }
      }
      return;
    }

    // "Ad blockers are not allowed" player error links to support answer 3037019.
    const response = player.getPlayerResponse?.();
    const status = response?.playabilityStatus;
    const videoId = response?.videoDetails?.videoId;
    if (status?.status === 'UNPLAYABLE' && videoId && recoveredVideo !== videoId &&
        JSON.stringify(status.errorScreen || {}).includes('3037019')) {
      recoveredVideo = videoId;
      const start = response.playerConfig?.playbackStartConfig?.startSeconds || 0;
      player.loadVideoById?.(videoId, start);
    }
  }

  setInterval(watchdog, 250);

  // ---------------------------------------------------------------------------
  // 5. Cosmetic hiding
  // ---------------------------------------------------------------------------
  const style = document.createElement('style');
  style.id = 'ytt-adblock-style';
  style.textContent = `
    #masthead-ad,
    #player-ads,
    #shopping-timely-shelf,
    ytd-ad-slot-renderer,
    ytd-rich-item-renderer:has(ytd-ad-slot-renderer),
    ytd-rich-section-renderer:has(ytd-statement-banner-renderer),
    ytd-item-section-renderer:has(> #contents > ytd-ad-slot-renderer),
    ytd-in-feed-ad-layout-renderer,
    ytd-promoted-sparkles-web-renderer,
    ytd-promoted-video-renderer,
    ytd-display-ad-renderer,
    ytd-banner-promo-renderer,
    ytd-statement-banner-renderer,
    ytd-companion-slot-renderer,
    ytd-action-companion-ad-renderer,
    ytd-player-legacy-desktop-watch-ads-renderer,
    ytd-search-pyv-renderer,
    ytd-merch-shelf-renderer,
    ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"],
    yt-overlay-product-sticker,
    .ytp-ad-overlay-container,
    .ytp-ad-image-overlay,
    .ytp-suggested-action,
    #shorts-inner-container > .ytd-shorts:has(ytd-ad-slot-renderer),
    ytd-enforcement-message-view-model,
    tp-yt-paper-dialog:has(ytd-enforcement-message-view-model),
    body:has(ytd-enforcement-message-view-model) tp-yt-iron-overlay-backdrop {
      display: none !important;
    }`;
  const attach = () => { if (!style.isConnected) (document.head || document.documentElement).appendChild(style); };
  attach();
  new MutationObserver(attach).observe(document.documentElement, { childList: true });
})();
