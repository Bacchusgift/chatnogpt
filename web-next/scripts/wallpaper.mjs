/**
 * 生成内置壁纸：一张深空题材的图（星云、暗底、暗角重、细节少），作为内嵌的静态资源。
 *
 *   node scripts/wallpaper.mjs              # 生成全部内置壁纸（主图 + 缩略图），并报体积和各区亮度
 *   node scripts/wallpaper.mjs --id=aurora  # 只生成指定的那一张（id 见下面的 WALLPAPERS 表）
 *   node scripts/wallpaper.mjs --id=aurora --seed=20261208   # 换个种子试效果（不写进表里就不生效）
 *
 * 每张壁纸在 WALLPAPERS 表里一行：id、中文名、种子、主色调（星云 / 侧边雾 / 上半幅淡雾 / 星星 / 底色渐变）、
 * 想更安静一点的再给一个 dim（雾的透明度乘一个小于 1 的系数）。画面的几何结构（几团雾在哪、多大、暗角多重）
 * 全部共用同一套参数，所以六张图的亮度结构是一样的，对比度的上限也就一起成立。
 *
 * 图是完全用代码画出来的（无头 Chrome 里跑一段 Canvas 程序）：几团星云、分形噪声做的云气、
 * 一点星星、很重的暗角。不用任何别人的图，也没有版权问题；固定种子，每次生成的结果都一样。
 *
 * 画面里每一处能有多亮，是按「盖在它上面的那层」倒推的：最暗一档的字（62% 的白，时间、摘要这些）压在上面还要有 4.5:1。
 * 最后以 scripts/contrast.mjs 逐屏实测为准，这里先从源头上卡住。
 * - 最亮的一团在画面宽 60%、高 90% 的位置，贴着下缘摊开。界面里壁纸用「60% 90%」对齐（见 app.css 的 .cx-wallpaper），
 *   所以不管窗口什么比例，这一团总落在视口 60% × 90% 的地方——桌面布局下正好在输入框后面，就是界面上那团光晕的来源。
 *   （放在 84% 的时候，它的中心正对着消息流末尾那一行通知引导，手机上尤其准，那一行就不到 4.5:1 了。）
 *   它只会被聊天区（遮 84%，欢迎页和思考时 76%）或手机上的侧栏抽屉（遮 80%）盖住。
 * - 左边另有一团雾（中心在 14% × 30%）：桌面布局下它就是侧栏那块玻璃（72% 不透明）的背面。
 *   竖屏的平板和手机上，抽屉盖到画面宽 52% 以内，所以左边 55% 整块最后都限一次幅，最亮不超过 rgb(138, 142, 166)（所有壁纸共用这一个上限）。
 * - 星星满图都是。55% 以内和雾一起受限幅管着；再往右只被聊天区盖着，可以亮到各自的星星色（亮度都和默认那张的差不多）。
 *   星星个头很小，隔着玻璃的背景模糊就散掉了，所以另画了一批带光晕的大一点星星。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const assetsDir = path.resolve(here, '..', 'src', 'assets');
const W = Number(process.env.W || 2560);
const H = Number(process.env.H || 1440);
/** 体积上限（字节）。超过就降一档质量重来。 */
const LIMIT = 180 * 1024;

/**
 * 内置壁纸表。每张：
 *   id / label  文件名里的标识和设置页里显示的名字
 *   seed        固定种子
 *   base        底色渐变（上 / 中 / 下）
 *   upper       上半幅两团很淡的雾 [r, g, b] 和两档透明度
 *   core        最亮的那一团（星云）的调色板
 *   side        左边（侧栏背面）那团雾的调色板
 *   star        右半边星星的颜色（左边 55% 以内统一限幅到 CAP，见下）
 *   dim         可选：雾的透明度整体乘的系数（想更安静的壁纸用）
 */
