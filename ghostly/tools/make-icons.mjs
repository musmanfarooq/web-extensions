// Draws the extension icon (blue shield with a check (on) / grey shield with a slash (off)) and writes src/icons/icon-{16,32,48,128}.png, plus grey icon-off-{16,32}.png
// shown in the toolbar while the extension is switched off. No image libraries needed.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from './lib/zip.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'src', 'icons');
const SIZES = [16, 32, 48, 128];
const SS = 4; // supersampling for smooth edges

// Shapes in a 0..1 coordinate space.
function inRoundedRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function inPolygon(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Shield outline, scaled about the icon centre
const SHIELD = [[0.5, 0.15], [0.79, 0.25], [0.79, 0.5], [0.66, 0.7], [0.5, 0.85], [0.34, 0.7], [0.21, 0.5], [0.21, 0.25]];
const scaled = (k) => SHIELD.map(([x, y]) => [0.5 + (x - 0.5) * k, 0.5 + (y - 0.5) * k]);
const OUTER = scaled(1);
const INNER = scaled(0.68);

// Distance from a point to a line segment (for the check mark and slash strokes)
function distToSegment(x, y, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
}

const BLUE = [37, 99, 235];
const GREY = [128, 134, 144];

// On: blue tile, white shield, blue check mark.  Off: grey tile, faint shield, bold slash.
function colorAt(x, y, off = false) {
  if (!inRoundedRect(x, y, 0.04, 0.04, 0.96, 0.96, 0.22)) return null;
  const bg = off ? GREY : BLUE;
  if (!inPolygon(x, y, OUTER)) return bg;
  if (off) {
    if (distToSegment(x, y, [0.25, 0.2], [0.75, 0.8]) < 0.075) return [255, 255, 255];
    if (distToSegment(x, y, [0.25, 0.2], [0.75, 0.8]) < 0.13) return GREY;
    return inPolygon(x, y, INNER) ? bg : [214, 218, 224];
  }
  const check = Math.min(distToSegment(x, y, [0.37, 0.5], [0.46, 0.6]), distToSegment(x, y, [0.46, 0.6], [0.64, 0.4]));
  if (check < 0.05) return BLUE;
  return [255, 255, 255];
}

function render(size, off = false) {
  const px = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let pxl = 0; pxl < size; pxl++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = colorAt((pxl + (sx + 0.5) / SS) / size, (py + (sy + 0.5) / SS) / size, off);
          if (c) { r += c[0]; g += c[1]; b += c[2]; a++; }
        }
      }
      const i = (py * size + pxl) * 4;
      if (a) {
        px[i] = Math.round(r / a);
        px[i + 1] = Math.round(g / a);
        px[i + 2] = Math.round(b / a);
      }
      px[i + 3] = Math.round((a / (SS * SS)) * 255);
    }
  }
  return px;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed), 0);
  return Buffer.concat([len, typed, crc]);
}

function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    rows[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

export function makeIcons() {
  mkdirSync(OUT, { recursive: true });
  for (const size of SIZES) {
    writeFileSync(join(OUT, `icon-${size}.png`), png(size, render(size)));
  }
  for (const size of [16, 32]) {
    writeFileSync(join(OUT, `icon-off-${size}.png`), png(size, render(size, true)));
  }
  console.log(`Icons written to ${OUT}`);
}

// Run directly (node tools/make-icons.mjs)? Windows paths compare case-insensitively.
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  makeIcons();
}
