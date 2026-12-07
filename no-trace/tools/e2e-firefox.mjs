#!/usr/bin/env node
// End-to-end check for the Firefox build, driven over WebDriver BiDi (built into Firefox).
// Installs build/unpacked/firefox as a temporary add-on in a throwaway profile and checks
// tracker blocking, fingerprint spoofing, cookie blocking, per-site overrides and the badge.
//   node tools/e2e-firefox.mjs [/path/to/firefox]
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIREFOX = process.argv[2] || process.env.FIREFOX_PATH || ['/usr/bin/firefox', 'C:/Program Files/Mozilla Firefox/firefox.exe', '/Applications/Firefox.app/Contents/MacOS/firefox'].find((p) => fs.existsSync(p));
const EXT_DIR = path.join(ROOT, 'build', 'unpacked', 'firefox');
const EXT_ID = '{6580296f-76a2-4908-884e-f75518dcefac}';
const EXT_UUID = '7a1f3c52-9d4e-4b6a-8c2d-0e5f1a3b7c99';
const PORT_BIDI = 9500 + Math.floor(Math.random() * 400);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Tracker hosts picked from the generated list (not in the hand-made base list) to prove the big list is live.
const trackerList = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'rules', 'trackers.json'), 'utf8'));
const baseDomains = new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'trackers-base.json'), 'utf8')).domains);
const SAMPLE = trackerList.domains.filter((d) => !baseDomains.has(d)).filter((_, i) => i % Math.floor(trackerList.domains.length / 10) === 0).slice(0, 10);
const PAGE = `<title>t</title><body>
<img src="https://www.google-analytics.com/collect.gif">
<script src="https://www.googletagmanager.com/gtm.js"></script>
${SAMPLE.map((d) => `<img src="https://${d}/p.gif">`).join('\n')}
<img src="https://www.facebook.com/tr?id=1">
<script>
  const c = document.createElement('canvas'); c.width = 60; c.height = 30;
  const x = c.getContext('2d'); x.fillStyle = '#f60'; x.fillRect(5, 5, 40, 20); x.fillText('hello', 8, 18);
  window.__canvas = c.toDataURL();
  window.__cores = navigator.hardwareConcurrency;
  window.__screen = screen.width + 'x' + screen.height;
  document.cookie = 'a=1';
  window.__cookie = document.cookie;
</script></body>`;

