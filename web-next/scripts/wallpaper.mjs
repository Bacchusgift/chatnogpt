/**
 * 生成默认壁纸：一张深空题材的图（星云、暗蓝紫、暗角重、细节少），作为内嵌的静态资源。
 *
 *   node scripts/wallpaper.mjs            # 生成 src/assets/wallpaper-space.webp，并报体积和各区亮度
 *
 * 图是完全用代码画出来的（无头 Chrome 里跑一段 Canvas 程序）：几团蓝色的星云、分形噪声做的云气、
 * 一点星星、很重的暗角。不用任何别人的图，也没有版权问题；固定种子，每次生成的结果都一样。
 *
 * 画面里每一处能有多亮，是按「盖在它上面的那层」倒推的：最暗一档的字（62% 的白，时间、摘要这些）压在上面还要有 4.5:1。
 * 最后以 scripts/contrast.mjs 逐屏实测为准，这里先从源头上卡住。
 * - 最亮的一团在画面宽 60%、高 90% 的位置，贴着下缘摊开。界面里壁纸用「60% 90%」对齐（见 app.css 的 .cx-wallpaper），
 *   所以不管窗口什么比例，这一团总落在视口 60% × 90% 的地方——桌面布局下正好在输入框后面，就是界面上那团光晕的来源。
 *   （放在 84% 的时候，它的中心正对着消息流末尾那一行通知引导，手机上尤其准，那一行就不到 4.5:1 了。）
 *   它只会被聊天区（遮 84%，欢迎页和思考时 76%）或手机上的侧栏抽屉（遮 80%）盖住。
 * - 左边另有一团紫蓝色的雾（中心在 14% × 30%）：桌面布局下它就是侧栏那块玻璃（72% 不透明）的背面。
 *   竖屏的平板和手机上，抽屉盖到画面宽 52% 以内，所以左边 55% 整块最后都限一次幅，最亮不超过 rgb(138, 142, 166)。
 * - 星星满图都是。55% 以内和雾一起受限幅管着；再往右只被聊天区盖着，可以亮到 rgb(215, 218, 232)。
 *   星星个头很小，隔着玻璃的背景模糊就散掉了，所以另画了一批带光晕的大一点星星。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const outFile = path.resolve(here, '..', 'src', 'assets', 'wallpaper-space.webp');
const W = Number(process.env.W || 2560);
const H = Number(process.env.H || 1440);
const SEED = 20261205;
/** 体积上限（字节）。超过就降一档质量重来。 */
const LIMIT = 180 * 1024;

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(p => fs.existsSync(p));
if (!CHROME) throw new Error('没有找到 Chrome 或 Edge');

