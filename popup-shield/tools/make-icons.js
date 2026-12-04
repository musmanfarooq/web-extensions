#!/usr/bin/env node
/*
 * Generates the extension icons (PNG) for both browsers without any
 * dependencies: shapes are rasterised with supersampling and encoded with zlib.
 *
 *   node tools/make-icons.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZES = [16, 32, 48, 96, 128];
const SS = 8; // supersampling per axis

const THEMES = {
  on: { bg: [91, 91, 240], fg: [255, 255, 255], mark: [91, 91, 240] },
  off: { bg: [139, 143, 156], fg: [255, 255, 255], mark: [139, 143, 156] },
};

// ---- geometry (unit square 0..1) -----------------------------------------

function inRoundedRect(x, y, r) {
  const cx = Math.min(Math.max(x, r), 1 - r);
  const cy = Math.min(Math.max(y, r), 1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function quad(p0, p1, p2, n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const a = (1 - t) ** 2;
    const b = 2 * (1 - t) * t;
    const c = t * t;
    out.push([a * p0[0] + b * p1[0] + c * p2[0], a * p0[1] + b * p1[1] + c * p2[1]]);
  }
  return out;
}

// Shield outline.
const SHIELD = (() => {
  const pts = [
    [0.5, 0.15],
    [0.78, 0.25],
    [0.78, 0.5],
  ];
  pts.push(...quad([0.78, 0.5], [0.76, 0.76], [0.5, 0.88], 24));
  pts.push(...quad([0.5, 0.88], [0.24, 0.76], [0.22, 0.5], 24));
  pts.push([0.22, 0.25]);
  return pts;
})();

function inPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function distToSegment(x, y, [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
}

const X_LINES = [
  [[0.39, 0.39], [0.61, 0.61]],
  [[0.61, 0.39], [0.39, 0.61]],
];

function sample(x, y, size, theme) {
  if (!inRoundedRect(x, y, 0.22)) return null;
  if (inPolygon(x, y, SHIELD)) {
    const w = size <= 16 ? 0.075 : 0.055;
    if (X_LINES.some(([a, b]) => distToSegment(x, y, a, b) < w)) return theme.mark;
    return theme.fg;
  }
  return theme.bg;
}

function render(size, theme) {
  const px = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let pxi = 0; pxi < size; pxi++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = sample((pxi + (sx + 0.5) / SS) / size, (py + (sy + 0.5) / SS) / size, size, theme);
          if (c) {
            r += c[0];
            g += c[1];
            b += c[2];
            a += 1;
          }
        }
      }
      const i = (py * size + pxi) * 4;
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

// ---- PNG encoding -----------------------------------------------------------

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
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- main -------------------------------------------------------------------

const root = path.resolve(__dirname, '..');
{
  const dir = path.join(root, 'src', 'icons');
  fs.mkdirSync(dir, { recursive: true });
  for (const size of SIZES) {
    fs.writeFileSync(path.join(dir, `icon-${size}.png`), encodePng(size, render(size, THEMES.on)));
    if (size <= 32) {
      fs.writeFileSync(path.join(dir, `icon-off-${size}.png`), encodePng(size, render(size, THEMES.off)));
    }
  }
  console.log('icons written to', path.relative(root, dir));
}
