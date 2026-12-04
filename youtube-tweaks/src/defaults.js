// Shared settings model. Loaded by the popup and by the isolated-world content scripts.
// (The MAIN-world page script keeps its own tiny fallback copy because it cannot see this file.)
(() => {
  const DEFAULTS = Object.freeze({
    dislikes: true,      // Show Return YouTube Dislike counts on watch pages
    gridEnabled: true,   // Override how many videos YouTube shows per row
    videosPerRow: 5,     // 3–10
    fontScale: 100,      // % size of video titles/metadata everywhere
    hideShorts: true,    // Hide Shorts shelves/items on the Home page
    adblock: true        // Firefox build only; ignored by the Chrome build
  });

  const LIMITS = Object.freeze({
    videosPerRow: { min: 3, max: 10, step: 1 },
    fontScale: { min: 70, max: 150, step: 5 }
  });

  function clamp(value, { min, max, step }) {
    const n = Math.round(Number(value) / step) * step;
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null;
  }

  // Merge stored values over the defaults and drop anything invalid.
  function normalize(stored = {}) {
    const out = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS)) {
      const value = stored[key];
      if (value === undefined) continue;
      if (typeof DEFAULTS[key] === 'boolean') out[key] = value === true;
      else if (LIMITS[key]) out[key] = clamp(value, LIMITS[key]) ?? DEFAULTS[key];
    }
    return out;
  }

  globalThis.YTT = Object.assign(globalThis.YTT || {}, { DEFAULTS, LIMITS, normalize });
})();
