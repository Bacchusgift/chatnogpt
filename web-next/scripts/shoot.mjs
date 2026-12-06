/**
 * 截图脚本：用本机已装的 Chrome（无头模式）把设计稿的各个界面状态拍下来。
 *
 *   node scripts/shoot.mjs [输出目录]
 *
 * 环境变量：
 *   BASE     页面地址，默认 http://127.0.0.1:5173（先 npm run dev）
 *   ONLY     只拍某几张，逗号分隔的文件名前缀，例如 ONLY=01,13
 *   VIEW     desktop | mobile，只拍某一种尺寸
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE || 'http://127.0.0.1:5173';
const outDir = path.resolve(process.argv[2] || path.join(here, '..', '.tmp', 'shots'));
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean);
const VIEW = process.env.VIEW || '';

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(p => fs.existsSync(p));
if (!CHROME) throw new Error('没有找到 Chrome 或 Edge');

const DESKTOP = { width: 1440, height: 900, mobile: false };
const MOBILE = { width: 390, height: 844, mobile: true };

/** 小动作：按 data-shot 找元素 */
const hover = (sel, dy = 0) => `hover:${sel}:${dy}`;
const click = sel => `click:${sel}`;
const type = (sel, text) => `type:${sel}:${text}`;
const key = k => `key:${k}`;
const hoverSelector = (sel, index = 0) => `hoverel:${sel}:${index}`;

async function run(page, actions = []) {
  for (const action of actions) {
    const kind = action.slice(0, action.indexOf(':'));
    const rest = action.slice(kind.length + 1);
    // 动作格式是「动作:目标:附加参数」。目标可能是带伪类（冒号）的 CSS 选择器，
    // 所以按「最后一个冒号」切开；clickcss / tapcss 没有附加参数，整段都是选择器。
    const cut = rest.lastIndexOf(':');
    const split = kind === 'hoverel' || kind === 'type' || kind === 'hover' || kind === 'typecss' ? cut : -1;
    const a = split > 0 ? rest.slice(0, split) : rest;
    const b = split > 0 ? rest.slice(split + 1) : '';
    if (kind === 'hover') {
      const el = await page.$(`[data-shot="${a}"]`);
      if (!el) throw new Error('找不到元素 ' + a);
      const box = await el.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + Number(b || 0), { steps: 8 });
    } else if (kind === 'hoverel') {
      await page.waitForSelector(a, { visible: true });
      const els = await page.$$(a);
      const el = els[Number(b || 0)];
      if (!el) throw new Error('找不到元素 ' + a);
      const box = await el.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 10 });
    } else if (kind === 'click') {
      await page.waitForSelector(`[data-shot="${a}"]`, { visible: true, timeout: 8000 });
      await page.click(`[data-shot="${a}"]`);
    } else if (kind === 'type') {
      await page.waitForSelector(`[data-shot="${a}"]`, { visible: true, timeout: 8000 });
      await page.click(`[data-shot="${a}"]`);
      await page.keyboard.type(b, { delay: 20 });
    } else if (kind === 'clickcss') {
      await page.waitForSelector(a, { visible: true, timeout: 8000 });
      await page.click(a);
    } else if (kind === 'typecss') {
      await page.waitForSelector(a, { visible: true, timeout: 8000 });
      await page.click(a);
      await page.keyboard.type(b, { delay: 30 });
    } else if (kind === 'tapcss') {
      // 触屏点一下（手机尺寸下才有效）
      await page.waitForSelector(a, { timeout: 8000 });
      const handle = await page.$(a);
      await handle.tap();
    } else if (kind === 'key') {
      await page.keyboard.press(a);
    } else {
      throw new Error('未知动作 ' + action);
    }
    await new Promise(r => setTimeout(r, 350));
  }
}

