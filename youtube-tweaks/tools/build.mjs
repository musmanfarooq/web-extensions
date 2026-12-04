// Build script.  Usage:  node tools/build.mjs [chrome|firefox|all]   (default: all)
//
// For each browser it merges src/ (shared code) with chrome/ or firefox/
// (browser-specific files, which win on conflicts), checks the result, deletes that
// browser's previous build output, and writes:
//   build/unpacked/<browser>/                 ready for "Load unpacked" / about:debugging
//   build/youtube-tweaks-<browser>-<ver>.zip  store-ready archive
//   build/youtube-tweaks-chrome-<ver>.crx     signed with tools/keys/chrome-key.pem
//   build/youtube-tweaks-firefox-<ver>.xpi    unsigned (Firefox Developer Edition)
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createZip } from './lib/zip.mjs';
import { createCrx, extensionId, loadOrCreateKey } from './lib/crx.mjs';
import { makeIcons } from './make-icons.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const BUILD = join(ROOT, 'build');
const KEY_PATH = join(ROOT, 'tools', 'keys', 'chrome-key.pem');
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const TARGETS = ['chrome', 'firefox'];

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function toPosix(p) {
  return p.split(sep).join('/');
}

/** Collect files: shared src/ first, then the browser folder overrides. */
function collect(target) {
  const files = new Map(); // relative posix path -> absolute path
  for (const base of [SRC, join(ROOT, target)]) {
    for (const abs of walk(base)) {
      const rel = toPosix(relative(base, abs));
      if (rel.endsWith('.md')) continue;
      files.set(rel, abs);
    }
  }
  return files;
}

/** Every file the manifest points at must exist in the package. */
function referencedFiles(manifest) {
  const refs = new Set(Object.values(manifest.icons || {}));
  Object.values(manifest.action?.default_icon || {}).forEach((f) => refs.add(f));
  if (manifest.action?.default_popup) refs.add(manifest.action.default_popup);
  if (manifest.background?.service_worker) refs.add(manifest.background.service_worker);
  (manifest.background?.scripts || []).forEach((f) => refs.add(f));
  for (const cs of manifest.content_scripts || []) {
    [...(cs.js || []), ...(cs.css || [])].forEach((f) => refs.add(f));
  }
  for (const r of manifest.declarative_net_request?.rule_resources || []) refs.add(r.path);
  return refs;
}

function checkSyntax(files) {
  for (const [rel, abs] of files) {
    if (!rel.endsWith('.js')) continue;
    const res = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`Syntax error in ${rel}:\n${res.stderr}`);
  }
  for (const [rel, abs] of files) {
    if (!rel.endsWith('.json')) continue;
    try { JSON.parse(readFileSync(abs, 'utf8')); } catch (e) { throw new Error(`Invalid JSON in ${rel}: ${e.message}`); }
  }
}

function build(target) {
  console.log(`\n=== ${target} v${VERSION} ===`);
  const files = collect(target);
  if (!files.has('manifest.json')) throw new Error(`${target}/manifest.json is missing`);
  checkSyntax(files);

  const manifest = JSON.parse(readFileSync(files.get('manifest.json'), 'utf8'));
  manifest.version = VERSION;
  const missing = [...referencedFiles(manifest)].filter((f) => !files.has(f));
  if (missing.length) throw new Error(`manifest.json refers to missing files: ${missing.join(', ')}`);
  if (target === 'chrome' && [...files.keys()].some((f) => f.startsWith('adblock/'))) {
    throw new Error('Ad-blocking files must never be included in the Chrome build');
  }

  // Package contents (manifest gets the version from package.json).
  const entries = [...files.keys()].sort().map((rel) => ({
    name: rel,
    data: rel === 'manifest.json'
      ? Buffer.from(JSON.stringify(manifest, null, 2) + '\n')
      : readFileSync(files.get(rel))
  }));

  // Replace the previous build of this browser: delete its old archives (any version).
  const oldArchive = new RegExp(`^youtube-tweaks-${target}-.+\\.(zip|crx|xpi)$`);
  for (const name of readdirSync(BUILD)) {
    if (oldArchive.test(name)) rmSync(join(BUILD, name), { force: true });
  }

  // Unpacked folder
  const unpacked = join(BUILD, 'unpacked', target);
  rmSync(unpacked, { recursive: true, force: true });
  for (const { name, data } of entries) {
    const out = join(unpacked, ...name.split('/'));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, data);
  }

  // Archives
  const zip = createZip(entries);
  const baseName = `youtube-tweaks-${target}-${VERSION}`;
  const written = [`unpacked/${target}/`];
  writeFileSync(join(BUILD, `${baseName}.zip`), zip);
  written.push(`${baseName}.zip`);

  if (target === 'chrome') {
    const key = loadOrCreateKey(KEY_PATH);
    writeFileSync(join(BUILD, `${baseName}.crx`), createCrx(zip, key));
    written.push(`${baseName}.crx  (extension ID ${extensionId(key)})`);
  } else {
    writeFileSync(join(BUILD, `${baseName}.xpi`), zip); // an .xpi is a zip; unsigned
    written.push(`${baseName}.xpi`);
  }

  console.log(`${entries.length} files packed into build/:`);
  for (const w of written) console.log(`  ${w}`);
}

const arg = (process.argv[2] || 'all').toLowerCase();
const targets = arg === 'all' ? TARGETS : [arg];
if (!targets.every((t) => TARGETS.includes(t))) {
  console.error('Usage: node tools/build.mjs [chrome|firefox|all]');
  process.exit(1);
}

try {
  if (!existsSync(join(SRC, 'icons', 'icon-128.png'))) makeIcons();
  mkdirSync(BUILD, { recursive: true });
  targets.forEach(build);
  console.log('\nDone.');
} catch (e) {
  console.error(`\nBuild failed: ${e.message}`);
  process.exit(1);
}