function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'server=1; Path=/' });
      res.end(PAGE);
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
  if (!fs.existsSync(EXT_DIR)) throw new Error('Run "npm run build:firefox" first.');
  const srv = await startServer();
  const ORIGIN = 'http://127.0.0.1:' + srv.address().port;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'no-trace-ff-'));
  fs.writeFileSync(path.join(profile, 'user.js'), [
    `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ [EXT_ID]: EXT_UUID }))});`,
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("extensions.autoDisableScopes", 0);'
  ].join('\n'));
  const proc = spawn(FIREFOX, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port=' + PORT_BIDI, '--remote-allow-system-access', 'about:blank'],
    { stdio: 'ignore', env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });

  let failed = 0;
  const check = (name, ok, extra = '') => { if (!ok) failed++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  - ' + extra : '')); };

  const bidi = await BiDi.connect(PORT_BIDI);
  try {
    await bidi.send('session.new', { capabilities: {} });
    await bidi.send('webExtension.install', { extensionData: { type: 'path', path: EXT_DIR } });
    const tops = async () => (await bidi.send('browsingContext.getTree', { maxDepth: 0 })).contexts;

    const before = new Set((await tops()).map((c) => c.context));
    const { contexts: chromeCtxs } = await bidi.send('browsingContext.getTree', { maxDepth: 0, 'moz:scope': 'chrome' });
    const win = chromeCtxs.find((c) => c.url === 'chrome://browser/content/browser.xhtml') || chromeCtxs[0];
    await bidi.send('script.evaluate', {
      expression: `gBrowser.selectedTab = gBrowser.addTab('moz-extension://${EXT_UUID}/options/options.html', { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }); 'ok'`,
      target: { context: win.context }, awaitPromise: false
    });
    let extCtx;
    for (let i = 0; i < 50 && !extCtx; i++) {
      await sleep(200);
      extCtx = (await tops()).find((x) => !before.has(x.context) && x.url.startsWith('moz-extension://'))?.context;
    }
    if (!extCtx) throw new Error('options page did not open');
    const ext = async (expr) => {
      const r = await bidi.send('script.evaluate', { expression: `(async () => JSON.stringify(await (${expr})))()`, target: { context: extCtx }, awaitPromise: true });
      if (r.type === 'exception') throw new Error(r.exceptionDetails.text);
      return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
    };

    check('host permission granted', await ext(`browser.permissions.contains({ origins: ['<all_urls>'] })`));
    for (let i = 0; i < 50 && !(await ext(`browser.declarativeNetRequest.getDynamicRules().then(r => r.length)`)); i++) await sleep(200);
    const nRules = await ext(`browser.declarativeNetRequest.getDynamicRules().then(r => r.length)`);
    check('dynamic rules installed', nRules > 0, nRules + ' rules (limit 5000)');

    const { context: page } = await bidi.send('browsingContext.create', { type: 'tab' });
    const evalPage = async (expr) => {
      const r = await bidi.send('script.evaluate', { expression: `JSON.stringify(${expr})`, target: { context: page }, awaitPromise: false });
      return r.result?.value === undefined ? undefined : JSON.parse(r.result.value);
    };
    const load = async () => {
      await bidi.send('browsingContext.navigate', { context: page, url: ORIGIN + '/', wait: 'interactive' });
      await sleep(1200);
    };
    const tabId = async () => ext(`browser.tabs.query({ url: 'http://127.0.0.1/*' }).then(t => t[0].id)`);
    const badge = async () => ext(`browser.tabs.query({ url: 'http://127.0.0.1/*' }).then(t => browser.action.getBadgeText({ tabId: t[0].id }))`);
    const setSettings = async (s) => {
      const t = Date.now();
      await ext(`browser.storage.local.set({ settings: ${JSON.stringify(s)} })`);
      await sleep(500);
      // wait until the background has finished re-syncing: the rule set matches the settings
      await ext(`new Promise((res) => { const t0 = Date.now(); (async function poll() { const n = (await browser.declarativeNetRequest.getDynamicRules()).length; if (${s.enabled} ? n > 0 : n === 0) return res(Date.now() - t0); if (Date.now() - t0 > 20000) return res('gave up'); setTimeout(poll, 200); })(); })`);
      console.log(`  (settings applied in ${Date.now() - t} ms)`);
    };

    // 1. Defaults: everything on
    await load();
    const counts = [];
    for (let i = 0; i < 3; i++) { await load(); counts.push(await badge()); }
    check('badge count is stable across reloads', new Set(counts).size === 1, counts.join(', '));
    const canvasA = await evalPage('window.__canvas');
    check('default: hardwareConcurrency spoofed to 4', (await evalPage('window.__cores')) === 4);
    check('default: screen spoofed', (await evalPage('window.__screen')) === '1920x1080');
    check('default: first-party cookie works', (await evalPage('window.__cookie')).includes('a=1'));
    const b1 = await badge();
    check('default: badge shows a count', Number(b1) > 0, 'badge=' + JSON.stringify(b1));
    check(`default: blocked all ${SAMPLE.length} sampled list domains + patterns (badge >= ${SAMPLE.length + 4})`, Number(b1) >= SAMPLE.length + 4, 'badge=' + b1 + ' sample=' + SAMPLE.slice(0, 3).join(','));
    await load();
    const canvasB = await evalPage('window.__canvas');
    check('canvas output differs between page loads', canvasA !== canvasB);

    // 2. Per-site override turning fingerprinting + tracking off for 127.0.0.1
    await setSettings({ enabled: true, global: { blockTracking: true, blockFingerprinting: true, cookies: 'block-third-party' }, sites: { '127.0.0.1': { blockTracking: false, blockFingerprinting: false } } });
    await load();
    const cores = await evalPage('navigator.hardwareConcurrency');
    check('site override: fingerprint spoofing off', cores !== 4, 'cores=' + cores);
    check('site override: screen not spoofed', (await evalPage('screen.width + "x" + screen.height')) !== '1920x1080' );
    console.log('  badge with overrides =', JSON.stringify(await badge()));

    // 3. Cookies: block all
    await setSettings({ enabled: true, global: { blockTracking: true, blockFingerprinting: true, cookies: 'block-all' }, sites: {} });
    await load();
    check('block-all: document.cookie is empty', (await evalPage('window.__cookie')) === '');

    // 4. Disabled
    await setSettings({ enabled: false, global: { blockTracking: true, blockFingerprinting: true, cookies: 'block-all' }, sites: {} });
    await load();
    check('disabled: no rules', (await ext(`browser.declarativeNetRequest.getDynamicRules().then(r => r.length)`)) === 0);
    check('disabled: toolbar icon switched to the grey one', (await ext(`browser.action.getTitle({})`)) === 'NoTrace (off)');
    check('disabled: badge empty', (await badge()) === '', JSON.stringify(await badge()));
    check('disabled: cookie works again', (await evalPage('window.__cookie')).includes('a='));
    await setSettings({ enabled: true, global: { blockTracking: true, blockFingerprinting: true, cookies: 'block-third-party' }, sites: {} });
    check('re-enabled: icon back to normal', (await ext(`browser.action.getTitle({})`)) === 'NoTrace');
  } finally {
    try { bidi.ws.close(); } catch {}
    proc.kill();
    srv.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
  console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
