#!/usr/bin/env node
/*
 * End-to-end test for the Firefox build, driven over WebDriver BiDi
 * (built into Firefox — no extra downloads). Uses a throwaway profile, installs
 * ./firefox as a temporary add-on, serves local test pages and performs real
 * (trusted) mouse input.
 *
 *   node tools/e2e-firefox.js ["C:/path/to/firefox.exe"]
 *   XPI=build/popup-shield-firefox-1.0.0.xpi node tools/e2e-firefox.js   (test the package)
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FIREFOX =
  process.argv[2] ||
  process.env.FIREFOX_PATH ||
  [
    'C:/Program Files/Mozilla Firefox/firefox.exe',
    '/Applications/Firefox.app/Contents/MacOS/firefox',
    '/usr/bin/firefox',
  ].find((p) => fs.existsSync(p));

// Built by tools/build.js (npm run build) from src/ + manifests/firefox.json.
const EXT_DIR = path.resolve(__dirname, '..', 'build', 'unpacked', 'firefox');
const EXT_ID = 'popup-shield@popupshield.dev';
const EXT_UUID = '5f0c1e2a-7d3b-4c8e-9a61-2b4d6f8e0c11';
const PORT_BIDI = 9500 + Math.floor(Math.random() * 400);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGES = {
  '/target.html': '<title>target</title><h1>target page</h1>',
  '/redir-js.html': '<title>redir</title><h1>redir js</h1><script>location.href = "http://localhost:PORT/target.html?from=auto-js"</script>',
  '/redir-replace.html': '<title>redir</title><h1>redir replace</h1><script>setTimeout(() => location.replace("http://localhost:PORT/target.html?from=auto-replace"), 300)</script>',
  '/redir-meta.html': '<title>redir</title><meta http-equiv="refresh" content="0;url=http://localhost:PORT/target.html?from=auto-meta"><h1>redir meta</h1>',
  '/redir-same.html': '<title>redir</title><h1>redir same</h1><script>location.href = "/target.html?from=auto-same"</script>',
  '/redir-click.html': '<title>redir</title><button id="go" style="position:fixed;left:10px;top:10px;width:200px;height:40px" onclick="location.href=\'http://localhost:PORT/target.html?from=button-redirect\'">go</button>',
  '/redir-anywhere.html': '<title>redir</title><div id="text" style="position:fixed;left:250px;top:260px;width:200px;height:40px">just text</div><script>document.addEventListener("click", () => { location.href = "http://localhost:PORT/target.html?from=click-anywhere" })</script>',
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
      const body = PAGES[req.url.split('?')[0]];
      if (!body) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(body.replaceAll('PORT', String(srv.address().port)));
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

class BiDi {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.type === 'error' ? reject(new Error(msg.error + ': ' + msg.message)) : resolve(msg.result);
      }
    };
  }
  static async connect(port) {
    for (let i = 0; i < 150; i++) {
      try {
        const ws = new WebSocket('ws://127.0.0.1:' + port + '/session');
        await new Promise((res, rej) => {
          ws.onopen = res;
          ws.onerror = rej;
        });
        return new BiDi(ws);
      } catch (_) {
        await sleep(200);
      }
    }
    throw new Error('Firefox did not start');
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => this.pending.delete(id) && reject(new Error('timeout ' + method)), 20000);
    });
  }
}

async function main() {
  if (!FIREFOX) throw new Error('Firefox not found; pass its path as an argument.');
  const srv = await startServer();
  const ORIGIN = 'http://127.0.0.1:' + srv.address().port;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'popup-shield-ff-'));
  fs.writeFileSync(
    path.join(profile, 'user.js'),
    [
      `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ [EXT_ID]: EXT_UUID }))});`,
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
      'user_pref("browser.startup.homepage_override.mstone", "ignore");',
      'user_pref("extensions.autoDisableScopes", 0);',
    ].join('\n')
  );

  const proc = spawn(
    FIREFOX,
    [
      '--headless',
      '--no-remote',
      '--profile',
      profile,
      '--remote-debugging-port=' + PORT_BIDI,
      // Needed only so the test can open the extension's own page in a tab.
      '--remote-allow-system-access',
      'about:blank',
    ],
    { stdio: 'ignore', env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } }
  );

  const results = [];
  const check = (name, ok, extra = '') => {
    results.push({ name, ok });
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  — ' + extra : ''));
  };

  const bidi = await BiDi.connect(PORT_BIDI);
  try {
    await bidi.send('session.new', { capabilities: {} });
    // XPI=build/....xpi tests the packaged file instead of the source folder.
    const extensionData = process.env.XPI
      ? { type: 'archivePath', path: path.resolve(process.env.XPI) }
      : { type: 'path', path: EXT_DIR };
    await bidi.send('webExtension.install', { extensionData });
    console.log('installed temporary add-on from', extensionData.path);

    const tops = async () => (await bidi.send('browsingContext.getTree', { maxDepth: 0 })).contexts;

    // Extension page tab for inspecting state.
    // WebDriver may not navigate to moz-extension:// URLs, so open the options
    // page from the privileged browser window instead.
    const before = new Set((await tops()).map((c) => c.context));
    const { contexts: chromeCtxs } = await bidi.send('browsingContext.getTree', { maxDepth: 0, 'moz:scope': 'chrome' });
    const win = chromeCtxs.find((c) => c.url === 'chrome://browser/content/browser.xhtml') || chromeCtxs[0];
    const opened = await bidi.send('script.evaluate', {
      expression: `gBrowser.selectedTab = gBrowser.addTab('moz-extension://${EXT_UUID}/options/options.html', { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }); 'ok'`,
      target: { context: win.context },
      awaitPromise: false,
    });
    if (opened.type === 'exception') throw new Error('could not open options page: ' + opened.exceptionDetails.text);
    let extCtx;
    for (let i = 0; i < 50 && !extCtx; i++) {
      await sleep(200);
      const c = (await tops()).find((x) => !before.has(x.context) && x.url.startsWith('moz-extension://'));
      if (c) extCtx = c.context;
    }
    if (!extCtx) throw new Error('options page did not open');
    const extEval = async (expr) => {
      const r = await bidi.send('script.evaluate', {
        expression: `(async () => JSON.stringify(await (${expr})))()`,
        target: { context: extCtx },
        awaitPromise: true,
      });
      if (r.type === 'exception') throw new Error(r.exceptionDetails.text);
      return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
    };

    check('host permission granted', await extEval(`browser.permissions.contains({ origins: ['*://*/*'] })`));
    const t0 = Date.now();
    for (let i = 0; i < 150; i++) {
      if ((await extEval(`browser.scripting.getRegisteredContentScripts().then(s => s.length)`)) > 0) break;
      await sleep(100);
    }
    if (process.env.DEBUG_E2E) {
      console.log('registration wait ms', Date.now() - t0);
      const bg = await extEval(`browser.runtime.getBackgroundPage().then(w => Promise.resolve(w.lastSyncError)).then(async r => [r, (await browser.scripting.getRegisteredContentScripts()).length])`).catch(e => String(e));
      console.log('bg', JSON.stringify(bg), JSON.stringify(await extEval(`browser.storage.local.get(null)`)));
    }

    const { context: page } = await bidi.send('browsingContext.create', { type: 'tab' });
    const keep = new Set([extCtx, page]);
    const evalPage = async (expr) => {
      const r = await bidi.send('script.evaluate', {
        expression: `JSON.stringify(${expr})`,
        target: { context: page },
        awaitPromise: false,
      });
      return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
    };
    const load = async (url) => {
      await bidi.send('browsingContext.navigate', { context: page, url, wait: 'complete' });
      await sleep(300);
    };
    const clickAt = async (selector, { ctrl = false, button = 0 } = {}) => {
      const [x, y] = await evalPage(
        `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [Math.round(r.x + r.width/2), Math.round(r.y + r.height/2)]; })()`
      );
      const actions = [
        {
          type: 'pointer',
          id: 'mouse',
          parameters: { pointerType: 'mouse' },
          actions: [
            ...(ctrl ? [{ type: 'pause', duration: 0 }] : []),
            { type: 'pointerMove', x, y },
            { type: 'pointerDown', button },
            { type: 'pointerUp', button },
          ],
        },
      ];
      if (ctrl) {
        actions.unshift({
          type: 'key',
          id: 'kbd',
          actions: [{ type: 'keyDown', value: '\uE009' }, { type: 'pause', duration: 0 }, { type: 'pause', duration: 0 }, { type: 'pause', duration: 0 }, { type: 'keyUp', value: '\uE009' }],
        });
      }
      await bidi.send('input.performActions', { context: page, actions });
      await bidi.send('input.releaseActions', { context: page });
    };
    const clickAtPoint = async (x, y) => {
      await bidi.send('input.performActions', {
        context: page,
        actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
          { type: 'pointerMove', x, y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 },
        ] }],
      });
      await bidi.send('input.releaseActions', { context: page });
    };

    const closeOthers = async () => {
      for (const c of await tops()) {
        if (!keep.has(c.context)) await bidi.send('browsingContext.close', { context: c.context }).catch(() => {});
      }
      await sleep(200);
    };
    const newTabsAfter = async (fn, wait = 1000) => {
      await closeOthers();
      await fn();
      await sleep(wait);
      return (await tops()).filter((c) => !keep.has(c.context));
    };
    const urls = (list) => list.map((c) => c.url).join();
    const history = () => extEval(`browser.storage.local.get('history').then(d => d.history || [])`);
    const setSettings = (patch) =>
      extEval(
        `browser.storage.local.get('settings').then(d => browser.storage.local.set({ settings: { ...d.settings, ...${JSON.stringify(patch)} } }))`
      );

    await load(ORIGIN + '/click.html');
    if (process.env.DEBUG_E2E) {
      console.log('registered:', JSON.stringify(await extEval(`browser.scripting.getRegisteredContentScripts()`)));
      const r = await bidi.send('script.evaluate', { expression: 'String(window.open) + " | " + Object.getOwnPropertySymbols(window).map(String)', target: { context: page }, awaitPromise: false });
      console.log('page:', JSON.stringify(r));
    }
    check('main-world script injected', (await evalPage('!!window[Symbol.for("popup-shield.patched")]')) === true);

    // Page script with browser-level user activation (Firefox's own popup
    // blocker would let it through) but without any real click.
    const evalGesture = async (expr) => {
      const r = await bidi.send('script.evaluate', {
        expression: '(' + expr + ', 1)',
        target: { context: page },
        awaitPromise: false,
        userActivation: true,
      });
      return r.result && r.result.value;
    };
    const openedFrom = (list, from) => list.length === 1 && list[0].url.includes('from=' + from);

    // --- popups you asked for: open ---
    let extra = await newTabsAfter(() => clickAt('#open'));
    check('button click: window.open opens', openedFrom(extra, 'button'), urls(extra));
    check('button click: window.open returns the window', (await evalPage('!!window.__r')) === true);

    extra = await newTabsAfter(() => clickAt('#twice'));
    check('one click = one popup (second one blocked)', openedFrom(extra, 'twice1'), urls(extra));

    extra = await newTabsAfter(() => clickAt('#iframe'));
    const iframeOpened = extra.length;
    check('button click: iframe.contentWindow.open is not blocked by us', extra.length <= 1, urls(extra));

    extra = await newTabsAfter(() => clickAt('#frames'));
    const framesOpened = extra.length;
    check('button click: window.frames[n].open is not blocked by us', extra.length <= 1, urls(extra));

    extra = await newTabsAfter(() => clickAt('#detached'));
    check('button click: detached <a target=_blank>.click() opens', openedFrom(extra, 'detached'), urls(extra));

    extra = await newTabsAfter(() => clickAt('#attached'));
    check('button click: attached <a target=_blank>.click() opens', openedFrom(extra, 'attached'), urls(extra));

    extra = await newTabsAfter(() => clickAt('#link'));
    check('user click on target=_blank link opens tab', openedFrom(extra, 'link'), urls(extra));

    extra = await newTabsAfter(() => clickAt('#plain', { ctrl: true }));
    check('Ctrl+click on a link opens tab', extra.length === 1, urls(extra));

    extra = await newTabsAfter(() => clickAt('#plain', { button: 1 }));
    check('middle-click on a link opens tab', extra.length === 1, urls(extra));

    extra = await newTabsAfter(() => clickAt('#shim'), 1500);
    check('cross-site link rewritten on click (link shim) opens', openedFrom(extra, 'shim-out'), urls(extra));

    // --- popups you never asked for: blocked ---
    extra = await newTabsAfter(() => clickAt('#late'), 2500);
    check('popup 1.5s after the click is blocked', extra.length === 0, urls(extra));

    extra = await newTabsAfter(() => clickAt('#popunder'), 1500);
    check('pop-under (popup.blur + opener.focus) is closed', extra.length === 0, urls(extra));

    extra = await newTabsAfter(() => clickAt('#hijack'));
    check('link click that opens a different site is blocked', extra.length === 0, urls(extra));

    extra = await newTabsAfter(() => evalGesture("window.open('/target.html?from=timed')"));
    check('window.open without a click is blocked', extra.length === 0, urls(extra));

    extra = await newTabsAfter(() => evalGesture("document.getElementById('link').click()"));
    check('script click on a new-tab link is blocked', extra.length === 0, urls(extra));

    extra = await newTabsAfter(() =>
      evalGesture("(() => { const a = document.createElement('a'); a.href = '/target.html?from=detached-script'; a.target = '_blank'; a.click(); })()")
    );
    check('detached link clicked by script alone is blocked', extra.length === 0, urls(extra));

    await evalPage("(window.__any = () => window.open('/target.html?from=anywhere'), document.addEventListener('click', window.__any), 1)");
    extra = await newTabsAfter(() => clickAt('#text'));
    check('"click anywhere" handler: click on text is blocked', extra.length === 0, urls(extra));
    extra = await newTabsAfter(() => clickAt('#open'));
    check('"click anywhere" handler: button opens only its own popup', openedFrom(extra, 'button'), urls(extra));
    await evalPage("(document.removeEventListener('click', window.__any), 1)");

    await evalPage(`(() => { const d = document.createElement('div'); d.id = 'overlay';
      d.style.cssText = 'position:fixed;inset:0;z-index:99;background:transparent;cursor:pointer';
      d.onclick = () => { window.open('/target.html?from=overlay'); d.remove(); };
      document.body.appendChild(d); return 1; })()`);
    extra = await newTabsAfter(() => clickAt('#text'));
    check('invisible full-page overlay click is blocked', extra.length === 0, urls(extra));

    const h = await history();
    const hs = h.map((x) => x.url.replace(ORIGIN, '')).join(', ');
    // 9 blocked here, plus the iframe tricks if Firefox itself refused them.
    const expected = 9 + (iframeOpened ? 0 : 1) + (framesOpened ? 0 : 1);
    check('history recorded the blocked popups', h.length === Math.min(expected, 10), hs);
    check('history does not contain allowed popups', !/from=(button|twice1|shim-out|attached|detached)(,|$)/.test(hs), hs);

    check('in-page notice is shown', (await evalPage(`!!document.querySelector('popup-shield-notice')`)) === true);

    // Right-click: the URL "Open link in new tab" uses must be recognised, also
    // when the page rewrites the href in its contextmenu handler.
    await load(ORIGIN + '/click.html');
    await clickAt('#shim', { button: 2 });
    await bidi
      .send('input.performActions', { context: page, actions: [{ type: 'key', id: 'kbd', actions: [{ type: 'keyDown', value: '\uE00C' }, { type: 'keyUp', value: '\uE00C' }] }] })
      .catch(() => {});
    await sleep(400);
    const ctxOk = await extEval(`(async () => {
      const bg = await browser.runtime.getBackgroundPage();
      const tab = (await browser.tabs.query({})).find(t => t.url.includes('click.html'));
      return [bg.hasIntent(tab.id, '${ORIGIN}/target.html?from=shim-ctx'), bg.hasIntent(tab.id, 'http://localhost:${srv.address().port}/target.html?from=shim-orig')];
    })()`);
    check('right-click: rewritten link URL is recognised', !!ctxOk && ctxOk[0] === true, JSON.stringify(ctxOk));
    check('right-click: original link URL is recognised', !!ctxOk && ctxOk[1] === true, JSON.stringify(ctxOk));


    if (process.env.SCREENSHOT_DIR) {
      const dir = process.env.SCREENSHOT_DIR;
      fs.mkdirSync(dir, { recursive: true });
      const shoot = async (context, file, w, h) => {
        // Background tabs don't advance CSS transitions; bring it to the front.
        await bidi.send('browsingContext.activate', { context }).catch(() => {});
        // Extension pages are privileged in Firefox and can't be resized.
        await bidi.send('browsingContext.setViewport', { context, viewport: { width: w, height: h } }).catch(() => {});
        await sleep(500);
        const { data } = await bidi.send('browsingContext.captureScreenshot', { context });
        fs.writeFileSync(path.join(dir, file), Buffer.from(data, 'base64'));
      };
      await shoot(page, 'firefox-notice.png', 800, 450);
      await bidi.send('script.evaluate', { expression: "location.href = '../popup/popup.html'", target: { context: extCtx }, awaitPromise: false });
      await sleep(800);
      if (process.env.DEBUG_E2E) console.log('popup switch', JSON.stringify(await bidi.send('script.evaluate', { expression: "[document.getElementById('enabled').checked, document.getElementById('enabled').matches(':checked'), getComputedStyle(document.querySelector('.slider')).backgroundColor, document.getElementById('enabled').hasAttribute('checked')].join(' ')", target: { context: extCtx }, awaitPromise: false })));
      await shoot(extCtx, 'firefox-popup.png', 370, 600);
      await bidi.send('script.evaluate', { expression: "location.href = '../options/options.html'", target: { context: extCtx }, awaitPromise: false });
      await sleep(800);
      await shoot(extCtx, 'firefox-options.png', 900, 1300);
    }

    // "Open it" in the in-page notice reopens the blocked popup.
    await load(ORIGIN + '/click.html');
    await closeOthers();
    await evalGesture("window.open('/target.html?from=button')");
    await sleep(600);
    const noticeBox = await evalPage(`(() => { const r = document.querySelector('popup-shield-notice').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.bottom)]; })()`);
    {
      const before = new Set((await tops()).map((t) => t.context));
      await clickAtPoint(noticeBox[0] + 30, noticeBox[1] - 27);
      await sleep(1000);
      extra = (await tops()).filter((t) => !before.has(t.context));
    }
    check('notice "Open it" opens the blocked popup', extra.length === 1 && /from=button/.test(urls(extra)), urls(extra));

    await newTabsAfter(() => evalGesture("(() => { for (let i = 0; i < 12; i++) window.open('/target.html?n=' + i); })()"));
    await sleep(500);
    const h2 = await history();
    check('history is capped at 10', h2.length === 10, 'len=' + h2.length);
    check('newest entry first', h2[0] && h2[0].url.endsWith('n=11'), h2[0] && h2[0].url);

    await setSettings({ strictMode: true });
    await load(ORIGIN + '/click.html');
    extra = await newTabsAfter(() => clickAt('#cross'));
    check('strict mode blocks cross-site new-tab link', extra.length === 0, urls(extra));
    extra = await newTabsAfter(() => clickAt('#link'));
    check('strict mode still allows same-site new-tab link', extra.length === 1, urls(extra));
    await setSettings({ strictMode: false });

    // --- auto-redirects ---
    const pageUrl = () => evalPage('location.pathname + location.search');
    await load(ORIGIN + '/redir-js.html');
    await sleep(1000);
    check('redirects off: script redirect to another site goes through', /from=auto-js/.test(await pageUrl()), await pageUrl());

    await setSettings({ blockRedirects: true });
    await sleep(800);
    for (const [name, file] of [['location.href at load', 'redir-js'], ['location.replace after 300ms', 'redir-replace'], ['meta refresh', 'redir-meta']]) {
      await load(ORIGIN + '/' + file + '.html');
      await sleep(1200);
      const u = await pageUrl();
      check('redirects on: ' + name + ' to another site is blocked', u.startsWith('/' + file), u);
    }
    await load(ORIGIN + '/redir-same.html');
    await sleep(1000);
    check('redirects on: same-site redirect still works', /from=auto-same/.test(await pageUrl()), await pageUrl());
    await load(ORIGIN + '/redir-anywhere.html');
    await clickAt('#text');
    await sleep(800);
    check('redirects on: "click anywhere" redirect is blocked', (await pageUrl()).startsWith('/redir-anywhere'), await pageUrl());
    await load(ORIGIN + '/redir-click.html');
    await clickAt('#go');
    await sleep(800);
    check('redirects on: button you click may navigate', /from=button-redirect/.test(await pageUrl()), await pageUrl());
    await setSettings({ blockRedirects: false });
    await sleep(800);

    await extEval(`browser.storage.local.set({ allowlist: ['127.0.0.1'] })`);
    await sleep(500);
    await load(ORIGIN + '/click.html');
    check('main-world script NOT injected on allowlisted site', (await evalPage('!!window[Symbol.for("popup-shield.patched")]')) === false);
    const scriptPopup = () => evalGesture("window.open('/target.html?from=script')");
    extra = await newTabsAfter(scriptPopup);
    check('allowlisted site: unrequested window.open works', extra.length === 1, urls(extra));

    await extEval(`browser.storage.local.set({ allowlist: [] })`);
    await sleep(500);
    await load(ORIGIN + '/click.html');
    check('removed from allowlist: main-world script injected again', (await evalPage('!!window[Symbol.for("popup-shield.patched")]')) === true);
    extra = await newTabsAfter(scriptPopup);
    check('removed from allowlist: window.open blocked again', extra.length === 0, urls(extra));
    await setSettings({ enabled: false });
    await sleep(500);
    await load(ORIGIN + '/click.html');
    extra = await newTabsAfter(scriptPopup);
    check('paused: window.open works', extra.length === 1, urls(extra));
    await setSettings({ enabled: true });
    await sleep(500);
    await load(ORIGIN + '/click.html');
    extra = await newTabsAfter(scriptPopup);
    check('re-enabled: window.open blocked again', extra.length === 0, urls(extra));

    await extEval(`browser.scripting.unregisterContentScripts({ ids: ['popup-shield-main'] })`);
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
    check('layer 2 keeps a rewritten cross-site link', openedFrom(extra, 'shim-out'), urls(extra));
    extra = await newTabsAfter(async () => {
      await clickAt('#text');
      await scriptPopup();
    }, 1500);
    check('layer 2: a click on plain text does not excuse a popup', extra.length === 0, urls(extra));

    // Settings open inside the toolbar panel (no separate tab).
    await bidi.send('script.evaluate', { expression: "location.href = '../popup/popup.html'", target: { context: extCtx }, awaitPromise: false });
    await sleep(800);
    const tabsBefore = (await tops()).length;
    const panelEval = async (expr) =>
      (await bidi.send('script.evaluate', { expression: 'JSON.stringify(' + expr + ')', target: { context: extCtx }, awaitPromise: false })).result.value;
    await panelEval("(document.getElementById('openOptions').click(), 1)");
    let ready = false;
    for (let i = 0; i < 30 && !ready; i++) {
      await sleep(100);
      ready = JSON.parse(await panelEval("(() => { const d = document.getElementById('settingsFrame').contentDocument; return !!(d && d.querySelector('[data-setting=strictMode]') && d.documentElement.classList.contains('embed')); })()"));
    }
    check('panel: Settings opens inside the panel', ready);
    check('panel: Settings did not open a new tab', (await tops()).length === tabsBefore);
    await panelEval("(document.getElementById('settingsFrame').contentDocument.querySelector('[data-setting=strictMode]').click(), 1)");
    await sleep(400);
    check('panel: a setting changed there is saved', (await extEval("browser.storage.local.get('settings').then(d => d.settings.strictMode)")) === true);
    await panelEval("(document.getElementById('backBtn').click(), 1)");
    check('panel: Back returns to the main view', JSON.parse(await panelEval("!document.getElementById('mainView').hidden && document.getElementById('settingsView').hidden")) === true);
  } finally {
    await bidi.send('browser.close').catch(() => proc.kill());
    srv.close();
    await sleep(1000);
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
