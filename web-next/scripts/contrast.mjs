/**
 * 对比度自查：逐个场景打开页面，量每一段文字和它背后底色的对比度，低于 4.5:1 的报出来。
 *
 *   node scripts/contrast.mjs            # 量全部场景（先 npm run dev）
 *
 * 做法：同一个画面截两张——正常的一张，和把所有文字设成透明的一张。两张里不一样的地方就是笔画；
 * 笔画位置在「文字透明」那张里的颜色，就是这段文字真正的底色——光晕、玻璃、渐变、图片都算进去了。
 * 每段文字取它最吃亏的那个底色来算（浅色文字就取它底下最亮的一头），并且是循环动画最亮的那一帧。
 * 底色是壁纸上的星星时也是这样：取笔画底下最亮的 5% 那些像素的真实颜色，所以壁纸里每一颗星能有多亮是有上限的
 * （见 scripts/wallpaper.mjs）。
 *
 * 跳过不算的：禁用态的控件、看不见的元素（透明度为 0、没有尺寸、在视口外）。
 * 大号文字（不小于 24px，或者不小于 18.66px 且加粗）按 3:1 的标准算，这是无障碍规范里的另一档。
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import puppeteer from 'puppeteer-core';

const BASE = process.env.BASE || 'http://127.0.0.1:5173';
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean);
/** 指定后所有场景都铺这张内置壁纸再量（如 WALLPAPER=aurora）；不带参数就量默认那张 */
const WALLPAPER = process.env.WALLPAPER || '';

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(p => fs.existsSync(p));
if (!CHROME) throw new Error('没有找到 Chrome 或 Edge');

const DESKTOP = { width: 1440, height: 900, mobile: false };
const MOBILE = { width: 390, height: 844, mobile: true };

/** 要量的场景。手机那套在手机尺寸下量，另外把几个主要画面也在手机尺寸下量一遍。 */
const SCENARIOS = [
  ...['chat', 'typing', 'thinking', 'thinking-bot', 'cover', 'bot', 'soup', 'drawer', 'welcome', 'mention', 'reply', 'attach', 'notif',
    'new-conv', 'create-room', 'create-room-search', 'members', 'bot-new', 'bot-edit', 'bot-panel-readonly', 'bot-welcome', 'rename', 'delete',
    'search', 'search-conv', 'bots', 'plugins', 'settings', 'accent-violet', 'glow-thinking', 'glow-cover'].map(s => ({ s, size: DESKTOP })),
  ...['m-sidebar', 'm-chat', 'm-typing', 'm-mention', 'm-new-conv', 'm-drawer', 'm-members', 'm-welcome', 'm-bots', 'm-bot-panel', 'm-glow-thinking', 'm-glow-cover',
    'chat', 'thinking', 'cover', 'welcome'].map(s => ({ s, size: MOBILE })),
];

// ---------- 一段最简的 PNG 解码（Chrome 截的图：8 位、真彩色、不隔行） ----------

function decodePng(buf) {
  let p = 8;
  let width = 0;
  let height = 0;
  let bpp = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const colorType = data[9];
      if (data[8] !== 8 || data[12] !== 0 || (colorType !== 2 && colorType !== 6)) throw new Error('这种 PNG 格式没有考虑到');
      bpp = colorType === 6 ? 4 : 3;
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const pa = Math.abs(b - c);
    const pb = Math.abs(a - c);
    const pc = Math.abs(a + b - 2 * c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = y * stride;
    const prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? out[row + x - bpp] : 0;
      const b = y > 0 ? out[prev + x] : 0;
      const c = y > 0 && x >= bpp ? out[prev + x - bpp] : 0;
      out[row + x] = filter === 0 ? v : filter === 1 ? v + a : filter === 2 ? v + b : filter === 3 ? v + ((a + b) >> 1) : v + paeth(a, b, c);
    }
  }
  return { width, height, bpp, data: out };
}

// ---------- 颜色 ----------