/** 每张截图：文件名、场景（?s=）、尺寸、拍之前的小动作、拍之前额外等的时间。 */
const SHOTS = [
  // ---------- 桌面：对话区 ----------
  { file: '01-chat-main', s: 'chat', size: DESKTOP, wait: 600 },
  { file: '02-chat-typing', s: 'typing', size: DESKTOP, wait: 900 },
  { file: '03-chat-thinking', s: 'thinking', size: DESKTOP, wait: 600 },
  { file: '04-chat-cover', s: 'cover', size: DESKTOP, act: ['hoverel:#msg-h9:0'], wait: 700 },
  { file: '05-chat-hover', s: 'chat', size: DESKTOP, act: ['hoverel:#msg-h9:0', 'hoverel:[data-shot="quote-action"]:0'], wait: 700 },
  { file: '06-bot-chat', s: 'bot', size: DESKTOP, act: ['hoverel:.cx-msg-ai.is-last:0'], wait: 500 },
  { file: '07-bot-thinking', s: 'thinking-bot', size: DESKTOP, wait: 600 },
  { file: '08-welcome', s: 'welcome', size: DESKTOP, wait: 600 },
  { file: '09-model-menu', s: 'bot', size: DESKTOP, act: ['click:model-trigger'], wait: 700 },
  { file: '10-settings-menu', s: 'chat', size: DESKTOP, act: ['click:model-trigger'], wait: 700 },
  { file: '11-mention', s: 'mention', size: DESKTOP, act: ['click:sender'], wait: 700 },
  { file: '12-reply', s: 'reply', size: DESKTOP, wait: 500 },
  { file: '13-attachment', s: 'attach', size: DESKTOP, wait: 500 },
  { file: '14-notif-toast', s: 'notif', size: DESKTOP, query: 'toast=已复制', wait: 900 },
  // ---------- 桌面：弹层 ----------
  { file: '15-sidebar-menu', s: 'chat', size: DESKTOP, act: ['clickcss:.cx-side-scroll .ant-conversations-item:nth-of-type(2) .ant-conversations-menu-icon'], wait: 600 },
  { file: '16-new-conv', s: 'new-conv', size: DESKTOP, wait: 700 },
  { file: '17-create-room', s: 'create-room', size: DESKTOP, wait: 700 },
  { file: '18-create-room-search', s: 'create-room-search', size: DESKTOP, act: ['typecss:[data-shot="invite"] input:小'], wait: 700 },
  { file: '19-members', s: 'members', size: DESKTOP, act: ['typecss:.cx-member-search input:大'], wait: 700 },
  // 鼠标停在自己创建的那一行上：露出「资料与设置」的齿轮
  { file: '20-bots', s: 'bots', size: DESKTOP, act: ['hoverel:[data-shot="bot-b_tang"] .cx-bot-card-main:0'], wait: 600 },
  { file: '21-bot-new', s: 'bot-new', size: DESKTOP, wait: 700 },
  { file: '22-bot-edit', s: 'bot-edit', size: DESKTOP, wait: 700 },
  { file: '23-rename', s: 'rename', size: DESKTOP, wait: 600 },
  { file: '24-delete', s: 'delete', size: DESKTOP, wait: 700 },
  { file: '25-search', s: 'search', size: DESKTOP, act: ['typecss:.cx-search input:老码头'], wait: 700 },
  { file: '26-search-conv', s: 'search-conv', size: DESKTOP, act: ['typecss:.cx-search input:不是'], wait: 700 },
  { file: '27-plugin-drawer', s: 'drawer', size: DESKTOP, act: ['hoverel:.cx-soup .cx-stack:0'], wait: 700 },
  { file: '28-plugins', s: 'plugins', size: DESKTOP, wait: 600 },
  { file: '29-settings', s: 'settings', size: DESKTOP, wait: 700 },
  // ---------- 桌面：强调色候选（给项目所有者比较用） ----------
  { file: '30-accent-violet', s: 'accent-violet', size: DESKTOP, wait: 600 },
  { file: '32-account-menu', s: 'chat', size: DESKTOP, act: ['click:account'], wait: 600 },
  // ---------- 手机（390×844） ----------
  { file: '33-mobile-chat', s: 'm-chat', size: MOBILE, wait: 600 },
  { file: '34-mobile-typing', s: 'm-typing', size: MOBILE, wait: 900 },
  { file: '35-mobile-sidebar', s: 'm-sidebar', size: MOBILE, wait: 800 },
  { file: '36-mobile-mention', s: 'm-mention', size: MOBILE, act: ['click:sender'], wait: 700 },
  { file: '37-mobile-model-menu', s: 'bot', size: MOBILE, act: ['click:model-trigger'], wait: 700 },
  { file: '38-mobile-new-conversation', s: 'm-new-conv', size: MOBILE, wait: 700 },
  { file: '39-mobile-plugin-drawer', s: 'm-drawer', size: MOBILE, wait: 800 },
  { file: '40-mobile-members', s: 'm-members', size: MOBILE, wait: 700 },
  { file: '41-mobile-welcome', s: 'm-welcome', size: MOBILE, wait: 600 },
  { file: '42-mobile-cover', s: 'cover', size: MOBILE, act: ['tapcss:#msg-h11 .cx-stack'], wait: 300 },
  // ---------- 伙伴界面：非创建者看到的资料面板、手机端的名册和设置面板 ----------
  { file: '43-bot-panel-readonly', s: 'bot-panel-readonly', size: DESKTOP, wait: 700 },
  { file: '44-mobile-bots', s: 'm-bots', size: MOBILE, wait: 700 },
  { file: '45-mobile-bot-panel', s: 'm-bot-panel', size: MOBILE, wait: 800 },
  // 第一次打开别人的团队机器人：对话还是空的，先是一张名片
  { file: '46-bot-welcome', s: 'bot-welcome', size: DESKTOP, wait: 700 },
  // 「模型」下拉展开：只有站点登记的模型名字，没有填地址和密钥的地方
  { file: '47-bot-model', s: 'bot-new', size: DESKTOP, act: ['click:bot-model'], wait: 700 },
  // ---------- 方向 C 特有：光晕的三种状态，桌面和手机各一套 ----------
  { file: '48-glow-welcome', s: 'glow-welcome', size: DESKTOP, wait: 900 },
  { file: '49-glow-thinking', s: 'glow-thinking', size: DESKTOP, wait: 900 },
  { file: '50-glow-cover', s: 'glow-cover', size: DESKTOP, act: ['hoverel:#msg-h10:0'], wait: 900 },
  { file: '51-mobile-glow-welcome', s: 'glow-welcome', size: MOBILE, wait: 900 },
  { file: '52-mobile-glow-thinking', s: 'glow-thinking', size: MOBILE, wait: 900 },
  { file: '53-mobile-glow-cover', s: 'glow-cover', size: MOBILE, act: ['tapcss:#msg-h10 .cx-stack'], wait: 300 },
];

