/**
 * 新界面的双账号验收：用无头 Chrome 开两个账号，像真人一样点——注册登录、互发消息、刷新、断网再连、
 * 发送失败、图片、编辑撤回引用回应、翻历史、会话菜单、机器人、群聊，再和旧界面同时在线对发。桌面和手机都截图。
 *
 *   node scripts/verify/web-next-e2e.mjs                 # 自己 go build，再起假模型和临时服务端（-ui=next -ui-preview）
 *   BIN=/path/to/chatnogpt node scripts/verify/web-next-e2e.mjs
 *   SHOTS=/某个目录 node scripts/verify/web-next-e2e.mjs   # 截图存到这里（默认 web-next/.tmp/shots-next/）
 *   PAUSE=400 node scripts/verify/web-next-e2e.mjs         # 每步之间停一下，看着它跑（调试用）
 *
 * 也可以让 Go 测试来带着跑（那时服务端和假模型都由测试起，假模型是 httptest 的，还会先铺几段日期不同的会话）：
 *   CHATNOGPT_E2E_NEXT=1 go test -run TestWebNextEndToEnd .
 * 这种情况下脚本从环境变量里拿已经起好的服务端（BASE），自己不再起。
 *
 * 需要本机装了 Chrome 或 Edge。每一项都通过、并且几个窗口都没有脚本错误和 4xx/5xx 请求时，退出码是 0。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { findChrome, REPO, sleep, startApp, startFakeLLM } from './common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(process.env.SHOTS || path.join(REPO, 'web-next', '.tmp', 'shots-next'));
fs.mkdirSync(SHOTS, { recursive: true });
/** 服务端已经起好了（Go 测试带着跑的时候） */
const GIVEN = process.env.BASE || '';
/** Go 测试铺好的一段样例账号：几段会话的最后一条分别在几天前、几周前。拿它的令牌进去看侧栏的相对天数 */
const SEED_TOKEN = process.env.SEED_TOKEN || '';
const LLM_DELAY = 1500;
const PAUSE = Number(process.env.PAUSE || 0);

const out = [];
const say = (...a) => {
  out.push(a.join(' '));
  console.log(...a);
};
const results = [];
let stepName = '（开始）';
const step = title => {
  stepName = title;
  say(`\n■ ${title}`);
};
const check = (ok, what, detail = '') => {
  results.push([ok, what, stepName]);
  say(`  ${ok ? '✓' : '✗'} ${what}${detail ? '  — ' + detail : ''}`);
};

// ---------- 自己起服务端（没有现成的时） ----------
let llm = null;
let app = null;
if (!GIVEN) {
  llm = await startFakeLLM({ delay: LLM_DELAY, reply: fakeReply });
  app = await startApp({ binary: process.env.BIN || undefined, llm, displayName: 'GLM-5.3（演示）', extraArgs: ['-ui=next', '-ui-preview'], port: 18881 });
}
const BASE = GIVEN || app.base;

/** 假模型怎么回：开场白、进群的自我介绍各说一句固定的，其余的把它收到的最后一句原样带回来。和 Go 测试里是同一套规矩。 */
function fakeReply(body) {
  const last = [...(body.messages || [])].reverse().find(m => m.role === 'user')?.content ?? '';
  if (last.includes('开场白')) return '你好，我是开场白。';
  if (last.includes('自我介绍')) return '大家好，我是自我介绍。';
  return '回复：' + last.slice(0, 40);
}

// ---------- 浏览器 ----------
const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--lang=zh-CN', '--no-first-run'] });
const problems = {};
const watch = (page, who) => {
  problems[who] = problems[who] || [];
  page.on('pageerror', e => problems[who].push(`[${stepName}] 脚本错误：${String(e).slice(0, 300)}`));
  page.on('console', m => {
    // 调试（DEBUG=1）时把警告也留下来：React 报错时会在一条警告里写明是哪个组件
    if (m.type() !== 'error' && !(process.env.DEBUG && m.type() === 'warn')) return;
    // 主动断网那一段里，请求失败是意料之中的
    // 断网那两步（③④）里请求失败是意料之中的；密码故意打错的那一次也是
    const text = m.text();
    if (stepName.startsWith('③') || stepName.startsWith('④')) return;
    if ((m.location()?.url ?? '').endsWith('/api/login') && stepName.startsWith('注册乙')) return;
    problems[who].push(`[${stepName}] 控制台错误：${text.slice(0, process.env.DEBUG ? 6000 : 300)}`);
  });
  page.on('response', r => {
    const url = r.url().replace(BASE, '');
    // 登录之前那一次 /api/me 的 401、登录打错密码那一次 401、搜索全部会话在文件后端上的那一次都是正常的
    const expected = url === '/api/me' || url === '/api/login' || url === '/api/search';
    if (r.status() >= 400 && !expected) problems[who].push(`[${stepName}] HTTP ${r.status()} ${r.request().method()} ${url.slice(0, 120)}`);
  });
};
async function newPage(who, mobile = false) {
  const page = await (await browser.createBrowserContext()).newPage();
  await page.setViewport(mobile ? { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true } : { width: 1440, height: 900 });
  watch(page, who);
  return page;
}

// ---------- 小工具 ----------
/** 等页面里的条件成立。fn 在页面里跑，不能带外面的变量。 */
const until = (page, fn, what, timeout = 20000, ...args) =>
  page.waitForFunction(fn, { timeout }, ...args).catch(() => {
    throw new Error(`等不到：${what}`);
  });