const WALLPAPERS = [
  {
    id: 'space',
    label: '深空',
    seed: 20261205,
    base: ['#05060c', '#0a0e1c', '#07080f'],
    upper: { rgb: [80, 90, 190], alphas: [0.05, 0.04] },
    core: { palette: [[70, 110, 255], [120, 90, 240], [60, 80, 200], [150, 110, 255], [70, 150, 230]] },
    side: { palette: [[110, 95, 235], [70, 100, 230], [90, 115, 225]] },
    star: [215, 218, 232],
  },
  {
    id: 'aurora',
    label: '极光',
    seed: 20261206,
    base: ['#04090b', '#081418', '#050b0d'],
    upper: { rgb: [60, 170, 175], alphas: [0.05, 0.04] },
    core: { palette: [[60, 200, 185], [80, 160, 255], [55, 215, 165], [90, 185, 230], [70, 145, 220]] },
    side: { palette: [[70, 170, 180], [60, 150, 200], [90, 190, 185]] },
    star: [210, 230, 226],
  },
  {
    id: 'violet',
    label: '暗紫',
    seed: 20261207,
    base: ['#07050d', '#110b1e', '#080610'],
    upper: { rgb: [130, 85, 200], alphas: [0.05, 0.04] },
    core: { palette: [[150, 90, 255], [110, 70, 230], [170, 100, 240], [95, 60, 210], [135, 110, 255]] },
    side: { palette: [[140, 90, 230], [110, 80, 215], [150, 110, 235]] },
    star: [222, 214, 234],
  },
  {
    id: 'ink',
    label: '墨蓝',
    seed: 20261208,
    base: ['#04060a', '#081020', '#05080e'],
    upper: { rgb: [60, 95, 185], alphas: [0.04, 0.03] },
    core: { palette: [[50, 90, 210], [70, 120, 230], [40, 70, 175], [90, 140, 235]] },
    side: { palette: [[60, 90, 190], [50, 80, 180], [70, 100, 200]] },
    star: [206, 214, 230],
    // 墨蓝的核心偏蓝、往左溢出会把侧栏那几行（限幅星星做底的既有紧位置）再抬亮一点：
    // 压到 0.65 让它不劣于默认那张（scripts/contrast.mjs 逐张实测定的）
    dim: 0.65,
  },
  {
    id: 'dusk',
    label: '暖霞',
    seed: 20261209,
    base: ['#0b0605', '#170d0e', '#0a0606'],
    upper: { rgb: [195, 110, 115], alphas: [0.05, 0.04] },
    core: { palette: [[230, 130, 90], [210, 100, 125], [240, 160, 110], [180, 80, 115], [230, 120, 145]] },
    // 整张图压到 0.7、左边那团雾再单独压到 0.72：暖色按通道限幅压不出亮度来（红通道 138 的暖色
    // 还是比同限幅的蓝紫亮），最亮那团往左溢出的部分会抬亮侧栏玻璃后面那几行，
    // 那里带呼吸动画的摘要（最暗一档的字）就掉下 4.5:1（scripts/contrast.mjs 实测定的这两个数）
    side: { palette: [[200, 110, 120], [170, 90, 130], [185, 100, 125]], dim: 0.72 },
    star: [235, 218, 206],
    dim: 0.7,
  },
  {
    id: 'obsidian',
    label: '黑曜',
    seed: 20261210,
    base: ['#050507', '#0c0d11', '#060608'],
    upper: { rgb: [115, 125, 145], alphas: [0.03, 0.02] },
    core: { palette: [[120, 130, 155], [95, 105, 130], [140, 150, 175], [105, 115, 140]] },
    side: { palette: [[110, 120, 142], [95, 105, 128], [120, 130, 150]] },
    star: [208, 212, 220],
    // 黑曜的灰雾亮度高（同通道限幅下灰白比蓝紫亮），同样的紧位置压到 0.55 才不劣于默认那张（实测定的）
    dim: 0.55,
  },
];

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(p => fs.existsSync(p));
if (!CHROME) throw new Error('没有找到 Chrome 或 Edge');

/** 在页面里跑的绘制程序：返回 { webp: 各质量档的数据地址, png: 预览用, stats: 各区亮度 }。
 *  conf 是 WALLPAPERS 表里的一行（可能被命令行的 --seed 改过种子）。 */
