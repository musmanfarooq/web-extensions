# YouTube Tweaks

Personal browser extension that changes some YouTube settings back:

| Feature | Chrome | Firefox |
|---|:-:|:-:|
| Dislike count (estimates from [Return YouTube Dislike](https://returnyoutubedislike.com)) | ✓ | ✓ |
| Videos per row, 3–10 (Home, Subscriptions, channel pages) | ✓ | ✓ |
| Font size of video titles and details, 70–150% | ✓ | ✓ |
| Smaller "up next" sidebar on watch pages, 50–100% (bigger video) | ✓ | ✓ |
| Dim videos you've already watched (at or above a chosen % watched) on Home, Search and the watch sidebar | ✓ | ✓ |
| Hide Shorts on the Home page | ✓ | ✓ |
| Ad blocking (video ads, feed and page ads) | ✓ | ✓ |

Everything is controlled from the toolbar popup. The switch at the top of the popup turns the whole extension on or off. Changes apply straight away, except
**Block ads**, which needs a reload of the YouTube tab.

## Folders

```
src/       shared code used by both browsers (content scripts, popup, background, icons)
chrome/    Chrome-only files (manifest.json)
firefox/   Firefox-only files (manifest.json)
tools/     build scripts (plain Node.js, no npm install needed)
build/     build output: .zip, .crx, .xpi and unpacked folders
```

The build merges `src/` with `chrome/` or `firefox/`. Ad blocking (`src/adblock/`) is shared by both browsers.

## Building

Requires Node.js 18 or newer.

```
node tools/build.mjs            # both browsers
node tools/build.mjs chrome
node tools/build.mjs firefox
```

Or `npm run build` (also `npm run build:chrome` / `npm run build:firefox`), or double-click `tools/build.cmd`. Output in `build/`:

| File | Use |
|---|---|
| `youtube-tweaks-chrome-<ver>.zip` | Chrome Web Store upload format |
| `youtube-tweaks-chrome-<ver>.crx` | Signed Chrome package (see note below) |
| `youtube-tweaks-firefox-<ver>.zip` | Same contents as the .xpi |
| `youtube-tweaks-firefox-<ver>.xpi` | Unsigned Firefox add-on |
| `unpacked/chrome/`, `unpacked/firefox/` | Unpacked folders for loading directly in the browser |

The version comes from `package.json` and is written into both manifests.
Each build deletes that browser's previous archives and unpacked folder, so `build/` only
ever holds the latest version.

The `.crx` is signed with `tools/keys/chrome-key.pem`, which is created on the first build.
**Keep that file.** It decides the Chrome extension ID. Don't share it.

## Installing

### Firefox Developer Edition
1. Open `about:config` and set `xpinstall.signatures.required` to `false`.
2. Open `about:addons` → gear icon → **Install Add-on From File…** → choose
   `build/youtube-tweaks-firefox-<ver>.xpi`.
3. If the popup says the extension needs access to youtube.com, click **Allow**.

For quick testing without installing: `about:debugging` → This Firefox →
**Load Temporary Add-on** → pick `build/unpacked/firefox/manifest.json`. This copy is removed when Firefox restarts.

### Chrome
Chrome on Windows does not install `.crx` files from outside the Chrome Web Store. Use:
1. `chrome://extensions` → turn on **Developer mode**.
2. **Load unpacked** → choose `build/unpacked/chrome`.
After rebuilding, click the reload icon on the extension card.

## Updating

1. Change the code.
2. Increase `version` in `package.json`.
3. Run the build.
4. Firefox: install the new `.xpi` over the old one. Chrome: reload the unpacked extension.

Optional: check the Firefox build with Mozilla's linter:
`npx web-ext lint --source-dir build/unpacked/firefox`

## How it works (for maintenance)

- **`src/content/page.js`** runs inside YouTube's own JavaScript context at page start.
  YouTube's grid stores its column count in a property called `elementsPerRow`; a getter on
  `Object.prototype` replaces it with the chosen number. Shorts, posts and game shelves
  keep YouTube's value. A CSS override of `--ytd-rich-grid-items-per-row` backs this up. Font size uses CSS `zoom` on YouTube's lockup text class
  (`.ytLockupMetadataViewModelTextContainer`). Hiding Shorts is pure CSS.
- **`src/content/bridge.js`** reads settings from extension storage and passes them to
  page.js. It caches a copy in youtube.com's `localStorage` so page.js can read it before YouTube
  starts, and sends a `ytt:settings` event for live changes.
- **`src/content/dim-watched.js`** reads the width of the red resume-progress bar on each thumbnail
  and adds the class `ytt-watched` (opacity 0.5, in `dim-watched.css`) to the whole card when it
  is at or above the threshold. It only looks inside Home, Search and the watch sidebar.
- **`src/content/dislikes.js`** + **`src/background.js`** fetch
  `returnyoutubedislikeapi.com/votes?videoId=…` (rate limit: 100/min, 10,000/day; results cached
  for 30 min) and add the number to the dislike button. `dislikes.css` widens the button to fit it.
  If the count is missing, open the console (F12) and filter for `[YouTube Tweaks]`.
- **`src/adblock/ad-page.js`** removes `adPlacements` / `adSlots` / `playerAds` from
  player data (initial page data, `JSON.parse`, `fetch`, `XHR`). It also disables YouTube's
  anti-adblock check, skips ads stitched into the stream (SSAP), recovers from the
  "ad blockers not allowed" error, and hides page ads with CSS.
  **`src/adblock/rules.json`** blocks ad-server requests made by youtube.com.

When YouTube changes its page structure, the selectors in those files are what usually need
updating. [uBlock Origin's YouTube filters](https://github.com/uBlockOrigin/uAssets) are a good
reference for ad changes.

**Don't run this ad blocker and uBlock Origin on YouTube at the same time.** Turn **Block ads**
off here, or add YouTube to uBlock's trusted sites.

## Credits
Dislike data: [Return YouTube Dislike](https://returnyoutubedislike.com).
The grid technique is based on [YT Tweaks](https://github.com/pedrosouu/yt-tweaks) (MIT).
