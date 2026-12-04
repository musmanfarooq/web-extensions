#!/usr/bin/env node
/*
 * Builds both browser versions from the single source in src/:
 *
 *   src/ + manifests/chrome.json   -> build/unpacked/chrome/   (unpacked: "Load unpacked")
 *   src/ + manifests/firefox.json  -> build/unpacked/firefox/  (unpacked: temporary add-on)
 *
 * and packages them into installable files:
 *
 *   build/popup-shield-chrome-<ver>.crx   -> signed CRX3 package (drag onto chrome://extensions)
 *   build/popup-shield-chrome-<ver>.zip   -> Chrome Web Store upload
 *   build/popup-shield-firefox-<ver>.xpi  -> Firefox package (unsigned)
 *   build/popup-shield-firefox-<ver>.zip  -> addons.mozilla.org upload (same content)
 *
 * The version comes from package.json, so both browsers always match.
 *
 * The CRX is signed with keys/popup-shield-chrome.pem, created on first run.
 * Keep that key: it fixes the Chrome extension ID across versions. It is
 * private and git-ignored, so never commit or share it.
 *
 * No dependencies. Usage: node tools/build.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'build');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const KEY_FILE = path.join(ROOT, 'keys', 'popup-shield-chrome.pem');

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

/** Every file the manifest points at must exist. */
function validate(srcDir, manifest, label) {
  const refs = new Set();
  const add = (p) => p && refs.add(String(p).replace(/^\//, ''));
  Object.values(manifest.icons || {}).forEach(add);
  Object.values((manifest.action && manifest.action.default_icon) || {}).forEach(add);
  add(manifest.action && manifest.action.default_popup);
  add(manifest.options_ui && manifest.options_ui.page);
  add(manifest.background && manifest.background.service_worker);
  ((manifest.background && manifest.background.scripts) || []).forEach(add);
  for (const cs of manifest.content_scripts || []) (cs.js || []).forEach(add);
  // Files referenced from code.
  add('content/main-world.js');
  add('icons/icon-off-16.png');
  add('icons/icon-off-32.png');
  const missing = [...refs].filter((r) => !fs.existsSync(path.join(srcDir, r)));
  if (missing.length) throw new Error(`${label}: missing files: ${missing.join(', ')}`);
}

// ---- minimal ZIP writer (deflate) -------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(files) {
  // Fixed timestamp keeps builds reproducible: 2025-01-01 00:00.
  const dosTime = 0;
  const dosDate = ((2025 - 1980) << 9) | (1 << 5) | 1;
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(useDeflate ? 8 : 0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

// ---- CRX3 (Chrome's signed package format) ----------------------------------
//
// Layout: "Cr24" | uint32 version=3 | uint32 header size | CrxFileHeader | zip
//   CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2;
//                   bytes signed_header_data = 10000; }
//   AsymmetricKeyProof { bytes public_key = 1; bytes signature = 2; }
//   SignedData { bytes crx_id = 1; }   // crx_id = sha256(public key)[0..16]
// The signature covers "CRX3 SignedData\x00" | uint32 len | SignedData | zip.

function varint(n) {
  const out = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return Buffer.from(out);
}
function pbBytes(field, buf) {
  return Buffer.concat([varint((field << 3) | 2), varint(buf.length), buf]);
}
function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}

function loadOrCreateKey() {
  if (fs.existsSync(KEY_FILE)) return crypto.createPrivateKey(fs.readFileSync(KEY_FILE));
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  fs.writeFileSync(KEY_FILE, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  console.log('created signing key ' + path.relative(ROOT, KEY_FILE) + '  (back it up; do not commit it)');
  return privateKey;
}

/** Chrome extension ID: first 16 bytes of sha256(SPKI), hex mapped to a-p. */
function extensionId(publicDer) {
  const hex = crypto.createHash('sha256').update(publicDer).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

function crx3(zipBuf, privateKey) {
  const publicDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const crxId = crypto.createHash('sha256').update(publicDer).digest().subarray(0, 16);
  const signedData = pbBytes(1, crxId);
  const signature = crypto.sign(
    'sha256',
    Buffer.concat([Buffer.from('CRX3 SignedData\x00', 'latin1'), u32(signedData.length), signedData, zipBuf]),
    privateKey
  );
  const header = Buffer.concat([
    pbBytes(2, Buffer.concat([pbBytes(1, publicDer), pbBytes(2, signature)])),
    pbBytes(10000, signedData),
  ]);
  return {
    crx: Buffer.concat([Buffer.from('Cr24', 'latin1'), u32(3), u32(header.length), header, zipBuf]),
    id: extensionId(publicDer),
  };
}

// ---- main ---------------------------------------------------------------------

function packageDir(browser) {
  // manifests/<browser>.json has no "version": it is inserted from package.json.
  const { manifest_version, name, short_name, ...rest } = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'manifests', browser + '.json'), 'utf8')
  );
  const manifest = { manifest_version, name, short_name, version: VERSION, ...rest };
  validate(SRC, manifest, browser);
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  const files = [{ name: 'manifest.json', data: manifestBuf }];
  for (const rel of listFiles(SRC)) files.push({ name: rel, data: fs.readFileSync(path.join(SRC, rel)) });
  files.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));

  // Unpacked folder, for "Load unpacked" / temporary add-on / the e2e tests.
  const dir = path.join(OUT, 'unpacked', browser);
  for (const { name, data } of files) {
    const dest = path.join(dir, ...name.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  }
  return { manifest, files, zipBuf: zip(files) };
}

// Start clean, but keep build/signed/ (Mozilla-signed .xpi files).
fs.mkdirSync(OUT, { recursive: true });
for (const entry of fs.readdirSync(OUT)) {
  if (entry !== 'signed') fs.rmSync(path.join(OUT, entry), { recursive: true, force: true });
}

{
  const { manifest, files, zipBuf } = packageDir('chrome');
  const base = 'popup-shield-chrome-' + manifest.version;
  const { crx, id } = crx3(zipBuf, loadOrCreateKey());
  fs.writeFileSync(path.join(OUT, base + '.crx'), crx);
  fs.writeFileSync(path.join(OUT, base + '.zip'), zipBuf);
  console.log(`chrome   ${files.length} files -> build/unpacked/chrome/ + build/${base}.crx (extension ID ${id}) + build/${base}.zip`);
}
{
  const { manifest, files, zipBuf } = packageDir('firefox');
  const base = 'popup-shield-firefox-' + manifest.version;
  fs.writeFileSync(path.join(OUT, base + '.xpi'), zipBuf);
  fs.writeFileSync(path.join(OUT, base + '.zip'), zipBuf);
  console.log(`firefox  ${files.length} files -> build/unpacked/firefox/ + build/${base}.xpi + build/${base}.zip`);
}