const lin = v => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const contrast = (a, b) => {
  const l1 = luminance(...a);
  const l2 = luminance(...b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};
const hex = (r, g, b) => '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('');

// ---------- 在页面里找出所有看得见的文字 ----------

const COLLECT = () => {
  const skip = '[disabled], [aria-disabled="true"], .ant-btn-disabled, .ant-select-disabled, .ant-input-disabled, .ant-typography-disabled, .ant-dropdown-menu-item-disabled, .ant-menu-item-disabled, [aria-hidden="true"]';
  const out = [];
  const visit = (node) => {
    if (node.nodeType === 3) {
      const raw = node.textContent.trim();
      const el = node.parentElement;
      if (!raw || !el || /^(SCRIPT|STYLE|NOSCRIPT|TITLE)$/.test(el.tagName)) return;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width < 2 || r.height < 2 || cs.visibility === 'hidden' || cs.display === 'none') return;
      if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) return;
      let opacity = 1;
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
      if (opacity < 0.1) return;
      if (el.closest(skip)) return;
      // 被遮罩或别的浮层盖住的文字（弹窗、抽屉后面的内容、@ 联想的浮层压着的消息）不算：
      // 在它的框里取五个点，任何一个点最上面盖着的不是它自己或它的长辈晚辈，就跳过
      const covered = (box) => {
        const pts = [[0.5, 0.5], [0.15, 0.15], [0.85, 0.15], [0.15, 0.85], [0.85, 0.85]];
        return pts.some(([fx, fy]) => {
          const top = document.elementFromPoint(box.left + box.width * fx, box.top + box.height * fy);
          return !top || !(top === el || el.contains(top) || top.contains(el));
        });
      };
      // 文字节点只占元素的一部分：用范围量出它真正的位置
      const range = document.createRange();
      range.selectNodeContents(node);
      const boxes = [...range.getClientRects()].filter(b => b.width > 1 && b.height > 1);
      if (!boxes.length) return;
      if (boxes.some(covered)) return;
      const box = boxes.reduce((a, b) => ({ left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) }));
      out.push({
        text: raw.slice(0, 24), color: cs.color, size: Number(cs.fontSize), weight: Number(cs.fontWeight) || 400, opacity,
        rect: [box.left, box.top, box.right, box.bottom], cls: String(el.className).split(' ')[0] || el.tagName.toLowerCase(),
      });
      return;
    }
    for (const c of node.childNodes) visit(c);
  };
  visit(document.body);
  // 输入框里的占位文字不是文本节点，单独量：取它第一行的位置
  for (const el of document.querySelectorAll('input[placeholder], textarea[placeholder]')) {
    const ph = el.getAttribute('placeholder');
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (!ph || r.width < 2 || r.height < 2 || cs.visibility === 'hidden' || cs.display === 'none' || el.disabled) continue;
    if (r.bottom < 0 || r.top > innerHeight || el.closest(skip)) continue;
    const pc = getComputedStyle(el, '::placeholder');
    if (/transparent|rgba\(0, 0, 0, 0\)/.test(pc.color)) continue;
    const lh = Number(cs.lineHeight) || Number(cs.fontSize) * 1.6;
    out.push({
      text: ph.slice(0, 24), color: pc.color, size: Number(cs.fontSize), weight: 400, opacity: 1,
      rect: [r.left, r.top, r.right, Math.min(r.bottom, r.top + lh)], cls: 'placeholder:' + (String(el.className).split(' ')[0] || el.tagName.toLowerCase()),
    });
  }
  return out;
};

const HIDE_TEXT = '*, *::before, *::after, *::placeholder { color: transparent !important; -webkit-text-fill-color: transparent !important; }';

