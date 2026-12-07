'use strict';

// 生成桌面壳用到的全部图标，以后换成正式的品牌图标时改这里再跑一遍：
//   npm run icons          （要用 Electron 跑：npx electron scripts/build-icons.js）
//
// 产物：
//   icons/icon-16.png … icon-512.png   应用图标（Windows 图标框里铺满，只留一点边）
//   icon.ico                            Windows 用的多尺寸图标（16 / 32 / 48 / 256）
//   icon.icns                           macOS 用的多尺寸图标（四周留白，按苹果的规矩）
//   icons/tray/tray-on-*.png            托盘图标：深色 / 浅色任务栏各一套，每套有“有未读”的变体
//   icons/badge-unread.png              任务栏图标右下角的未读小圆点
//
// 用 Electron 自带的渲染器把 SVG 画成位图，不依赖别的工具。
// 托盘图标和角标另带 @1.5x、@2x 两份给高分屏用，这个后缀 Electron 会自动识别。

const { app, BrowserWindow, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ICONS = path.join(ROOT, 'icons');

const TILE = { radius: 0.225 }; // 圆角占边长的比例，和网页版图标、Windows 11 的图标一致

// ---------- 应用图标 ----------
// 深空的圆角方块（左上偏紫、右下偏蓝，点几颗星），中间一个白色描边的六边形。
// size 是输出像素；inset 是四周留白占边长的比例；简单起见小尺寸不画光晕和星星，线也画粗一点。
function appIconSVG({ size, inset = 0.04 }) {
  const unit = 512;
  const tile = unit * (1 - inset * 2);
  const scale = tile / unit;
  const offset = unit * inset;
  const markR = size <= 32 ? 0.27 : 0.235;            // 六边形外接圆半径占边长的比例
  const strokePx = Math.max(1.5, Math.min(22, size * 0.045)); // 描边宽度（输出像素）
  const stroke = (strokePx / size) * unit;
  const cx = unit / 2;
  const R = unit * markR;
  const vx = (R * Math.sqrt(3)) / 2;
  const vy = R / 2;
  const simple = size < 64;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${unit} ${unit}">
  <defs>
    <linearGradient id="space" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${simple ? '#1b1530' : '#17121f'}"/>
      <stop offset=".55" stop-color="#0d0e14"/>
      <stop offset="1" stop-color="${simple ? '#121c34' : '#0e1220'}"/>
    </linearGradient>
    <radialGradient id="glowA" gradientUnits="userSpaceOnUse" cx="70" cy="40" r="360">
      <stop offset="0" stop-color="#7a5cff" stop-opacity=".50"/>
      <stop offset="1" stop-color="#7a5cff" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glowB" gradientUnits="userSpaceOnUse" cx="470" cy="500" r="340">
      <stop offset="0" stop-color="#3f7bff" stop-opacity=".40"/>
      <stop offset="1" stop-color="#3f7bff" stop-opacity="0"/>
    </radialGradient>
    <clipPath id="tile"><rect width="${unit}" height="${unit}" rx="${unit * TILE.radius}"/></clipPath>
  </defs>
  <g transform="translate(${offset} ${offset}) scale(${scale})">
    <g clip-path="url(#tile)">
      <rect width="${unit}" height="${unit}" fill="url(#space)"/>
      ${simple ? '' : `
      <rect width="${unit}" height="${unit}" fill="url(#glowA)"/>
      <rect width="${unit}" height="${unit}" fill="url(#glowB)"/>
      <g fill="#ffffff">
        <circle cx="96" cy="150" r="3.5" opacity=".55"/>
        <circle cx="150" cy="74" r="2.4" opacity=".40"/>
        <circle cx="418" cy="118" r="2.8" opacity=".42"/>
        <circle cx="446" cy="330" r="3.2" opacity=".50"/>
        <circle cx="372" cy="430" r="2.2" opacity=".36"/>
        <circle cx="86" cy="392" r="2.6" opacity=".38"/>
        <circle cx="250" cy="60" r="1.9" opacity=".30"/>
        <circle cx="452" cy="214" r="1.9" opacity=".30"/>
      </g>`}
    </g>
    <rect x="1" y="1" width="${unit - 2}" height="${unit - 2}" rx="${unit * TILE.radius - 1}" fill="none" stroke="#ffffff" stroke-opacity=".10" stroke-width="2"/>
    <path d="M${cx} ${cx - R} L${cx + vx} ${cx - vy} V${cx + vy} L${cx} ${cx + R} L${cx - vx} ${cx + vy} V${cx - vy} Z"
          fill="none" stroke="#f3f3f8" stroke-width="${stroke}" stroke-linejoin="round"/>
  </g>
</svg>`;
}

// ---------- 托盘图标 ----------
// 只有一个六边形轮廓，细线，和新界面侧栏顶部的标记是同一个形状。
// color 是线条颜色；unread 为 true 时六边形缩小一点，右下角多一个强调色的小圆点。
function trayIconSVG({ color, unread = false, accent = '#5b8cff' }) {
  const hex = 'M8 1.4 13.72 4.7v6.6L8 14.6 2.28 11.3V4.7Z';
  const body = unread
    ? `<mask id="cut"><rect width="16" height="16" fill="#fff"/><circle cx="12.9" cy="12.9" r="3.6" fill="#000"/></mask>
       <path d="${hex}" transform="translate(7.4 7.4) scale(.86) translate(-8 -8)" fill="none" stroke="${color}" stroke-width="1.35" stroke-linejoin="round" mask="url(#cut)"/>
       <circle cx="12.9" cy="12.9" r="2.5" fill="${accent}"/>`
    : `<path d="${hex}" fill="none" stroke="${color}" stroke-width="1.35" stroke-linejoin="round"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">${body}</svg>`;
}

// ---------- 任务栏角标 ----------
// 一个实心小圆点，画在 16×16 的右下角。Windows 会把它贴在任务栏图标右下角。
function badgeSVG() {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><circle cx="11" cy="11" r="5" fill="#5b8cff"/></svg>';
}

// ---------- 位图化 ----------
async function rasterize(webContents, svg, size) {
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  const dataURL = await webContents.executeJavaScript(`new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = ${size};
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, ${size}, ${size});
      resolve(canvas.toDataURL('image/png'));
    };
    img.onerror = () => resolve('');
    img.src = ${JSON.stringify(url)};
  })`);
  if (!dataURL) throw new Error(`画不出 ${size}px 的图标`);
  return nativeImage.createFromDataURL(dataURL);
}

const pngOf = image => image.toPNG();
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return data.length;
};