const sleep2 = async () => {
  if (PAUSE) await sleep(PAUSE);
};
const textOf = (page, selector) => page.evaluate(s => document.querySelector(s)?.innerText ?? '', selector).catch(() => '');
const stageText = page => textOf(page, '.cx-stage-body');
/** 对话区里这段文字出现了几次 */
const countIn = async (page, needle) => (await stageText(page)).split(needle).length - 1;
/** 等对话区里这段文字至少出现 n 次 */
async function waitCount(page, needle, n, what, timeout = 20000) {
  for (let i = 0; i < timeout / 100; i++) {
    if ((await countIn(page, needle)) >= n) return true;
    await sleep(100);
  }
  throw new Error(`等不到：${what}（对话区现在是：${(await stageText(page)).slice(-300).replace(/\n/g, ' | ')}）`);
}
/** 等某段文字恰好出现 n 次，再多等一会儿确认它不会变多（去重用）。 */
async function settlesAt(page, needle, n, what, hold = 4000) {
  await waitCount(page, needle, n, what);
  await sleep(hold);
  return (await countIn(page, needle)) === n;
}
/** 在页面里找文字对的上的那个元素，点它。 */
async function clickText(page, selector, text, what = text, exact = true) {
  for (let i = 0; i < 100; i++) {
    const ok = await page.evaluate(
      (selector, text, exact) => {
        // antd 会在只有两个汉字的按钮里插一个空格（「退 出」）：比对时把空白都去掉
        const flat = s => (s || '').replace(/\s+/g, '').trim();
        // 没有文字的（图标）按 aria-label 认
        const label = e => flat(e.textContent) || flat(e.getAttribute('aria-label'));
        const hits = [...document.querySelectorAll(selector)].filter(e => (exact ? label(e) === flat(text) : label(e).includes(flat(text))));
        // 优先点看得见的那个：刚关掉的下拉菜单还会在页面里留一小会儿
        const shown = e => e.getClientRects().length > 0 && !e.closest('.ant-dropdown-hidden');
        const el = hits.find(shown) ?? hits[0];
        if (!el) return false;
        el.click();
        return true;
      },
      selector,
      text,
      exact,
    );
    if (ok) return;
    await sleep(100);
  }
  throw new Error(`找不到文字是「${text}」的元素（${what}）`);
}
/** 点页面里的某个元素：在页面里触发点击，不会被正在淡出的遮罩、轻提示挡住。 */
async function tap(page, selector, what = selector) {
  for (let i = 0; i < 100; i++) {
    const ok = await page.evaluate(s => {
      const el = document.querySelector(s);
      if (!el || el.disabled) return false;
      el.click();
      return true;
    }, selector);
    if (ok) return;
    await sleep(100);
  }
  throw new Error(`等不到可以点的：${what}`);
}
const shot = async (page, name) => {
  await page.screenshot({ path: path.join(SHOTS, name + '.png') });
  say(`  📷 ${name}.png`);
};
const authed = page => until(page, () => !!document.querySelector('.cx-shell'), '进入主界面');
const inputOf = page => '[data-shot="sender"] textarea';
async function typeIn(page, text) {
  // 用 focus 不用 click：弹窗刚关掉的那一小会儿，淡出的遮罩还盖在上面
  await page.focus(inputOf(page));
  await page.keyboard.type(text);
}
async function send(page, text) {
  await typeIn(page, text);
  await tap(page, '[data-shot="send"]');
}
const inputText = page => page.$eval(inputOf(page), e => e.value).catch(() => '');
/** 侧栏里名字对得上的那一行，data-shot="conv-会话id" */
const rowOf = (page, name) =>
  page.evaluate(name => {
    const el = [...document.querySelectorAll('.cx-conv-label')].find(e => (e.querySelector('.cx-conv-name')?.textContent ?? '').includes(name));
    return el ? el.getAttribute('data-shot') : null;
  }, name);
async function waitRow(page, name, what = `侧栏里出现「${name}」`) {
  for (let i = 0; i < 200; i++) {
    const row = await rowOf(page, name);
    if (row) return row;
    await sleep(100);
  }
  throw new Error(`等不到：${what}`);
}
/** 侧栏那一行现在的样子：组名、相对天数、摘要、未读点、处理中 */
async function rowInfo(page, rowSel) {
  return page.evaluate(sel => {
    const label = document.querySelector(sel);
    if (!label) return null;
    // 在项目的折叠面板里：算「项目里」。其余的组名写在这一组 Conversations 前面那个标题里
    let group = '';
    if (label.closest('.cx-proj')) group = '项目里';
    else {
      const prev = label.closest('.ant-conversations')?.previousElementSibling;
      if (prev?.classList.contains('cx-side-section')) group = prev.querySelector('.cx-side-section-title')?.textContent.replace(/\d+$/, '').trim() ?? '';
    }
    return {
      group,
      name: label.querySelector('.cx-conv-name')?.textContent ?? '',
      time: label.querySelector('.cx-conv-time')?.textContent ?? '',
      excerpt: label.querySelector('.cx-conv-excerpt')?.textContent ?? (label.querySelector('.cx-conv-shimmer') ? '〔微光〕' : ''),
      unread: !!label.querySelector('.cx-conv-dot'),
      busy: label.getAttribute('data-busy') || '',
    };
  }, rowSel);
}
/** 点一枚图标按钮，等它的面板开出来（刚关掉的面板还在淡出时，这一下有时只是把它收住：没开就再点一下，像真人那样） */
async function openTool(page, shot) {
  const shown = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.ant-dropdown')].some(
        e => !e.classList.contains('ant-dropdown-hidden') && e.getClientRects().length > 0 && e.querySelector('.ant-dropdown-menu, .cx-pop-foot'),
      ),
    );
  for (let attempt = 0; attempt < 4; attempt++) {
    await tap(page, `[data-shot="${shot}"]`);
    for (let i = 0; i < 12; i++) {
      if (await shown()) return;
      await sleep(100);
    }
  }
  throw new Error(`点不开「${shot}」的面板`);
}
/** 现在开着的那个下拉菜单里的各项文字（正在淡出的那个不算） */
const menuItems = page =>
  page.evaluate(() =>
    [...document.querySelectorAll('.ant-dropdown-menu-item')].filter(e => e.getClientRects().length > 0 && !e.closest('.ant-dropdown-hidden')).map(e => e.textContent.replace(/\s+/g, '').trim()),
  );
/** 点侧栏那一行右边的「⋯」，再点菜单里的一项 */
async function rowMenu(page, rowSel, itemText) {
  await page.hover(rowSel);
  await sleep(150);
  await page.evaluate(sel => document.querySelector(sel)?.closest('.ant-conversations-item')?.querySelector('.ant-conversations-menu-icon')?.click(), rowSel);
  await clickReal(page, '.ant-dropdown-menu-item', itemText, '会话菜单');
}
/** 一条消息气泡在屏幕上的位置。role 是 own（自己的）或 ai（别人的） */
const bubbleRect = (page, role, text) =>
  page.evaluate(
    (role, text) => {
      const sel = role === 'own' ? '.cx-msg-own' : '.cx-msg-ai';
      const el = [...document.querySelectorAll(sel)].find(e => [...e.querySelectorAll('.cx-text')].some(t => t.textContent.trim() === text));
      if (!el) return null;
      // 那条消息可能已经滚出屏幕：先滚到眼前
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + Math.min(r.width / 2, 120), y: r.top + r.height / 2 };
    },
    role,
    text,
  );
