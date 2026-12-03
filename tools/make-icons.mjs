/**
 * 生成扩展图标（纯 Node，无第三方依赖）
 *
 * 用法：node tools/make-icons.mjs
 * 产物：assets/icons/icon{16,32,48,128}.png
 *
 * 设计：系统蓝圆角方块 + 三条白色文本行，克制、无渐变；
 * 4x 超采样后降采样，保证小尺寸边缘平滑。
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT_DIR = join(ROOT, 'assets', 'icons');
const SIZES = [16, 32, 48, 128];
const SS = 4;

const BG = [0, 122, 255, 255]; // #007aff
const FG = [255, 255, 255, 255];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0; // filter: none
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function insideRoundedRect(x, y, left, top, right, bottom, radius) {
  if (x < left || x > right || y < top || y > bottom) return false;
  const cx = Math.min(Math.max(x, left + radius), right - radius);
  const cy = Math.min(Math.max(y, top + radius), bottom - radius);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius + 1e-6;
}

function drawIcon(size) {
  const w = size * SS;
  const h = size * SS;
  const acc = new Float64Array(size * size * 4);

  const radius = Math.round(w * 0.225);
  const pad = Math.round(w * 0.1);
  const barH = Math.max(SS, Math.round(w * 0.11));
  const gap = Math.round(w * 0.075);
  const barLeft = pad + Math.round(w * 0.14);

  const bars = [
    { width: Math.round(w * 0.46), y: Math.round(h * 0.34) },
    { width: Math.round(w * 0.38), y: Math.round(h * 0.34 + barH + gap) },
    { width: Math.round(w * 0.24), y: Math.round(h * 0.34 + (barH + gap) * 2) }
  ];

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let color = null;

      if (insideRoundedRect(x, y, 0, 0, w - 1, h - 1, radius)) color = BG;

      for (const bar of bars) {
        if (insideRoundedRect(x, y, barLeft, bar.y, barLeft + bar.width, bar.y + barH, barH / 2)) {
          color = FG;
        }
      }

      if (!color) continue;

      const sx = Math.floor(x / SS);
      const sy = Math.floor(y / SS);
      const idx = (sy * size + sx) * 4;
      acc[idx] += color[0];
      acc[idx + 1] += color[1];
      acc[idx + 2] += color[2];
      acc[idx + 3] += color[3];
    }
  }

  const out = Buffer.alloc(size * size * 4);
  const samples = SS * SS;
  for (let i = 0; i < size * size; i += 1) {
    const alpha = acc[i * 4 + 3] / samples;
    out[i * 4 + 3] = Math.round(alpha);
    if (alpha === 0) continue;
    const scale = acc[i * 4 + 3] / 255;
    out[i * 4] = Math.round(acc[i * 4] / scale);
    out[i * 4 + 1] = Math.round(acc[i * 4 + 1] / scale);
    out[i * 4 + 2] = Math.round(acc[i * 4 + 2] / scale);
  }

  return encodePng(size, size, out);
}

mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const file = join(OUT_DIR, `icon${size}.png`);
  writeFileSync(file, drawIcon(size));
  console.log(`generated ${file}`);
}
