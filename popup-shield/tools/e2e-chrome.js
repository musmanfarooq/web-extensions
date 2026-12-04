#!/usr/bin/env node
/*
 * End-to-end test for the Chrome build. Launches a throwaway Chrome profile,
 * loads ./chrome via the DevTools protocol, serves local test pages and drives
 * real (trusted) mouse clicks.
 *
 *   node tools/e2e-chrome.js ["C:/path/to/chrome.exe"]
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CHROME =
  process.argv[2] ||
  process.env.CHROME_PATH ||
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
  ].find((p) => fs.existsSync(p));

// Built by tools/build.js (npm run build) from src/ + manifests/chrome.json.
const EXT_DIR = path.resolve(__dirname, '..', 'build', 'unpacked', 'chrome');
const DEBUG_PORT = 9400 + Math.floor(Math.random() * 400);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- test pages
const PAGES = {
  '/target.html': '<title>target</title><h1>target page</h1>',
  '/click.html': `<title>click</title>
    <button id="open" style="position:fixed;left:10px;top:10px;width:200px;height:40px"
      onclick="window.__r = window.open('/target.html?from=button')">open</button>
    <button id="iframe" style="position:fixed;left:10px;top:60px;width:200px;height:40px"
      onclick="const f=document.createElement('iframe');document.body.appendChild(f);window.__r=f.contentWindow.open('/target.html?from=iframe')">iframe</button>
    <button id="detached" style="position:fixed;left:10px;top:110px;width:200px;height:40px"
      onclick="const a=document.createElement('a');a.href='/target.html?from=detached';a.target='_blank';a.click()">detached</button>
    <a id="link" href="/target.html?from=link" target="_blank" style="position:fixed;left:10px;top:160px;display:block;width:200px;height:40px;background:#ddd">link</a>
    <button id="frames" style="position:fixed;left:10px;top:210px;width:200px;height:40px"
      onclick="const f=document.createElement('iframe');document.body.appendChild(f);window.__r=window.frames[window.frames.length-1].open('/target.html?from=frames')">frames</button>
    <a id="plain" href="/target.html?from=ctrl" style="position:fixed;left:10px;top:260px;display:block;width:200px;height:40px;background:#ddd">plain</a>
    <button id="attached" style="position:fixed;left:10px;top:310px;width:200px;height:40px"
      onclick="const a=document.createElement('a');a.href='/target.html?from=attached';a.target='_blank';document.body.appendChild(a);a.click()">attached</button>
    <a id="cross" href="http://localhost:PORT/target.html?from=cross" target="_blank" style="position:fixed;left:10px;top:360px;display:block;width:200px;height:40px;background:#ddd">cross</a>
    <button id="twice" style="position:fixed;left:250px;top:10px;width:200px;height:40px"
      onclick="window.open('/target.html?from=twice1');window.open('/target.html?from=twice2')">twice</button>
    <button id="late" style="position:fixed;left:250px;top:60px;width:200px;height:40px"
      onclick="setTimeout(()=>window.open('/target.html?from=late'),1500)">late</button>
    <button id="popunder" style="position:fixed;left:250px;top:110px;width:200px;height:40px"
      onclick="const w=window.open('/target.html?from=popunder');if(w)w.blur();window.focus()">popunder</button>
    <a id="hijack" href="/target.html?from=hijack-link" style="position:fixed;left:250px;top:160px;display:block;width:200px;height:40px;background:#ddd"
      onclick="window.open('http://localhost:PORT/target.html?from=hijack-ad');return false">hijack</a>
    <a id="shim" href="http://localhost:PORT/target.html?from=shim-orig" target="_blank" style="position:fixed;left:250px;top:210px;display:block;width:200px;height:40px;background:#ddd"
      onclick="this.href='/target.html?from=shim-out'" oncontextmenu="this.href='/target.html?from=shim-ctx'">shim</a>
    <div id="text" style="position:fixed;left:250px;top:260px;width:200px;height:40px">just text</div>`,
};

function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const p = req.url.split('?')[0];
      const body = PAGES[p];
      if (!body) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(body.replaceAll('PORT', String(srv.address().port)));
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

// ---------------------------------------------------------------- CDP over WebSocket
class CDP {
  constructor(ws) {
    this.id = 0;
    this.pending = new Map();
    this.ws = ws;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message + ' ' + (msg.error.data || ''))) : resolve(msg.result);
      }
    };
  }
  static async connect(port) {
    let version;
    for (let i = 0; i < 100 && !version; i++) {
      try {
        version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json();
      } catch (_) {
        await sleep(100);
      }
    }
    if (!version) throw new Error('Chrome did not start');
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = rej;
    });
    return new CDP(ws);
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    this.ws.send(JSON.stringify(msg));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('timeout ' + method));
      }, 15000);
    });
  }
}

// ---------------------------------------------------------------- helpers
async function main() {
  if (!CHROME) throw new Error('Chrome not found; pass its path as an argument.');
  const srv = await startServer();
  const PORT = srv.address().port;
  const ORIGIN = 'http://127.0.0.1:' + PORT;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'popup-shield-e2e-'));

  const proc = spawn(
    CHROME,
    [
      '--headless=new',
      '--remote-debugging-port=' + DEBUG_PORT,
      // Branded Chrome 137+ ignores --load-extension unless this is set.
      '--disable-features=DisableLoadExtensionCommandLineSwitch,Translate',
      '--load-extension=' + EXT_DIR,
      '--user-data-dir=' + profile,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );
  const cdp = await CDP.connect(DEBUG_PORT);

  const results = [];
  const check = (name, ok, extra = '') => {
    results.push({ name, ok });
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  — ' + extra : ''));
  };

  try {
    // Service worker session for inspecting extension state.
    let swSession;
    for (let i = 0; i < 100 && !swSession; i++) {
      const { targetInfos } = await cdp.send('Target.getTargets');
      for (const t of targetInfos.filter((x) => x.type === 'service_worker' && x.url.endsWith('/background.js'))) {
        let sessionId, r;
        try {
          ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true }));
          r = await cdp.send(
            'Runtime.evaluate',
            { expression: `globalThis.chrome && chrome.runtime && chrome.runtime.getManifest().name`, returnByValue: true },
            sessionId
          );
        } catch (_) {
          continue; // built-in component extension we may not inspect
        }
        if (r.result && r.result.value === 'Popup Shield') {
          swSession = sessionId;
          break;
        }
        await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      }
      if (!swSession) await sleep(100);
    }
    if (!swSession) throw new Error('Popup Shield service worker not found');
    const swEval = async (expr) => {
      const r = await cdp.send(
        'Runtime.evaluate',
        { expression: expr, awaitPromise: true, returnByValue: true },
        swSession
      );
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result.value;
    };
    // Wait for onInstalled to register the main-world script.
    for (let i = 0; i < 50; i++) {
      const n = await swEval(`chrome.scripting.getRegisteredContentScripts().then(s => s.length)`);
      if (n) break;
      await sleep(100);
    }

    const pageTargets = async () =>
      (await cdp.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page');

    const { targetId } = await cdp.send('Target.createTarget', { url: ORIGIN + '/click.html' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    const evalPage = async (expr) =>
      (await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)).result.value;

    const load = async (url) => {
      await cdp.send('Page.navigate', { url }, sessionId);
      for (let i = 0; i < 50; i++) {
        await sleep(100);
        if ((await evalPage('document.readyState')) === 'complete') break;
      }
      await sleep(300);
    };

    const clickAt = async (selector, modifiers = 0, button = 'left') => {
      const box = await evalPage(
        `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.x + r.width/2, r.y + r.height/2]; })()`
      );
      const [x, y] = box;
      const base = { x, y, button, clickCount: 1, modifiers };
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId);
      await cdp.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed' }, sessionId);
      await cdp.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased' }, sessionId);
    };

    const clickAtPoint = async (x, y) => {
      const base = { x, y, button: 'left', clickCount: 1 };
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId);
      await cdp.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed' }, sessionId);
      await cdp.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased' }, sessionId);
    };

    const closeOthers = async () => {
      for (const t of await pageTargets()) {
        if (t.targetId !== targetId) await cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
      }
      await sleep(200);
    };

    const newTabsAfter = async (fn, wait = 900) => {
      await closeOthers();
      await fn();
      await sleep(wait);
      const pages = await pageTargets();
      return pages.filter((t) => t.targetId !== targetId);
    };

    const history = () => swEval(`chrome.storage.local.get('history').then(d => d.history || [])`);

    // Runs page script with browser-level user activation (so Chrome's own
    // popup blocker would let it through) but without any real click.
    const evalGesture = async (expr) =>
      (await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, userGesture: true }, sessionId)).result.value;
    const urls = (tabs) => tabs.map((t) => t.url).join();
    const opened = (tabs, from) => tabs.length === 1 && tabs[0].url.includes('from=' + from);

    await load(ORIGIN + '/click.html');
    check('main-world script injected', (await evalPage('!!window[Symbol.for("popup-shield.patched")]')) === true);

    // --- popups you asked for: open ---
    let extra = await newTabsAfter(() => clickAt('#open'));
    check('button click: window.open opens', opened(extra, 'button'), urls(extra));
    check('button click: window.open returns the window', (await evalPage('!!window.__r')) === true);

    extra = await newTabsAfter(() => clickAt('#twice'));
    check('one click = one popup (second one blocked)', opened(extra, 'twice1'), urls(extra));

    extra = await newTabsAfter(() => clickAt('#iframe'));
    // The browser itself refuses popups from a brand-new iframe (it never got
    // the click's activation), so these stay closed with or without us.
    check('iframe.contentWindow.open trick opens nothing', extra.length === 0, urls(extra));

    extra = await newTabsAfter(() => clickAt('#frames'));
    check('window.frames[n].open trick opens nothing', extra.length === 0, urls(extra));

    extra = await newTabsAfter(() => clickAt('#detached'));
    check('button click: detached <a target=_blank>.click() opens', opened(extra, 'detached'), urls(extra));

    extra = await newTabsAfter(() => clickAt('#attached'));
    check('button click: attached <a target=_blank>.click() opens', opened(extra, 'attached'), urls(extra));

    extra = await newTabsAfter(() => clickAt('#link'));
    check('user click on target=_blank link opens tab', opened(extra, 'link'), urls(extra));

    extra = await newTabsAfter(() => clickAt('#plain', 2 /* Ctrl */));
    check('Ctrl+click on a link opens tab', extra.length === 1, urls(extra));

    extra = await newTabsAfter(() => clickAt('#plain', 0, 'middle'));
    check('middle-click on a link opens tab', extra.length === 1, urls(extra));

    extra = await newTabsAfter(() => clickAt('#shim'), 1500);
    check('cross-site link rewritten on click (link shim) opens', opened(extra, 'shim-out'), urls(extra));

    // --- popups you never asked for: blocked ---
    extra = await newTabsAfter(() => clickAt('#late'), 2500);
    check('popup 1.5s after the click is blocked', extra.length === 0, urls(extra));

    extra = await newTabsAfter(() => clickAt('#popunder'), 1500);
    check('pop-under (popup.blur + opener.focus) is closed', extra.length === 0, urls(extra));

    extra = await newTabsAfter(() => clickAt('#hijack'));
    check('link click that opens a different site is blocked', extra.length === 0, urls(extra));

    extra = await newTabsAfter(() => evalGesture(`void window.open('/target.html?from=timed')`));
    check('window.open without a click is blocked', extra.length === 0, urls(extra));

    extra = await newTabsAfter(() => evalGesture(`document.getElementById('link').click()`));
    check('script click on a new-tab link is blocked', extra.length === 0, urls(extra));

    extra = await newTabsAfter(() =>
      evalGesture(`(() => { const a = document.createElement('a'); a.href = '/target.html?from=detached-script'; a.target = '_blank'; a.click(); })()`)
    );
    check('detached link clicked by script alone is blocked', extra.length === 0, urls(extra));

    await evalPage(`window.__any = () => window.open('/target.html?from=anywhere'); document.addEventListener('click', window.__any)`);
    extra = await newTabsAfter(() => clickAt('#text'));
    check('"click anywhere" handler: click on text is blocked', extra.length === 0, urls(extra));
    extra = await newTabsAfter(() => clickAt('#open'));
    check('"click anywhere" handler: button opens only its own popup', opened(extra, 'button'), urls(extra));
    await evalPage(`document.removeEventListener('click', window.__any)`);

    await evalPage(`(() => { const d = document.createElement('div'); d.id = 'overlay';
      d.style.cssText = 'position:fixed;inset:0;z-index:99;background:transparent;cursor:pointer';
      d.onclick = () => { window.open('/target.html?from=overlay'); d.remove(); };
      document.body.appendChild(d); })()`);
    extra = await newTabsAfter(() => clickAt('#text'));
    check('invisible full-page overlay click is blocked', extra.length === 0, urls(extra));

    const h = await history();
    const hs = h.map((x) => x.url.replace(ORIGIN, '')).join(', ');
    check('history recorded the 9 blocked popups', h.length === 9, hs);
    check('history entries are distinct', new Set(h.map((x) => x.url)).size === h.length);
    check('history does not contain allowed popups', !/from=(button|twice1|iframe|frames|shim)/.test(hs), hs);

    const badge = await swEval(`(async () => chrome.action.getBadgeText({ tabId: (await chrome.tabs.query({})).find(t => t.url.includes('click.html')).id }))()`);
    check('badge shows per-tab count', Number(badge) >= 4, 'badge=' + badge);

    // Right-click: "Open link in new tab" must be explained by the intent,
    // including when the page rewrites the href in its contextmenu handler.
    await load(ORIGIN + '/click.html');
    await clickAt('#shim', 0, 'right');
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId).catch(() => {});
    await sleep(300);
    const ctxOk = await swEval(`(async () => {
      const tab = (await chrome.tabs.query({})).find(t => t.url.includes('click.html'));
      return [hasIntent(tab.id, '${ORIGIN}/target.html?from=shim-ctx'), hasIntent(tab.id, 'http://localhost:${PORT}/target.html?from=shim-orig')];
    })()`);
    check('right-click: rewritten link URL is recognised', ctxOk[0] === true, JSON.stringify(ctxOk));
    check('right-click: original link URL is recognised', ctxOk[1] === true, JSON.stringify(ctxOk));

    // Settings open inside the toolbar panel (no separate tab).
    {
      const extId = await swEval('chrome.runtime.id');
      const { targetId: pt } = await cdp.send('Target.createTarget', { url: 'chrome-extension://' + extId + '/popup/popup.html' });
      const { sessionId: ps } = await cdp.send('Target.attachToTarget', { targetId: pt, flatten: true });
      const pev = async (expr) =>
        (await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, ps)).result.value;
      await sleep(800);
      const tabsBefore = (await pageTargets()).length;
      await pev(`document.getElementById('openOptions').click()`);
      let ready = false;
      for (let i = 0; i < 30 && !ready; i++) {
        await sleep(100);
        ready = await pev(`(() => { const d = document.getElementById('settingsFrame').contentDocument; return !!(d && d.querySelector('[data-setting=strictMode]') && d.documentElement.classList.contains('embed')); })()`);
      }
      check('panel: Settings opens inside the panel', ready && (await pev(`document.getElementById('mainView').hidden && !document.getElementById('settingsView').hidden`)) === true);
      check('panel: Settings did not open a new tab', (await pageTargets()).length === tabsBefore);
      if (process.env.SCREENSHOT_DIR) {
        fs.mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 370, height: 560, deviceScaleFactor: 1, mobile: false }, ps);
        await sleep(500);
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, ps);
        fs.writeFileSync(path.join(process.env.SCREENSHOT_DIR, 'chrome-popup-settings.png'), Buffer.from(data, 'base64'));
      }
      await pev(`document.getElementById('settingsFrame').contentDocument.querySelector('[data-setting=strictMode]').click()`);
      await sleep(400);
      check('panel: a setting changed there is saved', (await swEval(`chrome.storage.local.get('settings').then(d => d.settings.strictMode)`)) === true);
      await swEval(`chrome.storage.local.get('settings').then(d => chrome.storage.local.set({ settings: { ...d.settings, strictMode: false } }))`);
      await pev(`document.getElementById('backBtn').click()`);
      check('panel: Back returns to the main view', (await pev(`!document.getElementById('mainView').hidden && document.getElementById('settingsView').hidden`)) === true);
      await cdp.send('Target.closeTarget', { targetId: pt });
    }

    if (process.env.SCREENSHOT_DIR) {
      const dir = process.env.SCREENSHOT_DIR;
      fs.mkdirSync(dir, { recursive: true });
      const shoot = async (sid, file, w, h) => {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sid);
        await sleep(400);
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sid);
        fs.writeFileSync(path.join(dir, file), Buffer.from(data, 'base64'));
      };
      await shoot(sessionId, 'chrome-notice.png', 800, 450);
      const extId = await swEval('chrome.runtime.id');
      for (const [page, w, h] of [['popup/popup.html', 370, 600], ['options/options.html', 900, 1300]]) {
        const { targetId: t } = await cdp.send('Target.createTarget', { url: 'chrome-extension://' + extId + '/' + page });
        const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId: t, flatten: true });
        await cdp.send('Page.enable', {}, sid);
        await sleep(800);
        await shoot(sid, 'chrome-' + page.split('/')[0] + '.png', w, h);
        await cdp.send('Target.closeTarget', { targetId: t });
      }
    }

    // "Open it" in the in-page notice reopens the blocked popup.
    await load(ORIGIN + '/click.html');
    await closeOthers();
    await evalGesture(`void window.open('/target.html?from=button')`);
    await sleep(600);
    const noticeBox = await evalPage(`(() => { const r = document.querySelector('popup-shield-notice').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.bottom)]; })()`);
    {
      const before = new Set((await pageTargets()).map((t) => t.targetId));
      await clickAtPoint(noticeBox[0] + 30, noticeBox[1] - 27);
      await sleep(1000);
      extra = (await pageTargets()).filter((t) => !before.has(t.targetId));
    }
    check('notice "Open it" opens the blocked popup', extra.length === 1 && /from=button/.test(extra.map((t) => t.url).join()), extra.map((t) => t.url).join());

    // History cap: block 12 distinct URLs.
    await newTabsAfter(() => evalGesture(`for (let i = 0; i < 12; i++) window.open('/target.html?n=' + i)`));
    await sleep(500);
    const h2 = await history();
    check('history is capped at 10', h2.length === 10, 'len=' + h2.length);
    check('newest entry first', h2[0].url.endsWith('n=11'), h2[0].url);

    // Strict mode: plain click on a cross-site target=_blank link is blocked.
    await swEval(`chrome.storage.local.get('settings').then(d => chrome.storage.local.set({ settings: { ...d.settings, strictMode: true } }))`);
    await load(ORIGIN + '/click.html');
    extra = await newTabsAfter(() => clickAt('#cross'));
    check('strict mode blocks cross-site new-tab link', extra.length === 0, extra.map((t) => t.url).join());
    extra = await newTabsAfter(() => clickAt('#link'));
    check('strict mode still allows same-site new-tab link', extra.length === 1, extra.map((t) => t.url).join());
    await swEval(`chrome.storage.local.get('settings').then(d => chrome.storage.local.set({ settings: { ...d.settings, strictMode: false } }))`);

    // Allowlist the site; after reload, popups work.
    await swEval(`chrome.storage.local.set({ allowlist: ['127.0.0.1'] })`);
    await sleep(500);
    await load(ORIGIN + '/click.html');
    check('main-world script NOT injected on allowlisted site', (await evalPage('!!window[Symbol.for("popup-shield.patched")]')) === false);
    const scriptPopup = () => evalGesture(`void window.open('/target.html?from=script')`);
    extra = await newTabsAfter(scriptPopup);
    check('allowlisted site: unrequested window.open works', extra.length === 1, urls(extra));
    extra = await newTabsAfter(() =>
      evalGesture(`(() => { const a = document.createElement('a'); a.href = '/target.html?from=detached'; a.target = '_blank'; a.click(); })()`)
    );
    check('allowlisted site: detached link works', extra.length === 1, urls(extra));

    // Remove from allowlist, then pause globally.
    await swEval(`chrome.storage.local.set({ allowlist: [] })`);
    await sleep(500);
    await load(ORIGIN + '/click.html');
    check('removed from allowlist: main-world script injected again', (await evalPage('!!window[Symbol.for("popup-shield.patched")]')) === true);
    extra = await newTabsAfter(scriptPopup);
    check('removed from allowlist: window.open blocked again', extra.length === 0, urls(extra));
    await swEval(`chrome.storage.local.get('settings').then(d => chrome.storage.local.set({ settings: { ...d.settings, enabled: false } }))`);
    await sleep(500);
    await load(ORIGIN + '/click.html');
    extra = await newTabsAfter(scriptPopup);
    check('paused: window.open works', extra.length === 1, urls(extra));
    await swEval(`chrome.storage.local.get('settings').then(d => chrome.storage.local.set({ settings: { ...d.settings, enabled: true } }))`);
    await sleep(500);
    await load(ORIGIN + '/click.html');
    extra = await newTabsAfter(scriptPopup);
    check('re-enabled: window.open blocked again', extra.length === 0, urls(extra));

    // Layer 2 alone: simulate popups that slip past layer 1.
    await swEval(`chrome.scripting.unregisterContentScripts({ ids: ['popup-shield-main'] })`);
    await load(ORIGIN + '/click.html');
    check('(layer-2 test) main-world script removed', (await evalPage('!!window[Symbol.for("popup-shield.patched")]')) === false);
    extra = await newTabsAfter(scriptPopup, 1500);
    check('layer 2 closes an unrequested new tab', extra.length === 0, urls(extra));
    extra = await newTabsAfter(() => clickAt('#link'), 1500);
    check('layer 2 keeps a user-clicked new-tab link', extra.length === 1, urls(extra));
    extra = await newTabsAfter(() => clickAt('#open'), 1500);
    check('layer 2 keeps a popup from a real button click', extra.length === 1, urls(extra));
    await load(ORIGIN + '/click.html');
    extra = await newTabsAfter(() => clickAt('#shim'), 1500);
    check('layer 2 keeps a rewritten cross-site link', opened(extra, 'shim-out'), urls(extra));
    extra = await newTabsAfter(async () => {
      await clickAt('#text');
      await scriptPopup();
    }, 1500);
    check('layer 2: a click on plain text does not excuse a popup', extra.length === 0, urls(extra));
  } finally {
    await cdp.send('Browser.close').catch(() => proc.kill());
    srv.close();
    await sleep(500);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch (_) {}
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