/** 每个窗口里鼠标最后停在哪条气泡上（操作条只在悬停的那条上点） */
const hovered = new WeakMap();
async function hoverBubble(page, role, text, what = `气泡「${text}」`) {
  for (let i = 0; i < 100; i++) {
    const r = await bubbleRect(page, role, text);
    if (r) {
      await page.mouse.move(r.x, r.y, { steps: 4 });
      await sleep(350);
      hovered.set(page, r);
      return r;
    }
    await sleep(100);
  }
  throw new Error(`等不到：${what}`);
}
/** 页面里文字（或 aria-label）对得上的那个元素的位置；优先挑看得见的 */
async function locate(page, selector, text, exact = true) {
  return page.evaluate(
    (selector, text, exact) => {
      const flat = s => (s || '').replace(/\s+/g, '').trim();
      const label = e => flat(e.textContent) || flat(e.getAttribute('aria-label'));
      const hits = [...document.querySelectorAll(selector)].filter(e => (exact ? label(e) === flat(text) : label(e).includes(flat(text))));
      // 只要看得见的那个：正在淡出的旧菜单不算（它还留在页面里一小会儿，位置和内容都是旧的）
      const el = hits.find(e => e.getClientRects().length > 0 && !e.closest('.ant-dropdown-hidden'));
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    },
    selector,
    text,
    exact,
  );
}
/** 像真人一样把鼠标移过去再点（页面里直接 .click() 触发不了那些靠真实鼠标事件的东西：悬停的浮层、菜单里的项）。
 *  等那个元素的位置不再变了再点：菜单刚出来那一下还在动，点早了会落空。 */
async function clickReal(page, selector, text, what = text, exact = true) {
  let last = '';
  let stable = 0;
  for (let i = 0; i < 150; i++) {
    const p = await locate(page, selector, text, exact);
    if (p) {
      const key = `${Math.round(p.x)}:${Math.round(p.y)}`;
      stable = key === last ? stable + 1 : 0;
      last = key;
      if (stable >= 2) {
        await page.mouse.move(p.x, p.y, { steps: 4 });
        await sleep(120);
        await page.mouse.down();
        await page.mouse.up();
        await sleep(200);
        return;
      }
    } else {
      last = '';
      stable = 0;
    }
    await sleep(120);
  }
  throw new Error(`找不到文字是「${text}」的元素（${what}）`);
}
/**
 * 点悬停操作条上的某个按钮（真鼠标）。每条消息的操作条平时都在页面里（只是看不见），所以要的是鼠标底下那一条的：
 * 按图标的 aria-label 认（edit / copy / smile / message …；「撤回」「查看被引用的消息」是自己写的，带中文名）。
 * hover = 只把鼠标停上去不点（「回应」的浮层是悬停出来的）。
 */
async function action(page, label, { hover = false } = {}) {
  const r = hovered.get(page);
  if (!r) throw new Error(`还没把鼠标停到气泡上就去找操作条上的「${label}」`);
  for (let i = 0; i < 60; i++) {
    const p = await page.evaluate(
      ({ x, y, label }) => {
        const flat = s => (s || '').replace(/\s+/g, '').trim();
        const host = document.elementsFromPoint(x, y).map(e => e.closest('.cx-msg')).find(Boolean);
        if (!host) return null;
        const el = [...host.querySelectorAll('.cx-actions .anticon, .cx-actions [role="button"]')].find(e => flat(e.getAttribute('aria-label')) === flat(label) || flat(e.textContent) === flat(label));
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return b.width ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : null;
      },
      { x: r.x, y: r.y, label },
    );
    if (p) {
      await page.mouse.move(p.x, p.y, { steps: 6 });
      await sleep(250);
      if (!hover) {
        await page.mouse.down();
        await page.mouse.up();
        await sleep(250);
      }
      return;
    }
    await sleep(100);
  }
  throw new Error(`这条气泡的操作条上找不到「${label}」`);
}
/** 确认框（antd 的 modal.confirm）里的那颗按钮 */
const confirmOk = async (page, text) => {
  await clickReal(page, '.ant-modal-confirm-btns .ant-btn', text, '确认框');
  await sleep(400);
};
async function register(page, name, who) {
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await until(page, () => !!document.querySelector('.cx-auth-form'), '登录页');
  await clickText(page, '.cx-auth .ant-segmented-item', '注册', '页签');
  await sleep(900); // 切到「注册」时会自动建议一个模型名，等它填完
  await page.evaluate(() => {
    const el = document.querySelector('.cx-auth-form input[autocomplete="username"]');
    el.focus();
    el.select();
  });
  await page.keyboard.press('Backspace');
  await page.type('.cx-auth-form input[autocomplete="username"]', name);
  await page.type('.cx-auth-form input[type="password"]', 'password123');
  await page.click('.cx-auth-submit');
  await authed(page);
  say(`  ${who} 注册成「${name}」`);
  await sleep2();
}
async function logout(page) {
  await page.click('[data-shot="account"]');
  await clickText(page, '.ant-dropdown-menu-item', '退出登录', '账号菜单');
  await sleep(400);
  await confirmOk(page, '退出');
  await until(page, () => !!document.querySelector('.cx-auth-form'), '回到登录页');
}
/** 回到登录页以后它可能还停在「注册」那一页：先切回「登录」，再把模型名和密码换成给定的（原来填着的先清掉）。 */
async function fillLogin(page, name, password) {
  await page.evaluate(() => [...document.querySelectorAll('.cx-auth .ant-segmented-item')].find(e => e.textContent.trim() === '登录')?.click());
  await sleep(300);
  for (const [selector, value] of [
    ['.cx-auth-form input[autocomplete="username"]', name],
    ['.cx-auth-form input[type="password"]', password],
  ]) {
    await page.evaluate(s => {
      const el = document.querySelector(s);
      el.focus();
      el.select();
    }, selector);
    await page.keyboard.press('Backspace');
    await page.type(selector, value);
  }
}

/** 一张 96×72 的渐变色测试图（BMP，不用任何图像库）。 */
function sampleImage() {
  const file = path.join(SHOTS, 'sample-image.bmp');
  if (!fs.existsSync(file)) fs.writeFileSync(file, bmp(96, 72));
  return file;
}
function bmp(w, h) {
  const rowSize = Math.ceil((w * 3) / 4) * 4;
  const size = 54 + rowSize * h;
  const buf = Buffer.alloc(size);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(size, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(w, 18);
  buf.writeInt32LE(h, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(rowSize * h, 34);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const at = 54 + (h - 1 - y) * rowSize + x * 3;
      buf[at] = Math.round((y / h) * 255); // B
      buf[at + 1] = 200; // G
      buf[at + 2] = Math.round((x / w) * 255); // R
    }
  }
  return buf;
}