async function measure(page, scenario) {
  await page.goto(`${BASE}/?s=${scenario.s}${WALLPAPER ? `&wallpaper=${WALLPAPER}` : ''}`, { waitUntil: 'networkidle0' });
  await page.evaluate(() => document.fonts.ready);
  await new Promise(r => setTimeout(r, 700));
  const texts = await page.evaluate(COLLECT);
  // 呼吸一类的循环动画先停在最亮的那一帧（每个循环的 50%）再量：它们每一刻的亮度都不一样，
  // 不停下来的话量到的数会随时间变，而且可能正好停在最暗的那一刻。50% 是光晕、头像光环这些动画最亮的时候
  await page.evaluate(() => {
    for (const anim of document.getAnimations()) {
      const dur = anim.effect?.getTiming?.().duration;
      if (typeof dur !== 'number' || !Number.isFinite(dur)) continue;
      anim.pause();
      anim.currentTime = dur / 2;
    }
  });
  const shotA = await page.screenshot({ type: 'png' });
  const a = decodePng(shotA);
  const style = await page.addStyleTag({ content: HIDE_TEXT });
  await new Promise(r => setTimeout(r, 120));
  const shotB = await page.screenshot({ type: 'png' });
  const b = decodePng(shotB);
  await style.evaluate(el => el.remove());

  const fails = [];
  for (const t of texts) {
    const m = /rgba?\(([^)]+)\)/.exec(t.color);
    if (!m) continue;
    const [tr, tg, tb, ta = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    const x0 = Math.max(0, Math.floor(t.rect[0]));
    const y0 = Math.max(0, Math.floor(t.rect[1]));
    const x1 = Math.min(a.width, Math.ceil(t.rect[2]));
    const y1 = Math.min(a.height, Math.ceil(t.rect[3]));
    if (x1 - x0 < 2 || y1 - y0 < 2) continue;
    const pixel = (img, x, y) => {
      const i = (y * img.width + x) * img.bpp;
      return [img.data[i], img.data[i + 1], img.data[i + 2]];
    };
    // 笔画 = 两张图不一样的地方。记下每个笔画位置在「文字透明」那张里的颜色——那就是它真正的底色
    const under = [];
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const pa = pixel(a, x, y);
        const pb = pixel(b, x, y);
        if (Math.abs(pa[0] - pb[0]) + Math.abs(pa[1] - pb[1]) + Math.abs(pa[2] - pb[2]) < 30) continue;
        under.push([pb[0], pb[1], pb[2], luminance(...pb)]);
      }
    }
    const count = under.length;
    if (count < 6) continue; // 画面里没有它的笔画（被裁掉、被盖住、或者本来就是透明文字）
    const alpha = ta * t.opacity;
    const ink = bg => [tr * alpha + bg[0] * (1 - alpha), tg * alpha + bg[1] * (1 - alpha), tb * alpha + bg[2] * (1 - alpha)];
    // 底色在一段文字里起伏时（压在光晕、星星上），浅色文字按最吃亏的那一头算，深色文字按另一头。
    // 取两头各 5% 的那些像素的真实颜色的平均：零星的杂点（笔画边缘的抗锯齿）占不到 5%，自然被排除；
    // 而 5% 这个门槛必须是「像素的真实颜色」——早先是把平均色按亮度等比放大到 95 分位，
    // 底色是平滑的渐变时没问题，壁纸有了星星以后，一颗星星就能把平均色放大好几倍，量出来一个根本不存在的底色
    under.sort((p, q) => p[3] - q[3]);
    const lightText = luminance(tr, tg, tb) >= (under[0][3] + under[count - 1][3]) / 2;
    const k = Math.max(1, Math.floor(count * 0.05));
    const pick = lightText ? under.slice(count - k) : under.slice(0, k);
    const bg = [0, 1, 2].map(c => pick.reduce((s, p) => s + p[c], 0) / pick.length);
    const ratio = contrast(ink(bg), bg);
    const large = t.size >= 24 || (t.size >= 18.66 && t.weight >= 700);
    const need = large ? 3 : 4.5;
    if (ratio < need) fails.push({ ...t, bg: hex(...bg), ratio: Math.round(ratio * 100) / 100, need });
    // 离标准不到一成半的记一笔，最后报出来：哪几段最紧，调亮度之前心里有数
    if (ratio < need * 1.15) tight.push({ where: `${scenario.size.mobile ? '手机' : '桌面'} ${scenario.s}`, text: t.text, ratio: Math.round(ratio * 100) / 100, need });
    if (process.env.DUMP && ratio < need) {
      const mid = under[Math.floor(count / 2)][3];
      console.log(`       [调试] 框 ${t.rect.map(v => Math.round(v)).join(',')}  笔画像素 ${count}  底色中位亮度 ${mid.toFixed(3)}  最亮 ${under[count - 1][3].toFixed(3)}  最暗 ${under[0][3].toFixed(3)}`);
    }
  }
  // DUMP=1：把不够的那几个画面的两张截图存到 .tmp/ 里，方便对着看是哪里出了问题
  if (process.env.DUMP && fails.length) {
    fs.mkdirSync('.tmp', { recursive: true });
    const name = `${scenario.size.mobile ? 'm' : 'd'}-${scenario.s}`;
    fs.writeFileSync(`.tmp/contrast-${name}-a.png`, shotA);
    fs.writeFileSync(`.tmp/contrast-${name}-b.png`, shotB);
  }
  return { texts: texts.length, fails };
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--hide-scrollbars', '--force-device-scale-factor=1', '--lang=zh-CN', '--disable-extensions', '--no-first-run', '--deny-permission-prompts'],
});
let total = 0;
let bad = 0;
const tight = [];
try {
  for (const scenario of SCENARIOS) {
    if (ONLY.length && !ONLY.some(prefix => scenario.s.startsWith(prefix))) continue;
    const page = await browser.newPage();
    try {
      await page.setViewport({ width: scenario.size.width, height: scenario.size.height, deviceScaleFactor: 1, isMobile: scenario.size.mobile, hasTouch: scenario.size.mobile });
      const res = await measure(page, scenario);
      const tag = scenario.size.mobile ? '手机' : '桌面';
      total += res.texts;
      bad += res.fails.length;
      if (!res.fails.length) {
        console.log(`ok   ${tag} ${scenario.s}（${res.texts} 段文字）`);
      } else {
        console.log(`BAD  ${tag} ${scenario.s}（${res.texts} 段文字，${res.fails.length} 段不够）`);
        for (const f of res.fails.slice(0, 12)) {
          console.log(`       ${f.ratio}  需要 ${f.need}  ${f.cls}  「${f.text}」  字 ${f.color}  底 ${f.bg}${f.opacity < 1 ? `  透明度 ${f.opacity.toFixed(2)}` : ''}`);
        }
        if (res.fails.length > 12) console.log(`       ……还有 ${res.fails.length - 12} 段`);
      }
    } catch (err) {
      console.log(`ERR  ${scenario.s}  ${String(err.message).split('\n')[0]}`);
    }
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(`一共量了 ${total} 段文字，不够 4.5:1（大字 3:1）的有 ${bad} 段`);
if (tight.length) {
  tight.sort((p, q) => p.ratio / p.need - q.ratio / q.need);
  console.log(`离标准不到一成半的有 ${tight.length} 段，最紧的几段：`);
  for (const t of tight.slice(0, 8)) console.log(`       ${t.ratio}（要 ${t.need}）  ${t.where}  「${t.text}」`);
}
process.exit(bad ? 1 : 0);