/** 在页面里跑的绘制程序：返回 { webp: 各质量档的数据地址, png: 预览用, stats: 各区亮度 } */
const PAINT = (W, H, seed) => {
  const mulberry32 = a => () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rnd = mulberry32(seed);
  const smooth = t => t * t * (3 - 2 * t);

  // ---------- 分形值噪声：一张小的「云气」图，后面放大了当蒙版 ----------
  const noise = (w, h) => {
    const hash = (ix, iy) => {
      let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + seed;
      n = Math.imul(n ^ (n >>> 13), 1274126177);
      return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
    };
    const img = new ImageData(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let v = 0;
        let amp = 1;
        let total = 0;
        let fx = 3.2 / w;
        let fy = 1.8 / h;
        for (let o = 0; o < 5; o++) {
          const px = x * fx;
          const py = y * fy;
          const ix = Math.floor(px);
          const iy = Math.floor(py);
          const tx = smooth(px - ix);
          const ty = smooth(py - iy);
          const a = hash(ix, iy);
          const b = hash(ix + 1, iy);
          const c = hash(ix, iy + 1);
          const d = hash(ix + 1, iy + 1);
          v += (a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty) * amp;
          total += amp;
          amp *= 0.52;
          fx *= 2.1;
          fy *= 2.1;
        }
        v /= total;
        const i = (y * w + x) * 4;
        img.data[i] = 255;
        img.data[i + 1] = 255;
        img.data[i + 2] = 255;
        img.data[i + 3] = Math.round(Math.min(1, Math.max(0, (v - 0.3) / 0.5)) * 255);
      }
    }
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d').putImageData(img, 0, 0);
    return c;
  };

  /**
   * 一团雾：count 个 radial-gradient 叠加（lighter），再用噪声裁出云气、按离中心的距离变淡。
   * flat 小于 1 时「离中心越远越淡」的轮廓是扁的（上下够不着那么远），星云就贴着下缘摊开，不会往上冒太多。
   */
  const haze = ({ cx, cy, reach, blobs, palette, alpha, radius, squash = 1, flat = 1, cloudScale, fall, keep }) => {
    const layer = document.createElement('canvas');
    layer.width = W;
    layer.height = H;
    const g = layer.getContext('2d');
    g.globalCompositeOperation = 'lighter';
    for (let i = 0; i < blobs; i++) {
      const ang = rnd() * Math.PI * 2;
      const dist = Math.pow(rnd(), 0.75) * reach * W;
      const bx = cx + Math.cos(ang) * dist;
      const by = cy + Math.sin(ang) * dist * squash;
      const r = (radius[0] + rnd() * (radius[1] - radius[0])) * W;
      const col = palette[Math.floor(rnd() * palette.length)];
      const a = alpha[0] + rnd() * (alpha[1] - alpha[0]);
      const rg = g.createRadialGradient(bx, by, 0, bx, by, r);
      rg.addColorStop(0, `rgba(${col.join(',')},${a.toFixed(3)})`);
      rg.addColorStop(1, `rgba(${col.join(',')},0)`);
      g.fillStyle = rg;
      g.fillRect(bx - r, by - r, 2 * r, 2 * r);
    }
    // 云气：两层噪声相乘，再乘上「离中心越远越淡」
    const cloud = document.createElement('canvas');
    cloud.width = W;
    cloud.height = H;
    const k = cloud.getContext('2d');
    k.imageSmoothingEnabled = true;
    k.imageSmoothingQuality = 'high';
    k.drawImage(noise(Math.round(W / cloudScale), Math.round(H / cloudScale)), 0, 0, W, H);
    k.globalCompositeOperation = 'destination-in';
    k.drawImage(noise(Math.round(W / 2.2), Math.round(H / 2.2)), 0, 0, W, H);
    k.globalCompositeOperation = 'destination-in';
    k.save();
    k.translate(cx, cy);
    k.scale(1, flat);
    const fade = k.createRadialGradient(0, 0, 0, 0, 0, fall.reach * W);
    fade.addColorStop(0, 'rgba(0,0,0,1)');
    fade.addColorStop(0.5, `rgba(0,0,0,${fall.mid})`);
    fade.addColorStop(1, 'rgba(0,0,0,0)');
    k.fillStyle = fade;
    k.fillRect(-2 * W, -2 * W, 4 * W, 4 * W);
    // 中心那一团保底的光：不靠噪声，免得云气一稀中心就暗掉
    if (keep.reach > 0) {
      const base = k.createRadialGradient(0, 0, 0, 0, 0, keep.reach * W);
      base.addColorStop(0, `rgba(0,0,0,${keep.alpha})`);
      base.addColorStop(1, 'rgba(0,0,0,0)');
      k.globalCompositeOperation = 'source-over';
      k.fillStyle = base;
      k.fillRect(-2 * W, -2 * W, 4 * W, 4 * W);
    }
    k.restore();
    g.globalCompositeOperation = 'destination-in';
    g.drawImage(cloud, 0, 0);
    return layer;
  };

  // ---------- 底 ----------
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const x = c.getContext('2d');
  const base = x.createLinearGradient(0, 0, 0, H);
  base.addColorStop(0, '#05060c');
  base.addColorStop(0.55, '#0a0e1c');
  base.addColorStop(1, '#07080f');
  x.fillStyle = base;
  x.fillRect(0, 0, W, H);

  // ---------- 上半幅两团很淡的蓝紫雾：让上面不至于是一片纯黑 ----------
  for (const [ux, uy, ua] of [[0.52, 0.2, 0.05], [0.8, 0.08, 0.04]]) {
    const rg = x.createRadialGradient(ux * W, uy * H, 0, ux * W, uy * H, 0.3 * W);
    rg.addColorStop(0, `rgba(80,90,190,${ua})`);
    rg.addColorStop(1, 'rgba(80,90,190,0)');
    x.fillStyle = rg;
    x.fillRect((ux - 0.3) * W, (uy - 0.3) * H, 0.6 * W, 0.6 * H);
  }

  // ---------- 星云：最亮的一团在 (60%, 90%)，贴着下缘摊开（输入框的正后方） ----------
  // 放在 84% 的时候它的中心正对着消息流末尾那一行小字（手机上尤其准），那一行就不够 4.5:1 了；往下挪到输入框后面，再压扁一点
  const coreX = 0.6 * W;
  const coreY = 0.9 * H;
  x.drawImage(
    haze({
      cx: coreX,
      cy: coreY,
      reach: 0.4,
      squash: 0.5,
      flat: 0.6,
      blobs: 34,
      palette: [[70, 110, 255], [120, 90, 240], [60, 80, 200], [150, 110, 255], [70, 150, 230]],
      alpha: [0.08, 0.25],
      radius: [0.09, 0.33],
      cloudScale: 6,
      fall: { reach: 0.62, mid: 0.75 },
      keep: { reach: 0.3, alpha: 0.7 },
    }),
    0,
    0,
  );

  // ---------- 左边那一块（侧栏底下）：一团更淡的紫蓝色雾 ----------
  // 半透明的玻璃面板后面得有东西可透，不然玻璃看起来就是一块黑。亮度有上限（见文件头的说明）。
  const sideX = 0.14 * W;
  const sideY = 0.3 * H;
  x.drawImage(
    haze({
      cx: sideX,
      cy: sideY,
      reach: 0.24,
      squash: 1.1,
      blobs: 34,
      palette: [[110, 95, 235], [70, 100, 230], [90, 115, 225]],
      alpha: [0.18, 0.38],
      radius: [0.08, 0.26],
      cloudScale: 4,
      fall: { reach: 0.38, mid: 0.6 },
      keep: { reach: 0, alpha: 0 },
    }),
    0,
    0,
  );

  // ---------- 星星 ----------
  // 55% 以内会被侧栏抽屉盖住，颜色限到限幅值；再往右只被聊天区盖着，可以更亮
  const SIDE_EDGE = 0.55 * W;
  const CAP = [138, 142, 166];
  const starTone = sx => (sx < SIDE_EDGE ? CAP : [215, 218, 232]).join(',');
  // 小星：满图都是
  for (let i = 0; i < 1900; i++) {
    const sx = rnd() * W;
    const sy = rnd() * H;
    const r = 0.5 + Math.pow(rnd(), 3) * 1.7;
    x.fillStyle = `rgba(${starTone(sx)},${(0.3 + rnd() * 0.7).toFixed(3)})`;
    x.beginPath();
    x.arc(sx, sy, r, 0, Math.PI * 2);
    x.fill();
  }
  // 带光晕的大一点星星：隔着玻璃面板的背景模糊也还看得见
  for (let i = 0; i < 260; i++) {
    const sx = rnd() * W;
    const sy = rnd() * H * 0.94;
    const r = 4 + rnd() * 9;
    const a = 0.5 + rnd() * 0.5;
    const rg = x.createRadialGradient(sx, sy, 0, sx, sy, r);
    rg.addColorStop(0, `rgba(${starTone(sx)},${a.toFixed(3)})`);
    rg.addColorStop(0.16, `rgba(${starTone(sx)},${(a * 0.5).toFixed(3)})`);
    rg.addColorStop(1, `rgba(${starTone(sx)},0)`);
    x.fillStyle = rg;
    x.fillRect(sx - r, sy - r, 2 * r, 2 * r);
  }
  // 桌面布局下侧栏盖着的是画面最左边那一条：这一条里再多撒一把，隔着玻璃面板才看得出后面有星星
  for (let i = 0; i < 70; i++) {
    const sx = rnd() * 0.3 * W;
    const sy = rnd() * H;
    const r = 4 + rnd() * 9;
    const a = 0.5 + rnd() * 0.5;
    const rg = x.createRadialGradient(sx, sy, 0, sx, sy, r);
    rg.addColorStop(0, `rgba(${starTone(sx)},${a.toFixed(3)})`);
    rg.addColorStop(0.16, `rgba(${starTone(sx)},${(a * 0.5).toFixed(3)})`);
    rg.addColorStop(1, `rgba(${starTone(sx)},0)`);
    x.fillStyle = rg;
    x.fillRect(sx - r, sy - r, 2 * r, 2 * r);
  }

  // ---------- 暗角：四角、左边（侧栏底下）、上缘都压暗 ----------
  x.save();
  x.translate(W / 2, H / 2);
  x.scale(1, H / W);
  const vig = x.createRadialGradient(0, 0, 0.2 * W, 0, 0, 0.98 * W);
  vig.addColorStop(0, 'rgba(3,4,9,0)');
  vig.addColorStop(0.6, 'rgba(3,4,9,0.42)');
  vig.addColorStop(1, 'rgba(3,4,9,0.9)');
  x.fillStyle = vig;
  x.fillRect(-W, -W, 2 * W, 2 * W);
  x.restore();
  const left = x.createLinearGradient(0, 0, 0.36 * W, 0);
  left.addColorStop(0, 'rgba(4,5,10,0.16)');
  left.addColorStop(1, 'rgba(4,5,10,0)');
  x.fillStyle = left;
  x.fillRect(0, 0, 0.36 * W, H);
  const top = x.createLinearGradient(0, 0, 0, 0.2 * H);
  top.addColorStop(0, 'rgba(4,5,10,0.3)');
  top.addColorStop(1, 'rgba(4,5,10,0)');
  x.fillStyle = top;
  x.fillRect(0, 0, W, 0.2 * H);

  // ---------- 限幅：左边 55% 以内，雾和星星加在一起也不能超过 CAP ----------
  {
    const img = x.getImageData(0, 0, W, H);
    const d = img.data;
    for (let xx = 0; xx < 0.62 * W; xx++) {
      // 0 → 完全限幅，1 → 不限
      const k = Math.min(1, Math.max(0, (xx - SIDE_EDGE) / (0.07 * W)));
      for (let ch = 0; ch < 3; ch++) {
        const top = CAP[ch] * (1 - k) + 255 * k;
        for (let yy = 0; yy < H; yy++) {
          const i = (yy * W + xx) * 4 + ch;
          if (d[i] > top) d[i] = top;
        }
      }
    }
    x.putImageData(img, 0, 0);
  }

  // ---------- 各区亮度（相对亮度 Y，0–1）：左边（侧栏背面）、星云核心、其余 ----------
  const lin = v => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const px = x.getImageData(0, 0, W, H).data;
  const regions = { left: [], core: [], rest: [] };
  const step = 2;
  for (let yy = 0; yy < H; yy += step) {
    for (let xx = 0; xx < W; xx += step) {
      const i = (yy * W + xx) * 4;
      const y = 0.2126 * lin(px[i]) + 0.7152 * lin(px[i + 1]) + 0.0722 * lin(px[i + 2]);
      const inCore = Math.hypot(xx - coreX, yy - coreY) < 0.34 * W;
      regions[xx < SIDE_EDGE ? 'left' : inCore ? 'core' : 'rest'].push(y);
    }
  }
  const stats = {};
  for (const [name, list] of Object.entries(regions)) {
    list.sort((a, b) => a - b);
    const at = q => list[Math.min(list.length - 1, Math.floor(q * (list.length - 1)))];
    stats[name] = { p50: at(0.5), p999: at(0.999), max: list[list.length - 1] };
  }

  return {
    png: c.toDataURL('image/png'),
    webp: [0.82, 0.74, 0.66, 0.58, 0.5].map(q => ({ q, data: c.toDataURL('image/webp', q) })),
    stats,
  };
};

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
try {
  const page = await browser.newPage();
  const res = await page.evaluate(PAINT, W, H, SEED);
  const bytes = data => Buffer.from(data.slice(data.indexOf(',') + 1), 'base64');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const preview = path.resolve(here, '..', '.tmp', 'wallpaper-preview.png');
  fs.mkdirSync(path.dirname(preview), { recursive: true });
  fs.writeFileSync(preview, bytes(res.png));
  const rows = [];
  let chosen = null;
  for (const { q, data } of res.webp) {
    const buf = bytes(data);
    rows.push(`质量 ${q}: ${(buf.length / 1024).toFixed(1)} KB`);
    if (!chosen && buf.length <= LIMIT) chosen = { q, buf };
  }
  chosen = chosen ?? { q: res.webp[res.webp.length - 1].q, buf: bytes(res.webp[res.webp.length - 1].data) };
  fs.writeFileSync(outFile, chosen.buf);
  const f = v => v.toFixed(3);
  console.log(`${W}×${H}：`);
  for (const r of rows) console.log('  ' + r);
  console.log(`选了质量 ${chosen.q}，写成 ${outFile}（${(chosen.buf.length / 1024).toFixed(1)} KB）`);
  console.log('亮度（相对亮度 Y；中位 / 99.9% / 最大）：');
  console.log(`  左边 55% 以内（侧栏背面）：${f(res.stats.left.p50)} / ${f(res.stats.left.p999)} / ${f(res.stats.left.max)}`);
  console.log(`  星云核心：${f(res.stats.core.p50)} / ${f(res.stats.core.p999)} / ${f(res.stats.core.max)}`);
  console.log(`  其余：${f(res.stats.rest.p50)} / ${f(res.stats.rest.p999)} / ${f(res.stats.rest.max)}`);
  console.log(`预览图（PNG）：${preview}`);
} finally {
  await browser.close();
}