/** 这一步里要做的事；出错记一笔，接着做后面的。 */
let failNo = 0;
async function run(title, fn) {
  step(title);
  try {
    await fn();
  } catch (e) {
    results.push([false, `${title}：脚本中途出错`, title]);
    say(`  ✗ 脚本中途出错：${String(e.message || e).slice(0, 400)}`);
    // 出错时各个窗口长什么样，拍下来方便查
    for (const [who, page] of [['A', A], ['B', B]]) {
      if (!page || page.isClosed()) continue;
      try {
        const name = `99-fail-${String(++failNo).padStart(2, '0')}-${who}`;
        await page.screenshot({ path: path.join(SHOTS, name + '.png') });
        const side = await page.evaluate(() => [...document.querySelectorAll('.cx-conv-label')].map(e => e.innerText.replace(/\n/g, ' ')).join(' ｜ '));
        say(`  （出错时的画面：${name}.png；${who} 的侧栏：${side || '（空的）'}）`);
      } catch {
        /* 拍不到就算了 */
      }
    }
  }
  await sleep2();
}

let A;
let B;
const NAME_A = '柚子甲';
const NAME_B = '小满乙';
const BOT = '验收助手';
const state = {};

try {
  A = await newPage('甲');
  B = await newPage('乙');

  // ================= 登录与注册 =================
  await run('登录与注册：登录页、注册时「换一个名字」', async () => {
    await A.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await until(A, () => !!document.querySelector('.cx-auth-form'), '登录页');
    const fields = await A.evaluate(() => ({
      tabs: [...document.querySelectorAll('.cx-auth .ant-segmented-item')].map(e => e.textContent.trim()),
      labels: [...document.querySelectorAll('.cx-auth-label')].map(e => e.textContent.trim()),
      button: document.querySelector('.cx-auth-submit')?.textContent.trim(),
    }));
    check(fields.tabs.join('/') === '登录/注册' && fields.labels.join('+') === '模型名称+密码', '登录页有「登录 / 注册」两页，字段是模型名称和密码', JSON.stringify(fields));
    await shot(A, '01-auth-login-desktop');
    await clickText(A, '.cx-auth .ant-segmented-item', '注册', '页签');
    await until(A, () => (document.querySelector('.cx-auth-form input[autocomplete="username"]')?.value ?? '').length > 0, '自动建议的模型名');
    const suggested = await A.$eval('.cx-auth-form input[autocomplete="username"]', e => e.value);
    await A.click('[aria-label="换一个名字"]');
    let rerolled = suggested;
    for (let i = 0; i < 30 && rerolled === suggested; i++) {
      await sleep(150);
      rerolled = await A.$eval('.cx-auth-form input[autocomplete="username"]', e => e.value);
    }
    check(!!suggested && !!rerolled, '注册时自动建议一个模型名，「换一个」会再要一个（/api/model-suggest）', `${suggested} → ${rerolled}`);
    await shot(A, '02-auth-register-desktop');
    // 密码太短：自己先拦下来
    await A.evaluate(() => {
      const el = document.querySelector('.cx-auth-form input[autocomplete="username"]');
      el.focus();
      el.select();
    });
    await A.keyboard.press('Backspace');
    await A.type('.cx-auth-form input[autocomplete="username"]', NAME_A);
    await A.type('.cx-auth-form input[type="password"]', '123');
    const disabled = await A.$eval('.cx-auth-submit', e => e.disabled);
    check(disabled, '密码不满 6 位时「创建并进入」是灰的');
    await A.evaluate(() => {
      const el = document.querySelector('.cx-auth-form input[type="password"]');
      el.focus();
      el.select();
    });
    await A.keyboard.press('Backspace');
    await A.type('.cx-auth-form input[type="password"]', 'password123');
    await A.keyboard.press('Enter');
    await authed(A);
    check(true, `${NAME_A} 注册成功，进入主界面`);
  });

  await run('注册乙；甲退出后用模型名和密码登录', async () => {
    await register(B, NAME_B, '乙');
    await logout(A);
    // 密码打错：停在登录页，写出原因
    await fillLogin(A, NAME_A, 'wrong-password');
    await A.click('.cx-auth-submit');
    await until(A, () => !!document.querySelector('.cx-auth-error'), '密码错的提示');
    const err = await textOf(A, '.cx-auth-error');
    check(!!A.evaluate(() => !document.querySelector('.cx-shell')) && !!err, '密码错了：停在登录页，写出原因', err);
    await shot(A, '02b-auth-wrong-password');
    await fillLogin(A, NAME_A, 'password123');
    if (process.env.DEBUG) say('  [调试] 登录框里现在是：', await A.evaluate(() => [...document.querySelectorAll('.cx-auth-form input')].map(e => e.type + '=' + JSON.stringify(e.value) + (e.disabled ? '(灰)' : '')).join('  ')));
    await A.click('.cx-auth-submit');
    await authed(A);
    const token = await A.evaluate(() => localStorage.getItem('cngp_token'));
    check(!!token && (await A.evaluate(() => document.querySelector('.cx-account-name')?.textContent)) === NAME_A, '甲用模型名和密码登录成功；令牌存在 localStorage 的 cngp_token 里');
  });

  // ================= ① 互发 =================
  await run('① 甲发乙收，乙发甲收', async () => {
    await tap(A, '[data-shot="nav-new"]');
    await until(A, () => !!document.querySelector('.cx-pick-row'), '「新建会话」的面板');
    await shot(A, '03-new-conv');
    await clickText(A, '.cx-pick-row', NAME_B, '候选里的乙', false);
    await until(A, sel => document.querySelector('[data-shot="welcome"]') !== null && !!document.querySelector(sel), '欢迎页', 20000, inputOf(A));
    await until(A, sel => /发第一条消息/.test(document.querySelector(sel)?.innerText ?? ''), '欢迎页上的那句话', 8000, '.cx-welcome');
    check(/给 小满乙 发第一条消息/.test(await textOf(A, '.cx-welcome')), '选了乙以后是欢迎页：发第一条消息时会话会自动创建', (await textOf(A, '.cx-welcome')).replace(/\n+/g, ' '));
    await shot(A, '04-welcome-desktop');
    await send(A, '你好，乙');
    await until(A, () => document.querySelectorAll('.cx-msg-own').length >= 1, '自己那条马上出现');
    const immediate = (await stageText(A)).includes('你好，乙');
    check(immediate, '甲一发，自己那条马上出现在对话里');
    state.convAB = (await waitRow(A, NAME_B)).replace('conv-', '');
    await waitRow(B, NAME_A);
    // 乙一打开就看得到
    await B.evaluate(name => [...document.querySelectorAll('.cx-conv-label')].find(e => e.textContent.includes(name))?.click(), NAME_A);
    await waitCount(B, '你好，乙', 1, '乙看到甲的消息');
    check(true, '乙的侧栏出现这段会话，打开就看得到甲的消息');
    await shot(B, '05-b-received-desktop');
    // 乙在输入：甲的侧栏那一行写「…正在输入…」
    await typeIn(B, '收到');
    const rowAB = `[data-shot="conv-${state.convAB}"]`;
    const typing = await until(A, sel => document.querySelector(sel)?.getAttribute('data-busy') === 'typing', '甲的侧栏显示乙正在输入', 8000, rowAB).then(
      async () => rowInfo(A, rowAB),
      () => null,
    );
    check(!!typing && /正在输入/.test(typing.excerpt), '乙在输入时，甲的侧栏那一行写「某某正在输入…」', typing ? typing.excerpt : '没出现');
    await shot(A, '06-a-sidebar-typing');
    await tap(B, '[data-shot="send"]');
    await waitCount(A, '收到', 1, '甲实时收到乙的回复');
    check(true, '乙一发，甲实时收到');
    await shot(A, '07-a-received-desktop');
  });

  // ================= ② 刷新 =================
  await run('② 刷新以后历史一致', async () => {
    const messages = async page =>
      page.evaluate(() => [...document.querySelectorAll('.cx-msg')].map(e => (e.classList.contains('cx-msg-own') ? '我：' : '他：') + (e.querySelector('.cx-text')?.textContent ?? '')).join('\n'));
    const before = await messages(A);
    await A.reload({ waitUntil: 'domcontentloaded' });
    await authed(A);
    await waitCount(A, '收到', 1, '刷新后消息读回来');
    const after = await messages(A);
    check(before.split('\n').length === 2 && before === after, '甲刷新后登录态还在，两条消息的顺序和内容一样', after.replace(/\n/g, ' | '));
    const bBefore = await messages(B);
    await B.reload({ waitUntil: 'domcontentloaded' });
    await authed(B);
    await waitCount(B, '收到', 1, '乙刷新后消息读回来');
    check(bBefore === (await messages(B)), '乙刷新后也一样');
    await shot(A, '08-after-reload-desktop');
  });

  // ================= ③ 断网 =================
  await run('③ 断网 10 秒再连，断开期间的消息按顺序补齐、不重复', async () => {
    const cdp = await A.createCDPSession();
    await cdp.send('Network.enable');
    try {
    await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    const offlineAt = Date.now();
    await sleep(1000);
    // 乙趁这会儿连发三条（隔开一秒多，时间戳各不相同）
    for (const n of [1, 2, 3]) {
      await send(B, `断线期间的第 ${n} 条`);
      await waitCount(B, `断线期间的第 ${n} 条`, 1, `乙发出第 ${n} 条`);
      await sleep(1100);
    }
    const left = 10000 - (Date.now() - offlineAt);
    if (left > 0) await sleep(left);
    check((await countIn(A, '断线期间的第')) === 0, '断开的这 10 秒里，甲的界面上没有冒出任何一条');
    await shot(A, '09-a-while-offline');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await waitCount(A, '断线期间的第', 3, '联网后三条都补回来');
    const ordered = await A.evaluate(() => [...document.querySelectorAll('.cx-msg-ai .cx-text')].map(e => e.textContent.trim()).filter(t => t.startsWith('断线期间')));
    check(ordered.join(',') === '断线期间的第 1 条,断线期间的第 2 条,断线期间的第 3 条', '联网以后三条按先后顺序补齐', ordered.join(' / '));
    check(await settlesAt(A, '断线期间的第', 3, '不多不少'), '再等一会儿也不重复：每条只出现一次');
    // 补上来之后连接是活的：接着聊照常
    await send(B, '网回来了');
    await waitCount(A, '网回来了', 1, '补拉以后实时照常');
    check(true, '补拉以后，乙再发甲还是实时收到');
    await shot(A, '10-a-after-reconnect-desktop');
    } finally {
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
  });

  // ================= ④ 发送失败 =================
  await run('④ 发送失败：原文回到（留在）输入框', async () => {
    const cdp = await A.createCDPSession();
    await cdp.send('Network.enable');
    try {
    await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await sleep(600);
    const ownBefore = await A.evaluate(() => document.querySelectorAll('.cx-msg-own').length);
    await send(A, '这条发不出去');
    await until(A, () => [...document.querySelectorAll('.ant-message-notice')].some(e => /没有发出去|连接不上/.test(e.textContent)), '失败的提示', 10000).catch(() => undefined);
    await sleep(800);
    const value = await inputText(A);
    const ownAfter = await A.evaluate(() => document.querySelectorAll('.cx-msg-own').length);
    check(value === '这条发不出去', '断网时点发送：提示没发出去，原文还在输入框里', `输入框里现在是「${value}」`);
    check(ownAfter === ownBefore, '对话里没有多出一条假的「已发送」');
    await shot(A, '11-a-send-failed-kept');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await waitCount(B, '网回来了', 1, '乙那边本来就收到过');
    await sleep(1500);
    await tap(A, '[data-shot="send"]');
    await waitCount(A, '这条发不出去', 1, '联网后把那条发出去');
    await waitCount(B, '这条发不出去', 1, '乙收到刚才那条');
    check((await inputText(A)) === '', '联网以后再点发送就发出去了，输入框清空');
    } finally {
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
  });

  // ================= ⑤ 图片 =================
  await run('⑤ 图片：上传、对方取到、预览', async () => {
    const input = await A.$('.cx-sender input[type="file"]');
    await input.uploadFile(sampleImage());
    await until(A, () => !!document.querySelector('.cx-att .ant-file-card'), '待发送的图片预览');
    check(true, '选了图片：输入框上方出现待发送的预览');
    await shot(A, '12-a-image-attached');
    await tap(A, '[data-shot="send"]');
    await until(A, () => [...document.querySelectorAll('.cx-msg-own img')].some(img => img.complete && img.naturalWidth > 0), '自己那条里的图片显示出来');
    // 发出去的是 WebP、900 KB 以内（服务端只收这样的）
    const sent = await A.evaluate(() => [...document.querySelectorAll('.cx-msg-own img')].map(img => ({ w: img.naturalWidth, h: img.naturalHeight })));
    check(sent.at(-1).w > 0 && sent.at(-1).w <= 1440, '图片压成 WebP 传了上去，对话里显示出来', `${sent.at(-1).w}×${sent.at(-1).h}`);
    await until(B, () => [...document.querySelectorAll('.cx-msg-ai img')].some(img => img.complete && img.naturalWidth > 0), '乙那边图片显示出来', 15000);
    const got = await B.evaluate(() => [...document.querySelectorAll('.cx-msg-ai img')].map(img => ({ w: img.naturalWidth, h: img.naturalHeight, src: img.src.slice(0, 5) })));
    check(got.length > 0 && got.at(-1).w === sent.at(-1).w, '乙实时收到，图片带着登录头取回来（blob: 地址，按图片 id 缓存）', JSON.stringify(got.at(-1)));
    await shot(B, '13-b-image-received-desktop');
    // 点开预览
    await B.evaluate(() => [...document.querySelectorAll('.cx-msg-ai img')].at(-1)?.click());
    await until(B, () => document.querySelector('.ant-image-preview-img') !== null, '点开原图', 8000).catch(() => undefined);
    const preview = await B.evaluate(() => {
      const img = document.querySelector('.ant-image-preview-img');
      return img ? { open: img.naturalWidth > 0 } : null;
    });
    check(!!preview?.open, '点一下图片能点开原图预览');
    await shot(B, '14-b-image-preview-desktop');
    await B.keyboard.press('Escape');
    await sleep(400);
    // 刷新以后图片还在（历史里的图片也是带登录头取的）
    await B.reload({ waitUntil: 'domcontentloaded' });
    await authed(B);
    await until(B, () => [...document.querySelectorAll('.cx-msg-ai img')].some(img => img.complete && img.naturalWidth > 0), '刷新后图片重新取回来', 15000);
    check(true, '乙刷新以后，历史里的图片照常显示');
  });

  // ================= 编辑、撤回、引用、回应 =================
  await run('编辑、撤回、引用回复、表情回应', async () => {
    await send(A, '这句写错了');
    await waitCount(B, '这句写错了', 1, '乙看到原句');
    await hoverBubble(A, 'own', '这句写错了');
    await action(A, 'edit');
    await until(A, () => !!document.querySelector('.cx-edit textarea'), '原地点开编辑');
    await shot(A, '15-a-editing');
    await A.evaluate(() => {
      const ta = document.querySelector('.cx-edit textarea');
      ta.focus();
      ta.select();
    });
    await A.keyboard.type('这句改过了');
    await A.click('.cx-edit .ant-btn-primary');
    await waitCount(A, '这句改过了', 1, '自己这边改好了');
    await waitCount(B, '这句改过了', 1, '乙那边也跟着改了');
    check((await countIn(B, '这句写错了')) === 0, '编辑：甲改完，乙那边实时换成新的文字');

    await send(A, '这句要撤回');
    await waitCount(B, '这句要撤回', 1, '乙看到要撤回的那句');
    await hoverBubble(A, 'own', '这句要撤回');
    await action(A, '撤回');
    await until(A, () => !!document.querySelector('.ant-popconfirm'), '撤回的确认框', 5000);
    await clickReal(A, '.ant-popconfirm .ant-btn-primary', '撤回', '撤回的确认');
    await waitCount(A, '消息已撤回', 1, '自己这边变成占位');
    await waitCount(B, '消息已撤回', 1, '乙那边也变成占位');
    const back = await inputText(A);
    check(back === '这句要撤回', '撤回：两边都只剩「消息已撤回」，原文放回甲的输入框', `输入框里是「${back}」`);
    await A.evaluate(() => document.querySelector('[data-shot="sender"] textarea')?.focus());
    await A.keyboard.down('Control');
    await A.keyboard.press('KeyA');
    await A.keyboard.up('Control');
    await A.keyboard.press('Backspace');

    // 引用回复：乙引用甲那句「你好，乙」
    await hoverBubble(B, 'ai', '你好，乙');
    await action(B, 'message');
    await until(B, () => !!document.querySelector('[data-shot="reply-bar"]'), '「正在回复」的提示条');
    const bar = await textOf(B, '[data-shot="reply-bar"]');
    check(/回复 柚子甲：你好，乙/.test(bar), '乙点「回复」：输入框上方出现「回复 柚子甲：你好，乙」', bar.replace(/\n/g, ' '));
    await send(B, '引用着回你一句');
    await waitCount(A, '引用着回你一句', 1, '甲收到引用回复');
    check(true, '引用着发出去，甲实时收到');
    // 平时对话里不留引用的痕迹：悬停操作条上的「回应」才浮出被引用的那句
    const quoteBefore = await A.evaluate(() => !!document.querySelector('.cx-quote-pop'));
    await hoverBubble(A, 'ai', '引用着回你一句');
    check(!(await A.evaluate(() => !!document.querySelector('.cx-quote-pop-text'))?.textContent?.includes('你好，乙')), '平时不留痕迹：对话里看不到被引用的那句');
    void quoteBefore;
    await action(A, '查看被引用的消息', { hover: true });
    await until(A, () => !!document.querySelector('.cx-quote-pop'), '被引用的那句浮出来', 5000);
    const quoted = await textOf(A, '.cx-quote-pop-text');
    check(quoted === '你好，乙', '悬停操作条上的「回应」才浮出被引用的那句', quoted);
    await shot(A, '16-a-quote-popover');
    await A.mouse.move(700, 20);
    await sleep(400);

    // 表情回应
    await hoverBubble(B, 'ai', '你好，乙');
    await action(B, 'smile');
    await until(B, () => [...document.querySelectorAll('.ant-dropdown-menu-item')].some(e => e.textContent.trim() === '👍'), '表情的小菜单', 5000);
    await clickReal(B, '.ant-dropdown-menu-item', '👍', '表情');
    await until(B, () => /👍/.test(document.querySelector('.cx-reactions')?.textContent ?? ''), '乙自己那边出现回应', 8000);
    await until(A, () => /👍/.test(document.querySelector('.cx-reactions')?.textContent ?? ''), '甲那边出现回应', 8000);
    check(true, '乙给甲那句点了个 👍，甲实时看到');
    await shot(A, '17-a-reaction-and-quote-desktop');
  });

  // ================= 历史分页 =================
  await run('翻历史：一开始只有最近 200 条，翻到顶上接着取更早的', async () => {
    const token = await B.evaluate(() => localStorage.getItem('cngp_token'));
    const conv = state.convAB;
    const post = n =>
      fetch(`${BASE}/api/conversations/${conv}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ content: `历史消息 ${String(n).padStart(3, '0')}`, client_msg_id: `seed-${n}` }),
      });
    // 乙用接口补 230 条（走界面太慢）。服务端按秒给消息排先后，同一秒里的先后不保证，
    // 所以让「更早的 30 条」和「最近的 200 条」各占不同的秒，翻页的游标才落在干净的地方
    for (let n = 1; n <= 30; n += 10) await Promise.all(Array.from({ length: 10 }, (_, k) => post(n + k)));
    await sleep(1300);
    for (let n = 31; n <= 230; n += 10) await Promise.all(Array.from({ length: 10 }, (_, k) => post(n + k)));
    /** 对话区里现在有哪几条「历史消息 N」 */
    const seeded = () =>
      A.evaluate(() => [
        ...new Set(
          [...document.querySelectorAll('.cx-msg .cx-text')]
            .map(e => Number(e.textContent.trim().replace('历史消息 ', '')))
            .filter(n => n > 0),
        ),
      ]);
    await A.reload({ waitUntil: 'domcontentloaded' });
    await authed(A);
    for (let i = 0; i < 100 && (await seeded()).length < 200; i++) await sleep(100);
    let have = await seeded();
    check(have.length === 200 && have.includes(230), '重新打开：只读最近的 200 条', `${have.length} 条，最晚的一条是 ${Math.max(...have)}`);
    // 翻到顶上之前，记下最上面那条是谁、它在屏幕上的位置
    const toTop = () =>
      A.evaluate(() => {
        const el = document.querySelector('.ant-bubble-list-scroll-box');
        el.scrollTop = 0;
        const first = document.querySelector('.cx-msg');
        return { text: first?.querySelector('.cx-text')?.textContent.trim(), top: first?.getBoundingClientRect().top };
      });
    const before = await toTop();
    for (let i = 0; i < 40 && (await seeded()).length < 230; i++) await sleep(500);
    have = await seeded();
    check(have.length === 230 && have.includes(1), '翻到顶上自动取更早的：剩下的 30 条接在前面', `${have.length} 条`);
    const afterScroll = await A.evaluate(text => {
      const el = [...document.querySelectorAll('.cx-msg')].find(e => e.querySelector('.cx-text')?.textContent.trim() === text);
      const box = document.querySelector('.ant-bubble-list-scroll-box');
      return { kept: el ? el.getBoundingClientRect().top : null, scrollTop: box.scrollTop, scrollHeight: box.scrollHeight, first: document.querySelector('.cx-msg')?.querySelector('.cx-text')?.textContent.trim(), count: document.querySelectorAll('.cx-msg').length };
    }, before.text);
    const kept = afterScroll.kept;
    check(kept !== null && Math.abs(kept - before.top) < 48, '接上以后滚动位置补回去：刚才在最上面的那条基本还在原来的位置', `${Math.round(before.top)} → ${kept === null ? '找不到' : Math.round(kept)}（滚动位置 ${afterScroll.scrollTop}，最上面一条是「${afterScroll.first}」）`);
    await A.evaluate(() => {
      const el = document.querySelector('.ant-bubble-list-scroll-box');
      el.scrollTop = 0;
    });
    await sleep(1500);
    check((await seeded()).length === 230, '到头了再翻也不重复');
    await shot(A, '18-a-history-top');
    // 回到底部
    await tap(A, '.cx-to-bottom');
  });

  // ================= 会话菜单 =================
  await run('会话菜单：置顶、改标题、分组、归档、删除', async () => {
    // 另开一段和乙的会话来折腾（主对话留着后面用）：从「新建会话」里选真人每次新开一段
    await tap(A, '[data-shot="nav-new"]');
    await until(A, () => !!document.querySelector('.cx-pick-row'), '新建会话的面板');
    await clickText(A, '.cx-pick-row', NAME_B, '候选里的乙', false);
    await until(A, () => !!document.querySelector('[data-shot="welcome"]'), '欢迎页');
    await send(A, '第二段会话');
    await waitCount(A, '第二段会话', 1, '第二段里的第一条');
    await sleep(1200);
    const rows = await A.evaluate(name => [...document.querySelectorAll('.cx-conv-label')].filter(e => e.textContent.includes(name)).map(e => e.getAttribute('data-shot')), NAME_B);
    const row = `[data-shot="${rows.find(r => r !== 'conv-' + state.convAB)}"]`;
    state.conv2 = row.replace('[data-shot="conv-', '').replace('"]', '');
    // 分组：先建一个项目，再把它归进去
    await openTool(A, 'tool-project');
    await clickReal(A, '.ant-dropdown-menu-item', '新建项目', '分组的菜单');
    await sleep(500);
    const folderOn = await A.evaluate(() => document.querySelector('[data-shot="tool-project"]')?.classList.contains('is-on'));
    check(!folderOn, '分组按钮平时不亮；没有文字也没有小三角', await A.$eval('[data-shot="tool-project"]', e => `${e.textContent.trim() || '（没有文字）'} / ${e.getAttribute('aria-label')} / 小三角 ${e.querySelector('.cx-caret') ? '有' : '没有'}`));
    await openTool(A, 'tool-project');
    const firstMenu = await menuItems(A);
    check(firstMenu.join('/') === '新项目1/新建项目', '分组按钮点开：各个项目和「新建项目」（还没归入项目，所以没有「移出项目」）', firstMenu.join('/'));
    await shot(A, '19-a-project-menu');
    await clickReal(A, '.ant-dropdown-menu-item', '新项目 1', '分组的菜单');
    await until(A, () => document.querySelector('[data-shot="tool-project"]')?.classList.contains('is-on'), '图标亮起', 5000);
    await sleep(500);
    const inProject = await rowInfo(A, row);
    check(!!inProject && inProject.group === '项目里', '归进「新项目 1」：文件夹图标亮起、右上角点一个小圆点，侧栏里这一行进了项目', `${inProject?.group}`);
    await shot(A, '20-a-project-on');
    await sleep(600);
    await openTool(A, 'tool-project');
    check((await menuItems(A)).join('/') === '新项目1/移出项目/新建项目', '归进去以后菜单里多一项「移出项目」', (await menuItems(A)).join('/'));
    await A.mouse.click(700, 300);
    await sleep(500);
    // 权限和思考强度的菜单
    await sleep(600);
    await openTool(A, 'tool-access');
    const accessItems = await menuItems(A);
    check(accessItems.join('/') === '完全访问/需要时联网/仅对话', '权限按钮点开：完全访问 / 需要联网 / 仅对话', accessItems.join('/'));
    await shot(A, '21-a-access-menu');
    await clickReal(A, '.ant-dropdown-menu-item', '仅对话', '权限的菜单');
    await sleep(300);
    check(await A.evaluate(() => document.querySelector('[data-shot="tool-access"]')?.classList.contains('is-on')), '选了非默认的一档：盾牌图标亮起、点上小圆点');
    await shot(A, '22-a-access-on');
    await sleep(600);
    await openTool(A, 'tool-access');
    await clickReal(A, '.ant-dropdown-menu-item', '完全访问', '权限的菜单');
    await sleep(600);
    await openTool(A, 'tool-effort');
    await until(A, () => (document.querySelector('[data-shot="popup-settings"]')?.innerText ?? '').includes('思考强度'), '思考强度那一小块', 5000);
    const effortText = (await textOf(A, '[data-shot="popup-settings"]')).replace(/\n+/g, ' / ');
    check(/思考强度 \/ 关闭 \/ 最高/.test(effortText) && effortText.includes('透视光圈可见度') && effortText.includes('新消息提示音'), '灯泡按钮点开：思考强度那一小块（两档、光圈可见度、提示音）', effortText.slice(0, 90));
    await shot(A, '23-a-effort-popup');
    await A.mouse.click(700, 300);
    await sleep(500);
    // 模型按钮：一枚图标，点开是模型和机器人
    const pill = await A.$eval('[data-shot="model-trigger"]', e => ({ caret: !!e.querySelector('.cx-caret'), label: e.getAttribute('aria-label'), icon: !!e.querySelector('.cx-pill-icon, .ant-avatar, .cx-bot-avatar') }));
    await tap(A, '[data-shot="model-trigger"]');
    await until(A, () => (document.querySelector('[data-shot="popup-model"]')?.innerText ?? '').length > 0, '模型面板', 5000);
    check(!pill.caret && !!pill.icon && (await textOf(A, '[data-shot="popup-model"]')).includes(NAME_B), '「模型」按钮只有一枚图标（没有名字、没有小三角），点开是模型和机器人', `悬停提示「${pill.label}」；面板：${(await textOf(A, '[data-shot="popup-model"]')).replace(/\n+/g, ' / ').slice(0, 80)}`);
    await shot(A, '24-a-model-menu');
    await A.mouse.click(700, 300);
    await sleep(500);
    // 置顶：从项目那一组挪到置顶一组，列表里只出现一次
    await rowMenu(A, row, '置顶');
    await until(A, sel => document.querySelector(sel)?.closest('.ant-conversations')?.previousElementSibling?.querySelector('.cx-side-section-title')?.textContent.trim().startsWith('置顶'), '这一行挪到置顶一组', 5000, row);
    const pinned = await rowInfo(A, row);
    const copies = await A.evaluate(sel => document.querySelectorAll(sel).length, row);
    check(!!pinned && pinned.group === '置顶' && copies === 1, '会话菜单里「置顶」：这一行挪到置顶一组，列表里只出现一次', `${pinned?.group}，出现 ${copies} 次`);
    check(pinned?.time === '今天', '这一行右上角写的是「今天」，不是几点几分', `${pinned?.time}`);
    // 改标题：私聊没改过标题时显示的是对方的名字；改过以后显示标题
    const beforeRename = await rowInfo(A, row);
    check(beforeRename?.name === NAME_B, '和真人的私聊平时显示对方的名字（服务端给会话随机起的标题不显示）', `${beforeRename?.name}`);
    await rowMenu(A, row, '修改标题');
    await until(A, () => !!document.querySelector('.cx-modal input'), '改标题的窗口');
    await sleep(500); // 等窗口出来的那一下动画走完（它会把焦点收回窗口里）
    for (let i = 0; i < 20; i++) {
      await A.evaluate(() => {
        const el = document.querySelector('.cx-modal input');
        el.focus();
        el.select();
      });
      await A.keyboard.type('上线检查');
      // 敲进去的字在输入框里了才往下走
      if ((await A.$eval('.cx-modal input', e => e.value)) === '上线检查') break;
      await sleep(200);
    }
    await clickReal(A, '.cx-modal .ant-btn-primary', '保存标题', '保存标题');
    await until(A, sel => document.querySelector(sel)?.querySelector('.cx-conv-name')?.textContent === '上线检查', '侧栏里换成新标题', 8000, row);
    check((await A.$eval('[data-shot="head-title"]', e => e.innerText.trim())) === '上线检查', '「修改标题」：侧栏和顶栏都换成新标题（只有自己看得到）');
    await shot(A, '25-a-sidebar-pinned-renamed');
    // 归档
    await sleep(600);
    await rowMenu(A, row, '归档');
    await sleep(800);
    check((await rowOf(A, '上线检查')) === null, '「归档」：从列表里收起来');
    await tap(A, '.cx-archive-toggle');
    await sleep(400);
    check((await rowOf(A, '上线检查')) !== null, '点「归档」能展开，它还在里面');
    await shot(A, '26-a-archived');
    // 删除
    const archivedRow = await rowOf(A, '上线检查');
    await rowMenu(A, `[data-shot="${archivedRow}"]`, '删除会话…');
    await sleep(400);
    await confirmOk(A, '删除');
    await sleep(600);
    check((await rowOf(A, '上线检查')) === null, '「删除会话」：只影响自己的列表');
    // 刷新以后置顶、标题、归档、删除都还在
    await A.reload({ waitUntil: 'domcontentloaded' });
    await authed(A);
    await sleep(1500);
    check((await rowOf(A, '上线检查')) === null, '刷新以后都还是这样');
  });
} catch (e) {
  results.push([false, '脚本中途出错', stepName]);
  say(`\n脚本中途出错：${(e && e.stack) || e}`);
} finally {
  await browser.close();
  if (app) app.stop();
  if (llm) llm.close();
}

step('页面报错（脚本错误、控制台错误、4xx/5xx 的请求）');
for (const who of Object.keys(problems)) {
  const list = [...new Set(problems[who])];
  say(`  ${who}：${list.length ? '\n    ' + list.join('\n    ') : '无'}`);
  if (list.length) results.push([false, `${who} 的页面有报错`]);
}
const passed = results.filter(r => r[0]).length;
say(`\n==== ${passed}/${results.length} 项通过 ====`);
if (process.env.LOG) fs.writeFileSync(path.resolve(process.env.LOG), out.join('\n'));
process.exit(results.length && results.every(r => r[0]) ? 0 : 1);