// ---------- ICO / ICNS 容器 ----------
// ICO 里小尺寸用未压缩的 32 位位图（老工具也认），256 用 PNG。
function buildICO(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  const images = [];
  let offset = 6 + dir.length;
  entries.forEach(({ size, image }, i) => {
    let data;
    let bitCount = 32;
    if (size >= 256) {
      data = pngOf(image);
    } else {
      const bitmap = image.toBitmap();
      const info = Buffer.alloc(40);
      info.writeUInt32LE(40, 0); info.writeInt32LE(size, 4); info.writeInt32LE(size * 2, 8);
      info.writeUInt16LE(1, 12); info.writeUInt16LE(32, 14);
      const maskRow = Math.ceil(size / 32) * 4;
      const mask = Buffer.alloc(maskRow * size);
      data = Buffer.concat([info, bitmap, mask]);
    }
    dir.writeUInt8(size >= 256 ? 0 : size, i * 16);
    dir.writeUInt8(size >= 256 ? 0 : size, i * 16 + 1);
    dir.writeUInt8(0, i * 16 + 2); dir.writeUInt8(0, i * 16 + 3);
    dir.writeUInt16LE(1, i * 16 + 4); dir.writeUInt16LE(bitCount, i * 16 + 6);
    dir.writeUInt32LE(data.length, i * 16 + 8); dir.writeUInt32LE(offset, i * 16 + 12);
    images.push(data);
    offset += data.length;
  });
  return Buffer.concat([header, dir, ...images]);
}

