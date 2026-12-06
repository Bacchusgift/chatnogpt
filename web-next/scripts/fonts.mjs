/**
 * 量字体：打包进项目的字体文件总共多大，首屏实际下载了多少。
 *
 *   npm run build && npx vite preview        # 先有构建产物，再起预览
 *   node scripts/fonts.mjs                   # 默认从 http://127.0.0.1:4173 量
 *
 * 报三个数：
 *   ① 总体积：构建产物里所有字体文件加起来（这些都会内嵌进程序、随版本发布一次）；
 *   ② 首屏：打开某一个画面时，浏览器真正下载了的字体文件（按 unicode-range 切片，用到哪片下哪片）；
 *   ③ 走遍全部界面：把设计稿的每个场景都打开一遍，累计下载的字体（同一切片只算一次）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const BASE = process.env.BASE || 'http://127.0.0.1:4173';

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(p => fs.existsSync(p));
if (!CHROME) throw new Error('没有找到 Chrome 或 Edge');

const DESKTOP = { width: 1440, height: 900, mobile: false };
const MOBILE = { width: 390, height: 844, mobile: true };
const kb = n => (n / 1024).toFixed(1) + ' KB';
const family = url => (/noto-sans-sc/i.test(url) ? '思源黑体' : /inter/i.test(url) ? 'Inter' : '其它');

// ---------- ① 总体积 ----------

const assets = path.join(root, 'dist', 'assets');
if (!fs.existsSync(assets)) throw new Error('没有找到 dist/assets：先 npm run build');
const files = fs.readdirSync(assets).filter(f => /\.woff2?$/i.test(f));
const total = {};
for (const f of files) {
  const fam = family(f);
  total[fam] = total[fam] || { count: 0, bytes: 0 };
  total[fam].count++;
  total[fam].bytes += fs.statSync(path.join(assets, f)).size;
}
console.log('① 打进构建产物的字体文件');
let all = 0;
for (const [fam, v] of Object.entries(total)) {
  console.log(`   ${fam.padEnd(6)} ${String(v.count).padStart(4)} 个文件  ${kb(v.bytes)}`);
  all += v.bytes;
}
console.log(`   合计   ${String(files.length).padStart(4)} 个文件  ${kb(all)}`);

// ---------- ② ③ 实际下载 ----------

const FIRST_SCREENS = [
  { name: '桌面 · 群聊主屏', s: 'chat', size: DESKTOP },
  { name: '桌面 · 欢迎页', s: 'glow-welcome', size: DESKTOP },
  { name: '桌面 · 机器人名册', s: 'bots', size: DESKTOP },
  { name: '手机 · 群聊主屏', s: 'm-chat', size: MOBILE },
];
const EVERYWHERE = [
  'chat', 'typing', 'thinking', 'thinking-bot', 'cover', 'bot', 'soup', 'drawer', 'welcome', 'mention', 'reply', 'attach', 'notif', 'new-conv',
  'create-room', 'create-room-search', 'members', 'bot-new', 'bot-edit', 'bot-panel-readonly', 'bot-welcome', 'rename', 'delete', 'search',
  'search-conv', 'bots', 'plugins', 'settings', 'accent-violet', 'glow-welcome', 'glow-thinking', 'glow-cover',
  'm-sidebar', 'm-mention', 'm-new-conv', 'm-drawer', 'm-members', 'm-bots', 'm-bot-panel',
].map(s => ({ s, size: s.startsWith('m-') ? MOBILE : DESKTOP }));

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--lang=zh-CN', '--no-first-run'] });

/** 打开一个画面，记下浏览器为它下载了哪些字体文件。每个画面用独立的浏览器上下文，缓存互不相通。 */
async function fontsOf(scenario) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  const got = new Map();
  page.on('response', async res => {
    if (res.request().resourceType() !== 'font') return;
    const len = Number(res.headers()['content-length'] || (await res.buffer().catch(() => Buffer.alloc(0))).length);
    got.set(res.url(), len);
  });
  try {
    await page.setViewport({ width: scenario.size.width, height: scenario.size.height, deviceScaleFactor: 1, isMobile: scenario.size.mobile, hasTouch: scenario.size.mobile });
    await page.goto(`${BASE}/?s=${scenario.s}`, { waitUntil: 'networkidle0' });
    await page.evaluate(() => document.fonts.ready);
    await new Promise(r => setTimeout(r, 300));
  } finally {
    await ctx.close();
  }
  return got;
}
const sum = map => [...map.values()].reduce((a, b) => a + b, 0);
const split = map => {
  const out = {};
  for (const [url, len] of map) {
    const fam = family(url);
    out[fam] = out[fam] || { count: 0, bytes: 0 };
    out[fam].count++;
    out[fam].bytes += len;
  }
  return Object.entries(out).map(([fam, v]) => `${fam} ${v.count} 片 ${kb(v.bytes)}`).join('，');
};

try {
  console.log('\n② 首屏实际下载的字体');
  for (const f of FIRST_SCREENS) {
    const got = await fontsOf(f);
    console.log(`   ${f.name.padEnd(10)} ${got.size} 个文件  ${kb(sum(got)).padStart(9)}   （${split(got)}）`);
  }
  const union = new Map();
  for (const s of EVERYWHERE) for (const [url, len] of await fontsOf(s)) union.set(url, len);
  console.log(`\n③ 走遍全部界面（${EVERYWHERE.length} 个画面）累计下载：${union.size} 个文件  ${kb(sum(union))}   （${split(union)}）`);
} finally {
  await browser.close();
}
