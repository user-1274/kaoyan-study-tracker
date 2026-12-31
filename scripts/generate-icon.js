/**
 * 纯 Node 生成应用图标（PNG + PNG-in-ICO + 托盘 PNG），无需任何外部图像库。
 * 运行：node scripts/generate-icon.js
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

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
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePNG(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function drawIcon(size) {
  const buf = Buffer.alloc(size * size * 4, 0);
  const cx = size / 2;
  const cy = size / 2;
  const radius = size * 0.46;
  const corner = size * 0.2;

  function setPx(x, y, r, g, b, a = 255) {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    const alpha = a / 255;
    const prevA = buf[i + 3] / 255;
    const outA = alpha + prevA * (1 - alpha);
    if (outA === 0) return;
    buf[i] = Math.round((r * alpha + buf[i] * prevA * (1 - alpha)) / outA);
    buf[i + 1] = Math.round((g * alpha + buf[i + 1] * prevA * (1 - alpha)) / outA);
    buf[i + 2] = Math.round((b * alpha + buf[i + 2] * prevA * (1 - alpha)) / outA);
    buf[i + 3] = Math.round(outA * 255);
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // 圆角矩形背景
      const dx = Math.max(Math.abs(x + 0.5 - cx) - (radius - corner), 0);
      const dy = Math.max(Math.abs(y + 0.5 - cy) - (radius - corner), 0);
      if (Math.hypot(dx, dy) > corner) continue;
      // 渐变（左上亮紫蓝 -> 右下深靛蓝）
      const t = (x + y) / (size * 2);
      const r = Math.round(99 * (1 - t) + 67 * t);
      const g = Math.round(102 * (1 - t) + 56 * t);
      const b = Math.round(241 * (1 - t) + 235 * t);
      setPx(x, y, r, g, b);
    }
  }

  // 表盘外圈（白色圆环）
  const ringOuter = size * 0.34;
  const ringInner = size * 0.285;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (d <= ringOuter && d >= ringInner) setPx(x, y, 255, 255, 255, 245);
    }
  }

  // 指针（粗线，画在圆心向上与向右上，象征高效专注）
  function drawHand(angleDeg, length, thickness, color) {
    const rad = (angleDeg * Math.PI) / 180;
    const ex = cx + Math.sin(rad) * length;
    const ey = cy - Math.cos(rad) * length;
    const minX = Math.floor(Math.min(cx, ex) - thickness);
    const maxX = Math.ceil(Math.max(cx, ex) + thickness);
    const minY = Math.floor(Math.min(cy, ey) - thickness);
    const maxY = Math.ceil(Math.max(cy, ey) + thickness);
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        const vx = ex - cx;
        const vy = ey - cy;
        const tt = Math.max(0, Math.min(1, ((px - cx) * vx + (py - cy) * vy) / (vx * vx + vy * vy)));
        const dist = Math.hypot(px - (cx + tt * vx), py - (cy + tt * vy));
        if (dist <= thickness / 2) setPx(x, y, color[0], color[1], color[2], 255);
      }
    }
  }
  drawHand(0, size * 0.21, size * 0.055, [255, 255, 255]); // 分针指 12
  drawHand(135, size * 0.16, size * 0.055, [255, 214, 102]); // 时针金色

  // 中心圆点
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (Math.hypot(x + 0.5 - cx, y + 0.5 - cy) <= size * 0.042) {
        setPx(x, y, 255, 214, 102, 255);
      }
    }
  }

  return encodePNG(size, size, buf);
}

function makeIcoFromPng(pngBuf) {
  // ICONDIR (6 bytes) + ICONDIRENTRY (16 bytes) + PNG bytes（Windows Vista+ 原生支持 PNG 压缩 ICO）
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry[0] = 0; // 256
  entry[1] = 0; // 256
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12);
  return Buffer.concat([header, entry, pngBuf]);
}

const outDir = path.join(__dirname, '..', 'build');
fs.mkdirSync(outDir, { recursive: true });
const png256 = drawIcon(256);
fs.writeFileSync(path.join(outDir, 'icon.png'), png256);
fs.writeFileSync(path.join(outDir, 'icon.ico'), makeIcoFromPng(png256));
fs.writeFileSync(path.join(outDir, 'tray.png'), drawIcon(32));
fs.writeFileSync(path.join(outDir, 'tray@2x.png'), drawIcon(64));
console.log('Icons generated in build/: icon.png, icon.ico, tray.png, tray@2x.png');