// ICNS 就是一串 PNG：类型码说明尺寸和倍率。
function buildICNS(images) {
  const entries = images.map(({ type, image }) => {
    const png = pngOf(image);
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii'); head.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([head, png]);
  });
  const total = entries.reduce((n, e) => n + e.length, 8);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii'); header.writeUInt32BE(total, 4);
  return Buffer.concat([header, ...entries]);
}

async function main() {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  await win.loadURL('about:blank');
  const wc = win.webContents;
  const sizes = [];

  // 应用图标：Windows 的各个尺寸（铺满）
  const appIcons = new Map();
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
    const image = await rasterize(wc, appIconSVG({ size }), size);
    appIcons.set(size, image);
    if ([16, 32, 64, 128, 256, 512].includes(size)) {
      sizes.push({ name: `icons/icon-${size}.png`, bytes: write(path.join(ROOT, 'icons', `icon-${size}.png`), pngOf(image)) });
    }
  }
  sizes.push({ name: 'icon.ico', bytes: write(path.join(ROOT, 'icon.ico'), buildICO([16, 32, 48, 256].map(size => ({ size, image: appIcons.get(size) })))) });

  // macOS 的图标按苹果的规矩四周留白（内容占 80%），并且提供到 1024
  const mac = {};
  for (const size of [16, 32, 64, 128, 256, 512, 1024]) {
    mac[size] = await rasterize(wc, appIconSVG({ size, inset: 0.1 }), size);
  }
  sizes.push({ name: 'icon.icns', bytes: write(path.join(ROOT, 'icon.icns'), buildICNS([
    { type: 'icp4', image: mac[16] },
    { type: 'icp5', image: mac[32] },
    { type: 'icp6', image: mac[64] },
    { type: 'ic07', image: mac[128] },
    { type: 'ic08', image: mac[256] },
    { type: 'ic09', image: mac[512] },
    { type: 'ic10', image: mac[1024] },
    { type: 'ic11', image: mac[64] },
    { type: 'ic12', image: mac[128] },
    { type: 'ic13', image: mac[512] },
    { type: 'ic14', image: mac[1024] },
  ])) });

  // 托盘图标：深色任务栏用浅色线，浅色任务栏用深色线；各带一个“有未读”的变体
  const trayColors = { dark: '#e8e8f0', light: '#1c1c26' };
  for (const [theme, color] of Object.entries(trayColors)) {
    for (const unread of [false, true]) {
      const svg = trayIconSVG({ color, unread });
      for (const [suffix, size] of [['', 16], ['@1.5x', 24], ['@2x', 32]]) {
        const image = await rasterize(wc, svg, size);
        const name = `tray/tray-on-${theme}${unread ? '-unread' : ''}${suffix}.png`;
        sizes.push({ name: `icons/${name}`, bytes: write(path.join(ICONS, name), pngOf(image)) });
      }
    }
  }
  for (const [suffix, size] of [['', 16], ['@1.5x', 24], ['@2x', 32]]) {
    const image = await rasterize(wc, badgeSVG(), size);
    sizes.push({ name: `icons/badge-unread${suffix}.png`, bytes: write(path.join(ICONS, `badge-unread${suffix}.png`), pngOf(image)) });
  }

  win.destroy();
  for (const { name, bytes } of sizes) console.log(`${String(bytes).padStart(7)}  ${name}`);
  console.log(`共 ${sizes.length} 个文件`);
  app.quit();
}

main().catch(error => {
  console.error(error);
  app.exit(1);
});
