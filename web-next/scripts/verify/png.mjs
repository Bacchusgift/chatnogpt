/**
 * 读一张 PNG 截图，拿来逐个像素比较（验收脚本用：看一块界面是不是真的不透底）。
 * 只认浏览器截图那种：8 位、不是隔行、RGB 或 RGBA。不引第三方依赖。
 */
import { inflateSync } from 'node:zlib';

const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** 返回 { width, height, data }：data 是 RGBA，每像素 4 个字节。 */
export function readPNG(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  for (let i = 0; i < 8; i++) {
    if (b[i] !== SIG[i]) throw new Error('不是 PNG');
  }
  let at = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (at + 8 <= b.length) {
    const len = b.readUInt32BE(at);
    const type = String.fromCharCode(...b.subarray(at + 4, at + 8));
    const body = b.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      depth = body[8];
      colorType = body[9];
      interlace = body[12];
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (depth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`只认 8 位、不隔行、RGB / RGBA 的 PNG（现在是 ${depth} 位、颜色类型 ${colorType}、隔行 ${interlace}）`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat.map(x => Buffer.from(x))));
  const stride = width * bpp;
  const data = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const up = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += up;
      else if (filter === 3) v += (a + up) >> 1;
      else if (filter === 4) {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      } else if (filter !== 0) throw new Error('不认识的行滤波：' + filter);
      cur[i] = v & 255;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      data[o] = cur[x * bpp];
      data[o + 1] = cur[x * bpp + 1];
      data[o + 2] = cur[x * bpp + 2];
      data[o + 3] = bpp === 4 ? cur[x * bpp + 3] : 255;
    }
    prev = cur;
  }
  return { width, height, data };
}

/**
 * 两张同样大小的截图，在一个矩形范围（设备像素）里有多少比例的像素明显不一样了（任一通道相差超过 tolerance）。
 * 只数不透明的像素。
 */
export function changedRatio(a, b, rect = { x0: 0, y0: 0, x1: a.width, y1: a.height }, tolerance = 24) {
  if (a.width !== b.width || a.height !== b.height) throw new Error('两张截图不一样大');
  const x0 = Math.max(0, Math.round(rect.x0));
  const y0 = Math.max(0, Math.round(rect.y0));
  const x1 = Math.min(a.width, Math.round(rect.x1));
  const y1 = Math.min(a.height, Math.round(rect.y1));
  let total = 0;
  let changed = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * a.width + x) * 4;
      if (a.data[o + 3] < 255 || b.data[o + 3] < 255) continue;
      total++;
      if (
        Math.abs(a.data[o] - b.data[o]) > tolerance ||
        Math.abs(a.data[o + 1] - b.data[o + 1]) > tolerance ||
        Math.abs(a.data[o + 2] - b.data[o + 2]) > tolerance
      ) changed++;
    }
  }
  return total ? changed / total : 0;
}

/**
 * 一张截图里，一个矩形范围（设备像素）内「带颜色」的像素占多少：最亮和最暗的通道差得多（不是灰的），又不暗。
 * 用来看一块界面上有没有壁纸的光晕：纯色底上这个比例接近 0。
 */
export function colorfulRatio(img, rect = { x0: 0, y0: 0, x1: img.width, y1: img.height }, spread = 36, bright = 70) {
  const x0 = Math.max(0, Math.round(rect.x0));
  const y0 = Math.max(0, Math.round(rect.y0));
  const x1 = Math.min(img.width, Math.round(rect.x1));
  const y1 = Math.min(img.height, Math.round(rect.y1));
  let total = 0;
  let colorful = 0;
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const o = (y * img.width + x) * 4;
      const r = img.data[o];
      const g = img.data[o + 1];
      const b = img.data[o + 2];
      total++;
      if (Math.max(r, g, b) >= bright && Math.max(r, g, b) - Math.min(r, g, b) >= spread) colorful++;
    }
  }
  return total ? colorful / total : 0;
}