fs.mkdirSync(outDir, { recursive: true });
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--hide-scrollbars', '--force-device-scale-factor=1', '--lang=zh-CN', '--disable-extensions', '--no-first-run', '--deny-permission-prompts'],
});
try {
  for (const shot of SHOTS) {
    if (VIEW && VIEW !== (shot.size.mobile ? 'mobile' : 'desktop')) continue;
    if (ONLY.length && !ONLY.some(prefix => shot.file.startsWith(prefix))) continue;
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    try {
      await page.setViewport({ width: shot.size.width, height: shot.size.height, deviceScaleFactor: 1, isMobile: shot.size.mobile, hasTouch: shot.size.mobile });
      await page.goto(`${BASE}/?s=${shot.s || ''}${shot.query ? '&' + shot.query : ''}`, { waitUntil: 'networkidle0' });
      // 自带的字体是换入式的（font-display: swap）：等它就绪再拍，免得拍到系统字体
      await page.evaluate(() => document.fonts.ready);
      await new Promise(r => setTimeout(r, 500));
      await run(page, shot.act || []);
      await new Promise(r => setTimeout(r, shot.wait ?? 400));
      await page.screenshot({ path: path.join(outDir, shot.file + '.png') });
      console.log(shot.file + (errors.length ? '  ⚠ ' + errors.slice(0, 3).join(' | ') : ''));
      await page.close();
    } catch (err) {
      console.log(shot.file + '  ✗ ' + String(err.message).split('\n')[0]);
      await page.close().catch(() => {});
    }
  }
} finally {
  await browser.close();
}
console.log('输出目录：' + outDir);
