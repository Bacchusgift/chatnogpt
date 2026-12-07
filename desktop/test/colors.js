'use strict';

// 验收脚本用的颜色小工具：算对比度、从截图里取底色、数透明像素。

function parseColor(text) {
  const hexMatch = /^#([0-9a-f]{6})$/i.exec(String(text || '').trim());
  if (hexMatch) return { r: parseInt(hexMatch[1].slice(0, 2), 16), g: parseInt(hexMatch[1].slice(2, 4), 16), b: parseInt(hexMatch[1].slice(4, 6), 16), a: 1 };
  const m = /rgba?\(([^)]+)\)/.exec(String(text || ''));
  if (!m) return null;
  const [r, g, b, a = 1] = m[1].split(/[,/\s]+/).filter(Boolean).map(Number);
  return { r, g, b, a };
}
const linear = v => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const luminance = ({ r, g, b }) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
// WCAG 的对比度：1 是完全看不出，4.5 是正文 的及格线，3 是大字 的及格线
const contrast = (first, second) => { const [hi, lo] = [luminance(first), luminance(second)].sort((x, y) => y - x); return +((hi + 0.05) / (lo + 0.05)).toFixed(1); };
const hex = ({ r, g, b }) => '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('');

// 一块区域里像素的中位数颜色：文字和图标是零星的，中位数就是底色
function medianColor(image, rect) {
  const { width, height } = image.getSize();
  const x0 = Math.max(0, Math.round(rect.x)); const y0 = Math.max(0, Math.round(rect.y));
  const x1 = Math.min(width, Math.round(rect.x + rect.width)); const y1 = Math.min(height, Math.round(rect.y + rect.height));
  const bgra = image.toBitmap();
  const r = []; const g = []; const b = [];
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const i = (y * width + x) * 4;
      if (bgra[i + 3] < 250) continue;
      r.push(bgra[i + 2]); g.push(bgra[i + 1]); b.push(bgra[i]);
    }
  }
  if (!r.length) return null;
  const mid = a => a.slice().sort((p, q) => p - q)[a.length >> 1];
  return { r: mid(r), g: mid(g), b: mid(b), samples: r.length };
}

// 一块区域的亮度：平均值和标准差（被糊开的壁纸明暗有变化，一整块纯色没有）
function lumaStats(image, rect) {
  const { width, height } = image.getSize();
  const x0 = Math.max(0, Math.round(rect.x)); const y0 = Math.max(0, Math.round(rect.y));
  const x1 = Math.min(width, Math.round(rect.x + rect.width)); const y1 = Math.min(height, Math.round(rect.y + rect.height));
  const bgra = image.toBitmap();
  let sum = 0; let sumSq = 0; let n = 0;
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const i = (y * width + x) * 4;
      const l = 0.299 * bgra[i + 2] + 0.587 * bgra[i + 1] + 0.114 * bgra[i];
      sum += l; sumSq += l * l; n++;
    }
  }
  const mean = sum / n;
  return { mean: Math.round(mean), std: Math.round(Math.sqrt(Math.max(0, sumSq / n - mean * mean))), samples: n };
}

// 页面自己截图里各块区域透明像素的占比（透明的地方透出系统材质）。rect 用图像像素。
function alphaStats(image, rects) {
  const { width, height } = image.getSize();
  const bgra = image.toBitmap();
  const out = {};
  for (const [name, rect] of Object.entries(rects)) {
    let clear = 0; let solid = 0; let total = 0;
    const x0 = Math.max(0, Math.round(rect.x)); const y0 = Math.max(0, Math.round(rect.y));
    const x1 = Math.min(width, Math.round(rect.x + rect.width)); const y1 = Math.min(height, Math.round(rect.y + rect.height));
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const a = bgra[(y * width + x) * 4 + 3];
        total++;
        if (a < 128) clear++;
        if (a >= 250) solid++;
      }
    }
    out[name] = { clear: +(clear / total).toFixed(4), solid: +(solid / total).toFixed(4), pixels: total };
  }
  return out;
}

