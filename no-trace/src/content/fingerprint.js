// Runs inside the page (MAIN world) before any page script. It makes the values sites use
// to fingerprint the browser useless: canvas, WebGL, audio, fonts, hardware and screen
// details, device lists and so on. It also blanks document.cookie where cookies are blocked.
//
// The protections are installed straight away and stay on until the bridge reports that
// this site opted out, so there is no unprotected gap while the settings load.
(() => {
  'use strict';
  const EV_CFG = '__nt_cfg_7c1e';
  const EV_READY = '__nt_ready_7c1e';
  const EV_HIT = '__nt_hit_7c1e';
  const cfg = { fp: true, cookies: false };

  // ----- Keep our wrappers invisible: toString() must still say "[native code]" -----
  const rawToString = Function.prototype.toString;
  const disguised = new WeakMap();
  function disguise(fake, real) {
    disguised.set(fake, rawToString.call(real));
    try { Object.defineProperty(fake, 'name', { value: real.name, configurable: true }); } catch { /* ignore */ }
    return fake;
  }
  Function.prototype.toString = disguise(function toString() {
    const text = disguised.get(this);
    return text !== undefined ? text : rawToString.call(this);
  }, rawToString);

  // ----- Reporting: tell the extension (once per kind per page) that a script tried something
  // we blocked, so the toolbar badge can count it. -----
  const reported = new Set();
  function hit(kind) {
    if (reported.has(kind)) return;
    reported.add(kind);
    window.dispatchEvent(new CustomEvent(EV_HIT, { detail: kind }));
  }

  // ----- Patch helpers. Each wrapper checks the config on every call. -----
  function hookMethod(proto, name, impl, flag = 'fp', kind = null) {
    const d = proto && Object.getOwnPropertyDescriptor(proto, name);
    if (!d || typeof d.value !== 'function') return;
    const orig = d.value;
    const fake = disguise(function (...args) {
      if (!cfg[flag]) return Reflect.apply(orig, this, args);
      if (kind) hit(kind);
      return impl(orig, this, args);
    }, orig);
    Object.defineProperty(proto, name, { ...d, value: fake });
  }

  function hookGetter(proto, name, impl) {
    const d = proto && Object.getOwnPropertyDescriptor(proto, name);
    if (!d || !d.get) return;
    const fake = disguise(function () {
      return cfg.fp ? impl(d.get, this) : Reflect.apply(d.get, this, []);
    }, d.get);
    Object.defineProperty(proto, name, { ...d, get: fake });
  }

  /** Report a fixed value. With `create`, also add the property if the browser has none. */
  function fixed(proto, name, value, create = false) {
    if (proto && !Object.getOwnPropertyDescriptor(proto, name) && create) {
      const get = disguise(function () { return cfg.fp ? value : undefined; }, function () {});
      Object.defineProperty(proto, name, { get, enumerable: true, configurable: true });
      return;
    }
    hookGetter(proto, name, () => value);
  }

  // ----- Noise: a random per-page-load seed, so the same page always sees the same values
  // but they differ from load to load and from every other browser. -----
  const seed = crypto.getRandomValues(new Uint32Array(1))[0] | 0;
  function hash(n) {
    let h = (n ^ seed) | 0;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) >>> 0;
  }
  function noisePixels(data) { // RGBA bytes: flip the lowest bit of a few colour channels
    for (let i = 0; i < data.length; i += 4) {
      const h = hash(i);
      if ((h & 15) < 3 && data[i + 3] !== 0) data[i + ((h >>> 4) % 3)] ^= 1;
    }
  }
  function noiseFloats(data, step, amount) {
    for (let i = 0; i < data.length; i += step) data[i] += (hash(i) / 4294967296 - 0.5) * amount;
  }

  // ----- Canvas -----
  const ctx2d = window.CanvasRenderingContext2D?.prototype;
  const origGetImageData = ctx2d?.getImageData;

  function noisyCopy(canvas) {
    try {
      const { width, height } = canvas;
      if (!width || !height || !origGetImageData) return null;
      const copy = document.createElement('canvas');
      copy.width = width;
      copy.height = height;
      const c = copy.getContext('2d');
      c.drawImage(canvas, 0, 0);
      const img = origGetImageData.call(c, 0, 0, width, height);
      noisePixels(img.data);
      c.putImageData(img, 0, 0);
      return copy;
    } catch {
      return null; // tainted or unreadable canvas: leave it alone
    }
  }
  const canvasProto = window.HTMLCanvasElement?.prototype;
  hookMethod(canvasProto, 'toDataURL', (orig, self, args) => Reflect.apply(orig, noisyCopy(self) || self, args), 'fp', 'canvas');
  hookMethod(canvasProto, 'toBlob', (orig, self, args) => Reflect.apply(orig, noisyCopy(self) || self, args), 'fp', 'canvas');
  for (const proto of [ctx2d, window.OffscreenCanvasRenderingContext2D?.prototype]) {
    hookMethod(proto, 'getImageData', (orig, self, args) => {
      const img = Reflect.apply(orig, self, args);
      noisePixels(img.data);
      return img;
    }, 'fp', 'canvas');
  }
  hookGetter(window.TextMetrics?.prototype, 'width', (get, self) => { // font probing via text width
    const w = Reflect.apply(get, self, []);
    return w + (hash(Math.floor(w * 100)) / 4294967296 - 0.5) * 0.02;
  });

  // ----- WebGL -----
  for (const Ctx of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    const proto = Ctx?.prototype;
    hookMethod(proto, 'getParameter', (orig, self, args) => {
      if (args[0] === 37445) { hit('webgl'); return 'Generic Vendor'; }   // UNMASKED_VENDOR_WEBGL
      if (args[0] === 37446) { hit('webgl'); return 'Generic Renderer'; } // UNMASKED_RENDERER_WEBGL
      return Reflect.apply(orig, self, args);
    });
    hookMethod(proto, 'readPixels', (orig, self, args) => {
      const result = Reflect.apply(orig, self, args);
      const out = args[6];
      if (out instanceof Uint8Array || out instanceof Uint8ClampedArray) noisePixels(out);
      return result;
    }, 'fp', 'webgl');
  }

  // ----- Audio -----
  const noised = new WeakSet();
  hookMethod(window.AudioBuffer?.prototype, 'getChannelData', (orig, self, args) => {
    const data = Reflect.apply(orig, self, args);
    if (!noised.has(data)) {
      noised.add(data);
      noiseFloats(data, 64, 2e-7);
    }
    return data;
  }, 'fp', 'audio');
  hookMethod(window.AudioBuffer?.prototype, 'copyFromChannel', (orig, self, args) => {
    const result = Reflect.apply(orig, self, args);
    if (args[0]) noiseFloats(args[0], 64, 2e-7);
    return result;
  }, 'fp', 'audio');
  for (const name of ['getFloatFrequencyData', 'getFloatTimeDomainData']) {
    hookMethod(window.AnalyserNode?.prototype, name, (orig, self, args) => {
      const result = Reflect.apply(orig, self, args);
      if (args[0]) noiseFloats(args[0], 1, 0.01);
      return result;
    }, 'fp', 'audio');
  }

  // ----- Navigator, screen and device lists -----
  const nav = window.Navigator?.prototype;
  const LANGS = Object.freeze(['en-US', 'en']);
  fixed(nav, 'hardwareConcurrency', 4);
  fixed(nav, 'deviceMemory', 8);
  fixed(nav, 'languages', LANGS);
  fixed(nav, 'language', 'en-US');
  fixed(nav, 'doNotTrack', '1', true);
  fixed(nav, 'globalPrivacyControl', true, true);
  fixed(nav, 'connection', undefined);
  hookMethod(nav, 'getBattery', () => Promise.reject(new DOMException('Battery status is not available', 'NotAllowedError')), 'fp', 'battery');
  hookMethod(window.NavigatorUAData?.prototype, 'getHighEntropyValues', (orig, self) =>
    Promise.resolve({ brands: self.brands, mobile: self.mobile, platform: self.platform }), 'fp', 'client-hints');

  const screenProto = window.Screen?.prototype;
  for (const [name, value] of [['width', 1920], ['height', 1080], ['availWidth', 1920], ['availHeight', 1040], ['colorDepth', 24], ['pixelDepth', 24]]) {
    fixed(screenProto, name, value);
  }

  // Font probing: pretend every font is installed, which reveals nothing
  hookMethod(window.FontFaceSet?.prototype, 'check', () => true, 'fp', 'fonts');
  hookMethod(window.MediaDevices?.prototype, 'enumerateDevices', () => Promise.resolve([]), 'fp', 'devices');
  hookMethod(window.SpeechSynthesis?.prototype, 'getVoices', () => [], 'fp', 'voices');

  // ----- Cookies from script (document.cookie and the Cookie Store API) -----
  const cookieDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
  if (cookieDesc?.get && cookieDesc.set) {
    Object.defineProperty(Document.prototype, 'cookie', {
      ...cookieDesc,
      get: disguise(function () {
        if (!cfg.cookies) return Reflect.apply(cookieDesc.get, this, []);
        hit('cookies');
        return '';
      }, cookieDesc.get),
      set: disguise(function (v) {
        if (!cfg.cookies) return Reflect.apply(cookieDesc.set, this, [v]);
        hit('cookies');
      }, cookieDesc.set)
    });
  }
  const storeProto = window.CookieStore?.prototype;
  hookMethod(storeProto, 'get', () => Promise.resolve(null), 'cookies', 'cookies');
  hookMethod(storeProto, 'getAll', () => Promise.resolve([]), 'cookies', 'cookies');
  hookMethod(storeProto, 'set', () => Promise.resolve(), 'cookies', 'cookies');
  hookMethod(storeProto, 'delete', () => Promise.resolve(), 'cookies', 'cookies');

  // ----- Settings from the bridge -----
  window.addEventListener(EV_CFG, (e) => {
    try {
      const c = JSON.parse(e.detail);
      cfg.fp = !!c.fp;
      cfg.cookies = !!c.cookies;
    } catch { /* ignore malformed events */ }
  });
  window.dispatchEvent(new CustomEvent(EV_READY));
})();
