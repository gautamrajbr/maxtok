#!/usr/bin/env node
'use strict';
// Generates .claude-plugin/icon.png (512x512) with no dependencies:
// dark tile, four bars shrinking left to right = fewer tokens.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const W = 512;
const H = 512;
const px = Buffer.alloc(W * H * 4);

function set(x, y, [r, g, b, a = 255]) {
  const i = (y * W + x) * 4;
  px[i] = r;
  px[i + 1] = g;
  px[i + 2] = b;
  px[i + 3] = a;
}

const R = 96; // tile corner radius
function inTile(x, y) {
  const cx = x < R ? R : x >= W - R ? W - R - 1 : x;
  const cy = y < R ? R : y >= H - R ? H - R - 1 : y;
  return (x - cx) ** 2 + (y - cy) ** 2 <= R * R;
}

for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    if (!inTile(x, y)) {
      set(x, y, [0, 0, 0, 0]);
      continue;
    }
    const t = y / H; // vertical gradient
    set(x, y, [Math.round(17 + 10 * t), Math.round(24 + 12 * t), Math.round(39 + 20 * t)]);
  }
}

const bars = [
  { h: 300, c: [245, 158, 11] },
  { h: 210, c: [249, 178, 51] },
  { h: 130, c: [252, 200, 96] },
  { h: 64, c: [253, 224, 150] },
];
const bw = 64;
const gap = 30;
const total = bars.length * bw + (bars.length - 1) * gap;
const x0 = Math.round((W - total) / 2);
const base = 400;
bars.forEach((b, i) => {
  const bx = x0 + i * (bw + gap);
  for (let y = base - b.h; y < base; y++) for (let x = bx; x < bx + bw; x++) set(x, y, b.c);
});

// PNG encode
const raw = Buffer.alloc((W * 4 + 1) * H);
for (let y = 0; y < H; y++) {
  raw[y * (W * 4 + 1)] = 0;
  px.copy(raw, y * (W * 4 + 1) + 1, y * W * 4, (y + 1) * W * 4);
}
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8;
ihdr[9] = 6; // RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
const out = path.join(__dirname, '..', '.claude-plugin', 'icon.png');
fs.writeFileSync(out, png);
console.log(`wrote ${out} (${png.length} bytes)`);