// 一块区域里最亮的那一小撮像素的颜色。浅色的字压在深色底上时，字芯就是这块里最亮的像素——
// 这样量出来的是实际看起来的颜色，不用管页面是用颜色、透明度还是别的办法把字调淡的。
function brightestColor(image, rect) {
  const { width, height } = image.getSize();
  const x0 = Math.max(0, Math.round(rect.x)); const y0 = Math.max(0, Math.round(rect.y));
  const x1 = Math.min(width, Math.round(rect.x + rect.width)); const y1 = Math.min(height, Math.round(rect.y + rect.height));
  const bgra = image.toBitmap();
  const pixels = [];
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      const r = bgra[i + 2]; const g = bgra[i + 1]; const b = bgra[i];
      pixels.push([0.299 * r + 0.587 * g + 0.114 * b, r, g, b]);
    }
  }
  if (pixels.length < 8) return null;
  pixels.sort((p, q) => q[0] - p[0]);
  const take = Math.max(8, Math.round(pixels.length * 0.02));
  let r = 0; let g = 0; let b = 0;
  for (const p of pixels.slice(0, take)) { r += p[1]; g += p[2]; b += p[3]; }
  return { r: r / take, g: g / take, b: b / take, samples: pixels.length };
}

// 侧栏上几种文字：从窗口截图里量每种字实际看起来的颜色，再和量到的底色算对比度。rects 是各元素在页面上的位置（逻辑像素）
function textContrast(image, toImage, rects, background) {
  const rows = {};
  for (const [name, rect] of Object.entries(rects)) {
    const seen = rect ? brightestColor(image, toImage(rect)) : null;
    rows[name] = seen && background ? { color: hex(seen), contrast: contrast(seen, background) } : null;
  }
  const worst = names => { const v = names.filter(k => rows[k]).map(k => rows[k].contrast); return v.length ? Math.min(...v) : null; };
  return { rows, primary: worst(['brand', 'nav', 'convName', 'account']), secondary: worst(['section', 'convExcerpt', 'convTime', 'tool']) };
}

// 屏幕截图和页面自己画的是不是一回事。在页面自己画的不透明的地方取一些点，和屏幕截图里同一个位置的点比颜色：
// 对得上的占多数，说明屏幕上的画面在更新；对不上（比如显示器休眠了，截到的还是很久以前的画面）就不能信这张截图。
// page 是 capturePage 的图（pageScale 是它的缩放），shot 是窗口的屏幕截图（一个逻辑像素一个图像像素），
// windowOrigin 是窗口左上角在屏幕上的位置（逻辑像素）。
// 看两样：不透明的地方颜色对不对得上；亮像素（文字）占的比例像不像。只看颜色的话，两张都以深色为主的图会被误判成一样。
function screenAgreesWithPage(page, pageScale, shot, windowOrigin) {
  const pw = page.getSize().width; const ph = page.getSize().height;
  const pb = page.toBitmap(); const sb = shot.image.toBitmap();
  const sw = shot.image.getSize().width; const sh = shot.image.getSize().height;
  let compared = 0; let same = 0;
  let pageBright = 0; let pageTotal = 0;
  let shotBright = 0; let shotTotal = 0;
  for (let y = 4; y < ph - 4; y += 3) {
    for (let x = 4; x < pw - 8; x += 3) {
      const p = (y * pw + x) * 4;
      if (pb[p + 3] < 250) continue;
      pageTotal++;
      if (0.299 * pb[p + 2] + 0.587 * pb[p + 1] + 0.114 * pb[p] > 170) pageBright++;
      const sx = Math.round(windowOrigin.x - shot.origin.x + x / pageScale);
      const sy = Math.round(windowOrigin.y - shot.origin.y + y / pageScale);
      if (sx < 0 || sy < 0 || sx >= sw || sy >= sh) continue;
      const s = (sy * sw + sx) * 4;
      shotTotal++;
      if (0.299 * sb[s + 2] + 0.587 * sb[s + 1] + 0.114 * sb[s] > 170) shotBright++;
      compared++;
      const distance = Math.abs(pb[p + 2] - sb[s + 2]) + Math.abs(pb[p + 1] - sb[s + 1]) + Math.abs(pb[p] - sb[s]);
      if (distance < 30) same++;
    }
  }
  const ratio = compared ? +(same / compared).toFixed(3) : 0;
  const pageShare = pageTotal ? pageBright / pageTotal : 0;
  const shotShare = shotTotal ? shotBright / shotTotal : 0;
  const textRatio = pageShare > 0.002 ? +(shotShare / pageShare).toFixed(2) : null;
  // 亮像素的占比在 0.6 到 1.6 倍之间算像（页面里几乎没有亮像素时不看这一项）
  const textAlike = textRatio === null || (textRatio >= 0.6 && textRatio <= 1.6);
  return { compared, same, ratio, textRatio, live: ratio >= 0.6 && textAlike };
}

module.exports = { parseColor, luminance, contrast, hex, medianColor, lumaStats, alphaStats, brightestColor, textContrast, screenAgreesWithPage };
