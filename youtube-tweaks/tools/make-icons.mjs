// Draws the extension icon (red rounded square, white play triangle, three slider
// marks) and writes src/icons/icon-{16,32,48,128}.png, plus grey icon-off-{16,32}.png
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

function inTriangle(x, y, [ax, ay], [bx, by], [cx, cy]) {
  const d1 = (x - bx) * (ay - by) - (ax - bx) * (y - by);
  const d2 = (x - cx) * (by - cy) - (bx - cx) * (y - cy);
  const d3 = (x - ax) * (cy - ay) - (cx - ax) * (y - ay);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

function colorAt(x, y, off = false) {
  if (!inRoundedRect(x, y, 0.04, 0.04, 0.96, 0.96, 0.22)) return null;
  // Play triangle, shifted up to leave room for the slider marks
  if (inTriangle(x, y, [0.38, 0.2], [0.38, 0.6], [0.7, 0.4])) return [255, 255, 255];
  // Three "tweak" bars at the bottom
  for (const [bx, w] of [[0.22, 0.14], [0.43, 0.14], [0.64, 0.14]]) {
    if (inRoundedRect(x, y, bx, 0.72, bx + w, 0.8, 0.04)) return [255, 255, 255];
  }
  return off ? [138, 138, 138] : [255, 0, 51];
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