const PAINT = (W, H, conf) => {
  const seed = conf.seed;
  /** 左边 55%（侧栏、手机抽屉底下）的限幅：所有壁纸共用这一个值，这是对比度算出来的上限 */
  const CAP = [138, 142, 166];
  const mulberry32 = a => () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rnd = mulberry32(seed);
  const smooth = t => t * t * (3 - 2 * t);
  const dim = conf.dim ?? 1;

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
  const haze = ({ cx, cy, reach, blobs, palette, alpha, radius, squash = 1, flat = 1, cloudScale, fall, keep, dim: hazeDim }) => {
    const layer = document.createElement('canvas');
    layer.width = W;
    layer.height = H;
    const g = layer.getContext('2d');
    g.globalCompositeOperation = 'lighter';
    const kDim = hazeDim ?? dim;
    for (let i = 0; i < blobs; i++) {
      const ang = rnd() * Math.PI * 2;
      const dist = Math.pow(rnd(), 0.75) * reach * W;
      const bx = cx + Math.cos(ang) * dist;
      const by = cy + Math.sin(ang) * dist * squash;
      const r = (radius[0] + rnd() * (radius[1] - radius[0])) * W;
      const col = palette[Math.floor(rnd() * palette.length)];
      const a = (alpha[0] + rnd() * (alpha[1] - alpha[0])) * kDim;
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
      base.addColorStop(0, `rgba(0,0,0,${(keep.alpha * dim).toFixed(3)})`);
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
  base.addColorStop(0, conf.base[0]);
  base.addColorStop(0.55, conf.base[1]);
  base.addColorStop(1, conf.base[2]);
  x.fillStyle = base;
  x.fillRect(0, 0, W, H);

  // ---------- 上半幅两团很淡的雾：让上面不至于是一片纯黑 ----------
  for (const [ux, uy, ua] of [[0.52, 0.2, conf.upper.alphas[0]], [0.8, 0.08, conf.upper.alphas[1]]]) {
    const rg = x.createRadialGradient(ux * W, uy * H, 0, ux * W, uy * H, 0.3 * W);
    rg.addColorStop(0, `rgba(${conf.upper.rgb.join(',')},${ua})`);
    rg.addColorStop(1, `rgba(${conf.upper.rgb.join(',')},0)`);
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
      palette: conf.core.palette,
      alpha: [0.08, 0.25],
      radius: [0.09, 0.33],
      cloudScale: 6,
      fall: { reach: 0.62, mid: 0.75 },
      keep: { reach: 0.3, alpha: 0.7 },
    }),
    0,
    0,
  );

  // ---------- 左边那一块（侧栏底下）：一团更淡的雾 ----------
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
      palette: conf.side.palette,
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
  // 55% 以内会被侧栏抽屉盖住，颜色限到限幅值；再往右只被聊天区盖着，可以用各自的星星色
  const SIDE_EDGE = 0.55 * W;
  const starTone = sx => (sx < SIDE_EDGE ? CAP : conf.star).join(',');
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

/** 缩略图：同一份绘制程序换个小尺寸再跑一遍（同一颗种子，构图一样），WebP 存到几 KB。 */

// ---------- 命令行 ----------
const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const m = /^--([a-z]+)(?:=(.*))?$/.exec(a);
  return m ? [m[1], m[2] ?? true] : [];
}));
let targets = WALLPAPERS;
if (args.id) {
  targets = WALLPAPERS.filter(w => w.id === args.id);
  if (!targets.length) {
    console.error(`没有叫 ${args.id} 的壁纸；可选：${WALLPAPERS.map(w => w.id).join(' ')}`);
    process.exit(1);
  }
}
if (args.seed) for (const t of targets) t.seed = Number(args.seed);

const bytes = data => Buffer.from(data.slice(data.indexOf(',') + 1), 'base64');
const writeWebp = (file, qualities, label) => {
  const rows = [];
  let chosen = null;
  for (const { q, data } of qualities) {
    const buf = bytes(data);
    rows.push(`质量 ${q}: ${(buf.length / 1024).toFixed(1)} KB`);
    if (!chosen && buf.length <= LIMIT) chosen = { q, buf };
  }
  chosen = chosen ?? { q: qualities[qualities.length - 1].q, buf: bytes(qualities[qualities.length - 1].data) };
  fs.writeFileSync(file, chosen.buf);
  console.log(`${label}：选了质量 ${chosen.q}，写成 ${path.relative(process.cwd(), file)}（${(chosen.buf.length / 1024).toFixed(1)} KB）`);
  return chosen;
};

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
try {
  const page = await browser.newPage();
  fs.mkdirSync(assetsDir, { recursive: true });
  for (const conf of targets) {
    console.log(`\n${conf.label}（${conf.id}，种子 ${conf.seed}）：`);
    const res = await page.evaluate(PAINT, W, H, conf);
    const f = v => v.toFixed(3);
    console.log('  亮度（相对亮度 Y；中位 / 99.9% / 最大）：');
    console.log(`    左边 55% 以内（侧栏背面）：${f(res.stats.left.p50)} / ${f(res.stats.left.p999)} / ${f(res.stats.left.max)}`);
    console.log(`    星云核心：${f(res.stats.core.p50)} / ${f(res.stats.core.p999)} / ${f(res.stats.core.max)}`);
    console.log(`    其余：${f(res.stats.rest.p50)} / ${f(res.stats.rest.p999)} / ${f(res.stats.rest.max)}`);
    const main = path.join(assetsDir, `wallpaper-${conf.id}.webp`);
    // 默认那张沿用原来的文件名，省得改两处 import
    const mainOut = conf.id === 'space' ? path.join(assetsDir, 'wallpaper-space.webp') : main;
    writeWebp(mainOut, res.webp, `  主图 ${W}×${H}`);
    if (!args.noThumb) {
      const thumb = await page.evaluate(PAINT, 256, 144, conf);
      writeWebp(path.join(assetsDir, `wallpaper-${conf.id}-thumb.webp`), thumb.webp, '  缩略图 256×144');
    }
    if (args.preview) {
      const preview = path.resolve(here, '..', '.tmp', `wallpaper-${conf.id}-preview.png`);
      fs.mkdirSync(path.dirname(preview), { recursive: true });
      fs.writeFileSync(preview, bytes(res.png));
      console.log(`  预览图（PNG）：${preview}`);
    }
  }
} finally {
  await browser.close();
}
