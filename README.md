# Web Extensions

A monorepo for my browser extensions. Each extension supports **Chrome** (and other Chromium browsers such as Edge and Brave) and **Firefox** from a single codebase, using Manifest V3.

## Extensions

| Extension | What it does | Chrome | Firefox |
|---|---|:-:|:-:|
| [**Popup Shield**](popup-shield/) | Popup blocker. Stops popups, pop-unders and surprise new tabs, with a per-site allowlist, blocked-popup history and strict mode. No network requests, no tracking. | ✓ | ✓ |
| [**NoTrace**](no-trace/) | Blocks trackers, browser fingerprinting and third-party cookies. Global settings plus per-website overrides. | ✓ | ✓ |
| [**YouTube Tweaks**](youtube-tweaks/) | Restores dislike counts, sets videos per row and font size, hides Shorts, and blocks ads (Firefox only). | ✓ | ✓ |

See each extension's README for features, install steps and how it works.

## Repository layout

```
web-extensions/
├── popup-shield/      Popup Shield (src/, manifests/, tools/, tests)
├── youtube-tweaks/    YouTube Tweaks (src/, chrome/, firefox/, tools/)
├── no-trace/          NoTrace (src/, chrome/, firefox/, tools/), same layout as YouTube Tweaks
├── package.json       root scripts that build everything
└── .gitignore
```

Each extension is self-contained, with its own `package.json`, build scripts and version. The two follow slightly different conventions, which is why they keep separate READMEs:

| | Popup Shield | YouTube Tweaks |
|---|---|---|
| Shared code | `src/` | `src/` |
| Per-browser files | `manifests/chrome.json`, `manifests/firefox.json` | `chrome/`, `firefox/` (manifest, plus Firefox-only ad blocking) |
| Build script | `tools/build.js` | `tools/build.mjs` |
| Signing key (git-ignored) | `keys/popup-shield-chrome.pem` | `tools/keys/chrome-key.pem` |
| Tests | unit and end-to-end (`npm test`, `npm run e2e:*`) | none yet |

## Getting started

Requires [Node.js](https://nodejs.org) 22 or newer. There are no npm dependencies to install.

From the repo root:

```
npm run build                    # build every extension
npm run build:popup-shield
npm run build:youtube-tweaks
npm test                         # Popup Shield unit tests
```

Or run any script inside an extension's folder, for example `cd popup-shield && npm run e2e:firefox`.

Each build writes to that extension's `build/` folder:

```
build/
├── unpacked/chrome/     Load unpacked in chrome://extensions
├── unpacked/firefox/    Load Temporary Add-on in about:debugging
├── *.zip                Store uploads (Chrome Web Store, addons.mozilla.org)
├── *.crx                Signed Chrome package
└── *.xpi                Firefox package (unsigned)
```

### Loading a build

- **Chrome / Edge / Brave:** open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select `build/unpacked/chrome/`. Chrome mostly refuses `.crx` files from outside the Web Store, so this is the reliable route.
- **Firefox:** open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on…** and select `build/unpacked/firefox/manifest.json`. This lasts until Firefox restarts. For a permanent install the `.xpi` must be signed by Mozilla (free, can be unlisted). Popup Shield has an `npm run sign:firefox` script for this.

## Adding a new extension

1. Create a new folder at the repo root, for example `my-extension/`.
2. Give it its own `package.json` (with a `version`), a shared `src/`, per-browser manifests and a build script. Copying either existing extension is a good starting point.
3. Add `build:my-extension` to the root [package.json](package.json) and include it in `build`.
4. Add a row to the table above and write a README in its folder.

## Secrets

Chrome `.crx` signing keys (`*.pem`) fix each extension's ID. They are git-ignored at the root and in each extension. Back them up somewhere safe and never commit them. If a key is lost, the extension gets a new ID and won't update over existing installs.

## License

Popup Shield is released under the [MIT License](popup-shield/LICENSE). YouTube Tweaks does not have a license file yet.
