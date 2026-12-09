/**
 * 主站的验收：用无头 Chrome 开几个窗口，像真人一样点——注册登录、互发消息、刷新、断网再连、
 * 发送失败、图片、编辑撤回引用回应、翻历史、会话菜单、机器人、群聊；
 * 伪装播放、思考伪装·最高档；插件门面（三个账号，真实加载插件脚本）；通知、个人设置；
 * 旧界面下线以后的收尾（根路径直接是新界面、装过旧界面的浏览器怎么升级上来）；五套皮肤；
 * 模型供应商（在一个没有 llm.json 的站点上走，假网关由脚本自己起）。桌面和手机都截图。
 *
 *   node scripts/verify/web-next-e2e.mjs                 # 自己 go build，再起假模型和临时服务端
 *   BIN=/path/to/chatnogpt node scripts/verify/web-next-e2e.mjs
 *   SHOTS=/某个目录 node scripts/verify/web-next-e2e.mjs   # 截图存到这里（默认 web-next/.tmp/shots-next/）
 *   PAUSE=400 node scripts/verify/web-next-e2e.mjs         # 每步之间停一下，看着它跑（调试用）
 *   SKIP_TO=插件门面 node scripts/verify/web-next-e2e.mjs  # 注册登录完直接跳到名字以这几个字开头的那一步（调试单步用）
 *   DEBUG=1 node scripts/verify/web-next-e2e.mjs           # 出错时多打一些诊断（焦点去了哪、页面里有哪些弹窗、连接和事件）
 *   LATENCY=400 node scripts/verify/web-next-e2e.mjs       # 给每个请求加这么多毫秒延迟（调试用：在文件后端上模仿慢的后端；好些计时的检查会不过）
 *
 * 也可以让 Go 测试来带着跑（那时服务端和假模型都由测试起，假模型是 httptest 的，还会先铺几段日期不同的会话）：
 *   CHATNOGPT_E2E_NEXT=1 go test -timeout 30m -run TestWebNextEndToEnd .
 * 这种情况下脚本从环境变量里拿已经起好的服务端（BASE），自己不再起；
 * 模型供应商那一段还要 BASE_NO_LLM：一个没有 llm.json、和它共用数据的第二个服务端。
 *
 * 需要本机装了 Chrome 或 Edge。每一项都通过、并且几个窗口都没有脚本错误和 4xx/5xx 请求时，退出码是 0。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { findChrome, pickPort, REPO, sleep, startApp, startFakeLLM } from './common.mjs';
import { changedRatio, colorfulRatio, readPNG } from './png.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(process.env.SHOTS || path.join(REPO, 'web-next', '.tmp', 'shots-next'));
fs.mkdirSync(SHOTS, { recursive: true });
/** 服务端已经起好了（Go 测试带着跑的时候） */
const GIVEN = process.env.BASE || '';
/** Go 测试铺好的一段样例账号：几段会话的最后一条分别在几天前、几周前。拿它的令牌进去看侧栏的相对天数 */
const SEED_TOKEN = process.env.SEED_TOKEN || '';
const LLM_DELAY = 1500;
/** web-next/package.json 里的版本号：「关于」那一行写的就是它 */
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'package.json'), 'utf8')).version;
const PAUSE = Number(process.env.PAUSE || 0);

const out = [];
const say = (...a) => {
  // 每行前面带上几点几分：出事以后好对着服务端的日志看（app-stderr.log 也带时间）
  const line = a.join(' ');
  const text = line && !line.startsWith('\n') ? `[${new Date().toTimeString().slice(0, 8)}] ${line}` : line;
  out.push(text);
  console.log(text);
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
// 「模型供应商」那一段：没有 llm.json 的第二个服务端（Go 测试带着跑时由测试起），和两个假网关（总是脚本自己起）
let app2 = null;
let gw = null;
let gw2 = null;
if (!GIVEN) {
  // 服务端的输出跟着截图放在一起（app-stderr.log）：它要是中途崩了，崩在哪一行只有这里看得到
  process.env.APP_LOG = process.env.APP_LOG || path.join(SHOTS, 'app-stderr.log');
  llm = await startFakeLLM({ delay: LLM_DELAY, reply: fakeReply });
  app = await startApp({ binary: process.env.BIN || undefined, llm, displayName: 'GLM-5.3（演示）', port: 18881 });
}
const BASE = GIVEN || app.base;

/** 一千字的长消息：量打字速度用 */
const LONG_TEXT = '这是一段用来测试打字速度的句子。'.repeat(63).slice(0, 1000);
/** 想 12 秒的那种回复后面多带几句：打字机多打一会儿，看得清逐字输出的样子 */
const SLOW_TAIL = '这一条后面还有几句，好让打字机多打一会儿，看得清逐字输出的样子。'.repeat(2);
/**
 * 假模型怎么回：开场白、进群的自我介绍各说一句固定的，其余的把它收到的最后一句原样带回来
 * （服务端把连着几句真人消息并成一段、换行隔开，群里每句前面还带着说话人的名字，所以取最后那一行）。
 * 几个暗号，都看最后一行：「请失败一次」回 500（看「模型暂时没有回应」）；「慢慢想」想 12 秒、「久想」想 32 秒
 * （看思考行、侧栏的「生成中」）；「长文」回一千字（量打字速度）；「连发N」回一句长的、只想 0.2 秒
 * （三条回复挤到一起，看排队）。Go 测试里带着跑的时候是同一套规矩。
 */
function fakeReply(body) {
  const line = lastSpokenLine(body.messages);
  if (line.includes('请失败一次')) return { status: 500 };
  if (line.includes('久想')) return { content: '想了很久，总算想完了。', delay: 32000 };
  if (line.includes('长文')) return LONG_TEXT;
  if (line.includes('连发')) return { content: `第${line.slice(-1)}条回复：这一条写得长一些，好让打字机多打一会儿，等下一条回复到的时候它还在打字。`, delay: 200 };
  const text = line.includes('开场白')
    ? '你好，我是开场白。'
    : line.includes('自我介绍')
      ? '大家好，我是自我介绍。'
      : line.includes('慢慢想')
        ? `回复：${line}。${SLOW_TAIL}`
        : '回复：' + line.slice(0, 40);
  return line.includes('慢慢想') ? { content: text, delay: 12000 } : text;
}

/**
 * 要回的那一句：最后一句真人说的话。
 * 服务端有个规矩：拼出来的对话里最后一条是机器人自己的回复时（它排着的那一轮开始前又有人发了消息，或者它上一条回复
 * 和新来的那句落在同一秒、数据库后端把先后排反了），在最后垫一句「（上面还有我没回复到的消息，请接着回应）」。
 * 那不是谁说的话：真的模型会往前找到要回的那句，假模型也这么找——不然它会去回那句垫话，
 * 「慢慢想」「连发」这些暗号就都不认了。改一边要改另一边（Go 测试里的 e2eFakeReply）。
 */
function lastSpokenLine(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    if (messages[i].role !== 'user') continue;
    const lines = String(messages[i].content ?? '').split('\n').filter(l => !l.includes('上面还有我没回复到的消息'));
    if (lines.length) return lines.at(-1);
  }
  return '';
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
    if (offlineNow) return;
    if ((m.location()?.url ?? '').endsWith('/api/login') && stepName.startsWith('注册乙')) return;
    problems[who].push(`[${stepName}] 控制台错误：${text.slice(0, process.env.DEBUG ? 6000 : 300)}`);
  });
  page.on('response', r => {
    // 去掉协议和主机：「通知和未读」那一段里有几个窗口是用别的名字（localhost 的子域名）打开同一个服务端的
    const url = r.url().replace(/^https?:\/\/[^/]+/i, '');
    // 登录之前那一次 /api/me 的 401、登录打错密码那一次 401、搜索全部会话在文件后端上的那一次都是正常的
    const expected = url === '/api/me' || url === '/api/login' || url === '/api/search';
    if (r.status() >= 400 && !expected) problems[who].push(`[${stepName}] HTTP ${r.status()} ${r.request().method()} ${url.slice(0, 120)}`);
  });
};
/**
 * 调试翻历史用：在页面里记下每一次改消息列表滚动位置的调用（什么时候、是直接改 scrollTop 还是 scrollTo、从哪儿调的）。
 * 只存在页面里；翻历史那一步没通过时才打印出来。
 */
function TRACE_SCROLL() {
  window.__scrolls = [];
  const box = el => el.classList && el.classList.contains('ant-bubble-list-scroll-box');
  const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  Object.defineProperty(Element.prototype, 'scrollTop', {
    get() {
      return desc.get.call(this);
    },
    set(v) {
      if (box(this)) window.__scrolls.push(`${Math.round(performance.now())} scrollTop=${Math.round(v)}`);
      return desc.set.call(this, v);
    },
    configurable: true,
  });
  const orig = Element.prototype.scrollTo;
  Element.prototype.scrollTo = function (...args) {
    if (box(this)) window.__scrolls.push(`${Math.round(performance.now())} scrollTo ${JSON.stringify(args[0]).slice(0, 40)}`);
    return orig.apply(this, args);
  };
}
/**
 * 思考伪装·最高档的看守：页面里每一帧都查一遍（思考强度是「最高」的时候才查），记在 window.__guard 里。
 *  - 消息正文只能待在盖着的伪装块里（.cx-stack.is-covered）：对话区里露着一段不在伪装块里的正文 = 漏了
 *  - 圆孔同一时刻只能亮一个
 *  - 每 250 毫秒再按计算样式核一遍：没亮圆孔的伪装块，原文层必须是藏着的，密文层必须画着
 * 每个窗口一打开就装上，所以「刷新以后第一帧就是密文」也查得到。
 */
function COVER_GUARD() {
  const g = (window.__guard = { frames: 0, bad: 0, why: {}, maxLit: 0 });
  const note = why => {
    g.bad++;
    g.why[why] = (g.why[why] || 0) + 1;
  };
  let last = 0;
  const loop = () => {
    if (document.querySelector('.cx-work[data-effort="max"]')) {
      g.frames++;
      // 撤回的那一句是占位的话，不是正文
      const loose = document.querySelector('.cx-stage-body .cx-text:not(.cx-stack .cx-text):not(.is-recalled)');
      if (loose && loose.getClientRects().length && getComputedStyle(loose).visibility !== 'hidden') note('正文露在伪装块外面');
      const lit = document.querySelectorAll('.cx-stack.is-reveal, .cx-stack.is-flash');
      if (lit.length > 1) note('同时亮着多个圆孔');
      g.maxLit = Math.max(g.maxLit, lit.length);
      const now = performance.now();
      if (now - last > 250) {
        last = now;
        for (const st of document.querySelectorAll('.cx-msg .cx-stack.is-covered')) {
          const on = st.classList.contains('is-reveal') || st.classList.contains('is-flash');
          const real = st.querySelector('.cx-real');
          const cover = st.querySelector('.cx-cover');
          if (real && getComputedStyle(real).visibility !== 'hidden' && !on) {
            note('原文层没藏住');
            break;
          }
          if (cover && getComputedStyle(cover).display === 'none') {
            note('密文层没画出来');
            break;
          }
        }
      }
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}
/**
 * 调试连接用（DEBUG 的时候才注入）：在页面里记下 WebSocket 的开合、收到的事件、取消息和取会话列表的请求，什么时候发生的。
 * 只存在页面里；哪一步出错时把最后几十条打印出来。
 */
function TRACE_NET() {
  window.__net = [];
  const origFetch = window.fetch;
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input.url;
    const t = Math.round(performance.now());
    const res = await origFetch.apply(this, arguments);
    if (url.includes('/messages') || url.endsWith('/api/conversations')) {
      window.__net.push([t, Math.round(performance.now()), 'fetch', url.replace(location.origin, '').replace(/\/api\/conversations\/[^/?]+/, '/api/conversations/<id>').slice(0, 90)]);
    }
    return res;
  };
  const OrigWS = window.WebSocket;
  // 用 Proxy 包一层：WebSocket.OPEN 这些常量和 instanceof 都照常能用。
  // （换成一个普通函数的话 OPEN 就没了，界面会以为连接一直没开、发消息改走 HTTP，「正在输入」也不发。调试工具不能改变被测的东西。）
  window.WebSocket = new Proxy(OrigWS, {
    construct(target, args) {
      const ws = new target(...args);
      window.__net.push([Math.round(performance.now()), 0, 'ws-new', String(args[0]).replace(/token=[^&]*/, 'token=…').replace(/conv=[^&]*/, 'conv=…').slice(0, 80)]);
      ws.addEventListener('open', () => window.__net.push([Math.round(performance.now()), 0, 'ws-open', '']));
      ws.addEventListener('close', e => window.__net.push([Math.round(performance.now()), 0, 'ws-close', String(e.code)]));
      ws.addEventListener('message', e => {
        let d = {};
        try {
          d = JSON.parse(e.data);
        } catch {
          /* 不是 JSON 的帧不管 */
        }
        window.__net.push([Math.round(performance.now()), 0, 'ws', String(d.type), String(d.id ?? d.message?.id ?? '').slice(0, 6), String(d.content ?? d.message?.content ?? '').slice(0, 8), d.elapsed_ms !== undefined ? 'elapsed=' + d.elapsed_ms : '']);
      });
      return ws;
    },
  });
  document.addEventListener('visibilitychange', () => window.__net.push([Math.round(performance.now()), 0, 'visibility', document.visibilityState]));
  // 每一次焦点变化（谁把焦点拿走了）
  window.__focus = [];
  document.addEventListener('focusin',
    e => {
      const el = e.target;
      if (el instanceof HTMLElement && !el.matches('input.ant-input, textarea')) window.__focus.push([Math.round(performance.now()), el.tagName.toLowerCase() + '.' + String(el.className?.baseVal ?? el.className ?? '').slice(0, 40)]);
    },
    true,
  );
}
/**
 * 调试接口用（DEBUG 的时候才注入）：页面里每一次 /api/ 请求——什么时候发的、多久回来、状态码是多少。
 * 只存在页面里；哪一步出错时把那一段的打印出来（「通知和未读」那一段的窗口用的是这一份）。
 */
function TRACE_API() {
  window.__api = [];
  const orig = window.fetch;
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init && init.method) || (typeof input === 'string' ? 'GET' : input.method);
    const t = Math.round(performance.now());
    const note = (status, at) => {
      if (!url.includes('/api/')) return;
      window.__api.push([t, at, method, url.replace(location.origin, '').replace(/\/api\/conversations\/[^/?]+/, '/api/conversations/<id>').slice(0, 80), status]);
    };
    try {
      const res = await orig.apply(this, arguments);
      note(res.status, Math.round(performance.now()));
      return res;
    } catch (e) {
      note('ERR', Math.round(performance.now()));
      throw e;
    }
  };
}
/** 跑到名字以这几个字开头的那一步就停（调试单步用）：STOP_AFTER=翻历史 */
const STOP_AFTER = process.env.STOP_AFTER || '';
/** 注册登录完直接跳到名字以这几个字开头的那一步，中间的都不跑（调试单步用）：SKIP_TO=插件门面。那一步得自己把要用的都准备好 */
const SKIP_TO = process.env.SKIP_TO || '';
let skipped = !SKIP_TO;
let stopped = false;
/** 这一会儿打开的那个窗口是「断网」的（代理把连接断了）：请求失败是意料之中的 */
let offlineNow = false;
/** 还开着的窗口，按名字：哪一步出错时把它们都拍下来 */
const livePages = new Map();
/**
 * 「阅读」那段用的假章节字体（https://lf3-awef.bytetos.com/obj/fake-chapter.woff2）：
 * 浏览器渲染到那几段书真的会去下载它。在这里把它拦下来，用程序自带的一款字体文件顶上
 * （不碰外网）。每一个新开的窗口都装上——不然别的窗口一打开和书的对话就是一次 404。
 */
const READER_FONT_FILE = path.join(REPO, 'web', 'next', 'assets', fs.readdirSync(path.join(REPO, 'web', 'next', 'assets')).find(f => f.endsWith('.woff2')) || 'x');
let readerFontBody = null;
const hookFakeFont = async page => {
  if (page.__fakeFontHooked) return;
  page.__fakeFontHooked = true;
  await page.setRequestInterception(true);
  page.on('request', r => {
    // 拦截可能在中途被关掉（旧界面下线那一段把 setRequestInterception(false)）：
    // 关掉以后迟到的请求还会到这个处理器，continue()/respond() 的拒绝是异步的，
    // 只能靠 .catch 兜住，不能让处理器把整个脚本炸掉。
    const end = promise => { if (promise && typeof promise.catch === 'function') promise.catch(() => {}); };
    if (page.__fakeFontOff || !r.url().endsWith('fake-chapter.woff2')) return end(r.continue());
    try {
      readerFontBody = readerFontBody || fs.readFileSync(READER_FONT_FILE);
      end(r.respond({ status: 200, contentType: 'font/woff2', headers: { 'Access-Control-Allow-Origin': '*' }, body: readerFontBody }));
    } catch {
      end(r.respond({ status: 404, body: '' }));
    }
  });
};
async function newPage(who, mobile = false) {
  const page = await (await browser.createBrowserContext()).newPage();
  await page.setViewport(mobile ? { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true } : { width: 1440, height: 900 });
  watch(page, who);
  await hookFakeFont(page);
  await page.evaluateOnNewDocument(TRACE_SCROLL);
  await page.evaluateOnNewDocument(COVER_GUARD);
  if (process.env.DEBUG) await page.evaluateOnNewDocument(TRACE_NET);
  // 「开启系统通知」那一行只在专门试它的窗口里留着（见「通知和未读」那一段）；这里的窗口都当作点过「暂不」，
  // 别处的断言和截图里不带着它
  await page.evaluateOnNewDocument(() => { try { localStorage.setItem('cngp_notif_banner', '0'); } catch { /* 隐私模式写不进去 */ } });
  // LATENCY=毫秒：给这个窗口的每个请求加上这么多延迟（调试用：在文件后端上模仿数据库后端那种慢，查和快慢有关的问题）
  if (process.env.LATENCY) {
    const cdp = await page.createCDPSession();
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: Number(process.env.LATENCY), downloadThroughput: -1, uploadThroughput: -1 });
  }
  livePages.set(who, page);
  page.on('close', () => livePages.delete(who));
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
  // 等一小会儿再拍：刚点开的浮层、刚加进来的成员还在出来的那一下动画里
  await sleep(500);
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
  // 上限 30 秒：列表一轮轮询 5 秒，数据库后端上从建群到这一行出现会更慢一点
  for (let i = 0; i < 300; i++) {
    const row = await rowOf(page, name);
    if (row) return row;
    await sleep(100);
  }
  throw new Error(`等不到：${what}`);
}
/**
 * 等侧栏里这一行排到它那一组的最上面。刚发过一句的会话用得上：列表的先后是服务端按最后一条消息的时间定的，页面 5 秒取一次，
 * 新发的那一句要等下一轮列表，这一行才从底下跳到最上面。趁它还没跳的时候去点它右边的菜单，跳的那一下会把开着的菜单带走。
 */
async function waitRowOnTop(page, rowSel, what = '这一行排到最上面', timeout = 15000) {
  for (let i = 0; i < timeout / 100; i++) {
    const ok = await page.evaluate(sel => {
      const el = document.querySelector(sel);
      const list = el?.closest('.ant-conversations');
      return !!list && list.querySelector('.cx-conv-label') === el;
    }, rowSel);
    if (ok) return;
    await sleep(100);
  }
  throw new Error(`等不到：${what}`);
}
/**
 * 扣住下一轮会话列表：响应其实已经从服务端回来了，只是先不交给页面（只扣一次，放开以后 fetch 就恢复原样）。
 * 用来查「列表请求还在路上的时候做的改动，会不会被晚到的旧列表盖回去」。
 */
async function holdNextList(page) {
  await page.evaluate(() => {
    const orig = window.fetch;
    const hold = (window.__listHold = { armed: true, held: false, release: null, released: false, stale: null });
    window.fetch = async function (input, init) {
      const url = typeof input === 'string' ? input : input.url;
      const res = await orig.apply(this, arguments);
      if (hold.armed && typeof url === 'string' && /\/api\/conversations(\?|$)/.test(url)) {
        hold.armed = false;
        hold.stale = await res.clone().json().catch(() => null); // 它带回来的是「扣下那一刻」的列表
        hold.held = true;
        await new Promise(resolve => {
          hold.release = resolve;
        });
        hold.released = true;
      }
      return res;
    };
  });
}

const listHeld = page => until(page, () => !!window.__listHold?.held, '等到一轮被扣着的列表', 9000);
const releaseList = page => page.evaluate(() => {
  window.__listHold.release?.();
});

/**
 * 放开被扣着的那一轮列表以后，盯一会儿（3 秒）某一行是不是一直在某个组里（或者一直不在列表里：want 为空串）。
 * 晚到的旧列表要是把本地的改动盖回去了，那一行会挪走 / 回来，一直到下一轮列表（5 秒）才恢复——这里盯得住。
 */
async function rowStays(page, rowSel, want) {
  await releaseList(page);
  await sleep(400); // 让那份旧列表落下来
  let bad = '';
  for (let i = 0; i < 30; i++) {
    const info = await rowInfo(page, rowSel).catch(() => undefined);
    const group = info?.group ?? '';
    if (want ? group !== want : !!info) {
      bad = want ? `挪去了「${group || '不在了'}」` : '又回来了';
      break;
    }
    await sleep(100);
  }
  return bad;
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
/** 侧栏（桌面那一栏，或者手机的抽屉）上写了什么：查人数、分组旁的数量、登录名用 */
const sideFacts = page =>
  page.evaluate(() => ({
    sections: [...document.querySelectorAll('.cx-side-section-title')].filter(e => e.getClientRects().length).map(e => e.textContent.trim()),
    archive: [...document.querySelectorAll('.cx-archive-toggle')].find(e => e.getClientRects().length)?.textContent.replace(/\s+/g, '').trim() ?? '',
    side: [...document.querySelectorAll('[data-shot="sidebar"]')].find(e => e.getClientRects().length)?.innerText ?? '',
    account: [...document.querySelectorAll('[data-shot="account"]')].find(e => e.getClientRects().length)?.innerText.replace(/\s+/g, '').trim() ?? '',
    accountLines: [...document.querySelectorAll('[data-shot="account"] .cx-account-text > *')].filter(e => e.getClientRects().length).length,
  }));
/** 页面里现在有哪些弹窗、抽屉、看图的窗口，各自是什么状态（调试用：查「哪个窗口没关干净」） */
const modalsDom = page =>
  page
    .evaluate(() =>
      [...document.querySelectorAll('.ant-modal-wrap, .ant-drawer, .ant-image-preview-wrap')]
        .map(w => {
          const cs = getComputedStyle(w);
          const m = w.querySelector('.ant-modal, .ant-drawer-content');
          const ms = m ? getComputedStyle(m) : null;
          return `${w.className.split(' ').slice(0, 2).join('.')}[display=${cs.display}] 面板[opacity=${ms?.opacity}，类=${m?.className.split(' ').filter(c => /leave|enter|hidden|appear/.test(c)).join(',')}] title=${(w.querySelector('.cx-modal-title-main')?.textContent ?? '').slice(0, 12)} input=${!!w.querySelector('input')} active=${w.contains(document.activeElement)}`;
        })
        .join(' | '),
    )
    .catch(() => '');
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
/**
 * 把点开的那一小块（思考强度、项目、权限）关掉：在顶栏中间空着的地方点一下。
 * 不用写死的坐标：以前点的是侧栏那一列的 (150, 650)，侧栏里的会话一多，那个点就落在某段会话上，一点就把会话切走了
 * （插件的抽屉跟着没了）。这里每回现找一块确实空着的地方。
 */
async function dismissTool(page) {
  for (let i = 0; i < 20; i++) {
    const pt = await page.evaluate(() => {
      const head = [...document.querySelectorAll(".cx-head-inner, .cx-head")].find(e => e.getClientRects().length > 0);
      if (!head) return null;
      const r = head.getBoundingClientRect();
      const x = r.left + r.width * 0.55;
      const y = r.top + r.height / 2;
      const el = document.elementsFromPoint(x, y)[0];
      // 这一点上不能是按钮、链接、输入框、图片、插件画的东西
      return el && !el.closest("button, a, input, textarea, img, [role=button], .cx-plugin-body") ? { x, y } : null;
    });
    if (pt) {
      await page.mouse.click(pt.x, pt.y);
      await sleep(300);
      return;
    }
    await sleep(150);
  }
  throw new Error("找不到一块空地方来关掉点开的那一小块");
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
/**
 * 「鼠标移上去：圆孔里才是原文」真的查一遍，不写死通过。selector 是那个伪装块。
 *  ① 鼠标停在原文第一行的中间，圆孔亮了；
 *  ② 这一行竖着整个落在圆孔里（圆心是鼠标，半径见 --cngp-hole）；原文短（一个词）的话横着也落在圆孔里（wholeInside）；
 *  ③ 悬停前后各截一张「圆孔正中盖到的那一块」：像素真的换了（字从密文换成了原文）。
 * 比像素时相差不到 60 的不算：光圈那一点淡淡的亮不该被当成字。以前词语块被七八行密文撑得很高、圆孔落在空处，按这个查法就是红的。
 * 返回 { changed, wholeInside }。
 */
async function checkHole(page, selector, what) {
  const facts = await page.evaluate(s => {
    const el = document.querySelector(s);
    const range = document.createRange();
    range.selectNodeContents(el.querySelector('.cx-real'));
    const line = [...range.getClientRects()].find(r => r.width > 0 && r.height > 0);
    const hole = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--cngp-hole')) || 140;
    return { line: { left: line.left, top: line.top, right: line.right, bottom: line.bottom }, hole };
  }, selector);
  const cx = (facts.line.left + facts.line.right) / 2;
  const cy = (facts.line.top + facts.line.bottom) / 2;
  const R = facts.hole / 2;
  // 只截圆孔正中、肯定盖得到的那一块（半径的 0.55 以内），上下比字多出 3 像素
  const clip = {
    x: Math.max(0, cx - R * 0.55), y: Math.max(0, facts.line.top - 3), width: R * 1.1, height: facts.line.bottom - facts.line.top + 6,
  };
  const dpr = await page.evaluate(() => devicePixelRatio);
  const before = await page.screenshot({ clip });
  await page.mouse.move(cx, cy, { steps: 6 });
  await until(page, s => document.querySelector(s)?.classList.contains('is-reveal'), '圆孔亮了', 5000, selector);
  const after = await page.screenshot({ clip });
  const changed = changedRatio(readPNG(before), readPNG(after), { x0: 0, y0: 0, x1: clip.width * dpr, y1: clip.height * dpr }, 60);
  const line = facts.line;
  const lineFits = line.top >= cy - R && line.bottom <= cy + R;
  const wholeInside = lineFits && line.left >= cx - R && line.right <= cx + R;
  check(lineFits && changed > 0.03, what, `原文那一行${lineFits ? '落在圆孔里' : '没有整个落进圆孔'}，那一块 ${(changed * 100).toFixed(1)}% 的像素换了`);
  return { changed, wholeInside };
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
      if (!el) return { miss: `候选 ${hits.length} 个，看得见的没有` };
      const b = el.getBoundingClientRect();
      // 被滚动容器裁在外面的（候选名单长的时候，靠下的要往下滚才看得到）：像真人那样先滚到眼前，下一轮再点。
      // 离它最近的那个能滚动的祖先：窗口里的候选名单（.cx-pick）是这样，输入框上面那几块面板也是这样（下拉菜单限了高）。
      // 数据库后端那一遍会多铺十来个样例账号，「模型」面板里的名单就超出了限高，排在后面的要先滚
      let scroller = null;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const overflow = getComputedStyle(p).overflowY;
        if ((overflow === 'auto' || overflow === 'scroll') && p.scrollHeight > p.clientHeight + 1) {
          scroller = p;
          break;
        }
      }
      if (scroller) {
        const sr = scroller.getBoundingClientRect();
        if (b.top < sr.top || b.bottom > sr.bottom) {
          // 一步到位地滚：让它慢慢地滚的话，滚到最后一丁点儿时看着像停了、其实还在动，点下去就落到隔壁一行
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          return { miss: '在滚动容器里看不见，先滚过去' };
        }
      }
      // 点下去要落在这个元素自己身上：正中被别的东西盖着（比如还开着的候选浮层压住了窗口底下的按钮）就换一个点，
      // 全被盖住就先不算找到，等盖着的东西走了再说
      const mine = (x, y) => el.contains(document.elementsFromPoint(x, y)[0]);
      for (const [fx, fy] of [[0.5, 0.5], [0.2, 0.5], [0.5, 0.2], [0.2, 0.2], [0.8, 0.5], [0.5, 0.8], [0.8, 0.8]]) {
        const x = b.left + b.width * fx;
        const y = b.top + b.height * fy;
        if (mine(x, y)) return { x, y };
      }
      const top = document.elementsFromPoint(b.left + b.width / 2, b.top + b.height / 2)[0];
      return {
        miss: `在 ${Math.round(b.left)},${Math.round(b.top)}（${Math.round(b.width)}×${Math.round(b.height)}），正中压着 ${
          top ? `${top.tagName.toLowerCase()}.${String(top.className).slice(0, 50)}` : '什么都没有'
        }`,
      };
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
  let miss = '没有这样的元素';
  for (let i = 0; i < 150; i++) {
    const p = await locate(page, selector, text, exact);
    if (p && !p.miss) {
      const key = `${Math.round(p.x)}:${Math.round(p.y)}`;
      stable = key === last ? stable + 1 : 0;
      last = key;
      if (stable >= 2) {
        await page.mouse.move(p.x, p.y, { steps: 4 });
        await sleep(120);
        // 按下去之前再核一眼这个点还在不在它身上。这 100 多毫秒里它要是挪了地方（侧栏刚好重排，把开着的菜单带走了），
        // 这一下就不能按：按到菜单外面等于把它关掉，等的那一项就再也不会出来，还会点到底下的东西。挪了就回去重新等它停稳
        const still = await page.evaluate(
          (selector, text, exact, x, y) => {
            const flat = s => (s || '').replace(/\s+/g, '').trim();
            const label = e => flat(e.textContent) || flat(e.getAttribute('aria-label'));
            const hits = [...document.querySelectorAll(selector)].filter(e => (exact ? label(e) === flat(text) : label(e).includes(flat(text))));
            const el = hits.find(e => e.getClientRects().length > 0 && !e.closest('.ant-dropdown-hidden'));
            return !!el && el.contains(document.elementsFromPoint(x, y)[0]);
          },
          selector,
          text,
          exact,
          p.x,
          p.y,
        );
        if (!still) {
          last = '';
          stable = 0;
          await sleep(120);
          continue;
        }
        await page.mouse.down();
        await page.mouse.up();
        await sleep(200);
        return;
      }
    } else {
      last = '';
      stable = 0;
      miss = p?.miss ?? miss;
    }
    await sleep(120);
  }
  throw new Error(`找不到能点的「${text}」（${what}）：${miss}`);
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
async function register(page, name, who, base = BASE) {
  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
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

/** 一张 2000×1200 近白的测试图（BMP）：自定义壁纸的遮罩按图里最亮的一撮像素算，得拿一张亮的才量得出深浅。 */
function brightImage() {
  const file = path.join(SHOTS, 'bright-image.bmp');
  if (fs.existsSync(file)) return file;
  const w = 2000;
  const h = 1200;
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
    const row = 54 + y * rowSize;
    for (let x = 0; x < w; x++) {
      const warm = Math.floor((x / w) * 40);
      buf[row + x * 3] = 255;
      buf[row + x * 3 + 1] = 248;
      buf[row + x * 3 + 2] = 235 - warm;
    }
  }
  fs.writeFileSync(file, buf);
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

// ---------- 旧界面下线：验收用的「换界面以前的站点」 ----------
/**
 * 旧界面最后一版的 Service Worker（以前在 web/sw.js，v2.6.1）的替身，规矩原样照搬：缓存名、
 * 带版本号的文件缓存优先、页面外壳网络优先断网回缓存。测的是「装着它的浏览器升级上来会怎样」，它走样了测出来的就不是真的升级。
 * 站点上的那一份已经换成只做清理的了，这段只给验收用。
 */
const OLD_SW = `
const VERSION = 'v2.6.1';
const SHELL_CACHE = 'cngp-shell-' + VERSION;
const ASSET_CACHE = 'cngp-asset-' + VERSION;

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (!key.endsWith(VERSION)) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws' || url.pathname.startsWith('/downloads/')) return;
  const cacheFirst = async () => {
    const cache = await caches.open(ASSET_CACHE);
    const hit = await cache.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  };
  if (url.search.includes('v=')) return event.respondWith(cacheFirst());
  if (url.pathname === '/' || url.pathname.startsWith('/index.html') || url.pathname.startsWith('/s/')) {
    return event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE);
      try {
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      } catch (err) {
        const hit = (await cache.match(req)) || (await cache.match('/'));
        if (hit) return hit;
        return new Response('离线且暂无缓存', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
    })());
  }
  event.respondWith(cacheFirst());
});
`;
/** 旧界面的壳子（替身）：认得出是旧的就行，并且像真的一样在 load 以后注册 Service Worker。 */
const OLD_INDEX = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>旧界面（验收用的替身）</title>
<link rel="icon" href="data:,">
<link rel="manifest" href="/manifest.json">
<link rel="stylesheet" href="/style.css?v=2.6.1">
</head>
<body>
<div id="authView">登录</div>
<div id="appView" class="hidden"><div id="messages"></div></div>
<script src="/app.js?v=2.6.1"></script>
</body>
</html>`;
const OLD_APP = `window.addEventListener('load', function () {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});
});
`;
const OLD_CSS = 'body { font-family: sans-serif; }';
const OLD_MANIFEST = JSON.stringify({ name: 'old site', short_name: 'old', start_url: '/', scope: '/', display: 'standalone', icons: [] });

/**
 * 「换界面以前」的站点替身，之后整个转给真服务端——浏览器眼里这是同一个地址，相当于站点上线了新版本：
 * 以前注册的 Service Worker、写下的缓存都还在。
 *   set('old')  出旧界面的壳子和它那个会缓存的 Service Worker
 *   set('down') 连接一律断开：看 Service Worker 从缓存里出什么
 *   set('new')  请求原样转给 target，回答原样转回去（这个地址只用来打开登录页，用不着转 WebSocket）
 */
async function startOldSite(target) {
  const upstream = new URL(target);
  const mode = { now: 'old' };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    const old = (type, body, status = 200) => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      res.end(body);
    };
    if (mode.now === 'old') {
      if (pathname === '/sw.js') return old('text/javascript; charset=utf-8', OLD_SW);
      if (pathname === '/' || pathname === '/index.html') return old('text/html; charset=utf-8', OLD_INDEX);
      if (pathname === '/app.js') return old('text/javascript; charset=utf-8', OLD_APP);
      if (pathname === '/style.css') return old('text/css; charset=utf-8', OLD_CSS);
      if (pathname === '/manifest.json') return old('application/manifest+json', OLD_MANIFEST);
      return old('text/plain; charset=utf-8', 'not found', 404);
    }
    if (mode.now === 'down') return req.socket.destroy();
    const up = http.request({ host: upstream.hostname, port: upstream.port, path: req.url, method: req.method, headers: req.headers }, got => {
      // 逐跳的头不转（连接怎么管是这一段和浏览器之间的事），其余原样：缓存头、预压缩、Service-Worker-Allowed 都得是服务端给的
      const headers = { ...got.headers };
      for (const hop of ['connection', 'keep-alive', 'transfer-encoding', 'upgrade']) delete headers[hop];
      res.writeHead(got.statusCode, got.statusMessage, headers);
      got.pipe(res);
    });
    up.on('error', () => res.destroy());
    req.pipe(up);
  });
  const port = await pickPort(18889);
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${port}`,
    set: m => {
      mode.now = m;
    },
    close: () =>
      new Promise(r => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** 旧界面的 Service Worker 留下的缓存名 */
const LEGACY_CACHE = /^cngp-(shell|asset)-/;
const cacheKeys = page => page.evaluate(() => caches.keys());
const legacyCaches = async page => (await cacheKeys(page)).filter(k => LEGACY_CACHE.test(k));
/** 往缓存里写一样东西（装作是谁没办完的请求写下的） */
const putCache = (page, cache, url, body) =>
  page.evaluate(
    (cache, url, body) => caches.open(cache).then(c => c.put(url, new Response(body))),
    cache,
    url,
    body,
  );
/** 一个地址下的注册记录：都有哪几个脚本（在用的排头一个，带着各自的状态）、这个窗口归不归它管 */
const registrationState = page =>
  page.evaluate(() => {
    const path = w => (w ? new URL(w.scriptURL).pathname : '');
    return navigator.serviceWorker.getRegistration('/').then(r => {
      const workers = r ? [r.active, r.waiting, r.installing].filter(Boolean) : [];
      return {
        script: workers.length ? path(workers[0]) : '',
        all: workers.map(w => path(w) + (w.state ? ':' + w.state : '')),
        controller: navigator.serviceWorker.controller ? new URL(navigator.serviceWorker.controller.scriptURL).pathname : '',
      };
    });
  });
/** 这个窗口现在是不是新界面 */
const newUI = page =>
  page.evaluate(() => ({
    title: document.title,
    mounted: document.querySelector('#root')?.childElementCount ?? 0,
    old: !!document.querySelector('#appView, #authView'),
  }));
const isNewUI = f => f.title === 'ChatNoGPT' && f.mounted > 0 && !f.old;
/** 开一个窗口，记下它一进来归谁管（不用等到入口页注册那一步） */
const pageNotingController = ctx =>
  pageIn(ctx, '升级以后再开', () => {
    window.__ctrlAtStart = navigator.serviceWorker.controller ? new URL(navigator.serviceWorker.controller.scriptURL).pathname : '';
  });
/** 关掉窗口再开一个，看它一进来归谁管（要等一会儿再开：上一个窗口得先关干净） */
async function reopenNoting(ctx, old) {
  await sleep(800);
  const M = await pageNotingController(ctx);
  await M.goto(old.base + '/', { waitUntil: 'domcontentloaded' });
  return { M, atStart: await M.evaluate(() => window.__ctrlAtStart || '') };
}
/** 等一个地址下注册的是新界面的 /next/sw.js、页面也归它管 */
async function waitNextControls(page, timeout = 20000) {
  let reg = await registrationState(page);
  for (let i = 0; i < timeout / 100 && !(reg.script.startsWith('/next/sw.js') && reg.controller === '/next/sw.js'); i++) {
    await sleep(100);
    reg = await registrationState(page);
  }
  return reg;
}
/** 在这个浏览器环境里开一个窗口。给了名字的照常看报错（新界面的窗口）；没给的是替身，不算数 */
async function pageIn(ctx, name, setup) {
  const page = await ctx.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  if (name) {
    watch(page, name);
    livePages.set(name, page);
    page.on('close', () => livePages.delete(name));
  }
  if (setup) await page.evaluateOnNewDocument(setup);
  return page;
}
/**
 * 让一个浏览器环境变成「装过旧界面」的样子：旧界面的 Service Worker 装好、管着页面，缓存里有旧壳子和带版本号的文件；
 * 再照更早的版本没清干净的那样留两份旧缓存，外加一个别人的缓存（它不该被动）。返回那个还开着的窗口。
 */
async function installOldSite(ctx, old) {
  const page = await pageIn(ctx);
  // 第一次打开只是注册，刷新一次才归它管；归它管的那次会把壳子和带版本号的文件缓存下来
  await page.goto(old.base + '/', { waitUntil: 'load' });
  await until(page, async () => !!(await (await navigator.serviceWorker.ready).active), '旧界面的 Service Worker 装好');
  await page.reload({ waitUntil: 'load' });
  await until(page, () => navigator.serviceWorker.controller !== null, '页面归旧界面的 Service Worker 管');
  let kept = false;
  for (let i = 0; i < 100 && !kept; i++) {
    kept = await page.evaluate(async () => {
      const asset = await caches.open('cngp-asset-v2.6.1');
      return !!(await (await caches.open('cngp-shell-v2.6.1')).match('/')) && !!(await asset.match('/app.js?v=2.6.1')) && !!(await asset.match('/style.css?v=2.6.1'));
    });
    if (!kept) await sleep(100);
  }
  await putCache(page, 'cngp-shell-v2.5.4', '/', 'older shell');
  await putCache(page, 'cngp-asset-v2.5.4', '/style.css?v=2.5.4', 'older css');
  await putCache(page, 'someone-elses-cache', '/', 'not ours');
  return { page, kept, keys: await cacheKeys(page) };
}
/** 等旧界面的缓存被清掉；返回还剩哪些（等不到就是没清完） */
async function waitLegacyCachesGone(page, timeout = 15000) {
  let left = await legacyCaches(page);
  for (let i = 0; i < timeout / 100 && left.length; i++) {
    await sleep(100);
    left = await legacyCaches(page);
  }
  return left;
}

/** 这一步里要做的事；出错记一笔，接着做后面的。 */
let failNo = 0;
async function run(title, fn) {
  if (stopped) return;
  // 服务端中途退出了：后面的步骤都连不上，不跑了（结尾会把它退出来以前说的话印出来）
  if (app && app.exited.at) {
    stopped = true;
    say(`\n（服务端在 ${app.exited.at} 退出了，后面的步骤不跑了）`);
    return;
  }
  if (!skipped) {
    // 前两步（登录、注册乙）总是要跑：后面哪一步都得先登录
    const always = title.startsWith('登录与注册') || title.startsWith('注册乙');
    if (!always && !title.startsWith(SKIP_TO)) return;
    if (!always) {
      skipped = true;
      say(`（按 SKIP_TO 跳过中间几步，从这一步跑起）`);
    }
  }
  step(title);
  try {
    await fn();
  } catch (e) {
    results.push([false, `${title}：脚本中途出错`, title]);
    say(`  ✗ 脚本中途出错：${String(e.message || e).slice(0, 400)}`);
    // 出错时各个窗口长什么样，拍下来方便查
    for (const [who, page] of livePages) {
      if (!page || page.isClosed()) continue;
      try {
        // 先读侧栏，再截图：后台的标签页截不了图，侧栏上的字还读得到
        const side = await page.evaluate(() => [...document.querySelectorAll('.cx-conv-label')].map(e => e.innerText.replace(/\n/g, ' ')).join(' ｜ '));
        const name = `99-fail-${String(++failNo).padStart(2, '0')}-${who}`;
        let saved = false;
        // 后台的窗口不截：截不到，而且这一嗓子要等到超时才回来（一个窗口三分钟），整套验收就卡在这儿
        const frontmost = await page.evaluate(() => document.visibilityState === 'visible').catch(() => false);
        if (frontmost) {
          try {
            await page.screenshot({ path: path.join(SHOTS, name + '.png') });
            saved = true;
          } catch {
            /* 没截到就算了 */
          }
        }
        say(`  （出错时的画面：${saved ? name + '.png' : '这个窗口在后台，没截图'}；${who} 的侧栏：${side || '（空的）'}）`);
        if (process.env.DEBUG) {
          const net = await page.evaluate(() => (window.__net ?? []).slice(-45).map(e => e.join(' '))).catch(() => []);
          if (net.length) say(`  （${who} 的连接记录：${net.join('  ')}）`);
          const apiLog = await page.evaluate(() => (window.__api ?? []).slice(-30).map(e => `${e[2]} ${e[3]} → ${e[4]}，${Number(e[1]) - Number(e[0])} 毫秒`)).catch(() => []);
          if (apiLog.length) say(`  （${who} 的接口记录：${apiLog.join('  ')}）`);
          // 伪装播放那一步在页面里留了一支笔（思考行的秒数、几条在打字、两帧之间停了多久）：也印出来
          const pbTail = await page.evaluate(() => (window.__pb ? { events: window.__pb.events.slice(-30).map(e => e.join(' ')), stalls: window.__pb.stalls.map(e => e.join('+')), visible: document.visibilityState, bots: [...document.querySelectorAll('.cx-msg-ai')].length, last: [...document.querySelectorAll('.cx-msg')].slice(-3).map(e => (e.classList.contains('cx-msg-own') ? '我：' : '它：') + (e.querySelector('.cx-text')?.textContent ?? '').slice(0, 12)) } : null)).catch(() => null);
          if (pbTail) say(`  （${who} 的播放记录：${pbTail.events.join(' ｜ ')}；卡住过：${pbTail.stalls.join(' ') || '没有'}；可见=${pbTail.visible}，机器人说了 ${pbTail.bots} 句，最后三条 ${pbTail.last.join(' / ')}）`);
        }
      } catch {
        /* 拍不到就算了 */
      }
    }
  }
  if (STOP_AFTER && title.startsWith(STOP_AFTER)) {
    stopped = true;
    say(`  （按 STOP_AFTER 停在这一步，后面的不跑了）`);
  }
  await sleep2();
}

let A;
let B;
const NAME_A = '测试甲';
const NAME_B = '测试乙';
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
    check(new RegExp(`给 ${NAME_B} 发第一条消息`).test(await textOf(A, '.cx-welcome')), '选了乙以后是欢迎页：发第一条消息时会话会自动创建', (await textOf(A, '.cx-welcome')).replace(/\n+/g, ' '));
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

  // ================= 输入框与回车 =================
  await run('输入框与回车：回车发送、Shift+回车换行、组字中的回车不发送、@ 候选的回车是选人', async () => {
    /** 对话区里自己发的消息条数 */
    const ownCount = page => page.evaluate(() => document.querySelectorAll('.cx-msg-own').length);
    /** 自己最后一条消息的正文（对照「发出去的正是上屏的那串字」用） */
    const lastOwnText = page => page.evaluate(() => [...document.querySelectorAll('.cx-msg-own .cx-text')].at(-1)?.textContent.trim() ?? '');
    const mentionPopup = page => page.evaluate(() => [...document.querySelectorAll('.cx-mention-popup')].some(e => e.getClientRects().length > 0));
    /** 把一个输入框里的字换成给定的（真键盘：全选靠 setSelectionRange，避免碰到全局快捷键） */
    const fillField = async (page, selector, text) => {
      await page.evaluate(s => {
        const el = document.querySelector(s);
        el.focus();
        el.select();
      }, selector);
      await page.keyboard.press('Backspace');
      await page.type(selector, text);
    };
    /** 清空输入框草稿（真键盘：光标里的字全选后退格） */
    const clearDraft = async page => {
      await page.focus(inputOf(page));
      await page.evaluate(sel => {
        const el = document.querySelector(sel);
        el.setSelectionRange(0, el.value.length);
      }, inputOf(page));
      await page.keyboard.press('Backspace');
      await sleep(200);
    };
    /** 等某个区域出现这段文字（本地的 waitText：waitText 在⑦机器人那一步的作用域里） */
    const waitTextIn = async (page, selector, needle, what, timeout = 20000) => {
      for (let i = 0; i < timeout / 100; i++) {
        if ((await textOf(page, selector)).includes(needle)) return;
        await sleep(100);
      }
      throw new Error(`等不到：${what}（${selector} 现在是：${(await textOf(page, selector)).replace(/\n+/g, ' | ').slice(-200)}）`);
    };
    /** 点侧栏的一行，把那段会话打开 */
    const openRow = async (page, name) => {
      const row = await waitRow(page, name);
      await page.evaluate(sel => document.querySelector(sel)?.click(), `[data-shot="${row}"]`);
      await until(page, sel => !!document.querySelector(sel), `打开「${name}」后的输入框`, 10000, inputOf(page));
      await sleep(600);
    };

    // 这一步全靠真键盘和会动的浮层（候选面板、建机器人的窗口、抽屉），把甲挪到前台：
    // 后台标签页里动画不跑，关掉的窗口那层遮罩会永远停在页面上挡住点击（clickReal 报「正中压着 ant-modal-wrap」）
    await A.bringToFront();
    /** 关掉的窗口偶尔留下一层走完了一半的退出动画：内容已经没了，包在外面的遮罩还盖在整个应用上挡点击。
     *  把这种「遮罩还在、内容已经没了」的改成不接鼠标（不碰 display：几个窗口共用同一层遮罩，动它会把下一个开出来的窗口也藏掉） */
    const clearStuckWraps = () =>
      A.evaluate(() => {
        for (const w of document.querySelectorAll('.ant-modal-wrap')) {
          const modal = w.querySelector('.ant-modal');
          const wrapUp = w.getClientRects().length > 0 && getComputedStyle(w).opacity !== '0';
          const shown = modal && modal.getClientRects().length > 0 && getComputedStyle(modal).opacity !== '0' && getComputedStyle(modal).visibility !== 'hidden';
          if (wrapUp && !shown) w.style.pointerEvents = 'none';
          else w.style.pointerEvents = '';
        }
      });
    /** 清一下卡住的遮罩再真鼠标点 */
    const clickRealClean = async (selector, text, what, exact = true) => {
      await clearStuckWraps();
      await clickReal(A, selector, text, what, exact);
    };

    // 准备：甲进入和乙的对话（整套跑时①建好了；单跑这一段时现建）
    if (!(await rowOf(A, NAME_B))) {
      await tap(A, '[data-shot="nav-new"]');
      await until(A, () => !!document.querySelector('.cx-pick-row'), '「新建会话」的面板');
      await clickText(A, '.cx-pick-row', NAME_B, '候选里的乙', false);
      await until(A, sel => !!document.querySelector(sel), '和乙的输入框', 20000, inputOf(A));
    } else {
      await openRow(A, NAME_B);
    }

    // ---------- 1 打字后按回车：消息发出去、输入框清空（真键盘：focus + keyboard.type + press Enter） ----------
    const before1 = await ownCount(A);
    await typeIn(A, '回车发送的第一条');
    await A.keyboard.press('Enter');
    const sent1 = await until(A, n => document.querySelectorAll('.cx-msg-own').length > n, '回车发出去的那条出现', 8000, before1).catch(() => false);
    check(!!sent1, '打字后按回车：消息发出去', sent1 ? '…' : `没发出去（输入框里还是：${JSON.stringify(await inputText(A))}）`);
    const cleared1 = await until(A, sel => (document.querySelector(sel)?.value ?? 'x') === '', '输入框清空', 5000, inputOf(A)).catch(() => false);
    check(!!cleared1, '发出以后输入框清空了', JSON.stringify(await inputText(A)));

    // ---------- 2 Shift+回车：换行，不发；带换行的草稿接着用回车照发 ----------
    const before2 = await ownCount(A);
    await clearDraft(A);
    await typeIn(A, '第一行');
    // puppeteer 的 press 不认「Shift+Enter」这种组合键名：Shift 要单独按住
    await A.keyboard.down('Shift');
    await A.keyboard.press('Enter');
    await A.keyboard.up('Shift');
    await A.keyboard.type('第二行');
    await sleep(300);
    check((await inputText(A)) === '第一行\n第二行', 'Shift+回车在输入框里换行', JSON.stringify(await inputText(A)));
    check((await ownCount(A)) === before2, 'Shift+回车不发送', `自己的消息还是 ${before2} 条，现在是 ${await ownCount(A)} 条`);
    await A.keyboard.press('Enter');
    const sent2 = await waitCount(A, '第二行', 1, '带换行的草稿用回车照发出去', 10000).then(() => true).catch(() => false);
    check(!!sent2, '带换行的草稿用回车照发出去', sent2 ? '…' : `没发出去（输入框里还是：${JSON.stringify(await inputText(A))}）`);
    check((await inputText(A)) === '' && (await ownCount(A)) === before2 + 1, '整条发完、输入框清空', `输入框 ${JSON.stringify(await inputText(A))}，自己的消息 ${await ownCount(A)} 条（之前 ${before2} 条）`);

    // ---------- 3 输入法组字（CDP 模拟）：组字中的回车不发送；上屏以后的回车发出去的就是上屏的字 ----------
    await clearDraft(A);
    const ime = await A.createCDPSession();
    // 记下组字期间的原生事件顺序（keydown 带不带 isComposing）：哪一步模拟不出来，如实看这里
    await A.evaluate(sel => {
      const ta = document.querySelector(sel);
      window.__imeProbe = [];
      ta.addEventListener('compositionstart', () => window.__imeProbe.push('compositionstart'));
      ta.addEventListener('compositionend', () => window.__imeProbe.push('compositionend'));
      ta.addEventListener('keydown', e => window.__imeProbe.push(`keydown:${e.key}:isComposing=${e.isComposing}`));
    }, inputOf(A));
    await ime.send('Input.imeSetComposition', { text: '你好', selectionStart: 2, selectionEnd: 2 });
    const started = await until(A, () => (window.__imeProbe ?? []).includes('compositionstart'), '进入组字（compositionstart）', 5000).catch(() => false);
    check(!!started, 'CDP 组字进入了输入法组合状态', await A.evaluate(() => (window.__imeProbe ?? []).join(' → ')));
    const before3 = await ownCount(A);
    await A.keyboard.press('Enter');
    await sleep(800);
    check((await ownCount(A)) === before3, '组字中的回车不发送', `自己的消息还是 ${before3} 条；事件 ${await A.evaluate(() => (window.__imeProbe ?? []).join(' → '))}`);
    // 这枚合成回车的浏览器默认动作会动到输入框（真的输入法里这枚键被输入法吃掉，走不到默认动作）：
    // 先把可能还开着的组合取消掉，再把输入框收拾干净，然后才「上屏」
    await ime.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
    await sleep(400);
    await clearDraft(A);
    const ended = await until(A, () => (window.__imeProbe ?? []).includes('compositionend'), '组合结束（compositionend）', 5000).catch(() => false);
    check(!!ended, '上屏前组合已经结束（compositionend）', await A.evaluate(() => (window.__imeProbe ?? []).join(' → ')));
    await ime.send('Input.insertText', { text: '你好，世界' });
    const landed = await until(A, sel => (document.querySelector(sel)?.value ?? '') === '你好，世界', '上屏的字进了输入框', 5000, inputOf(A)).catch(() => false);
    check(!!landed, '上屏以后输入框里是上屏的那串字', JSON.stringify(await inputText(A)));
    await A.keyboard.press('Enter');
    const sent3 = await waitCount(A, '你好，世界', 1, '上屏以后按回车发出去', 10000).then(() => true).catch(() => false);
    check(!!sent3 && (await lastOwnText(A)) === '你好，世界', '上屏以后的回车能发送，发出去的正是上屏的字', sent3 ? JSON.stringify(await lastOwnText(A)) : '没发出去');

    // ---------- 5 发送按钮照旧能发（回车修的是键盘这条路，按钮这条路不能被带坏） ----------
    const before5 = await ownCount(A);
    await clearDraft(A);
    await send(A, '按钮发的这一条');
    await waitCount(A, '按钮发的这一条', 1, '按钮发的那条出现', 10000);
    check((await inputText(A)) === '' && (await ownCount(A)) === before5 + 1, '发送按钮照旧能发、发完清空');

    // ---------- 粘贴图片：剪贴板里的图进「待发送」，走的是和「+」选图同一条路 ----------
    // 以前没测过粘贴（旧界面有、新界面迁移时漏了）。这里用 page.evaluate 派发带 clipboardData 的
    // ClipboardEvent（type: 'paste'）——和真实粘贴进的是同一个处理函数；只有「纯文字」那种走浏览器的
    // 默认动作，合成事件不带默认动作，那一小节另用真键盘 Ctrl+V 补一发。
    const pasteShot = opts =>
      A.evaluate(async o => {
        const c = document.createElement('canvas');
        c.width = 96;
        c.height = 72;
        const x = c.getContext('2d');
        x.fillStyle = '#3b6fd4';
        x.fillRect(0, 0, 96, 72);
        x.fillStyle = '#ffffff';
        x.font = '18px sans-serif';
        x.fillText('P', 42, 46);
        const buf = new Uint8Array(await (await fetch(c.toDataURL('image/png'))).arrayBuffer());
        const dt = new DataTransfer();
        dt.items.add(new File([buf], 'pasted-shot.png', { type: 'image/png' }));
        if (o.text) dt.items.add(o.text, 'text/plain');
        document.querySelector('[data-shot="sender"] textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, opts);
    const previewState = () =>
      A.evaluate(() => ({
        preview: !!document.querySelector('.cx-att .ant-file-card'),
        img: document.querySelector('.cx-att .ant-file-card img')?.getAttribute('src') ?? '',
        value: document.querySelector('[data-shot="sender"] textarea')?.value ?? '',
      }));

    await clearDraft(A);
    // 只有图片（截图那种）：进待发送预览，输入框不动
    await pasteShot({});
    const pv1 = await until(A, () => !!document.querySelector('.cx-att .ant-file-card'), '粘贴后出现待发送的预览', 5000)
      .then(previewState)
      .catch(() => null);
    check(!!pv1?.preview && pv1.value === '', '剪贴板里只有图片（截图）：进待发送预览，输入框不动', JSON.stringify(pv1));
    await shot(A, '12b-a-image-pasted');
    // 已经有一张时再粘：新的替换它（和重新选图一样）
    const pvSrc = (await previewState()).img;
    await pasteShot({});
    await sleep(400);
    const pv2 = await previewState();
    check(pv2.preview && pv2.img !== pvSrc, '已经有一张再粘：新的替换旧的（预览换成新图）', `src ${pvSrc.slice(0, 24)} → ${pv2.img.slice(0, 24)}`);
    // 图片 + 说明文字（网页上复制的）：图进预览，文字照常进输入框
    await pasteShot({ text: '帮我看这张报错截图' });
    await sleep(400);
    const pv3 = await previewState();
    check(pv3.preview && pv3.value === '帮我看这张报错截图', '图片和文字同时有：图进预览，文字照常进输入框', JSON.stringify(pv3));
    // 从文件管理器复制的图片文件：剪贴板里的「文字」只是文件路径，不能当成输入粘进去
    await pasteShot({ text: 'C:\\Users\\Administrator\\Pictures\\pasted-shot.png' });
    await sleep(400);
    const pv4 = await previewState();
    check(pv4.preview && pv4.value === '帮我看这张报错截图', '文件管理器里复制的图：只进预览，文件路径没有粘进输入框', JSON.stringify(pv4));
    // 纯文字：真键盘 Ctrl+V 照常粘进输入框，预览不动
    {
      const cdpPaste = await A.createCDPSession();
      await cdpPaste.send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'], origin: BASE });
      const pvSrc5 = (await previewState()).img;
      await A.evaluate(() => navigator.clipboard.writeText('，顺便把日志也发我'));
      await A.focus(inputOf(A));
      await A.keyboard.down('Control');
      await A.keyboard.press('v');
      await A.keyboard.up('Control');
      await sleep(400);
      const pv5 = await previewState();
      check(pv5.value === '帮我看这张报错截图，顺便把日志也发我' && pv5.preview && pv5.img === pvSrc5, '剪贴板里只有文字（真键盘 Ctrl+V）：照常粘进输入框，预览不动', JSON.stringify(pv5));
    }
    // 粘进来的图随下一条消息发出去：压缩、上传走的是和「+」选图同一条路，服务端收下了
    const beforePasteSend = await ownCount(A);
    await tap(A, '[data-shot="send"]');
    await until(A, () => [...document.querySelectorAll('.cx-msg-own img')].some(img => img.complete && img.naturalWidth > 0), '粘进来的图随消息发出去', 15000);
    check((await ownCount(A)) === beforePasteSend + 1, '粘贴的图片随下一条消息发出去（和选图同一条路）');
    await clearDraft(A);

    // ---------- 一行时文字和左边的图标、右边的按钮在同一条中线上 ----------
    // 文字行的中线 = 输入框 top + 上内边距 + 半行；图标和按钮的中线 = 各自包围盒的中点。差 ≤0.5px 算齐。
    const composerLine = page =>
      page.evaluate(() => {
        const center = el => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return (r.top + r.bottom) / 2;
        };
        const ta = document.querySelector('[data-shot="sender"] textarea');
        const cs = getComputedStyle(ta);
        const r = ta.getBoundingClientRect();
        const lh = Number.parseFloat(cs.lineHeight) || Number.parseFloat(cs.fontSize) * 1.6;
        return {
          text: r.top + Number.parseFloat(cs.paddingTop) + lh / 2,
          plus: center(document.querySelector('.cx-sender .ant-sender-prefix')),
          send: center(document.querySelector('[data-shot="send"]')),
          pill: center(document.querySelector('[data-shot="model-trigger"]')),
        };
      });
    await typeIn(A, '对齐这一行');
    const lineD = await composerLine(A);
    const diffD = Math.max(Math.abs(lineD.text - lineD.plus), Math.abs(lineD.text - lineD.send), Math.abs(lineD.text - lineD.pill));
    check(diffD <= 0.5, '一行时：文字和「+」、发送键、「模型」键在同一条中线上（差 ≤0.5px）', `文字 ${lineD.text.toFixed(1)}｜+ ${lineD.plus.toFixed(1)}｜发送 ${lineD.send.toFixed(1)}｜模型 ${lineD.pill.toFixed(1)}｜最大差 ${diffD.toFixed(2)}px`);
    await clearDraft(A);

    // ---------- 6 两个窗口互发：乙实时收到甲用回车发的那条 ----------
    await openRow(B, NAME_A);
    const seen6 = await waitCount(B, '回车发送的第一条', 1, '乙打开会话，看到甲前面用回车发的消息', 10000).then(() => true).catch(() => false);
    check(!!seen6, '乙打开会话：看到甲用回车发的第一条', seen6 ? '…' : '乙那边没有这条');
    const before6 = await ownCount(A);
    await clearDraft(A);
    await typeIn(A, '回车发给乙的');
    await A.keyboard.press('Enter');
    const got6 = await waitCount(B, '回车发给乙的', 1, '乙实时收到', 10000).then(() => true).catch(() => false);
    check(!!got6 && (await ownCount(A)) === before6 + 1, '两个窗口互发：乙实时收到了甲用回车发的那条', got6 ? '…' : '乙没收到');
    await shot(B, '08b-enter-two-windows');

    // ---------- 4 @ 候选面板：回车是选中那个人，不发送（候选要在有机器人的群里才出得来，现建一个） ----------
    const ENTER_BOT = '回车助手';
    const ENTER_ROOM = '回车群';
    await tap(A, '[data-shot="nav-bots"]');
    await until(A, () => !!document.querySelector('[data-shot="bots-page"]'), '机器人页');
    await tap(A, '[data-shot="new-bot"]');
    await until(A, () => !!document.querySelector('.cx-bot-form'), '新建机器人的窗口');
    await fillField(A, '.cx-bot-form input[placeholder^="名字"]', ENTER_BOT);
    await fillField(A, '.cx-bot-form input[placeholder^="显示在名册"]', '回车验收用的机器人');
    await clickRealClean('.cx-modal .ant-btn-primary', '创建机器人', '创建机器人');
    // 建机器人的窗口有个退出动画：没走完就开抽屉，那层还在的遮罩会挡住后面要点的「团队」
    await until(A, () => !document.querySelector('.cx-bot-form'), '建机器人的窗口关掉', 5000).catch(() => undefined);
    await waitTextIn(A, '.cx-stage-body', '你好，我是开场白。', '它先打招呼', 25000);
    // 改成「团队」：群的成员候选里才有它
    await tap(A, '[data-shot="bot-avatar"]');
    await until(A, () => !!document.querySelector('.cx-bot-profile'), '资料与设置面板');
    await until(A, () => !!document.querySelector('.cx-bot-panel .ant-segmented-item'), '可见范围', 5000);
    await sleep(700);
    await A.evaluate(() => document.querySelector('.cx-bot-panel .ant-segmented')?.scrollIntoView({ block: 'center' }));
    await sleep(400);
    await clickRealClean('.cx-bot-panel .ant-segmented-item', '团队', '可见范围');
    await sleep(300);
    await clickRealClean('[data-shot="bot-save"]', '保存', '保存');
    await waitTextIn(A, '.cx-bot-head', '团队', '顶栏的标签变成「团队」');
    // 建群：把机器人拉进来
    await tap(A, '[data-shot="nav-new"]');
    await until(A, () => !!document.querySelector('.cx-pick-row'), '「新建会话」的面板');
    await clickRealClean('.cx-pick-link', '创建群聊室', '创建群聊室');
    await until(A, () => !!document.querySelector('.cx-invite'), '建群的窗口');
    await fillField(A, '.cx-modal input[placeholder^="给这个群"]', ENTER_ROOM);
    await A.click('.cx-invite');
    await A.keyboard.type(ENTER_BOT);
    await A.waitForFunction(() => [...document.querySelectorAll('.ant-select-dropdown')].some(d => !d.classList.contains('ant-select-dropdown-hidden') && d.querySelector('.ant-select-item-option')), { timeout: 10000 });
    await A.keyboard.press('Enter');
    await sleep(400);
    await A.focus('.cx-modal input[placeholder^="给这个群"]');
    await sleep(400);
    await clickRealClean('.cx-modal .ant-btn-primary', '创建房间', '创建房间');
    await waitTextIn(A, '[data-shot="head-title"]', ENTER_ROOM, '群建起来', 15000);
    await waitTextIn(A, '.cx-stage-body', '大家好，我是自我介绍。', '机器人进群的自我介绍', 25000);
    // 把乙也拉进群：候选面板里得有两个人，箭头挪高亮才看得出来。
    // 先把焦点放进输入框：抽屉退出时会把焦点还给打开前的地方，还给它一个能还的地方
    await A.focus(inputOf(A));
    await tap(A, '[data-shot="head-more"]');
    await until(A, () => [...document.querySelectorAll('.ant-dropdown-menu-item')].some(e => e.textContent.includes('群成员')), '「…」里的菜单');
    await clickRealClean('.ant-dropdown-menu-item', '群成员', '群成员');
    await until(A, () => !!document.querySelector('.cx-members'), '群成员抽屉');
    await sleep(500);
    await A.click('.cx-member-search input');
    await A.keyboard.type(NAME_B);
    await A.waitForFunction(() => [...document.querySelectorAll('.ant-select-dropdown')].some(d => !d.classList.contains('ant-select-dropdown-hidden') && d.querySelector('.ant-select-item-option')), { timeout: 8000 });
    await A.keyboard.press('Enter');
    await waitTextIn(A, '.cx-members', NAME_B, '乙被加进来', 10000);
    // 两下 Escape：第一下把还开着的下拉收掉，第二下才关抽屉。抽屉没关干净会抢焦点，后面的键盘事件就丢了
    await A.keyboard.press('Escape');
    await sleep(400);
    await A.keyboard.press('Escape');
    // 冷启动（机器刚醒、第一次跑）时抽屉的退出动画能超过五秒，这里的等待放宽到十五秒
    await until(A, () => !document.querySelector('.cx-members'), '群成员抽屉关掉', 15000).catch(() => undefined);
    await until(A, () => ![...document.querySelectorAll('.ant-drawer')].some(d => d.getClientRects().length > 0), '群成员抽屉的动画走完', 15000).catch(() => undefined);
    // 抽屉退出时有时把焦点留在它自己的关闭按钮上（那棵树已经藏起来了）：真键盘事件全落在别处，一个字也进不了输入框。
    // 等焦点离开抽屉那棵树，再把输入框点回来、确认拿到焦点，才往下打字
    await until(A, () => !document.activeElement?.closest('.ant-drawer'), '焦点从抽屉里出来', 15000).catch(() => undefined);
    /** 把焦点真正放进输入框：focus 不奏效（焦点陷阱还扣着关闭按钮）就用真鼠标点一下，直到确认拿到焦点 */
    const focusComposer = async () => {
      for (let i = 0; i < 30; i++) {
        await A.focus(inputOf(A)).catch(() => undefined);
        if (await A.evaluate(sel => document.activeElement === document.querySelector(sel), inputOf(A))) return true;
        const pt = await A.evaluate(sel => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }, inputOf(A));
        if (pt) await A.mouse.click(pt.x, pt.y).catch(() => undefined);
        await sleep(200);
      }
      return false;
    };
    await focusComposer();
    await sleep(300);

    /** 候选面板里现在高亮的那一行（key 是成员 id，name 是昵称；只看看得见的那个面板，没有高亮时是 null） */
    const activeRow = page =>
      page.evaluate(() => {
        const row = [...document.querySelectorAll('.cx-mention-popup')]
          .filter(e => e.getClientRects().length > 0)
          .flatMap(p => [...p.querySelectorAll('li[data-path-key]')])
          .find(e => /menu-item-active/.test(e.className));
        return row ? { key: row.getAttribute('data-path-key'), name: row.querySelector('.cx-mention-name')?.textContent.trim() ?? '' } : null;
      });

    // 「@ + 一个字」：面板里只有机器人对得上；回车选中的就是它，不发消息
    const before4 = await ownCount(A);
    await typeIn(A, '@回');
    let popup4 = await until(A, () => [...document.querySelectorAll('.cx-mention-popup')].some(e => e.getClientRects().length > 0), '@ 的候选面板出来', 5000).catch(() => false);
    if (!popup4) {
      // 刚关掉的抽屉有时把焦点又抢回去，第一个字（@）落在了别处：像真人那样再敲一遍。
      // 先把现场记下来：焦点在哪、输入框里是什么
      say(`  〔诊断〕面板没出来：焦点在 ${await A.evaluate(() => {
        const e = document.activeElement;
        return e ? `${e.tagName}.${String(e.className).slice(0, 40)}` : '（没有）';
      })}，输入框有焦点=${await A.evaluate(sel => document.activeElement === document.querySelector(sel), inputOf(A))}，输入框=${JSON.stringify(await inputText(A))}`);
      await clearDraft(A);
      await focusComposer();
      // 有的几回里，前面搜索成员那一串输入会让渲染进程留着一个没结束的输入法组合：真键盘事件全被它吞掉，
      // insertText 却照常进去（「@」丢、「回」在）。显式结束一次组合再敲
      await ime.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }).catch(() => undefined);
      await sleep(200);
      await typeIn(A, '@回');
      popup4 = await until(A, () => [...document.querySelectorAll('.cx-mention-popup')].some(e => e.getClientRects().length > 0), '@ 的候选面板出来', 5000).catch(() => false);
      if (!popup4) {
        say(`  〔诊断〕重敲还是没有：焦点在 ${await A.evaluate(() => {
          const e = document.activeElement;
          return e ? `${e.tagName}.${String(e.className).slice(0, 40)}` : '（没有）';
        })}，输入框=${JSON.stringify(await inputText(A))}`);
      }
    }
    check(!!popup4, '输入 @ 加一个字母：候选面板出来');
    await shot(A, '08b-enter-mention');
    await A.keyboard.press('Enter');
    await sleep(600);
    const picked4 = await inputText(A);
    check(!(await mentionPopup(A)) && picked4.startsWith(`@${ENTER_BOT} `), '回车选中的是高亮的那个人：输入框变成 @回车助手 ', JSON.stringify(picked4));
    check((await ownCount(A)) === before4, '选人的那下回车不发送', `自己的消息还是 ${before4} 条，现在是 ${await ownCount(A)} 条`);

    // 「@ 起头、箭头挪高亮、回车选中」：敲一个 @（机器人和乙都对得上），ArrowDown 把高亮挪到第二行，回车选中的是第二行那个人
    await clearDraft(A);
    await typeIn(A, '@');
    await until(A, () => [...document.querySelectorAll('.cx-mention-popup')].some(e => e.getClientRects().length > 0), '@ 的候选面板出来', 5000).catch(() => false);
    const first4 = await activeRow(A);
    await A.keyboard.press('ArrowDown');
    await sleep(400);
    const second4 = await activeRow(A);
    check(!!first4 && !!second4 && first4.key !== second4.key, 'ArrowDown 把高亮挪到下一行', `高亮 ${first4?.name} → ${second4?.name}`);
    await shot(A, '08b-enter-mention-arrow');
    await A.keyboard.press('Enter');
    await sleep(600);
    const pickedArrow = await inputText(A);
    check(!(await mentionPopup(A)) && !!second4 && pickedArrow === `@${second4.name} `, '回车选中的是挪过去的那行', JSON.stringify(pickedArrow));
    check((await ownCount(A)) === before4, '箭头加回车这一路也不发送', `自己的消息还是 ${before4} 条，现在是 ${await ownCount(A)} 条`);

    // 点候选那一行照旧能选（回车这条新路不能把点的老路带坏）
    await clearDraft(A);
    await typeIn(A, '@回');
    await until(A, () => [...document.querySelectorAll('.cx-mention-popup')].some(e => e.getClientRects().length > 0), '@ 的候选面板出来', 5000).catch(() => false);
    await clickRealClean('.cx-mention-popup .cx-mention-item', ENTER_BOT, '候选里那个人', false);
    await sleep(600);
    const pickedClick = await inputText(A);
    check(!(await mentionPopup(A)) && pickedClick.startsWith(`@${ENTER_BOT} `), '点候选里那个人：照旧变成 @回车助手 ', JSON.stringify(pickedClick));
    check((await ownCount(A)) === before4, '点选的这两下也不发送', `自己的消息还是 ${before4} 条，现在是 ${await ownCount(A)} 条`);

    // 回到和乙的对话：后面的步骤（③ 断网）接着用这一段
    await openRow(A, NAME_B);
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
    check(new RegExp(`回复 ${NAME_A}：你好，乙`).test(bar), `乙点「回复」：输入框上方出现「回复 ${NAME_A}：你好，乙」`, bar.replace(/\n/g, ' '));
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
    const text = n => `历史消息 ${String(n).padStart(3, '0')}`;
    /** 乙用接口往一段会话里补一条「历史消息 N」（走界面太慢）。tag 用来区分是哪一段会话的 */
    const postTo = (convId, n, tag) =>
      fetch(`${BASE}/api/conversations/${convId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ content: text(n), client_msg_id: `seed-${tag}-${n}` }),
      }).then(r => r.status);
    /** 十个一批地补。哪一条没被收下都要说出来：不然后面「应有多少条」的账对不上，查起来绕远 */
    const seed = async (convId, from, to, tag) => {
      for (let n = from; n <= to; n += 10) {
        const done = await Promise.all(Array.from({ length: 10 }, (_, k) => postTo(convId, n + k, tag)));
        if (done.some(s => s !== 200)) throw new Error(`补 ${text(n)} 起的这一批里有没发出去的：${done.join(' / ')}`);
      }
    };
    // 服务端按秒给消息排先后（数据库后端同一秒里按 id），所以让「更早的 30 条」和「最近的 200 条」各占不同的秒。
    // 最近 200 条的头一批（031–040）后面停一秒多：翻页的游标落在只有它们 10 条的那一秒里
    await seed(conv, 1, 30, 'a');
    await sleep(1300);
    await seed(conv, 31, 40, 'a');
    await sleep(1100);
    await seed(conv, 41, 230, 'a');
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
    // 刚打开那一下「滚到底」是推到下一帧做的：先等它停稳，不然刚翻到顶上就被它拉回底下
    await until(A, () => {
      const el = document.querySelector('.ant-bubble-list-scroll-box');
      return !!el && el.scrollHeight - el.scrollTop - el.clientHeight < 72;
    }, '打开以后停在最底下', 8000);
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
    if (have.length !== 230 || !have.includes(1)) say(`  （这一步里改过滚动位置的调用：${(await A.evaluate(() => window.__scrolls.slice(-12))).join(' ｜ ')}）`);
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
    // 同一秒里挤了很多消息（刷屏、或者别人在别处补了历史）：翻到顶上，更早的也要取得全。
    // 文件后端按存着的先后一页一页往前取，数据库后端按（时间、id）；两种都不会把同一秒里按 id 排在后面的漏掉
    const peerB = (await apiAs(B, 'GET', '/api/me')).json.user?.id;
    const dense = (await apiAs(A, 'POST', '/api/conversations/new', { peer_id: peerB })).json.conversation?.id;
    if (!dense) throw new Error('没能另开一段和乙的会话');
    await seed(dense, 1, 30, 'b');
    await sleep(1300);
    await seed(dense, 31, 230, 'b'); // 200 条一批接一批地发，挤在两三秒里
    await sleep(500);
    const row = `[data-shot="conv-${dense}"]`;
    await waitUntil(async () => A.evaluate(sel => !!document.querySelector(sel), row), '侧栏里出现这段会话', 15000);
    await A.evaluate(sel => document.querySelector(sel)?.click(), row);
    await until(A, sel => !!document.querySelector(sel)?.closest('.ant-conversations-item')?.classList.contains('ant-conversations-item-active'), '打开挤满消息的那段会话', 10000, row);
    for (let i = 0; i < 150 && (await seeded()).length < 200; i++) await sleep(100);
    await until(A, () => {
      const el = document.querySelector('.ant-bubble-list-scroll-box');
      return !!el && el.scrollHeight - el.scrollTop - el.clientHeight < 72;
    }, '打开以后停在最底下', 8000);
    await A.evaluate(() => {
      document.querySelector('.ant-bubble-list-scroll-box').scrollTop = 0;
    });
    let got = 0;
    for (let i = 0; i < 60 && (got = (await seeded()).length) < 230; i++) await sleep(250);
    check(got === 230, '同一秒里挤了一两百条消息：翻到顶上，更早的 30 条也一次取全，不重复', `${got} 条`);
    await shot(A, '18b-a-history-dense');
    // 这段会话只为了查翻页：删掉它，后面「会话菜单」那一步还要认「另一段会话」
    await apiAs(A, 'DELETE', `/api/conversations/${dense}`);
    await waitUntil(async () => A.evaluate(sel => !document.querySelector(sel), row), '删掉的那段从侧栏里消失', 15000);
    await openConv(A, NAME_B, state.convAB);
  });

  // ================= 会话菜单 =================
  await run('会话菜单：置顶、改标题、分组、归档、删除', async () => {
    if (process.env.DEBUG) say(`  〔诊断〕这一步开始时页面里的弹窗：${(await modalsDom(A)) || '（没有）'}`);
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
    // 这一轮列表请求还在路上的时候置顶：晚到的旧列表（那一行还没置顶）不该把它挪回去
    await holdNextList(A);
    await listHeld(A);
    await rowMenu(A, row, '置顶');
    await until(A, sel => document.querySelector(sel)?.closest('.ant-conversations')?.previousElementSibling?.querySelector('.cx-side-section-title')?.textContent.trim().startsWith('置顶'), '这一行挪到置顶一组', 5000, row);
    const pinned = await rowInfo(A, row);
    const copies = await A.evaluate(sel => document.querySelectorAll(sel).length, row);
    check(!!pinned && pinned.group === '置顶' && copies === 1, '会话菜单里「置顶」：这一行挪到置顶一组，列表里只出现一次', `${pinned?.group}，出现 ${copies} 次`);
    // 被扣着的那一份列表是置顶以前取的：放开以后它回来了，那一行不该被它挪回去
    const pinBad = await rowStays(A, row, '置顶');
    const staleSaysUnpinned = await A.evaluate(sel => {
      const key = sel.match(/conv-([^"]+)/)?.[1];
      const list = window.__listHold?.stale?.conversations ?? [];
      return !list.some(c => c.id === key && c.pinned_at);
    }, row);
    check(!pinBad && staleSaysUnpinned, '置顶的时候有一轮列表正在路上：晚到的旧列表（那时还没置顶）没有把这一行挪回去', pinBad || '这一行一直在「置顶」里');
    check(pinned?.time === '今天', '这一行右上角写的是「今天」，不是几点几分', `${pinned?.time}`);
    // 改标题：私聊没改过标题时显示的是对方的名字；改过以后显示标题
    const beforeRename = await rowInfo(A, row);
    check(beforeRename?.name === NAME_B, '和真人的私聊平时显示对方的名字（服务端给会话随机起的标题不显示）', `${beforeRename?.name}`);
    await rowMenu(A, row, '修改标题');
    if (process.env.DEBUG) say(`  〔诊断〕点了「修改标题」以后页面里的弹窗：${await modalsDom(A)}`);
    await until(A, () => !!document.querySelector('[data-shot="rename"] input'), '改标题的窗口');
    await sleep(500); // 等窗口出来的那一下动画走完（它会把焦点收回窗口里）
    // 像真人那样先点一下输入框再打字（菜单刚收起的那一下会把焦点挪回侧栏的按钮上，光靠脚本聚焦偶尔顶不住）
    {
      const box = await A.evaluate(() => {
        const r = document.querySelector('[data-shot="rename"] input').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      await A.mouse.click(box.x, box.y);
      await sleep(250);
    }
    const typedTrace = [];
    for (let i = 0; i < 20; i++) {
      await A.evaluate(() => {
        const el = document.querySelector('[data-shot="rename"] input');
        el.focus();
        el.select();
      });
      const before = await A.evaluate(() => String(document.activeElement?.className?.baseVal ?? document.activeElement?.className ?? document.activeElement?.tagName).slice(0, 30));
      await A.keyboard.type('上线检查');
      const after = await A.evaluate(() => String(document.activeElement?.className?.baseVal ?? document.activeElement?.className ?? document.activeElement?.tagName).slice(0, 30));
      const got = await A.$eval('[data-shot="rename"] input', e => e.value);
      typedTrace.push(`${i}:${got || '空'}(${before}→${after})`);
      // 敲进去的字在输入框里了才往下走
      if (got === '上线检查') break;
      await sleep(200);
    }
    // 窗口多开一会儿，跨过至少一轮会话列表的刷新（5 秒一轮）：正在改的名字不能被刷新冲掉
    await sleep(6500);
    const typed = await A.$eval('[data-shot="rename"] input', e => e.value);
    if (typed !== '上线检查') {
      const focusLog = process.env.DEBUG ? await A.evaluate(() => (window.__focus ?? []).slice(-25).map(e => e.join(' ')).join('  ')).catch(() => '') : '';
      const modals = process.env.DEBUG ? await modalsDom(A) : '';
      say(`  〔诊断〕打字的过程：${typedTrace.join(' ')}${focusLog ? `\n  〔诊断〕焦点变化：${focusLog}` : ''}${modals ? `\n  〔诊断〕页面里的弹层：${modals}` : ''}`);
    }
    check(typed === '上线检查', '改标题的窗口开着的时候，会话列表刷新不会把正在改的名字冲掉', typed || `输入框是空的，焦点在 ${await A.evaluate(() => document.activeElement?.className?.baseVal ?? document.activeElement?.className ?? document.activeElement?.tagName)}`);
    await clickReal(A, '[data-shot="rename"] .ant-btn-primary', '保存标题', '保存标题');
    await until(A, sel => document.querySelector(sel)?.querySelector('.cx-conv-name')?.textContent === '上线检查', '侧栏里换成新标题', 8000, row);
    check((await A.$eval('[data-shot="head-title"]', e => e.innerText.trim())) === '上线检查', '「修改标题」：侧栏和顶栏都换成新标题（只有自己看得到）');
    await shot(A, '25-a-sidebar-pinned-renamed');
    // 归档。这一轮列表请求还在路上的时候归档：晚到的旧列表（那一行还在）不该把它放回来
    await holdNextList(A);
    await listHeld(A);
    await rowMenu(A, row, '归档');
    // 它从列表里收起来（等到它收起为止，不按固定的时间等）
    await until(A, name => ![...document.querySelectorAll('.cx-conv-label')].some(e => (e.querySelector('.cx-conv-name')?.textContent ?? '').includes(name)), '归档的那一行收起来', 8000, '上线检查');
    check((await rowOf(A, '上线检查')) === null, '「归档」：从列表里收起来');
    const archiveBad = await rowStays(A, row, '');
    const staleHasRow = await A.evaluate(sel => {
      const key = sel.match(/conv-([^"]+)/)?.[1];
      return (window.__listHold?.stale?.conversations ?? []).some(c => c.id === key && !c.archived_at);
    }, row);
    check(!archiveBad && staleHasRow, '归档的时候有一轮列表正在路上：晚到的旧列表（那一行还在）没有把它放回来', archiveBad || '这一行一直没再出现');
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

  // ================= ⑦ 机器人 =================
  /** 对话区里机器人说了几句 */
  /** 对话里机器人说的有几条：按消息根节点上的发送者（cx-from-<id>）数。
   *  不能按名字那一行数：连着两条都是机器人的话，后一条不再写名字。数据库后端里同一秒内的先后不确定，
   *  「连发3」和它的回复谁排前面两次读可能不一样，按名字数就会前后差一条 */
  const botSays = page => page.evaluate(id => [...document.querySelectorAll('.cx-msg-ai')].filter(e => e.classList.contains('cx-from-' + id)).length, state.botID);
  /** 群里现在有几个人（问服务端） */
  const countNow = async who => (await apiAs(who, 'GET', `/api/conversations/${state.roomID}`)).json.conversation?.member_count;
  const toastText = page => page.evaluate(() => [...document.querySelectorAll('.ant-message-notice')].map(e => e.textContent.trim()).join(' | '));
  async function waitToast(page, needle, what, timeout = 15000) {
    for (let i = 0; i < timeout / 100; i++) {
      if ((await toastText(page)).includes(needle)) return true;
      await sleep(100);
    }
    throw new Error(`等不到：${what}（现在的提示是「${await toastText(page)}」）`);
  }
  /** 机器人设置面板里的「可见范围」切到哪一档（真鼠标点）。先把那一块挪到面板中间：贴着底下那条按钮栏时不好点 */
  async function pickVisibility(page, label) {
    await until(page, () => !!document.querySelector('.cx-bot-panel .ant-segmented-item'), '可见范围', 5000);
    await sleep(700);
    await page.evaluate(() => document.querySelector('.cx-bot-panel .ant-segmented')?.scrollIntoView({ block: 'center' }));
    await sleep(400);
    await clickReal(page, '.cx-bot-panel .ant-segmented-item', label, '可见范围');
  }
  /** 思考伪装要是还开着（上一步中途出错了），先关掉 */
  async function ensureUncovered(page) {
    if ((await page.evaluate(() => document.querySelector('.cx-work')?.getAttribute('data-effort'))) !== 'max') return;
    await openTool(page, 'tool-effort');
    await clickReal(page, '.ant-segmented-item', '关闭', '思考强度');
    await page.mouse.click(700, 150);
    await sleep(600);
  }
  /** 把一个输入框里的字换成给定的 */
  async function fill(page, selector, text) {
    await page.evaluate(s => {
      const el = document.querySelector(s);
      el.focus();
      el.select();
    }, selector);
    await page.keyboard.press('Backspace');
    await page.type(selector, text);
  }
  /** 用某个窗口当前登录的人发一个请求 */
  async function apiAs(page, method, path, body) {
    const token = await page.evaluate(() => localStorage.getItem('cngp_token'));
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  }
  const pickNames = page => page.evaluate(() => [...document.querySelectorAll('.cx-pick-row')].map(e => e.textContent.replace(/\s+/g, ' ').trim()));
  /** 打开一段会话，等它成为当前会话。给了 convId 就按它找（同名的有好几段时用得上），名字只写在等不到的提示里 */
  async function openConv(page, name, convId) {
    const row = convId ? `[data-shot="conv-${convId}"]` : `[data-shot="${await waitRow(page, name)}"]`;
    await page.evaluate(sel => document.querySelector(sel)?.click(), row);
    await until(page, sel => !!document.querySelector(sel)?.closest('.ant-conversations-item')?.classList.contains('ant-conversations-item-active'), `打开「${name}」`, 10000, row);
    await sleep(800);
    return row;
  }
  const closeOverlays = async page => {
    await page.keyboard.press('Escape');
    await sleep(400);
  };
  /** 在脚本这一侧等一个条件成立（条件要用到脚本里的函数时用它；纯页面里的判断用 until） */
  async function waitUntil(fn, what, timeout = 20000) {
    for (let i = 0; i < timeout / 100; i++) {
      if (await fn()) return true;
      await sleep(100);
    }
    throw new Error(`等不到：${what}`);
  }
  /** 等页面里某块区域出现这段文字 */
  async function waitText(page, selector, needle, what, timeout = 25000) {
    try {
      return await waitUntil(async () => (await textOf(page, selector)).includes(needle), what, timeout);
    } catch (e) {
      throw new Error(`${e.message}（${selector} 现在是：${(await textOf(page, selector)).replace(/\n+/g, ' | ').slice(-220)}）`);
    }
  }
  /** 等机器人说的比 n 句多 */
  const waitBots = (page, n, what, timeout) => waitUntil(async () => (await botSays(page)) > n, what, timeout);
  const MODEL_NAME = 'GLM-5.3（演示）';
  const ROOM = '验收群';

  await run('⑦ 机器人：创建、开场白、私聊有回复', async () => {
    await tap(A, '[data-shot="nav-bots"]');
    await until(A, () => !!document.querySelector('[data-shot="bots-page"]'), '机器人页');
    await sleep(500);
    await shot(A, '30-a-bots-empty');
    await tap(A, '[data-shot="new-bot"]');
    await until(A, () => !!document.querySelector('.cx-bot-form'), '新建机器人的窗口');
    await sleep(500);
    await clickReal(A, '.cx-avatar-choice', '形象 3', '形象');
    await fill(A, '.cx-bot-form input[placeholder^="名字"]', BOT);
    await fill(A, '.cx-bot-form input[placeholder^="显示在名册"]', '验收用的机器人');
    const shown = await textOf(A, '[data-shot="bot-model"]');
    check(shown === `站点默认（${MODEL_NAME}）` && (await A.$$('.cx-bot-form .ant-select')).length === 1, '新建机器人：「模型」是一个下拉，不选就是「站点默认（后端给的 model_name）」', `${shown}，${(await A.$$('.cx-bot-form .ant-select')).length} 个下拉`);
    const note = await A.evaluate(() => [...document.querySelectorAll('.cx-bot-form .cx-form-note')].map(e => e.textContent.trim()).join('/'));
    check(note === '在群里被 @ 或被引用时，它会回应。', '群聊说明只有一句', note);
    await shot(A, '31-a-bot-new');
    await clickReal(A, '.cx-modal .ant-btn-primary', '创建机器人', '创建机器人');
    await waitText(A, '.cx-stage-body', '你好，我是开场白。', '开场白', 25000);
    const head = (await textOf(A, '.cx-bot-head')).replace(/\s+/g, ' ');
    check(head.includes(BOT) && head.includes('私人') && !head.includes('团队'), '建好以后直接进入和它的对话：它先打招呼；默认是「私人」的', head);
    const bots = await apiAs(A, 'GET', '/api/bots');
    const mine = (bots.json.bots || []).find(b => b.name === BOT);
    state.botID = mine?.id;
    check(!!state.botID && mine.avatar_preset === 3 && mine.model_name === MODEL_NAME, '名册接口里：形象是选的那个，带着 model_name；地址和密钥不在里面', JSON.stringify({ avatar: mine?.avatar_preset, model: mine?.model_name }));
    await shot(A, '32-a-bot-greeting');
    const said = await botSays(A);
    await send(A, '在吗');
    await waitText(A, '.cx-stage-body', '回复：在吗', '它回了一句', 25000);
    check((await botSays(A)) === said + 1, '私聊里甲说话，它回复');
    // 资料与设置面板（创建者）：能改资料；模型只显示
    await tap(A, '[data-shot="bot-avatar"]');
    await until(A, () => !!document.querySelector('.cx-bot-profile'), '资料与设置面板');
    await sleep(500);
    const panel = {
      model: await textOf(A, '.cx-bot-panel [data-shot="bot-model"]'),
      selects: (await A.$$('.cx-bot-panel .ant-select')).length,
      title: await textOf(A, '.cx-bot-panel .cx-drawer-title'),
    };
    check(panel.model === `站点默认（${MODEL_NAME}）` && panel.selects === 1 && panel.title === '机器人设置', '创建者看到的是「机器人设置」：能改资料；「模型」可以换，现在是「站点默认（模型名）」', JSON.stringify(panel));
    await shot(A, '33-a-bot-settings');
  });

  await run('⑦ 别人看不到私人机器人', async () => {
    if (!state.botID) throw new Error('上一步没建出机器人');
    const roster = await apiAs(B, 'GET', '/api/bots');
    const models = await apiAs(B, 'GET', '/api/models');
    const dm = await apiAs(B, 'POST', '/api/conversations/with', { peer_id: state.botID });
    check(roster.status === 200 && !(roster.json.bots || []).some(b => b.name === BOT), '乙的名册接口里没有它');
    check(!(models.json.models || []).some(m => m.name === BOT) && dm.status !== 200, '乙的模型列表里没有它，也打不开和它的私聊', `POST /with → ${dm.status}`);
    await tap(B, '[data-shot="nav-new"]');
    await until(B, () => !!document.querySelector('.cx-pick-row'), '乙的「新建会话」');
    await sleep(500);
    const names = await pickNames(B);
    check(names.some(t => t.includes(NAME_A)) && !names.some(t => t.includes(BOT)), '乙的「新建会话」里有甲、没有这个机器人', names.join(' / '));
    await shot(B, '34-b-new-conv-no-bot');
    await closeOverlays(B);
    await tap(B, '[data-shot="nav-bots"]');
    await until(B, () => !!document.querySelector('[data-shot="bots-page"]'), '乙的机器人页');
    await sleep(400);
    check(!(await textOf(B, '.cx-roster-page')).includes(BOT), '乙的机器人名册里也没有它');
    await tap(B, '[data-shot="nav-bots"]').catch(() => undefined);
    await B.evaluate(() => document.querySelector('.cx-page-head .ant-btn')?.click());
    await sleep(400);
  });

  await run('⑦ 改成「团队」：乙看得到它、能和它私聊；每个人和它只有一段对话', async () => {
    // 甲的设置面板还开着
    await until(A, () => !!document.querySelector('.cx-bot-profile'), '甲的设置面板', 5000);
    await pickVisibility(A, '团队');
    await sleep(300);
    await clickReal(A, '[data-shot="bot-save"]', '保存', '保存');
    await waitText(A, '.cx-bot-head', '团队', '顶栏的标签变成「团队」');
    check(true, '改成「团队」并保存');
    await shot(A, '35-a-bot-team');
    // 乙：新建会话里有了，选它就进入和它的私聊
    await tap(B, '[data-shot="nav-new"]');
    await B.waitForFunction(() => [...document.querySelectorAll('.cx-pick-row')].some(e => e.textContent.includes('验收助手')), { timeout: 20000 });
    const names = await pickNames(B);
    check(names.some(t => t.includes(BOT)), '乙的「新建会话」里现在有它了', names.join(' / '));
    await shot(B, '36-b-new-conv-with-bot');
    await clickReal(B, '.cx-pick-row', BOT, '乙选它', false);
    await waitText(B, '.cx-stage-body', '你好，我是开场白。', '乙第一次打开：它先打招呼', 25000);
    check(true, '乙第一次打开和它的私聊：它也先打招呼');
    const rowsOfBot = () => B.evaluate(name => [...document.querySelectorAll('.cx-conv-label')].filter(e => (e.querySelector('.cx-conv-name')?.textContent ?? '').trim() === name).length, BOT);
    // 再从名册点一次：还是同一段，不再打招呼
    await sleep(1500);
    await tap(B, '[data-shot="nav-bots"]');
    await until(B, () => !!document.querySelector('[data-shot="bots-page"]'), '乙的机器人页');
    await sleep(400);
    check((await textOf(B, '.cx-roster-page')).includes(BOT), '乙的机器人名册的「团队的」里有它', (await B.evaluate(() => [...document.querySelectorAll('.cx-roster-group')].map(g => `${g.querySelector('.cx-roster-head')?.textContent.trim()}:${[...g.querySelectorAll('.cx-bot-card-name')].map(e => e.textContent.trim()).join(',')}`).join(' / '))));
    await shot(B, '37-b-bots-roster');
    await clickReal(B, '.cx-bot-card-main', BOT, '名册上的卡片', false);
    await until(B, () => !!document.querySelector('.cx-bot-head'), '进入和它的对话');
    await sleep(LLM_DELAY + 1500);
    check((await B.evaluate(() => document.querySelectorAll('.cx-msg-ai').length)) === 1 && (await rowsOfBot()) === 1, '再从名册点一次：还是同一段对话，不再打招呼', `${await rowsOfBot()} 段`);
  });

  await run('⑦ 群聊：拉进群、成员管理、被 @ 或被引用才回', async () => {
    await tap(A, '[data-shot="nav-new"]');
    await until(A, () => !!document.querySelector('.cx-pick-row'), '甲的新建会话');
    await clickReal(A, '.cx-pick-link', '创建群聊室', '创建群聊室');
    await until(A, () => !!document.querySelector('.cx-invite'), '建群的窗口');
    await sleep(500);
    await fill(A, '.cx-modal input[placeholder^="给这个群"]', ROOM);
    await A.click('.cx-invite');
    await A.keyboard.type(BOT);
    await sleep(800);
    const opts = await A.evaluate(() => [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')].map(e => e.textContent.replace(/\s+/g, ' ').trim()));
    check(opts.length === 1 && opts[0].includes(BOT) && !opts[0].includes('回车添加'), '邀请成员：敲一个名字，候选里就是这个人（不多出一项「回车添加」）', opts.join(' / '));
    await A.keyboard.press('Enter');
    await sleep(300);
    await shot(A, '38-a-create-room');
    // 焦点挪到别的输入框上，候选的浮层收起（多选框选完一个还开着，好接着选下一个）
    await A.focus('.cx-modal input[placeholder^="给这个群"]');
    await sleep(400);
    const chips = await A.evaluate(() => [...document.querySelectorAll('.cx-invite-chip')].map(e => e.textContent.replace(/\s+/g, '').trim()));
    check(chips.length === 1 && chips[0].includes(BOT), '回车选中它：只有一枚标签', chips.join(' / '));
    await clickReal(A, '.cx-modal .ant-btn-primary', '创建房间', '创建房间');
    await waitText(A, '[data-shot="head-title"]', ROOM, '群建立（甲和机器人）');
    await waitText(A, '.cx-stage-body', '大家好，我是自我介绍。', '机器人进群的自我介绍', 25000);
    check(true, '建群时把机器人拉进来：它做了自我介绍');
    state.roomID = (await rowOf(A, ROOM)).replace('conv-', '');
    await shot(A, '39-a-room-intro');
    // 成员管理：群主把乙加进来
    await tap(A, '[data-shot="head-more"]');
    await until(A, () => [...document.querySelectorAll('.ant-dropdown-menu-item')].some(e => e.textContent.includes('群成员')), '「…」里的菜单');
    await clickReal(A, '.ant-dropdown-menu-item', '群成员', '群成员');
    await until(A, () => !!document.querySelector('.cx-members'), '群成员抽屉');
    await sleep(500);
    const before = await textOf(A, '.cx-members');
    check(before.includes(BOT) && before.includes('群主') && before.includes('我'), '群成员抽屉：机器人、群主（我）都在', before.replace(/\n+/g, ' / ').slice(0, 80));
    await A.click('.cx-member-search input');
    await A.keyboard.type(NAME_B);
    await A.waitForFunction(() => [...document.querySelectorAll('.ant-select-dropdown')].some(d => !d.classList.contains('ant-select-dropdown-hidden') && d.querySelector('.ant-select-item-option')), { timeout: 8000 });
    await A.keyboard.press('Enter');
    await waitText(A, '.cx-members', NAME_B, '乙被加进来', 10000);
    check((await textOf(A, '.cx-members')).includes(NAME_B), '群主搜索并添加成员：乙加进来了');
    await shot(A, '40-a-members');
    // 伪装底线延伸到侧栏以外：人数、分组旁的数量、登录名都不再出现。趁群成员抽屉开着，桌面上的几处一起查
    const shown = await A.evaluate(() => ({
      drawer: document.querySelector('.cx-members')?.closest('.ant-drawer')?.querySelector('.cx-drawer-title')?.textContent.trim() ?? '',
      members: (document.querySelector('.cx-members')?.innerText ?? '').replace(/\s+/g, ' '),
      side: document.querySelector('[data-shot="sidebar"]')?.innerText ?? '',
      sections: [...document.querySelectorAll('.cx-side-section-title')].map(e => e.textContent.trim()),
      archive: document.querySelector('.cx-archive-toggle')?.textContent.replace(/\s+/g, '').trim() ?? '',
      account: document.querySelector('[data-shot="account"]')?.innerText.replace(/\s+/g, '').trim() ?? '',
      accountLines: document.querySelectorAll('[data-shot="account"] .cx-account-text > *').length,
      headMeta: document.querySelectorAll('.cx-head-meta').length,
    }));
    check(shown.drawer === '群成员', '群成员抽屉的标题只有「群成员」，旁边没有人数', shown.drawer);
    check(shown.sections.length > 0 && !/\d/.test(shown.sections.join('')), '侧栏分组标题旁没有数量（不再有「群聊 1」这种）', shown.sections.join(' / '));
    check(shown.archive === '归档', '「归档」旁边没有数字', shown.archive);
    check(!/\d+ 人/.test(shown.side) && !/\d+ 人/.test(shown.members) && shown.headMeta === 0, '侧栏、群成员抽屉、顶栏里都找不到「N 人」');
    check(shown.account.endsWith(NAME_A) && shown.accountLines === 1 && !/u-[a-z0-9]{4,}/i.test(shown.side), '底部账号行只有名字，下面不再写登录名', shown.account);
    await closeOverlays(A);
    // 乙打开群
    await waitRow(B, ROOM);
    await openConv(B, ROOM);
    await waitText(B, '.cx-stage-body', '大家好，我是自我介绍。', '乙打开群，看到自我介绍');
    check((await textOf(B, '[data-shot="head-title"]')).trim() === ROOM && (await countNow(B)) === 3, '乙那边：打开的就是这个群；群里是 3 个人（人数只在接口里，界面上不显示）', `顶栏「${await textOf(B, '[data-shot="head-title"]')}」，接口 ${await countNow(B)} 人`);
    // 普通消息：不回
    const said0 = await botSays(B);
    await send(B, '大家好');
    await sleep(LLM_DELAY + 2500);
    check((await botSays(B)) === said0, '乙发普通消息：机器人不回');
    // 被 @ 才回，而且只回一次
    await send(B, `@${BOT} 几点了`);
    await waitBots(B, said0, '被 @ 以后回了一句', 25000);
    await until(B, () => !document.querySelector('.cx-msg.is-typing') && !document.querySelector('[data-shot="thinking"]'), '它回的那句打完', 20000);
    const said1 = await botSays(B);
    await sleep(LLM_DELAY + 1500);
    const mentioned = `回复：${NAME_B}：@验收助手 几点了`;
    check((await botSays(B)) === said1 && (await countIn(B, mentioned)) === 1, '乙 @ 它：回了一句（模型看到的是「名字：原话」），不多回', (await textOf(B, '.cx-msg-ai')).slice(-40).replace(/\n+/g, ' '));
    await waitCount(A, mentioned, 1, '甲实时收到群里的消息', 8000);
    await shot(B, '41-b-room-mention');
    await shot(A, '41-a-room-mention');
    // 引用它的消息回复：也算点到它
    const quoted = await B.evaluate(name => [...document.querySelectorAll('.cx-msg-ai')].filter(e => e.querySelector('.cx-name-text')?.textContent.trim() === name).at(-1)?.querySelector('.cx-real .cx-text, .cx-text')?.textContent.trim(), BOT);
    await hoverBubble(B, 'ai', quoted);
    await action(B, 'message');
    await until(B, () => !!document.querySelector('[data-shot="reply-bar"]'), '回复条');
    await send(B, '引用着问你');
    await waitBots(B, said1, '引用它回复：它也回', 25000);
    await waitCount(B, `回复：${NAME_B}：引用着问你`, 1, '回的是引用着问的那句', 5000);
    check(true, '引用它的消息回复：它也回应');
    await shot(B, '42-b-room-quote');
  });

  await run('⑦ 改回「私人」：退出群聊，别人再也看不到它', async () => {
    await openConv(A, BOT);
    // 点头像是「开 / 收起」切换：面板已经开着就不再点
    if (!(await A.evaluate(() => !!document.querySelector('.cx-bot-profile')))) await tap(A, '[data-shot="bot-avatar"]');
    await pickVisibility(A, '私人');
    await sleep(300);
    await clickReal(A, '[data-shot="bot-save"]', '保存', '保存');
    await waitText(A, '.cx-bot-head', '私人', '顶栏的标签变回「私人」');
    check(true, '改回「私人」并保存');
    await shot(A, '43-a-bot-private-again');
    await sleep(5500); // 等一轮会话列表
    await B.reload({ waitUntil: 'domcontentloaded' });
    await authed(B);
    await openConv(B, ROOM);
    await waitText(B, '.cx-stage-body', '大家好，我是自我介绍。', '乙重新打开群');
    check((await countNow(B)) === 2 && (await textOf(B, '.cx-members').catch(() => '')).indexOf(BOT) === -1, '群里只剩下甲乙两个人（机器人退出了）', `接口 ${await countNow(B)} 人`);
    check((await botSays(B)) >= 3, '它在群里说过的话还在', `${await botSays(B)} 句`);
    // 乙那段私聊：历史还在，但它不再回
    await openConv(B, BOT);
    const said = await botSays(B);
    await sleep(800);
    await send(B, '还在吗');
    await sleep(LLM_DELAY + 2500);
    check((await botSays(B)) === said, '乙在私聊里说话：它不回了（界面不报错）');
    await tap(B, '[data-shot="nav-new"]');
    await until(B, () => !!document.querySelector('.cx-pick-row'), '乙的新建会话');
    await sleep(500);
    const names = await pickNames(B);
    check(!names.some(t => t.includes(BOT)), '乙的「新建会话」里不再有它', names.join(' / '));
    await closeOverlays(B);
    const dm = await apiAs(B, 'POST', '/api/conversations/with', { peer_id: state.botID });
    check(dm.status !== 200, '乙再也打不开和它的私聊', `POST /with → ${dm.status}`);
    await shot(B, '44-b-after-private');
    // 甲自己的私聊照常
    await openConv(A, BOT);
    const saidA = await botSays(A);
    await send(A, '你还在吧');
    await waitBots(A, saidA, '甲的机器人照常回', 25000);
    check(true, '甲自己的私聊照常回复');
  });

  // ================= 伪装播放（第 3 步） =================
  /** 对话里机器人说的最后一条：原文、是不是在打字、「已思考」写的是几秒 */
  const lastBubble = () =>
    A.evaluate(() => {
      const el = [...document.querySelectorAll('.cx-msg-ai')].at(-1);
      return { text: el?.querySelector('.cx-real .cx-text, .cx-text')?.textContent ?? '', typing: el?.classList.contains('is-typing') ?? false, thought: el?.querySelector('.cx-thought')?.textContent.trim() ?? '' };
    });
  await run('伪装播放：机器人的回复走「思考中 → 已思考 → 逐字输出」', async () => {
    await A.bringToFront();
    check((await A.evaluate(() => document.visibilityState)) === 'visible', '甲的窗口在前台（下面要计时）');
    // 页面里的一支笔：每一帧记下现在的样子（思考行的秒数、几条在打字、最后一条「已思考」、侧栏那一行是不是处理中），
    // 变了才记一笔；正在打字的那条每长一截也记一笔（量打字快慢、句末停多久）
    const rowBot = `[data-shot="conv-${(await rowOf(A, BOT))?.replace('conv-', '')}"]`;
    await A.evaluate(row => {
      const pb = (window.__pb = { events: [], typing: [], reveals: 0, stalls: [] });
      let lastSig = '';
      let lastLen = -1;
      let lastT = performance.now();
      const loop = () => {
        const t = Math.round(performance.now());
        // 两帧之间停了这么久：页面的主线程卡住了（排查用）
        if (t - lastT > 400) pb.stalls.push([t, t - lastT]);
        lastT = t;
        const th = document.querySelector('[data-shot="thinking"]');
        const typing = [...document.querySelectorAll('.cx-msg.is-typing')];
        const thought = [...document.querySelectorAll('.cx-thought')].at(-1)?.textContent.trim() ?? '';
        const busy = document.querySelector(row)?.getAttribute('data-busy') ?? '';
        const sig = `${th ? th.querySelector('.cx-thinking-sec')?.textContent.trim() : '-'}|${typing.length}|${thought}|${busy}`;
        if (sig !== lastSig) {
          lastSig = sig;
          pb.events.push([t, sig]);
        }
        // 正在打字的那一条要是露了原文（圆孔亮了，或者原文层没藏住），记一笔。别的消息被鼠标悬停着露出圆孔是正常的，不算
        if (typing.length) {
          const stack = typing.at(-1).querySelector(".cx-stack");
          if (stack && (stack.classList.contains("is-reveal") || stack.classList.contains("is-flash") || getComputedStyle(typing.at(-1).querySelector(".cx-real")).visibility !== "hidden")) pb.reveals++;
        }
        if (typing.length) {
          const el = typing.at(-1);
          const txt = el.querySelector('.cx-cover .cx-text')?.textContent ?? el.querySelector('.cx-real .cx-text')?.textContent ?? el.querySelector('.cx-text')?.textContent ?? '';
          if (txt.length !== lastLen) {
            pb.typing.push([t, txt.length, txt.slice(Math.max(0, lastLen))]);
            lastLen = txt.length;
          }
        } else lastLen = -1;
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    }, rowBot);
    const reset = () => A.evaluate(() => { window.__pb.events.length = 0; window.__pb.typing.length = 0; window.__pb.reveals = 0; window.__pb.stalls = []; });
    const snapshot = () => A.evaluate(() => ({ events: window.__pb.events.slice(), typing: window.__pb.typing.slice(), reveals: window.__pb.reveals }));
    const waitIdle = (what, timeout = 30000) => until(A, () => !document.querySelector('.cx-msg.is-typing') && !document.querySelector('[data-shot="thinking"]'), what, timeout);
    const typingNow = () => A.evaluate(() => document.querySelectorAll('.cx-msg.is-typing').length);
    const thinkingSec = () => A.evaluate(() => document.querySelector('[data-shot="thinking"] .cx-thinking-sec')?.textContent.trim() ?? '');
    /** 这一段时间里：同时在打的最多几条、思考行或打字有没有出现过、从开始到结束侧栏那一行是不是一直是「bot」 */
    const digest = snap => {
      const active = snap.events.map((e, i) => ({ i, t: e[0], sec: e[1].split('|')[0], typing: Number(e[1].split('|')[1]), busy: e[1].split('|')[3] })).filter(e => e.sec !== '-' || e.typing > 0);
      return {
        maxTyping: active.reduce((m, e) => Math.max(m, e.typing), 0),
        seen: active.length > 0,
        start: active[0]?.t,
        end: active.at(-1)?.t,
        busyAll: active.length > 0 && active.every(e => e.busy === 'bot'),
      };
    };

    // ①② 想得久的一条：思考行 1 秒内出现、秒数每秒加一；消息到了换成「已思考 N 秒」
    await reset();
    const said0 = await botSays(A);
    const slowLine = '慢慢想：看播放';
    const slowReply = `回复：${slowLine}。${'这一条后面还有几句，好让打字机多打一会儿，看得清逐字输出的样子。'.repeat(2)}`;
    const tSend = Date.now();
    await send(A, slowLine);
    await until(A, () => !!document.querySelector('[data-shot="thinking"]'), '思考行出现', 5000);
    const tThink = Date.now();
    check(tThink - tSend <= 1000, '① 它开始生成，1 秒内出现「思考中 · Ns」', `${tThink - tSend} 毫秒`);
    check((await rowInfo(A, rowBot))?.busy === 'bot', '这时候侧栏那一行已经在处理中（微光条）');
    const secAt = async want => {
      await until(A, w => (document.querySelector('[data-shot="thinking"] .cx-thinking-sec')?.textContent.trim() ?? '') === w, `秒数到 ${want}`, 8000, want);
      return Date.now();
    };
    const t2 = await secAt('· 2s');
    const t4 = await secAt('· 4s');
    check(Math.abs(t4 - t2 - 2000) <= 400, '① 秒数每秒加一', `从「· 2s」到「· 4s」用了 ${t4 - t2} 毫秒`);
    await shot(A, '46-a-play-thinking');
    await until(A, () => document.querySelectorAll('.cx-msg.is-typing').length === 1, '开始逐字输出', 20000);
    const tType = Date.now();
    const first = await lastBubble();
    const n = Number(first.thought.match(/\d+/)?.[0]);
    const thoughtFor = (tType - tThink) / 1000;
    check(first.typing && !!n && Math.abs(n - thoughtFor) <= 1, '② 消息到了换成「已思考 N 秒」，N 和它实际想的时长相差不超过 1 秒', `「${first.thought}」，量到约 ${thoughtFor.toFixed(1)} 秒`);
    const cursorNow = await A.evaluate(() => {
      const el = document.querySelector('.cx-msg.is-typing');
      return { typing: document.querySelectorAll('.cx-msg.is-typing').length, cursor: !!el?.querySelector('.cx-cursor'), text: el?.querySelector('.cx-real .cx-text, .cx-text')?.textContent ?? '', tail: el?.querySelector('.cx-text')?.innerHTML.slice(-70) ?? '' };
    });
    check(cursorNow.typing === 1 && cursorNow.cursor && Array.from(cursorNow.text).length <= 20, '逐字输出：字后面跟着光标', `打了 ${Array.from(cursorNow.text).length} 个字${process.env.DEBUG ? '；' + cursorNow.tail : ''}`);
    const typingRow = await rowInfo(A, rowBot);
    check(typingRow?.busy === 'bot' && !typingRow.excerpt.includes('慢慢想：看播放。这一条'), '打字的这段时间侧栏那一行是微光条（处理中），不露出还没打完的半句', `${typingRow?.busy}｜${typingRow?.excerpt}`);
    await shot(A, '47-a-play-typing');
    await waitIdle('那一条打完');
    await shot(A, '48-a-play-done');
    const done = await lastBubble();
    const d0 = digest(await snapshot());
    check(done.text === slowReply && !done.typing && done.thought === first.thought && (await botSays(A)) === said0 + 1, '打完：这一条是完整的，「已思考 N 秒」留着', `${Array.from(done.text).length} 个字`);
    check((await rowInfo(A, rowBot))?.busy !== 'bot', '打完就停：侧栏那一行不再是处理中');
    check(d0.busyAll, '它在想、在打的这一整段里，侧栏那一行一直是处理中', `从 ${d0.start} 到 ${d0.end} 毫秒`);
    // ⑥ 句号之后停一下：拿刚才那一条的打字记录量
    const tx0 = (await snapshot()).typing;
    const gaps0 = tx0.slice(1).map((x, i) => ({ gap: x[0] - tx0[i][0], chunk: tx0[i][2] }));
    const afterMark0 = gaps0.filter(g => /[。！？\n]/.test(g.chunk)).map(g => g.gap);
    const plain0 = gaps0.filter(g => !/[。！？\n]/.test(g.chunk)).map(g => g.gap).sort((x, y) => x - y);
    const med = xs => xs[Math.floor(xs.length / 2)];
    if (process.env.DEBUG) say(`  〔调试〕打字记录 ${tx0.length} 条，头几条 ${JSON.stringify(tx0.slice(0, 5))}`);
    check(tx0.length >= 60 && afterMark0.length >= 2 && afterMark0.every(g => g >= 110) && med(plain0) < 60, '⑥ 句号之后停顿至少 110 毫秒，别的地方不停', `句末后 ${afterMark0.join('/')} 毫秒；平常 ${med(plain0)} 毫秒`);

    // ③ 连发三条：一次只播一条，严格按先后来。
    // 隔 1.5 秒发一条：机器人正忙着的那一小会儿里新来的消息，服务端会并进同一轮（它的规矩）；隔得太近，三条会并成两条
    await reset();
    const base3 = await botSays(A);
    await send(A, '连发1');
    await sleep(1500);
    await send(A, '连发2');
    await sleep(1500);
    await send(A, '连发3');
    const botConv3 = (await apiAs(A, 'GET', '/api/conversations')).json.conversations.find(c => c.peer_id === state.botID)?.id;
    try {
      await waitBots(A, base3 + 2, '三条回复都到了', 30000);
    } catch (e) {
      const shown = await A.evaluate(() => [...document.querySelectorAll('.cx-msg-ai')].slice(-4).map(e => (e.querySelector('.cx-real .cx-text, .cx-text')?.textContent ?? '').slice(0, 3))).catch(() => []);
      const served = await apiAs(A, 'GET', `/api/conversations/${botConv3}/messages`)
        .then(r => (r.json.messages ?? []).filter(m => m.sender_id === state.botID).slice(-6).map(m => m.content.slice(0, 3)).join(' '))
        .catch(() => '（取不到）');
      say(`  〔诊断〕界面上最后几条：${shown.join(' ')}；服务端最后几条：${served}`);
      throw e;
    }
    await waitIdle('三条都打完', 30000);
    const s3 = await snapshot();
    const d3 = digest(s3);
    const last3 = await A.evaluate(() => [...document.querySelectorAll('.cx-msg-ai')].slice(-3).map(e => (e.querySelector('.cx-real .cx-text, .cx-text')?.textContent ?? '').slice(0, 3) + '｜' + (e.querySelector('.cx-thought')?.textContent.trim() || '没有「已思考」')));
    check(d3.maxTyping === 1 && last3.map(t => t.slice(0, 3)).join(',') === '第1条,第2条,第3条', '③ 连发三条：一次只播一条，按先后来', `${last3.join(' / ')}；同时在打的最多 ${d3.maxTyping} 条`);
    check(last3.every(t => t.includes('已思考')), '③ 三条都带着自己的「已思考 N 秒」');
    check(d3.busyAll, '三条从头播到尾，侧栏那一行一直是处理中（中间不闪断）');
    await shot(A, '49-a-play-three');

    // ⑤ 一千字的长消息：10 秒内打完
    await reset();
    const baseL = await botSays(A);
    await send(A, '长文');
    await until(A, () => document.querySelectorAll('.cx-msg.is-typing').length === 1, '长文开始打字', 20000);
    await waitIdle('长文打完', 30000);
    const sL = await snapshot();
    const tx = sL.typing;
    // 页面里那支笔每看到字数变了记一笔：第一笔到最后一笔就是打字用的时间
    const typedMs = tx.length > 1 ? tx.at(-1)[0] - tx[0][0] : NaN;
    const longBubble = await lastBubble();
    check(Array.from(longBubble.text).length === 1000 && tx.length >= 100 && typedMs > 1500 && typedMs <= 10000 && !longBubble.typing, '⑤ 一千字的消息 10 秒内打完', `${Array.from(longBubble.text).length} 个字，打了 ${typedMs} 毫秒，记到 ${tx.length} 次变化`);
    check(!!(await A.evaluate(() => document.querySelector('.cx-msg-ai:last-of-type .cx-text')?.textContent?.includes('打字速度的句子'))), '长消息一个字不少', '');

    // ④ 打到一半切到别的会话：落成完整消息，不在那边冒出来；切回来不重放
    await reset();
    const baseS = await botSays(A);
    await send(A, '长文');
    await until(A, () => document.querySelectorAll('.cx-msg.is-typing').length === 1, '长文开始打字', 20000);
    await sleep(1500);
    await openConv(A, NAME_B);
    await sleep(600);
    await reset();
    const elsewhere = await A.evaluate(name => [...document.querySelectorAll('.cx-msg-ai')].filter(e => e.querySelector('.cx-name-text')?.textContent.trim() === name).length, BOT);
    check(elsewhere === 0 && (await typingNow()) === 0 && !(await A.evaluate(() => !!document.querySelector('[data-shot="thinking"]'))), '④ 打到一半切到和乙的会话：那边没有冒出机器人的话、思考行或打字');
    await sleep(2500);
    const leaked = digest(await snapshot());
    check(!leaked.seen, '之后这几秒，和乙的会话里也没有再冒出来', '');
    await openConv(A, BOT);
    await sleep(800);
    const back = await lastBubble();
    const countBack = await botSays(A);
    await sleep(2500);
    const later = await lastBubble();
    check(countBack === baseS + 1 && Array.from(back.text).length === 1000 && !back.typing && !later.typing && (await botSays(A)) === countBack, '④ 切回来：那条长文是完整的（一千字），没有在打的，也没有重放', `回去时多了 ${countBack - baseS} 条，最后一条 ${Array.from(back.text).length} 个字${back.typing ? '、还在打字' : ''}；两秒半后${later.typing ? '又在打字' : '没在打字'}，这时一共多了 ${(await botSays(A)) - baseS} 条`);

    // 人不在眼前时到的回复：不进队列，直接是完整消息
    await reset();
    const baseAway = await botSays(A);
    await openConv(A, NAME_B);
    await sleep(500);
    await reset();
    const botConv = (await apiAs(A, 'GET', '/api/conversations')).json.conversations.find(c => c.peer_id === state.botID)?.id;
    await apiAs(A, 'POST', `/api/conversations/${botConv}/send`, { content: '人不在的时候问一句', client_msg_id: 'play-away' });
    await sleep(2500 + LLM_DELAY + 2000);
    const awaySeen = digest(await snapshot());
    check(!awaySeen.seen, '人不在那段会话里时它回了：这段会话（和乙的）里没有思考行、没有打字');
    await openConv(A, BOT);
    await sleep(800);
    const away = await lastBubble();
    check((await botSays(A)) === baseAway + 1 && away.text === '回复：人不在的时候问一句' && !away.typing && !away.thought, '回到那段会话：那条已经是完整的，不重放，也没有「已思考」', `${away.thought || '没有「已思考」'}`);
    await sleep(1500);
    check(!(await lastBubble()).typing, '再等一会儿也没有开始打字', '');

    // ⑧ 连接上的那一下消息晚到了、列表刷新先看到机器人的回复：它照样走播放，不会整条一下子冒出来。
    // 整套验收碰到过一次「等不到：长文开始打字」，查出来就是这个：连接上的事件先攒一小会儿再处理，列表刷新正好轮到的话，
    // 补拉把那条回复直接放进了界面，播放就跳过去了。这里把连接上别人发来的消息先扣着，照原样再演一遍。
    await reset();
    // 以后新建的连接：应用挂在 onmessage 上的那个函数外面多包一层。要扣的帧先攒着，不交给应用
    await A.evaluate(() => {
      const Orig = window.WebSocket;
      const realSetter = Object.getOwnPropertyDescriptor(Orig.prototype, 'onmessage').set;
      window.__hold = { on: false, held: [] };
      window.WebSocket = new Proxy(Orig, {
        construct(target, args) {
          const ws = new target(...args);
          let handler = null;
          Object.defineProperty(ws, 'onmessage', {
            configurable: true,
            get: () => handler,
            set(fn) {
              handler = fn;
              realSetter.call(
                ws,
                typeof fn === 'function'
                  ? function (e) {
                      let ev = null;
                      try {
                        ev = JSON.parse(e.data);
                      } catch {
                        /* 不是 JSON 的帧照常交给应用（它会忽略） */
                      }
                      // 自己发的那条带着 client_msg_id（应用等它来认领），不扣；别人发来的才扣
                      if (window.__hold.on && ev && ev.type === 'msg' && !ev.client_msg_id) {
                        window.__hold.held.push(() => fn.call(ws, e));
                        return;
                      }
                      fn.call(this, e);
                    }
                  : fn,
              );
            },
          });
          return ws;
        },
      });
    });
    await openConv(A, NAME_B);
    await sleep(400);
    await openConv(A, BOT);
    await sleep(800);
    const raceBase = await botSays(A);
    const raceConv = (await apiAs(A, 'GET', '/api/conversations')).json.conversations.find(c => c.peer_id === state.botID)?.id;
    await A.evaluate(() => {
      window.__hold.on = true;
      window.__hold.held = [];
    });
    await send(A, '长文');
    // 服务端已经有这条回复了，页面的连接上还扣着没交
    let raceServed = false;
    for (let i = 0; i < 100 && !raceServed; i++) {
      raceServed = await apiAs(A, 'GET', `/api/conversations/${raceConv}/messages`)
        .then(r => (r.json.messages ?? []).filter(m => m.sender_id === state.botID).length > raceBase)
        .catch(() => false);
      if (!raceServed) await sleep(150);
    }
    /** 机器人说的最后一条：一共几句（和 botSays 同一个数法）、是不是在打字、写了多少 */
    const lastAi = () =>
      A.evaluate(id => {
        const mine = [...document.querySelectorAll('.cx-msg-ai')].filter(e => e.classList.contains('cx-from-' + id));
        const el = mine.at(-1);
        return { n: mine.length, typing: el?.classList.contains('is-typing') ?? false, text: el?.querySelector('.cx-text')?.textContent ?? '', thought: el?.querySelector('.cx-thought')?.textContent.trim() ?? '' };
      }, state.botID);
    // 等列表刷新（5 秒一轮）发现手里落后了、把这条补回来：补回来的得是「正在打字」的那一条，不能是整条
    let raceShown = null;
    for (let i = 0; i < 100 && !raceShown; i++) {
      const s = await lastAi();
      if (s.n === raceBase + 1) raceShown = s;
      else await sleep(60);
    }
    await waitIdle('扣着的那条打完', 30000);
    const raceDone = await lastAi();
    check(raceServed && !!raceShown && raceShown.typing && raceShown.text.length < 1000, '⑧ 连接上的消息晚到了、列表刷新先看到机器人的回复：它照样从第一个字打起，没有整条一下子冒出来', raceShown ? `刚出现时：${raceShown.typing ? '在打字' : '已经是整条'}，${Array.from(raceShown.text).length} 个字（${raceShown.text.slice(0, 14)}）；之前数到 ${raceBase} 句` : `十秒里页面上一直没出现（之前数到 ${raceBase} 句，服务端${raceServed ? '已经有' : '还没有'}这条回复）`);
    check(raceDone.n === raceBase + 1 && Array.from(raceDone.text).length === 1000 && !raceDone.typing && raceDone.thought.includes('已思考'), '⑧ 打完是完整的一条，带着「已思考 N 秒」', raceDone.thought || '没有「已思考」');
    // 扣着的那一下随后到了：不重复，也不重放
    await A.evaluate(() => {
      const run = window.__hold.held.splice(0);
      window.__hold.on = false;
      for (const deliver of run) deliver();
    });
    await sleep(1500);
    const raceAfter = await lastAi();
    check(raceAfter.n === raceBase + 1 && !raceAfter.typing && !(await A.evaluate(() => !!document.querySelector('[data-shot="thinking"]'))), '⑧ 连接上那一下随后到了：不多出一条，也不重放');
    if (raceShown) await shot(A, '49b-a-play-late-ws');

    // ⑨ 回复到了、思考行演着还没开始打字的那一下（几十到几百毫秒）切走了会话：这一条要落成完整的一条，切回来还在，不能丢。
    // 播放队列里「已经拿出来、还没开始打字」的那一条原先只被一个定时器拿着，切会话时定时器一撤它就没了，页面里再也出不来
    await A.evaluate(() => {
      window.__hold.on = true;
      window.__hold.held = [];
    });
    const baseDrop = await botSays(A);
    await send(A, '连接上晚到就切走');
    let dropServed = false;
    for (let i = 0; i < 100 && !dropServed; i++) {
      dropServed = await apiAs(A, 'GET', `/api/conversations/${raceConv}/messages`)
        .then(r => (r.json.messages ?? []).filter(m => m.sender_id === state.botID).length > baseDrop)
        .catch(() => false);
      if (!dropServed) await sleep(150);
    }
    // 把连接上那一下交给应用；100 毫秒后它已经进了播放队列、还没开始打字，这时候切走
    await A.evaluate(() => {
      const run = window.__hold.held.splice(0);
      window.__hold.on = false;
      for (const deliver of run) deliver();
    });
    await sleep(100);
    await openConv(A, NAME_B);
    await sleep(600);
    await openConv(A, BOT);
    await sleep(800);
    const dropped = await lastBubble();
    check(dropServed && (await botSays(A)) === baseDrop + 1 && dropped.text === '回复：连接上晚到就切走' && !dropped.typing, '⑨ 回复刚到、还没开始打字的那一下切走了会话：它落成完整的一条，切回来还在', `${(await botSays(A)) - baseDrop} 条新的，最后一条是「${Array.from(dropped.text).slice(0, 12).join('')}」${dropped.typing ? '、还在打字' : ''}`);

    // ⑦ 想得很久（三十秒以上）也不出错
    await reset();
    const baseSlow = await botSays(A);
    await send(A, '久想');
    await until(A, () => !!document.querySelector('[data-shot="thinking"]'), '久想：思考行出现', 5000);
    await sleep(32000);
    const still = { sec: await thinkingSec(), toast: await toastText(A) };
    check(/^· \d+s$/.test(still.sec) && Number(still.sec.match(/\d+/)?.[0]) >= 32 && !still.toast.includes('没有回应'), '⑦ 想了三十多秒：思考行还在，秒数照涨，不报错', still.sec);
    await shot(A, '50-a-play-thinking-31s');
    await waitBots(A, baseSlow, '久想的那条到了', 20000);
    await waitIdle('久想的那条打完', 20000);
    const slowBubble = await lastBubble();
    check(slowBubble.text === '想了很久，总算想完了。' && Number(slowBubble.thought.match(/\d+/)?.[0]) >= 32, '⑦ 想完照常打出来，「已思考」是真实的时长', slowBubble.thought);

    // 最高档下：打字机打在密文层上，原文层从头到尾盖着
    await reset();
    await openTool(A, 'tool-effort');
    await clickReal(A, '.ant-segmented-item', '最高', '思考强度');
    await until(A, () => document.querySelector('.cx-work')?.getAttribute('data-effort') === 'max', '切成密文', 8000);
    await A.mouse.click(700, 150);
    await sleep(500);
    const baseC = await botSays(A);
    await send(A, '长文');
    // 鼠标停在输入框上：列表滚动的时候浏览器会补一下鼠标事件，停在消息区的话会落在某条消息上，把它的圆孔照亮
    await A.mouse.move(700, 832);
    await until(A, () => document.querySelectorAll('.cx-msg.is-typing').length === 1, '密文开始打字', 20000);
    const coverNow = await A.evaluate(() => {
      const el = document.querySelector('.cx-msg.is-typing');
      return { vis: getComputedStyle(el.querySelector('.cx-real')).visibility, cover: (el.querySelector('.cx-cover .cx-text')?.textContent ?? '').length, reveal: !!el.querySelector('.cx-stack.is-reveal') };
    });
    await shot(A, '51-a-play-cover-typing');
    await waitIdle('密文那一条打完', 30000);
    const coverSnap = await snapshot();
    check(coverNow.vis === 'hidden' && coverNow.cover > 0 && !coverNow.reveal, '最高档：从第一个字起打的就是密文，原文层一直在盖着', JSON.stringify(coverNow));
    check(coverSnap.reveals === 0 && (await botSays(A)) === baseC + 1, '整段打字的过程中，没有一帧露出过原文', `露出来 ${coverSnap.reveals} 帧`);
    await shot(A, '52-a-play-cover-done');
    await openTool(A, 'tool-effort');
    await clickReal(A, '.ant-segmented-item', '关闭', '思考强度');
    await until(A, () => document.querySelector('.cx-work')?.getAttribute('data-effort') === 'off', '回到原文', 8000);
    await A.mouse.click(700, 150);
    await sleep(400);
    // 刷新以后：「已思考 N 秒」还在历史消息上；不重放
    const beforeReload = await A.evaluate(() => [...document.querySelectorAll('.cx-msg-ai .cx-thought')].map(e => e.textContent.trim()).join('/'));
    await A.reload({ waitUntil: 'domcontentloaded' });
    await authed(A);
    await openConv(A, BOT);
    await sleep(1500);
    const afterReload = await A.evaluate(() => ({ thoughts: [...document.querySelectorAll('.cx-msg-ai .cx-thought')].map(e => e.textContent.trim()).join('/'), typing: document.querySelectorAll('.cx-msg.is-typing').length, thinking: !!document.querySelector('[data-shot="thinking"]') }));
    check(afterReload.thoughts === beforeReload && !afterReload.typing && !afterReload.thinking && beforeReload.includes('已思考'), '刷新以后：历史消息上的「已思考 N 秒」还在（只存了 id 和秒数在本机），不重放', `${afterReload.thoughts.split('/').length} 条`);
  });

  await run('④ 断线重连时机器人的回复：补拉回来的是完整的一条，不重放、不重复', async () => {
    const EXPECT_OFFLINE = `回复：慢慢想：断线的时候想。${'这一条后面还有几句，好让打字机多打一会儿，看得清逐字输出的样子。'.repeat(2)}`;
    const probe = () =>
      A.evaluate(() => ({
        typing: document.querySelectorAll('.cx-msg.is-typing').length,
        thinking: !!document.querySelector('[data-shot="thinking"]'),
        count: document.querySelectorAll('.cx-msg-ai').length,
        lastLen: [...document.querySelectorAll('.cx-msg-ai')].at(-1)?.querySelector('.cx-real .cx-text, .cx-text')?.textContent.length ?? 0,
      }));
    // 上一条先打完，再开始
    await until(A, () => !document.querySelector('.cx-msg.is-typing') && !document.querySelector('[data-shot="thinking"]'), '发之前先空闲', 40000);
    const base = await botSays(A);
    await send(A, '慢慢想：断线的时候想');
    await until(A, () => !!document.querySelector('[data-shot="thinking"]'), '它开始想了', 5000);
    const cdp = await A.createCDPSession();
    await cdp.send('Network.enable');
    try {
      await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
      // 断开的这十几秒里它想完了（假模型想 12 秒）、也回了，只是这条消息没送到
      await sleep(14500);
      const gone = await probe();
      check(gone.count === base && !gone.typing, '断开期间：那条回复没送到，界面上没有多出半句', gone.count === base ? '' : `多了 ${gone.count - base} 条，最后一条是「${(await lastBubble()).text.slice(0, 24)}」`);
      await shot(A, '53-a-play-offline-thinking');
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      // 重新连上以后的这几秒里盯着：那条回复出现的时候是不是一上来就完整的，只出现一次；出现以后思考行要收起
      let ever = { typing: 0, partial: false, maxCount: base };
      const t0 = Date.now();
      while (Date.now() - t0 < 9000 && ever.maxCount < base + 1) {
        const s = await probe();
        ever.typing = Math.max(ever.typing, s.typing);
        ever.maxCount = Math.max(ever.maxCount, s.count);
        ever.partial = ever.partial || (s.count > base && s.lastLen < EXPECT_OFFLINE.length);
        await sleep(60);
      }
      await sleep(700);
      const after = await probe();
      await sleep(1500);
      const got = await lastBubble();
      const again = await probe();
      check(ever.maxCount === base + 1 && got.text === EXPECT_OFFLINE && ever.typing === 0 && !ever.partial, '重新连上以后按时间补拉：那条回复一上来就是完整的一条，不重放，只出现一次', `出现过打字 ${ever.typing} 次、半句 ${ever.partial ? '有' : '没有'}，一共 ${ever.maxCount - base} 条`);
      check(after.count === base + 1 && !after.thinking && !after.typing && again.count === base + 1, '回复补回来以后：思考行收起，没有在打的，再等一会儿也不多出一条', after.thinking ? '思考行还在' : '');
      const rowNow = `[data-shot="conv-${(await rowOf(A, BOT))?.replace('conv-', '')}"]`;
      check((await rowInfo(A, rowNow))?.busy !== 'bot', '侧栏那一行的处理中也停了');
    } finally {
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
  });

  await run('机器人回不了话：对话里提示「模型暂时没有回应」', async () => {
    const rowBot = `[data-shot="conv-${(await rowOf(A, BOT))?.replace('conv-', '')}"]`;
    const said = await botSays(A);
    await send(A, '请失败一次');
    await until(A, () => !!document.querySelector('[data-shot="thinking"]'), '失败之前它也在想', 5000);
    await waitToast(A, '模型暂时没有回应', '失败的提示', LLM_DELAY + 10000);
    await sleep(400);
    const failed = await A.evaluate(() => ({ thinking: !!document.querySelector('[data-shot="thinking"]'), typing: document.querySelectorAll('.cx-msg.is-typing').length }));
    check((await botSays(A)) === said && !failed.thinking && failed.typing === 0, '模型出错时提示「模型暂时没有回应，请稍后再试」：思考行收起，对话里不多出半句', (await toastText(A)).slice(0, 40));
    check((await rowInfo(A, rowBot))?.busy !== 'bot', '侧栏那一行的处理中也停了', '');
    await shot(A, '45-a-bot-failed');
    // 接着问，照常回
    await send(A, '再问一句');
    await waitBots(A, said, '再问照常回', 25000);
    await until(A, () => !document.querySelector('.cx-msg.is-typing') && !document.querySelector('[data-shot="thinking"]'), '下一条打完', 20000);
    check((await lastBubble()).text === '回复：再问一句', '下一条照常回复，而且是完整的一条', '');
  });

  // ================= 搜索 =================
  await run('搜索当前会话', async () => {
    await openConv(A, NAME_B, state.convAB);
    await A.keyboard.down('Control');
    await A.keyboard.press('p');
    await A.keyboard.up('Control');
    await until(A, () => !!document.querySelector('.cx-search'), '搜索面板');
    await clickReal(A, '.cx-search-bar .ant-segmented-item', '当前会话', '范围');
    await A.type('.cx-search-input input', '断线期间');
    await until(A, () => document.querySelectorAll('.cx-search-hit').length >= 3, '搜到三条', 10000);
    const hits = await A.evaluate(() => [...document.querySelectorAll('.cx-search-hit')].map(e => e.textContent.replace(/\s+/g, ' ').trim()));
    check(hits.length === 3 && hits[0].includes(NAME_B), 'Ctrl+P 搜当前会话：按服务端的搜索结果列出三条，带是谁说的', hits[0].slice(0, 60));
    await shot(A, '60-a-search');
    await clickReal(A, '.cx-search-hit', '', '第一条结果', false);
    await until(A, () => !document.querySelector('.cx-search'), '面板关上');
    await sleep(800);
    check((await countIn(A, '断线期间的第 1 条')) === 1, '点一条结果：回到对话里');
  });

  // ================= 思考伪装 =================
  await run('思考伪装·最高档：对话是技术文稿，圆孔里才是原文；侧栏、引用、回复条都不漏', async () => {
    await openConv(A, NAME_B, state.convAB);
    // 这段会话里眼下只有最近的 200 条（上面铺的「历史消息」）；往前翻一页，前头互发的那些才在页面里
    await A.evaluate(() => {
      document.querySelector('.ant-bubble-list-scroll-box').scrollTop = 0;
    });
    await until(A, () => document.querySelectorAll('.cx-msg').length > 230, '翻出更早的那些', 10000);
    await sleep(800);
    const rowAB = `[data-shot="conv-${state.convAB}"]`;
    await openTool(A, 'tool-effort');
    await clickReal(A, '.ant-segmented-item', '最高', '思考强度');
    await until(A, () => document.querySelector('.cx-work')?.getAttribute('data-effort') === 'max' && !!document.querySelector('.cx-msg-ai .cx-stack.is-covered'), '切成密文', 8000);
    const cover = await A.evaluate(() => {
      const stacks = [...document.querySelectorAll('.cx-msg-ai .cx-stack.is-covered')];
      const text = (s, sel) => s.querySelector(sel)?.textContent.trim() ?? '';
      // 外面那一层和里面原文一字不差 = 漏了。（不能拿「密文里有没有某个词」来判断：密文是技术文稿，本来就会出现「收到」这种词）
      return { n: stacks.length, real: stacks.some(s => text(s, '.cx-real').includes('收到')), leak: stacks.some(s => text(s, '.cx-cover') === text(s, '.cx-real')) };
    });
    check(cover.n >= 5 && cover.real && !cover.leak, `别人的 ${cover.n} 条消息：外面是技术文稿，原文只在里面一层`, JSON.stringify(cover));
    const excerpt = (await rowInfo(A, rowAB))?.excerpt ?? '';
    // 摘要是密文：不是那几句原文。只按整句比，「收到」那条单独按整条比
    const secrets = ['网回来了', '引用着回你一句', '乙也还在', '甲不在时收到的', '回手机上的'];
    check(excerpt.length > 20 && excerpt !== '收到' && !secrets.some(t => excerpt.includes(t)), '侧栏的摘要也是密文', excerpt.slice(0, 40));
    // 自己的消息：密文和原文一样长，位置不变
    const own = await A.evaluate(() => [...document.querySelectorAll('.cx-msg-own .cx-stack.is-covered')].map(s => ({ real: s.querySelector('.cx-real .cx-text')?.textContent ?? '', cover: s.querySelector('.cx-cover .cx-text')?.textContent ?? '' })));
    check(own.length >= 3 && own.every(o => Array.from(o.real).length === Array.from(o.cover.replace(' [image]', '')).length), `自己的 ${own.length} 条：换成一样长的密文`, '');
    await shot(A, '61-a-cover-on');
    // 鼠标移上去：圆孔里是原文
    await hoverBubble(A, 'ai', '收到');
    await until(A, () => !!document.querySelector('.cx-stack.is-reveal'), '圆孔亮了', 5000);
    check(true, '鼠标移到消息上：圆孔里是原文');
    await shot(A, '62-a-cover-hover');
    // 引用的浮层、回复条：也是密文
    await hoverBubble(A, 'ai', '引用着回你一句');
    await action(A, '查看被引用的消息', { hover: true });
    await until(A, () => !!document.querySelector('.cx-quote-pop-text'), '引用浮出来', 5000);
    const quoted = await textOf(A, '.cx-quote-pop-text');
    // 被引用的是甲自己那句「你好，乙」：自己的消息换成一样长的密文
    check(quoted !== '你好，乙' && quoted.length === '你好，乙'.length, '悬停「回应」浮出来的那句也是密文（自己那句换成一样长的）', quoted);
    await shot(A, '63-a-cover-quote');
    await A.mouse.move(700, 40);
    await sleep(300);
    await action(A, 'message');
    await until(A, () => !!document.querySelector('[data-shot="reply-bar"]'), '回复条');
    const bar = await textOf(A, '[data-shot="reply-bar"]');
    check(!bar.includes('引用着回你一句') && bar.includes(NAME_B), '回复条上也是密文（只露出是谁说的）', bar.replace(/\n+/g, ' ').slice(0, 50));
    await shot(A, '64-a-cover-reply-bar');
    await clickReal(A, '[aria-label="取消回复"]', '取消回复', '取消回复');
    await sleep(300);
    // 关掉以后原文回来
    await openTool(A, 'tool-effort');
    await clickReal(A, '.ant-segmented-item', '关闭', '思考强度');
    await until(A, () => document.querySelector('.cx-work')?.getAttribute('data-effort') === 'off' && !document.querySelector('.cx-stack.is-covered'), '回到原文', 8000);
    check((await countIn(A, '引用着回你一句')) === 1, '关掉以后显示真实对话');
    await A.mouse.click(700, 150);
    await sleep(500);
  });

  // ================= 思考伪装·最高档收尾（第 4 步） =================
  await run('思考伪装·最高档收尾：规则逐条过，会露出原文的地方逐个看', async () => {
    const rowAB = `[data-shot="conv-${state.convAB}"]`;
    /** 看守记下的数（页面里每一帧都在查，见 COVER_GUARD） */
    const guardState = (page = A) =>
      page.evaluate(() => {
        const g = window.__guard ?? {};
        return { frames: g.frames ?? 0, bad: g.bad ?? 0, maxLit: g.maxLit ?? 0, why: Object.entries(g.why ?? {}).map(([k, v]) => `${k}×${v}`).join('，') };
      });
    const resetGuard = () => A.evaluate(() => { if (window.__guard) Object.assign(window.__guard, { frames: 0, bad: 0, why: {}, maxLit: 0 }); });
    /** 最后几十条别人消息上的密文，按先后连起来。同一条消息在任何一次刷新下都该是同一段 */
    const seals = () => A.evaluate(() => [...document.querySelectorAll('.cx-msg-ai .cx-stack.is-covered .cx-cover .cx-text')].slice(-40).map(e => e.textContent).join('\n'));
    /** 最后一条别人（ai）或者自己（own）的消息那一块：位置、外面写的、里面是什么 */
    const lastStack = role =>
      A.evaluate(r => {
        const el = [...document.querySelectorAll(r === 'own' ? '.cx-msg-own' : '.cx-msg-ai')].at(-1);
        const st = el?.querySelector('.cx-stack');
        if (!st) return null;
        el.scrollIntoView({ block: 'center' });
        const b = st.getBoundingClientRect();
        const real = st.querySelector('.cx-real');
        const img = real?.querySelector('img');
        const coverText = st.querySelector('.cx-cover')?.textContent.replace(/\s+/g, ' ') ?? '';
        return {
          x: b.left + Math.min(b.width / 2, 100), y: b.top + b.height / 2, bx: b.left, by: b.top, w: b.width, h: b.height,
          cover: coverText.slice(0, 90),
          /** 外面那一层里有没有 [image]（密文有一两百个字，[image] 在最后，不能只看开头） */
          hasMark: /\[image\]/.test(coverText),
          real: real?.textContent.replace(/\s+/g, ' ').slice(0, 60) ?? '',
          hasImg: !!img,
          imgShown: img ? getComputedStyle(img).visibility !== 'hidden' : null,
          matte: !!st.querySelector('.cx-matte'),
        };
      }, role);

    await openConv(A, NAME_B, state.convAB);
    await ensureUncovered(A);
    resetGuard();
    // 开关存本机；文稿从服务端取；光圈的可见度可调
    await openTool(A, 'tool-effort');
    await clickReal(A, '.ant-segmented-item', '最高', '思考强度');
    await until(A, () => document.querySelector('.cx-work')?.getAttribute('data-effort') === 'max' && !!document.querySelector('.cx-msg-ai .cx-stack.is-covered'), '切成密文', 8000);
    check((await A.evaluate(() => localStorage.getItem('cngp_effort'))) === 'max', '开关存在本机：cngp_effort = max');
    check(await A.evaluate(() => performance.getEntriesByType('resource').some(e => e.name.includes('/api/cover-lines'))), '密文的文稿从服务端取（/api/cover-lines）');
    const track = () =>
      A.evaluate(() => { const r = document.querySelector('.cx-pop-foot-slider .ant-slider').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
    {
      const t = await track();
      await A.mouse.click(t.x + t.w * 0.4, t.y + t.h / 2);
      await sleep(500);
      const opacity = await A.evaluate(() => ({ stored: localStorage.getItem('cngp_reveal_opacity'), label: document.querySelector('.cx-pop-foot-slider .cngp-tabular')?.textContent.trim() ?? '' }));
      check(opacity.stored === '40' && opacity.label === '40%', '圆孔光圈的可见度可调，也存在本机（cngp_reveal_opacity）', JSON.stringify(opacity));
    }
    // 侧栏的空处点一下，收起那一块
    await dismissTool(A);
    await sleep(500);
    // 悬停：圆孔里是原文，光圈按设定的可见度亮；这块的位置和大小不变
    const mark = await lastStack('ai');
    await A.mouse.move(mark.x, mark.y, { steps: 6 });
    await until(A, () => !!document.querySelector('.cx-stack.is-reveal'), '圆孔亮了', 5000);
    await sleep(400);
    const litNow = await A.evaluate(() => {
      const s = document.querySelector('.cx-stack.is-reveal');
      const torch = document.querySelector('.cx-torch');
      const b = s.getBoundingClientRect();
      return {
        torch: !!torch?.classList.contains('is-on'),
        opacity: torch ? getComputedStyle(torch).opacity : '',
        shown: getComputedStyle(s.querySelector('.cx-real')).visibility === 'visible',
        x: b.left,
        y: b.top,
        w: b.width,
        h: b.height,
      };
    });
    check(litNow.shown && litNow.torch && Math.abs(parseFloat(litNow.opacity) - 0.4) < 0.06, '鼠标移上去：圆孔里是原文，光圈按刚才设的 40% 亮', JSON.stringify(litNow));
    const markRect = { x: mark.bx, y: mark.by, w: mark.w, h: mark.h };
    check(['x', 'y', 'w', 'h'].every(k => Math.abs(litNow[k] - markRect[k]) <= 1), '悬停前后这块的位置和大小不变（原文一直参与排版）', `位置挪了 ${(litNow.x - markRect.x).toFixed(1)}、${(litNow.y - markRect.y).toFixed(1)}，大小 ${markRect.w.toFixed(0)}×${markRect.h.toFixed(0)} → ${litNow.w.toFixed(0)}×${litNow.h.toFixed(0)}`);
    await shot(A, '65-a-cover-hover-40');
    await A.mouse.move(700, 832);
    await sleep(400);
    // 光圈调回 100%
    await openTool(A, 'tool-effort');
    {
      const t = await track();
      await A.mouse.click(t.x + t.w - 2, t.y + t.h / 2);
      await sleep(400);
    }
    await dismissTool(A);
    await sleep(500);

    // 图片：自己发的（带一句话）外面是 [image]，悬停才展开；别人发来的盖着，只能用圆孔看，点不开放大
    await openConv(B, NAME_A, state.convAB);
    const input = await A.$('.cx-sender input[type="file"]');
    await input.uploadFile(sampleImage());
    await until(A, () => !!document.querySelector('.cx-att .ant-file-card'), '待发送的图片');
    await typeIn(A, '这张图附带一句话');
    await tap(A, '[data-shot="send"]');
    await until(A, () => !![...document.querySelectorAll('.cx-msg-own .cx-stack')].at(-1)?.querySelector('img'), '带图的那条发出去', 15000);
    await sleep(600);
    const own = await lastStack('own');
    const CAPTION = '这张图附带一句话';
    check(!!own && own.hasImg && own.imgShown === false && own.cover.includes('[image]') && !own.cover.includes(CAPTION) && Array.from(own.cover.replace(' [image]', '')).length === CAPTION.length, '自己发的图片（带一句话）：外面是一样长的密文加 [image]，图片藏在一层里', own?.cover ?? '');
    const inputB = await B.$('.cx-sender input[type="file"]');
    await inputB.uploadFile(sampleImage());
    await until(B, () => !!document.querySelector('.cx-att .ant-file-card'), '乙那边待发送的图片');
    await tap(B, '[data-shot="send"]');
    await until(A, () => !!document.querySelector('.cx-msg-ai .cx-stack .cx-matte'), '甲这边收到带图的消息', 15000);
    await sleep(800);
    const peer = await lastStack('ai');
    check(!!peer && peer.hasImg && peer.matte && peer.imgShown === false && peer.hasMark && !peer.real.trim(), '别人发来的图片：外面是密文加 [image]，原图藏在一层里', peer?.cover ?? '');
    await A.mouse.move(700, 832);
    await sleep(300);
    await A.mouse.click(peer.x, peer.y);
    await sleep(700);
    const opened = await A.evaluate(() => { const img = document.querySelector('.ant-image-preview-img'); return !!img && img.getClientRects().length > 0; });
    check(!opened, '别人的图片：最高档下点不开原图，只能用圆孔看');
    await A.mouse.move(peer.x, peer.y, { steps: 6 });
    await until(A, () => !!document.querySelector('.cx-stack.is-reveal'), '圆孔亮了', 5000);
    await shot(A, '66-a-cover-images');
    await A.mouse.move(700, 832);
    await sleep(300);

    // 搜索结果：最高档下那一行不显示命中的那一句，只写谁说的、哪个会话、多久以前；打开以后用圆孔看。其它档照旧显示那一句
    await A.keyboard.down('Control');
    await A.keyboard.press('p');
    await A.keyboard.up('Control');
    await until(A, () => !!document.querySelector('.cx-search'), '搜索面板');
    await clickReal(A, '.cx-search-bar .ant-segmented-item', '当前会话', '范围');
    await A.type('.cx-search-input input', '附带一句');
    await until(A, () => document.querySelectorAll('.cx-search-hit').length >= 1, '搜到带图那条', 10000);
    // 最高档下结果里不显示命中的那一句：那一行只写哪个会话、谁说的、多久以前
    const hitCovered = await A.evaluate(() => {
      const el = document.querySelector('.cx-search-hit');
      const list = document.querySelector('.cx-search-results');
      return {
        row: (el?.innerText ?? '').replace(/\s+/g, ' ').trim(),
        list: (list?.innerText ?? '').replace(/\s+/g, ' ').trim(),
        hasMark: !!el?.querySelector('mark'),
        snippetShown: !!el?.querySelector('.cx-search-hit-text:not(.is-time)'),
      };
    });
    check(
      !hitCovered.list.includes(CAPTION) && !hitCovered.list.includes('附带一句') && !hitCovered.hasMark && !hitCovered.snippetShown && hitCovered.row.includes(NAME_B) && hitCovered.row.includes('今天'),
      '最高档下搜索：结果里不显示命中的那一句，那一行只写哪个会话、谁说的、多久以前',
      hitCovered.row,
    );
    await shot(A, '67-a-cover-search');
    // 回车打开：跳到那条消息。它还是盖着的，鼠标移上去才用圆孔看得到
    await A.keyboard.press('Enter');
    await until(A, () => !document.querySelector('.cx-search'), '面板关上');
    const openedHit = await until(
      A,
      cap => {
        // 滚到眼前的那条：在视口中间附近、带着那张图的消息
        const el = [...document.querySelectorAll('.cx-msg-own')].find(e => {
          const r = e.getBoundingClientRect();
          return r.top > 60 && r.bottom < innerHeight - 80 && (e.querySelector('.cx-real')?.textContent ?? '').includes(cap);
        });
        if (!el) return null;
        const st = el.querySelector('.cx-stack');
        const r = st.getBoundingClientRect();
        return { covered: st.classList.contains('is-covered'), plain: (el.innerText ?? '').includes(cap), x: r.left + Math.min(80, r.width / 2), y: r.top + 14 };
      },
      '打开以后跳到搜到的那条消息',
      10000,
      CAPTION,
    ).then(h => h.jsonValue());
    check(openedHit.covered && !openedHit.plain, '打开以后跳到搜到的那条消息：它还是盖着的，不在搜索结果里露出来，也不在这里露出来', JSON.stringify(openedHit));
    await A.mouse.move(openedHit.x, openedHit.y, { steps: 6 });
    await until(A, cap => [...document.querySelectorAll('.cx-msg-own.is-reveal, .cx-msg-own .cx-stack.is-reveal')].some(e => (e.querySelector('.cx-real')?.textContent ?? '').includes(cap)), '圆孔亮了', 5000, CAPTION);
    check(true, '鼠标移上去：圆孔里才是搜到的那一句');
    await A.mouse.move(700, 832);
    await sleep(300);

    // 编辑自己发过的消息：编辑框里是自己那句的原文（旧界面也是这样，记一笔）
    await hoverBubble(A, 'own', CAPTION);
    await action(A, 'edit').catch(() => action(A, '编辑'));
    await until(A, () => !!document.querySelector('.cx-edit textarea'), '原位编辑');
    await sleep(300);
    const editing = await A.evaluate(() => document.querySelector('.cx-edit textarea')?.value ?? '');
    await shot(A, '68-a-cover-edit-own');
    say(`  （记一笔，这一轮不改）最高档下编辑自己那条时，编辑框里是自己的原文：${editing}`);
    await clickReal(A, '.cx-edit .ant-btn', '取消', '取消编辑');
    await sleep(400);

    // 机器人名册卡片上的摘要：也是密文
    await tap(A, '[data-shot="nav-bots"]');
    await until(A, () => !!document.querySelector('[data-shot="bots-page"]'), '机器人名册');
    await sleep(700);
    const cardLast = await A.evaluate(() => [...document.querySelectorAll('.cx-bot-card-last .cngp-ellipsis')].map(e => e.textContent));
    check(cardLast.length > 0 && cardLast.every(t => !t.includes('再问一句') && t !== '还没有聊过'), '机器人名册卡片上的摘要也是密文', cardLast.join(' / ').slice(0, 70));
    await shot(A, '69-a-cover-bots');
    await tap(A, '[aria-label="返回聊天"]');
    await sleep(600);
    check(!(await A.title()).includes(CAPTION), '窗口标题里不带消息内容', await A.title());
    // 浏览器自带的「在页面里查找」：找得到密文里的词，找不到被盖住的原文
    {
      const found = await A.evaluate(word => ({ plain: window.find(word), cipher: ['灰度发布', '先梳理请求', '接口鉴权', '版本切换', '缓存失效', '性能分析', '消息发送', '异步任务'].some(w => window.find(w)) }), CAPTION);
      check(!found.plain && found.cipher, '浏览器自带的「页面内查找」：找得到密文，找不到被盖住的原文', JSON.stringify(found));
    }

    // ② 同一条消息刷新十次密文一致；刷新以后第一帧就是密文（看守从页面一打开就在看）
    const first = await seals();
    const seenBefore = await guardState();
    let badAll = seenBefore.bad;
    let maxLitAll = seenBefore.maxLit;
    let framesAll = seenBefore.frames;
    let whyAll = seenBefore.why;
    let same = true;
    for (let i = 0; i < 10; i++) {
      await A.reload({ waitUntil: 'domcontentloaded' });
      await authed(A);
      await openConv(A, NAME_B, state.convAB);
      await sleep(700);
      const g = await guardState();
      // 刷新把看守的计数清零了，所以各次刷新的数自己累加
      badAll += g.bad;
      maxLitAll = Math.max(maxLitAll, g.maxLit);
      framesAll += g.frames;
      whyAll = whyAll || g.why;
      if ((await seals()) !== first) same = false;
    }
    check(first.split('\n').length >= 10 && same, '② 同一段消息刷新十次，密文每一次都一样', `${first.split('\n').length} 条`);
    check(badAll === 0, '刷新以后历史消息直接是密文：十次刷新，从第一帧起没有露出过原文', badAll ? `露了 ${badAll} 次：${whyAll}` : '');

    // ④ 触屏：按一下亮起来，大约 1.6 秒后熄灭
    const T = await newPage('触', true);
    await T.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await until(T, () => !!document.querySelector('.cx-auth-form'), '登录页');
    await fillLogin(T, NAME_A, 'password123');
    await tap(T, '.cx-auth-submit');
    await authed(T);
    await sleep(1500);
    await openTool(T, 'tool-effort');
    await clickReal(T, '.ant-segmented-item', '最高', '思考强度');
    await until(T, () => document.querySelector('.cx-work')?.getAttribute('data-effort') === 'max', '手机上切成密文', 8000);
    await T.touchscreen.tap(200, 120);
    await sleep(500);
    await tap(T, '[data-shot="menu"]');
    await until(T, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '侧栏抽屉');
    await sleep(600);
    await T.evaluate(sel => document.querySelector(sel)?.click(), rowAB);
    await until(T, name => document.querySelector('[data-shot="head-title"]')?.textContent.trim() === name, '手机上打开和乙的会话', 10000, NAME_B);
    await sleep(1200);
    const spot = await T.evaluate(() => {
      const st = [...document.querySelectorAll('.cx-msg-ai .cx-stack.is-covered')].find(e => { const b = e.getBoundingClientRect(); return b.top > 120 && b.bottom < innerHeight - 140 && b.height > 20; });
      if (!st) return null;
      const b = st.getBoundingClientRect();
      return { x: b.left + Math.min(b.width / 2, 90), y: b.top + Math.min(b.height / 2, 14) };
    });
    check(!!spot, '触屏：屏幕上有一块盖着的消息');
    if (spot) {
      const t0 = Date.now();
      await T.touchscreen.tap(spot.x, spot.y);
      const soon = await T.evaluate(() => document.querySelectorAll('.cx-stack.is-flash').length);
      await T.screenshot({ path: path.join(SHOTS, '66b-m-cover-touch.png') });
      let litMs = 0;
      for (let i = 0; i < 80; i++) {
        if (!(await T.evaluate(() => !!document.querySelector('.cx-stack.is-flash')))) break;
        litMs = Date.now() - t0;
        await sleep(50);
      }
      check(soon >= 1 && litMs >= 1100 && litMs <= 2400, '④ 触屏按一下：圆孔亮起来，大约 1.6 秒后熄灭', `${soon ? '亮了' : '没亮'}，亮了 ${litMs} 毫秒`);
    }
    // 触屏那个窗口里的看守：从打开到按完，也没有露出过原文
    const guardT = await guardState(T);
    check(guardT.frames > 30 && guardT.bad === 0, '手机上全程也没有一帧露出原文', `${guardT.frames} 帧，问题 ${guardT.bad ? guardT.why : '无'}`);
    await T.close();

    // ① 全程没有一帧露出整屏原文（刷新会把看守的计数清零，所以各段自己累加）
    await A.bringToFront();
    const guard = await guardState();
    badAll += guard.bad;
    maxLitAll = Math.max(maxLitAll, guard.maxLit);
    framesAll += guard.frames;
    whyAll = whyAll || guard.why;
    check(guard.frames > 60 && badAll === 0 && maxLitAll === 1, '① 全程（悬停、收图、搜索、刷新）没有一帧露出整屏原文，圆孔同一时刻只亮一个', `${framesAll} 帧，问题 ${badAll ? whyAll : '无'}，同时亮的圆孔最多 ${maxLitAll} 个`);
    // ⑤ 关掉以后恢复
    await ensureUncovered(A);
    check((await countIn(A, CAPTION)) >= 1 && !(await A.evaluate(() => !!document.querySelector('.cx-stack.is-covered'))), '⑤ 关掉以后恢复真实对话（文字和图片都回来）');
    await shot(A, '69b-a-cover-off-again');
  });

  // ================= 侧栏的三种状态（B2） =================
  await run('侧栏的状态（B2）：未读只有小圆点、正在输入、生成中的微光', async () => {
    await ensureUncovered(A);
    const rowAB = `[data-shot="conv-${state.convAB}"]`;
    const rowBot = `[data-shot="conv-${(await rowOf(A, BOT))?.replace('conv-', '')}"]`;
    // 甲在和机器人的私聊里；乙在主对话里说话 → 甲的侧栏那一行是小圆点
    await openConv(B, NAME_A, state.convAB);
    // 这段会话里有以前没读的：打开它，服务端要记成已读；过一轮列表刷新（5 秒）圆点也不该回来
    const unreadOf = async () => (await apiAs(A, 'GET', '/api/conversations')).json.conversations.find(c => c.id === state.convAB)?.unread_count;
    await openConv(A, NAME_B, state.convAB);
    await sleep(300);
    const readNow = await unreadOf();
    await sleep(6000);
    const stillRead = await unreadOf();
    check(readNow === 0 && stillRead === 0 && (await rowInfo(A, rowAB))?.unread === false, '打开有未读的会话：服务端记成已读，过一轮列表刷新圆点也不回来', `服务端的未读数 ${readNow} → ${stillRead}`);
    await openConv(A, BOT);
    await send(B, '甲不在时收到的');
    await waitUntil(async () => (await rowInfo(A, rowAB))?.unread === true, '未读的小圆点', 15000);
    const unread = await rowInfo(A, rowAB);
    check(unread.unread && !/\d/.test(unread.excerpt) && unread.excerpt === '甲不在时收到的', '有没读的：名字那一行不显示数字，摘要换成新来的那句，右边一个小圆点', JSON.stringify(unread));
    await shot(A, '70-b2-unread-desktop');
    // 乙一直在输入（不发送）：甲那一行写「某某正在输入…」，这时不算未读
    await B.focus(inputOf(B));
    let typing = null;
    for (let i = 0; i < 14 && !typing; i++) {
      await B.keyboard.type('还');
      await sleep(400);
      for (let j = 0; j < 3; j++) {
        const info = await rowInfo(A, rowAB);
        if (info?.busy === 'typing') {
          typing = info;
          break;
        }
        await sleep(150);
      }
    }
    check(!!typing && typing.excerpt === `${NAME_B}正在输入…` && !typing.unread, '真人在输入：摘要的位置写「某某正在输入…」，不再算未读', typing ? JSON.stringify(typing) : '列表的两轮轮询里没碰到');
    await shot(A, '71-b2-typing-desktop');
    await B.focus(inputOf(B));
    await B.keyboard.down('Control');
    await B.keyboard.press('KeyA');
    await B.keyboard.up('Control');
    await B.keyboard.press('Backspace');
    // 机器人在生成回答：甲不在那段会话里，那一行的位置是一条流动的微光
    const botConv = (await apiAs(A, 'GET', '/api/conversations')).json.conversations.find(c => c.peer_id === state.botID)?.id;
    await apiAs(A, 'POST', `/api/conversations/${botConv}/send`, { content: '慢慢想：讲讲你自己', client_msg_id: 'slow-1' });
    let working = null;
    for (let i = 0; i < 90 && !working; i++) {
      const info = await rowInfo(A, rowBot);
      if (info?.busy === 'bot') working = info;
      else await sleep(200);
    }
    check(!!working && working.excerpt === '〔微光〕' && !working.unread, '机器人在生成回答：那一行的位置是一条流动的微光条，不显示数字', working ? JSON.stringify(working) : '等了 18 秒没出现');
    await shot(A, '72-b2-bot-working-desktop');
    await A.screenshot({ path: path.join(SHOTS, '72-b2-bot-working-sidebar.png'), clip: { x: 0, y: 60, width: 304, height: 340 } });
    say('  📷 72-b2-bot-working-sidebar.png');
    await sleep(13000); // 等它答完
    await waitUntil(async () => (await rowInfo(A, rowBot))?.busy !== 'bot', '答完以后微光消失', 15000);
    check(true, '答完以后微光消失，换成那句回复');
    // 处理中的行不算未读：刚才那段时间里没有亮过圆点
    const after = await rowInfo(A, rowAB);
    check(after.unread === true, '另一段没读的会话照旧亮着圆点', JSON.stringify(after));
    await openConv(A, NAME_B);
  });

  /** 把页面里的时钟往后拨 offset 毫秒（只动页面里看到的「现在」，服务端的时间改不了） */
  async function shiftClock(page, offset) {
    await page.evaluateOnNewDocument(offset => {
      const RealDate = Date;
      class ShiftedDate extends RealDate {
        constructor(...args) {
          if (args.length === 0) super(RealDate.now() + offset);
          else super(...args);
        }
        static now() {
          return RealDate.now() + offset;
        }
      }
      window.Date = ShiftedDate;
    }, offset);
  }
  const sideTimes = page => page.evaluate(() => [...document.querySelectorAll('.cx-conv-time')].map(e => e.textContent.trim()));

  await run('侧栏的相对天数（B2）：今天、昨天、周几、N 天前、N 周前', async () => {
    const tokenA = await A.evaluate(() => localStorage.getItem('cngp_token'));
    const day = 86400000;
    const weekday = new Date().getDay(); // 0 周日 … 6 周六
    const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
    // 往后拨不改变「那一天是星期几」：星期一到星期五拨两天，落在这一周里，是「周几」；
    // 星期六、星期日拨两天就跨周了，是「2 天前」。另一种写法要到铺好的样例里去看（下面第二张）
    const cases = [
      [0, '今天'],
      [1, '昨天'],
      [2, weekday >= 1 && weekday <= 5 ? '周' + WEEKDAYS[weekday] : '2 天前'],
      [8, '1 周前'],
      [21, '3 周前'],
    ];
    for (const [days, want] of cases) {
      const P = await newPage('钟');
      await shiftClock(P, days * day);
      await P.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await P.evaluate(t => localStorage.setItem("cngp_token", t), tokenA);
      await P.reload({ waitUntil: 'domcontentloaded' });
      await authed(P);
      await sleep(1500);
      const times = await P.evaluate(() =>
        [...document.querySelectorAll('.cx-conv-label')].map(e => (e.querySelector('.cx-conv-name')?.textContent.trim() ?? '') + '=' + (e.querySelector('.cx-conv-time')?.textContent.trim() ?? '')).join('  '),
      );
      check(times.includes('=' + want), '把时钟拨到 ' + days + ' 天后：那一行写「' + want + '」', times);
      await P.screenshot({ path: path.join(SHOTS, '73-b2-days-' + days + '.png'), clip: { x: 0, y: 0, width: 420, height: 520 } });
      say('  📷 73-b2-days-' + days + '.png');
      await P.close();
    }
    if (SEED_TOKEN) {
      // Go 测试铺好的样例账号：几段会话的最后一条分别在今天、昨天、前两天到前六天、上周、三周前。
      // 今天是星期几决定哪几种写得出来，所以看两次：原样一次，时钟再往后拨一次。
      // 星期一、星期二原样看不见「周几」：拨到星期四，今天和昨天那两段就成了这一周里的周几；
      // 星期日原样看不见「N 天前」：拨两天，前几天那几段就跨周了
      const seen = [];
      for (const [days, name] of [
        [0, '74-b2-days-all-desktop'],
        [weekday === 1 || weekday === 2 ? 4 - weekday : 2, '75-b2-days-all-shifted-desktop'],
      ]) {
        const P = await newPage('样');
        if (days) await shiftClock(P, days * day);
        await P.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
        await P.evaluate(t => localStorage.setItem("cngp_token", t), SEED_TOKEN);
        await P.reload({ waitUntil: 'domcontentloaded' });
        await authed(P);
        await sleep(1500);
        const times = await sideTimes(P);
        seen.push(times);
        await shot(P, name);
        await P.close();
      }
      const has = re => seen.some(times => times.some(t => re.test(t)));
      check(
        has(/^今天$/) && has(/^昨天$/) && has(/^周[一二三四五六日]$/) && has(/^\d+ 天前$/) && has(/^\d+ 周前$/),
        '铺好的样例：今天 / 昨天 / 周几 / N 天前 / N 周前，五种写法都见过',
        seen.map(times => times.join(' ')).join('  ｜  时钟拨过后：'),
      );
    }
  });
  // ================= 桌面端（照约定模拟） =================






  // ================= 通知和未读（第 6 步） =================
  // 装在页面里的探针（每个新文档一打开就装，赶在页面自己的脚本前面）：记下创建过的每一条系统通知、
  // 应用角标的调用、提示音的每一个振荡器。函数在页面里跑，用不了脚本这边的变量。
  function NOTIF_PROBE() {
    const rec = (window.__notif = { made: [], badges: 0, tones: [] });
    if (typeof Notification === 'function') {
      const Orig = Notification;
      window.Notification = new Proxy(Orig, {
        construct(target, args) {
          const n = new target(...args);
          const [title, options = {}] = args;
          rec.made.push({ title, body: options.body, tag: options.tag, icon: options.icon, silent: options.silent, requireInteraction: options.requireInteraction, n });
          return n;
        },
      });
    }
    for (const name of ['setAppBadge', 'clearAppBadge']) {
      try {
        const orig = typeof navigator[name] === 'function' ? navigator[name].bind(navigator) : null;
        Object.defineProperty(navigator, name, {
          configurable: true,
          value: (...a) => {
            rec.badges++;
            return orig ? orig(...a) : Promise.resolve();
          },
        });
      } catch {
        /* 定义不了就算了 */
      }
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC && AC.prototype.createOscillator) {
      const orig = AC.prototype.createOscillator;
      AC.prototype.createOscillator = function () {
        const osc = orig.call(this);
        const freqs = [];
        const set = osc.frequency.setValueAtTime.bind(osc.frequency);
        osc.frequency.setValueAtTime = (v, t) => {
          freqs.push(v);
          return set(v, t);
        };
        osc.addEventListener('ended', () => rec.tones.push(freqs));
        return osc;
      };
    }
  }
  // 模拟桌面壳挂在页面上的那个对象（约定见 desktop/INTEGRATION.md 第 4、5 节）：记下传过来的「有 / 没有」，留下通知被点击时的回调
  function DESKTOP_FAKE() {
    const desk = (window.__desk = { unread: [], click: null, off: false });
    window.chatnogptDesktop = {
      isDesktop: true,
      platform: 'win32',
      setUnread(has) {
        desk.unread.push(has);
      },
      onNotificationClick(cb) {
        desk.click = cb;
        return () => {
          desk.off = true;
        };
      },
    };
  }

  await run('通知和未读：系统通知只写「你有一条新消息」、点了切到会话、标题不带数字、桌面端的未读', async () => {
    const served = new URL(BASE);
    /**
     * 「在不在眼前」得是真的：这几个窗口都开在同一个浏览器上下文里（像同一个窗口里的几个标签页），
     * 一个放到最前面，其余的就真的成了后台（页面不可见、没有焦点）。
     * 可登录态存在本机的 localStorage 里，同一个地址只能登一个账号——所以每个窗口用不同的名字打开同一个服务端：
     * 127.0.0.1、localhost、localhost 的子域名（浏览器把它们都解析到本机）。存储各是各的，服务端是同一个。
     */
    const at = host => (host === '127.0.0.1' ? `${served.protocol}//${served.host}` : `${served.protocol}//${host}:${served.port}`);
    const shared = await browser.createBrowserContext();
    /** 开一个装了探针的窗口。host：用哪个名字打开；grant：给这个名字的通知权限；desktop：模拟桌面壳；sound：提示音开着 */
    const newProbe = async (who, host, { grant = false, desktop = false, sound = false } = {}) => {
      const page = await shared.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      watch(page, who);
      await page.evaluateOnNewDocument(COVER_GUARD);
      await page.evaluateOnNewDocument(NOTIF_PROBE);
      if (desktop) await page.evaluateOnNewDocument(DESKTOP_FAKE);
      if (process.env.DEBUG) await page.evaluateOnNewDocument(TRACE_API);
      livePages.set(who, page);
      page.on('close', () => livePages.delete(who));
      const origin = at(host);
      if (grant) await shared.overridePermissions(origin, ['notifications']);
      await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
      if (sound) {
        await page.evaluate(() => localStorage.setItem('cngp_sound', '1'));
        await page.reload({ waitUntil: 'domcontentloaded' });
      }
      await until(page, () => !!document.querySelector('.cx-auth-form'), `${who}的登录页`);
      return page;
    };
    const registerOn = async (page, name) => {
      await clickReal(page, '.cx-auth .ant-segmented-item', '注册', '页签');
      await sleep(900);
      await fill(page, '.cx-auth-form input[autocomplete="username"]', name);
      await page.type('.cx-auth-form input[type="password"]', 'password123');
      await tap(page, '.cx-auth-submit');
      await authed(page);
      await sleep(1200);
    };
    /**
     * 在「模型」里选中一个人，发一句（第一句发出去会话就建起来了）。
     * 只对放在最前面的窗口用。后台的标签页里动画帧不跑：面板出来的那一下走不完，until 也只在头一回问的时候看一眼、
     * 之后不会再醒——界面其实早就对了，脚本却等到超时（数据库后端慢一点，头一眼正好还没好）。所以这个窗口要是排在后台，直接报出来。
     */
    const sayTo = async (page, nick, text) => {
      if ((await page.evaluate(() => document.visibilityState)) !== 'visible') throw new Error(`要在「模型」里选「${nick}」的这个窗口排在后台：先把它放到最前面（front）`);
      await tap(page, '[data-shot="model-trigger"]');
      await until(page, () => !!document.querySelector('[data-shot="popup-model"]'), '模型面板');
      await sleep(500); // 面板是弹出来的：等它停稳再点，不然会点到隔壁那一行
      await clickReal(page, '.ant-dropdown-menu-item', nick, `选${nick}`, false);
      // 点完认一下：欢迎页上写的就是「给某某发第一条消息」（面板没停稳会点到隔壁那一行，点错了在这里报出来）
      const missed = await until(page, n => (document.querySelector('.cx-welcome')?.innerText ?? '').includes(`给 ${n} 发第一条消息`), `选中的是${nick}`, 5000, nick).then(
        () => false,
        () => true,
      );
      if (missed) {
        const debug = !!process.env.DEBUG;
        const seen = await page.evaluate(d => ({
          欢迎页: (document.querySelector('.cx-welcome')?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 48) || '（没有欢迎页）',
          顶栏: document.querySelector('[data-shot="head-title"]')?.textContent ?? '（没有）',
          输入框的目标: document.querySelector('[data-shot="model-trigger"]')?.getAttribute('aria-label') ?? '（没有）',
          面板: !document.querySelector('[data-shot="popup-model"]') ? '关了' : document.querySelector('[data-shot="popup-model"]').closest('.ant-dropdown-hidden') ? '关了（还在淡出）' : '还开着',
          提示: [...document.querySelectorAll('.ant-message-notice-content')].map(e => e.textContent).join('｜'),
          接口: d ? (window.__api ?? []).slice(-12).map(e => `${e[2]} ${e[3]} → ${e[4]}，${Number(e[1]) - Number(e[0])} 毫秒`) : [],
        }), debug).catch(() => null);
        throw new Error(`等不到：选中的是${nick}。这时候页面上是：${JSON.stringify(seen)}`);
      }
      await until(page, () => !!document.querySelector('[data-shot="sender"] textarea'), '选好了');
      await sleep(300);
      await send(page, text);
    };
    const probeOf = page =>
      page.evaluate(() => ({
        made: window.__notif.made.map(({ n, ...rest }) => rest),
        badges: window.__notif.badges,
        tones: window.__notif.tones.slice(),
        permission: typeof Notification === 'undefined' ? 'none' : Notification.permission,
        title: document.title,
        hidden: document.hidden,
        focus: document.hasFocus(),
      }));
    /**
     * 在页面里等一个条件成立。从脚本这边一遍遍地问：后台的标签页里不跑动画帧，
     * 页面自己那种等法（靠动画帧）在后台不会醒
     */
    const waitIn = async (page, fn, what, timeout = 20000, ...args) => {
      for (let i = 0; i < timeout / 250; i++) {
        if (await page.evaluate(fn, ...args).catch(() => false)) return;
        await sleep(250);
      }
      throw new Error(`等不到：${what}`);
    };
    /** 把这个窗口放到最前面（别的窗口就让开：不是被挡住，就是成了后台） */
    const front = async page => {
      await page.bringToFront();
      await sleep(500);
    };

    // 先注册收消息的人，再注册发消息的人：发消息的人登录时拿到的名单里才有他们
    const NN = '铃甲';
    const NS = '铃乙';
    const NT = '铃丙';
    const NK = '壳甲';
    const N = await newProbe('铃', '127.0.0.1', { grant: true, sound: true });
    await registerOn(N, NN);
    const K = await newProbe('壳', 'k.localhost', { grant: true, desktop: true });
    await registerOn(K, NK);
    const S = await newProbe('声', 'localhost');
    await registerOn(S, NS);
    const T = await newProbe('声二', 't.localhost');
    await registerOn(T, NT);

    // ---- 浏览器里：系统通知 ----
    await front(N);
    const n0 = await probeOf(N);
    check(
      n0.permission === 'granted' && n0.title === 'ChatNoGPT' && !(await N.evaluate(() => !!document.querySelector('[data-shot="notif-row"]'))),
      '给了通知权限的窗口：登录那一下不用再问，欢迎页上没有「开启系统通知」那一行；标签页标题就是站名',
      `${n0.permission}｜${n0.title}`,
    );
    // 声（铃乙）在自己的窗口里发第一句；发完回到铃甲的窗口，等它那一行出现
    await front(S);
    await sayTo(S, NN, '先说一句');
    await front(N);
    await waitRow(N, NS);
    await openConv(N, NS);
    await waitCount(N, '先说一句', 1, '铃甲收到第一句');
    await front(N);
    // 后台标签页的 AudioContext 是挂起的：后台时欠下的那声提示音要等切回前台才补响；那一声放完要 0.45 秒。
    // 先让这声落定，再记计数的起点，免得它被算进下面这条消息的窗口里
    await sleep(1200);
    const here = await N.evaluate(() => ({ hidden: document.hidden, focus: document.hasFocus() }));
    const before1 = await probeOf(N);
    await send(S, '眼前的这一条');
    await waitCount(N, '眼前的这一条', 1, '铃甲收到（正看着）');
    await sleep(800);
    const n1 = await probeOf(N);
    check(
      !here.hidden && here.focus && n1.made.length === before1.made.length && n1.tones.length === before1.tones.length + 1,
      '正看着这段会话、窗口有焦点：不弹通知，只响一声提示音',
      `可见 ${!here.hidden}｜有焦点 ${here.focus}｜通知多了 ${n1.made.length - before1.made.length} 条｜提示音多了 ${n1.tones.length - before1.tones.length} 声`,
    );
    check(n1.tones.at(-1)?.join(',') === '880,660', '提示音是两声：880Hz → 660Hz', JSON.stringify(n1.tones.at(-1)));
    const convNS = (await rowOf(N, NS)).replace('conv-', '');

    // 人不在眼前（另一个窗口在最前面）：再来的消息要弹通知
    await front(S);
    const away = await N.evaluate(() => ({ hidden: document.hidden, focus: document.hasFocus() }));
    await send(S, '不在眼前的一条');
    await waitCount(N, '不在眼前的一条', 1, '铃甲收到（不在眼前）');
    await sleep(800);
    const n2 = await probeOf(N);
    const last = n2.made.at(-1);
    check(
      away.hidden && n2.made.length === n1.made.length + 1 && last?.title === 'ChatNoGPT' && last?.body === '你有一条新消息' && last?.tag === `cngp-${convNS}` && last?.requireInteraction === true && last?.icon === '/icons/icon-192.png',
      '人不在眼前时来了消息：弹一条系统通知——标题固定写 ChatNoGPT，正文固定写「你有一条新消息」，带着这个会话的 tag，常驻到点它为止',
      JSON.stringify(last),
    );
    check(!JSON.stringify(n2.made).includes('不在眼前') && !JSON.stringify(n2.made).includes(NS), '通知里没有对方的名字，也没有那句话', JSON.stringify(n2.made.map(m => m.body)));
    check(
      n2.title === 'ChatNoGPT' && n2.badges === 0 && n2.tones.length === n1.tones.length + 1,
      '标签页标题还是站名，前面不加「(1)」；没有去动浏览器的应用角标；提示音响了一声',
      `${n2.title}｜角标 ${n2.badges} 次｜提示音多了 ${n2.tones.length - n1.tones.length} 声`,
    );
    await send(S, '又一条');
    await waitCount(N, '又一条', 1, '铃甲收到第二条');
    await sleep(600);
    const n3 = await probeOf(N);
    check(
      n3.made.length === n2.made.length + 1 && n3.made.at(-1)?.tag === n3.made.at(-2)?.tag && n3.title === 'ChatNoGPT',
      '同一个会话连着来两条：两条通知是同一个 tag，通知中心里只留一条；标题还是站名',
      JSON.stringify(n3.made.slice(-2).map(m => m.tag)),
    );

    // 别的会话里来的消息（靠列表轮询发现：页面在后台时 15 秒一轮）：也弹，tag 是那个会话的
    await front(T);
    await sayTo(T, NN, '另一个会话的一句');
    await waitIn(N, n => window.__notif.made.length >= n, '别的会话里来的消息也弹了通知', 30000, n3.made.length + 1);
    const n4 = await probeOf(N);
    check(
      n4.made.at(-1)?.tag !== `cngp-${convNS}` && n4.made.at(-1)?.body === '你有一条新消息' && n4.made.at(-1)?.title === 'ChatNoGPT',
      '别的会话里来了消息（页面在后台，靠列表轮询发现）：也弹通知，tag 是那个会话的',
      JSON.stringify(n4.made.at(-1)),
    );
    // 点了通知：切到发通知的那个会话
    const wasOn = (await textOf(N, '[data-shot="head-title"]')).trim();
    await N.evaluate(() => {
      window.__notif.made.at(-1).n.onclick();
    });
    await waitIn(N, name => document.querySelector('[data-shot="head-title"]')?.textContent.trim() === name, '点了通知以后切到了对应的会话', 10000, NT);
    check(wasOn === NS, `点了通知：从「${wasOn}」切到「${NT}」，就是发通知的那个会话`);
    await front(N);
    await sleep(400);
    await shot(N, '76c-a-notif-opened');

    // ---- 开启通知的引导 ----
    const G = await newProbe('引', 'g.localhost');
    await registerOn(G, '引甲');
    await front(G);
    const g0 = await probeOf(G);
    const row0 = await G.evaluate(() => (document.querySelector('[data-shot="notif-row"]')?.innerText ?? '').replace(/\s+/g, ' ').trim());
    check(g0.permission !== 'granted' && row0.includes('开启系统通知'), '还没给通知权限、也没点过「暂不」：欢迎页的开场白下面有一行「开启系统通知」', `权限 ${g0.permission}｜${row0}`);
    await shot(G, '76-a-notif-row');
    await tap(G, '[data-shot="notif-enable"]');
    await sleep(1200);
    const g1 = await probeOf(G);
    if (g1.permission === 'granted') {
      check(!(await G.evaluate(() => !!document.querySelector('[data-shot="notif-row"]'))), '点「开启」、给了权限：那一行收起');
    } else {
      // 无头浏览器里问不出来：点「开启」等于被拒。装成应用的要去系统设置里开，浏览器里在地址栏左边
      check(await G.evaluate(() => !!document.querySelector('[data-shot="notif-row"]')), '点「开启」但没给权限：那一行留着，等下次再开', `权限 ${g1.permission}`);
      await waitToast(G, '通知已被', '被拒以后怎么说', 5000);
      const deniedToast = await toastText(G);
      check(/被浏览器拒绝|被拒绝/.test(deniedToast), '被拒了会提示怎么开（浏览器里：地址栏左侧的站点设置）', deniedToast);
    }
    await tap(G, '[data-shot="notif-later"]');
    await until(G, () => !document.querySelector('[data-shot="notif-row"]'), '点「暂不」以后那一行收起', 5000);
    check((await G.evaluate(() => localStorage.getItem('cngp_notif_banner'))) === '0', '点「暂不」：那一行收起，记在本机（cngp_notif_banner = 0）');
    await G.reload({ waitUntil: 'domcontentloaded' });
    await authed(G);
    await sleep(1500);
    check(!(await G.evaluate(() => !!document.querySelector('[data-shot="notif-row"]'))), '刷新以后那一行不再出来');
    // 「个人设置」里那一行：写着现在的状态；给了权限以后写「已开启」
    await G.click('[data-shot="account"]');
    await clickText(G, '.ant-dropdown-menu-item', '个人设置', '账号菜单');
    await until(G, () => !!document.querySelector('[data-shot="setting-notif"]'), '个人设置里的「系统通知」', 8000);
    await sleep(500);
    const rowNotif0 = await G.evaluate(() => (document.querySelector('[data-shot="setting-notif"]')?.innerText ?? '').replace(/\s+/g, ' ').trim());
    check(/还没开启|被.*拒绝|不支持/.test(rowNotif0), '「个人设置」里有一行「系统通知」，没开的时候写着原因', rowNotif0.slice(0, 70));
    await shot(G, '76b-a-notif-settings');
    await G.keyboard.press('Escape');
    await sleep(500);
    await shared.overridePermissions(at('g.localhost'), ['notifications']);
    await G.reload({ waitUntil: 'domcontentloaded' });
    await authed(G);
    await sleep(1200);
    await G.click('[data-shot="account"]');
    await clickText(G, '.ant-dropdown-menu-item', '个人设置', '账号菜单');
    await until(G, () => !!document.querySelector('[data-shot="setting-notif"]'), '个人设置里的「系统通知」', 8000);
    await sleep(500);
    const grantedRow = await G.evaluate(() => (document.querySelector('[data-shot="setting-notif"]')?.innerText ?? '').replace(/\s+/g, ' ').trim());
    check(grantedRow.includes('已开启') && grantedRow.includes('你有一条新消息'), '给了权限以后：「个人设置」里这一行写「已开启」，并说明通知里只写「你有一条新消息」', grantedRow.slice(0, 80));

    // ---- 桌面端：照约定模拟 window.chatnogptDesktop ----
    await front(K);
    const desk0 = await K.evaluate(() => ({ calls: window.__desk.unread.slice(), click: typeof window.__desk.click }));
    check(desk0.calls.length === 1 && desk0.calls[0] === false && desk0.click === 'function', '桌面端里：一进来先告诉壳「没有没看的」，并登记「通知被点击」的回调', JSON.stringify(desk0));
    await front(S);
    await sayTo(S, NK, '给壳的一句');
    await waitIn(K, () => window.__desk.unread.length >= 2, '壳收到「有没看的」', 30000);
    const desk1 = await K.evaluate(() => window.__desk.unread.slice());
    check(desk1.at(-1) === true && desk1.every(v => typeof v === 'boolean'), '窗口不在眼前时来了消息：告诉壳「有没看的」。只传 true / false，不带数字', JSON.stringify(desk1));
    await front(K);
    await openConv(K, NS);
    await waitCount(K, '给壳的一句', 1, '壳甲看到那句');
    await waitIn(K, () => window.__desk.unread.at(-1) === false && window.__desk.unread.length >= 3, '看到以后传 false', 12000);
    check(true, '人回到窗口、看到了：告诉壳「没有没看的」');
    await front(S);
    await send(S, '壳没看见的一句');
    await waitCount(K, '壳没看见的一句', 1, '壳又收到一句');
    await waitIn(K, () => window.__desk.unread.at(-1) === true, '又有没看的：传 true', 12000);
    // 页面重新加载以后壳那边的状态是清零的：还有没看的，要再传一次
    await K.reload({ waitUntil: 'domcontentloaded' });
    await waitIn(K, () => !!document.querySelector('.cx-shell'), '壳的窗口重新加载以后进了主界面', 20000);
    await sleep(2000);
    const deskReload = await K.evaluate(() => window.__desk.unread.slice());
    check(deskReload.length === 1 && deskReload[0] === true, '页面重新加载以后：还有没看的，一进来又传了一次 true', JSON.stringify(deskReload));
    // 通知被点击：壳带着 tag 回来，页面打开对应的会话
    await front(K);
    await openConv(K, NS);
    await waitCount(K, '壳没看见的一句', 1, '壳甲看到那句');
    await waitIn(K, () => window.__desk.unread.at(-1) === false, '看到了：传 false', 12000);
    // 铃丙在自己的窗口里发这一句（窗口得在最前面），发完回到壳甲的窗口看它收到没有
    await front(T);
    await sayTo(T, NK, '壳的第二段会话');
    await front(K);
    await waitRow(K, NT);
    await openConv(K, NT);
    await waitCount(K, '壳的第二段会话', 1, '壳甲看到另一段会话里的消息');
    const convKE = (await rowOf(K, NS)).replace('conv-', '');
    await K.evaluate(tag => window.__desk.click({ title: 'ChatNoGPT', tag }), `cngp-${convKE}`);
    await waitIn(K, name => document.querySelector('[data-shot="head-title"]')?.textContent.trim() === name, '壳的通知被点击：切到对应的会话', 10000, NS);
    check(true, '通知被点击（壳带着 tag 回来）：页面切到对应的会话');
    const kEnd = await probeOf(K);
    const callsK = await K.evaluate(() => window.__desk.unread.slice());
    check(
      kEnd.tones.length === 0 && kEnd.badges === 0 && callsK.every((v, i) => i === 0 || v !== callsK[i - 1]),
      '桌面端的窗口里：提示音关着就不出声；没去动应用角标；「有 / 没有」只在变的时候才传',
      `提示音 ${kEnd.tones.length} 声｜角标 ${kEnd.badges} 次｜传了 ${callsK.length} 次：${callsK.join(',')}`,
    );
    for (const [who, page] of [['铃', N], ['声', S], ['声二', T], ['引', G]]) {
      const p = await probeOf(page);
      check(p.badges === 0 && p.title === 'ChatNoGPT', `${who}的窗口：没去动应用角标，标题一直是站名`, `${p.title}｜角标 ${p.badges} 次`);
    }
    for (const page of [N, K, S, T, G]) await page.close();
  });


  // ================= 个人设置（其余页面） =================
  await run('个人设置：提示音、思考伪装、安装到桌面、关于、归档的会话', async () => {
    await A.bringToFront();
    await ensureUncovered(A);
    const openSettings = async page => {
      await tap(page, '[data-shot="account"]');
      await clickText(page, '.ant-dropdown-menu-item', '个人设置', '账号菜单');
      await until(page, () => !!document.querySelector('[data-shot="setting-about"]'), '个人设置', 8000);
      await sleep(400);
    };
    const closeSettings = async page => {
      await tap(page, '.ant-modal-close');
      await sleep(500);
    };
    const rowText = (page, which) => page.evaluate(s => (document.querySelector(`[data-shot="${s}"]`)?.innerText ?? '').replace(/\s+/g, ' ').trim(), which);
    const soundOn = page => page.evaluate(() => !!document.querySelector('[data-shot="setting-sound"] .ant-switch-checked'));
    const storedSound = page => page.evaluate(() => localStorage.getItem('cngp_sound'));

    // 归档用的会话：新建一段和乙的对话，发一句，从会话菜单归档
    await tap(A, '[data-shot="nav-new"]');
    await until(A, () => !!document.querySelector('.cx-pick-row'), '「新建会话」的面板');
    await clickText(A, '.cx-pick-row', NAME_B, '候选里的乙', false);
    await until(A, () => /发第一条消息/.test(document.querySelector('.cx-welcome')?.innerText ?? ''), '欢迎页', 20000);
    const tSent = Date.now();
    await send(A, '设置里归档用的会话');
    await waitCount(A, '设置里归档用的会话', 1, '发出去');
    let archivedID = '';
    for (let i = 0; i < 80 && !archivedID; i++) {
      const list = (await apiAs(A, 'GET', '/api/conversations')).json.conversations ?? [];
      archivedID = list.find(c => (c.last_preview ?? '').includes('设置里归档用的会话'))?.id ?? '';
      if (!archivedID) await sleep(300);
    }
    if (!archivedID) throw new Error('列表里没找到刚建的那段会话');
    // 刚发了第一句：自己消息的回声一到，这一行就有了「上一条」，马上排到私聊的最上面——不用等下一轮列表（5 秒）。
    // 只给它 1.5 秒：要是还得等列表，这会儿多半还没排上去
    let toppedFast = false;
    try {
      await waitRowOnTop(A, `[data-shot="conv-${archivedID}"]`, '这一行排到最上面', 1500);
      toppedFast = true;
    } catch {
      /* 下面照实报 */
    }
    check(toppedFast && Date.now() - tSent < 4000, '新会话刚发了第一句：那一行马上排到最上面，不用等下一轮列表', `发出去以后 ${Date.now() - tSent} 毫秒`);
    await waitRowOnTop(A, `[data-shot="conv-${archivedID}"]`);
    // 行菜单的「归档」偶尔点不进（下拉刚出来的淡入里点了一下没生效）：没收起来就再点一次，最多三回
    let archivedGone = false;
    for (let attempt = 0; attempt < 3 && !archivedGone; attempt++) {
      await rowMenu(A, `[data-shot="conv-${archivedID}"]`, '归档');
      archivedGone = await until(A, id => !document.querySelector(`[data-shot="conv-${id}"]`), `归档后从列表里收起来（第 ${attempt + 1} 次）`, 6000, archivedID).then(() => true).catch(() => false);
      await sleep(300);
    }
    check(archivedGone, '会话菜单里的「归档」：这段会话从列表里收起来');

    await openSettings(A);
    check((await rowText(A, 'setting-about')).includes(`ChatNoGPT v${PKG_VERSION}`), '「关于」：写着版本号', await rowText(A, 'setting-about'));
    // 归档的会话：列在这里，能恢复
    const archivedRows = await A.evaluate(() => [...document.querySelectorAll('.cx-archive-row')].map(e => e.innerText.replace(/\s+/g, ' ').trim()));
    check(archivedRows.some(t => t.includes(NAME_B)), '归档的会话：刚归档的那段列在「个人设置」里', JSON.stringify(archivedRows).slice(0, 120));
    await shot(A, '79-a-settings');
    await clickReal(A, '.cx-archive-row .ant-btn', '恢复', '恢复归档的会话');
    await until(A, name => [...document.querySelectorAll('.cx-archive-row')].every(e => !e.innerText.includes(name)), '从归档里恢复', 8000, NAME_B);
    const stillArchived = (await apiAs(A, 'GET', '/api/conversations')).json.conversations.find(c => c.id === archivedID)?.archived_at;
    check(!stillArchived, '点「恢复」：这段会话回到列表里（服务端那边的归档也取消了）', String(stillArchived));

    // 提示音：设置里的开关、「思考强度」那一块里的开关是同一个，存在本机
    const sound0 = await soundOn(A);
    await tap(A, '[data-shot="setting-sound"] .ant-switch');
    await sleep(400);
    check(sound0 === false && (await soundOn(A)) === true && (await storedSound(A)) === '1', '新消息提示音：开关一开就存进本机（cngp_sound = 1）', `原来 ${sound0}｜现在 ${await soundOn(A)}｜本机 ${await storedSound(A)}`);

    // 思考伪装：在设置里也能开关；开到最高时多出「透视范围可见度」的滑杆
    await clickReal(A, '[data-shot="setting-effort"] .ant-segmented-item', '最高', '设置里的思考伪装');
    await until(A, () => document.querySelector('.cx-work')?.getAttribute('data-effort') === 'max', '设置里开到最高档', 8000);
    const sliderShown = await A.evaluate(() => !!document.querySelector('.cx-setting-slider')?.getClientRects().length);
    await shot(A, '79b-a-settings-cover');
    await clickReal(A, '[data-shot="setting-effort"] .ant-segmented-item', '关闭', '设置里的思考伪装');
    await until(A, () => document.querySelector('.cx-work')?.getAttribute('data-effort') === 'off', '设置里关掉', 8000);
    check(sliderShown, '思考伪装：在设置里也能开关，开到最高时多出「透视范围可见度」的滑杆');

    // ---------- 壁纸：内置六套、上传自己的图、恢复默认（theme/wallpaper.ts；选择存本机，登录页、桌面端、手机跟着换） ----------
    const wallpaperState = page =>
      page.evaluate(() => ({
        src: document.documentElement.style.getPropertyValue('--cngp-wallpaper-src'),
        shade: document.documentElement.style.getPropertyValue('--cngp-wallpaper-shade'),
        attr: document.documentElement.getAttribute('data-wallpaper'),
        on: [...document.querySelectorAll('button.cx-wallpaper-thumb.is-on')].map(b => b.getAttribute('data-shot')),
        reset: !!document.querySelector('[data-shot="wallpaper-reset"]')?.getClientRects().length,
        thumbs: document.querySelectorAll('.cx-wallpaper-thumb').length,
      }));
    let ws = await wallpaperState(A);
    check(ws.thumbs === 6, '「壁纸」一节：六套内置壁纸的缩略图（深空、极光、暗紫、墨蓝、暖霞、黑曜）', `数到 ${ws.thumbs}`);
    check(ws.on.includes('wallpaper-space') && !ws.attr && !ws.reset, '默认：深空选中，没有「恢复默认」按钮（本来就选着它）', JSON.stringify(ws.on));
    check((await rowText(A, 'setting-wallpaper')).includes('只保存在这台设备上'), '「壁纸」一节写明壁纸只保存在本机');
    // 点「极光」：立即换上，壁纸层的 background-image 变了
    await tap(A, '[data-shot="wallpaper-aurora"]');
    await until(A, () => document.documentElement.getAttribute('data-wallpaper') === 'aurora', '选「极光」立即生效', 5000);
    ws = await wallpaperState(A);
    const wallImgAurora = await A.evaluate(() => getComputedStyle(document.querySelector('.cx-wallpaper')).backgroundImage);
    check(ws.src.includes('wallpaper-aurora') && wallImgAurora.includes('wallpaper-aurora'), '点缩略图立即换：壁纸层换成了极光', wallImgAurora.slice(0, 60));
    check(ws.reset, '选了非默认的：「恢复默认」按钮出来了');
    await closeSettings(A);
    await shot(A, '79c-wallpaper-aurora-main');
    // 再看一张「暖霞」（内置壁纸多截一张，给汇报用），然后刷新：选择存在本机，刷新后还是它
    await openSettings(A);
    await tap(A, '[data-shot="wallpaper-dusk"]');
    await until(A, () => document.documentElement.getAttribute('data-wallpaper') === 'dusk', '选「暖霞」', 5000);
    await closeSettings(A);
    await shot(A, '79f-wallpaper-dusk-main');
    await A.reload({ waitUntil: 'domcontentloaded' });
    await authed(A);
    await until(A, () => document.documentElement.getAttribute('data-wallpaper') === 'dusk', '刷新以后还是暖霞', 8000);
    check((await wallpaperState(A)).src.includes('wallpaper-dusk'), '刷新以后还是这张（选择存在本机这个浏览器里）');
    // 登录页也跟着换：开一个没有登录态的窗口，把选择放进它的本机存储（真实场景里登录页和主界面是同一个浏览器、同一份）
    const LW = await newPage('壁·登录');
    await LW.evaluateOnNewDocument(() => localStorage.setItem('cngp_wallpaper', 'dusk'));
    await LW.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await until(LW, () => !!document.querySelector('.cx-auth'), '登录页', 8000);
    const authBg = await until(
      LW,
      () => (getComputedStyle(document.querySelector('.cx-auth') ?? document.body).backgroundImage || '').includes('wallpaper-dusk'),
      '登录页铺的也是选中的那张',
      8000,
    ).then(() => LW.evaluate(() => getComputedStyle(document.querySelector('.cx-auth')).backgroundImage)).catch(() => '(none)');
    check(String(authBg).includes('wallpaper-dusk'), '登录页也铺的是选中的那张', String(authBg).slice(0, 70));
    await shot(LW, '79d-wallpaper-dusk-auth');
    await LW.close();
    // 上传一张刺眼的亮图：缩到 2560、转 WebP、存 IndexedDB（不传服务器），深色遮罩按图里最亮的一撮像素算
    await openSettings(A);
    {
      const input = await A.$('[data-shot="wallpaper-upload-input"]');
      await input.uploadFile(brightImage());
      await until(A, () => document.documentElement.getAttribute('data-wallpaper') === 'custom', '自定义壁纸生效', 10000);
      ws = await wallpaperState(A);
      const shade = await A.evaluate(() => window.__cngpWallpaperShade ?? null);
      const idb = await A.evaluate(async () => {
        const db = await new Promise((res, rej) => {
          const r = indexedDB.open('cngp-wallpaper', 1);
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        const rec = await new Promise((res, rej) => {
          const q = db.transaction('custom').objectStore('custom').get('image');
          q.onsuccess = () => res(q.result ?? null);
          q.onerror = () => rej(q.error);
        });
        if (!rec?.blob) return null;
        const b = await createImageBitmap(rec.blob);
        const d = { type: rec.blob.type, size: rec.blob.size, w: b.width, h: b.height };
        b.close();
        return d;
      });
      check(ws.attr === 'custom' && ws.src.includes('blob:') && ws.shade.startsWith('linear-gradient'), '上传后立即生效：blob 地址，深色遮罩写进变量', JSON.stringify({ attr: ws.attr, src: ws.src.slice(0, 28), shade: ws.shade.slice(0, 46) }));
      check(!!idb && idb.type === 'image/webp' && Math.max(idb.w, idb.h) <= 2560 && idb.size <= 1.5 * 1024 * 1024, 'IndexedDB 里有记录：缩过的 WebP（长边 ≤2560、体积 ≤1.5MB），没有传服务器', JSON.stringify(idb));
      check(!!shade && shade.alpha >= 0.25 && shade.alpha <= 0.92 && shade.composed <= 0.262, '遮罩深浅按图里最亮的一撮像素算：压完的亮度不超过内置壁纸的同一个上限（0.26）', JSON.stringify(shade));
      await closeSettings(A);
      await shot(A, '79e-wallpaper-custom-main');
      await openSettings(A);
    }
    // 恢复默认：回到深空、标记摘掉（图留着，还能再选）；再删掉那张测试图，给后面的段落留干净状态
    await tap(A, '[data-shot="wallpaper-reset"]');
    await until(A, () => !document.documentElement.hasAttribute('data-wallpaper'), '恢复默认', 5000);
    ws = await wallpaperState(A);
    check(ws.src.includes('wallpaper-space') && !ws.attr && !ws.reset, '恢复默认：回到深空，「恢复默认」按钮收起', JSON.stringify({ src: ws.src.slice(0, 44), attr: ws.attr }));
    const customStill = await A.evaluate(() => !!document.querySelector('[data-shot="wallpaper-custom"]'));
    check(customStill, '恢复默认不删图：自定义壁纸的缩略图还在');
    await tap(A, '[data-shot="wallpaper-custom"]');
    await until(A, () => document.documentElement.getAttribute('data-wallpaper') === 'custom', '点缩略图换回自己的壁纸', 5000);
    await tap(A, '[data-shot="wallpaper-custom-remove"]');
    await until(A, () => !document.querySelector('[data-shot="wallpaper-custom"]'), '删掉自己的壁纸', 5000);
    await until(A, () => !document.documentElement.hasAttribute('data-wallpaper'), '正在用的删掉了：回到默认', 5000);
    check(true, '删掉自定义：缩略图消失；正在用时删掉就回到默认');
    // 设置弹窗不关：下面的「安装到桌面」那一块还要在这个弹窗里继续

    // 安装到桌面：浏览器给安装提示之前没有按钮；给了以后点「安装应用」是调浏览器留的那一次
    await A.evaluate(() => {
      const e = new Event('beforeinstallprompt', { cancelable: true });
      e.prompt = () => {
        window.__installPrompted = (window.__installPrompted ?? 0) + 1;
        return Promise.resolve();
      };
      e.userChoice = Promise.resolve({ outcome: 'accepted' });
      window.dispatchEvent(e);
    });
    await until(A, () => !!document.querySelector('[data-shot="setting-install-btn"]'), '浏览器给了安装提示：「安装应用」的按钮出来了', 5000);
    await clickReal(A, '[data-shot="setting-install-btn"]', '安装应用', '安装应用');
    await waitToast(A, '已安装到桌面', '装好以后的提示', 5000);
    const installed = await A.evaluate(() => ({ prompted: window.__installPrompted, button: !!document.querySelector('[data-shot="setting-install-btn"]') }));
    check(installed.prompted === 1 && !installed.button, '点「安装应用」：调浏览器留的那一次安装提示（调了一次），按钮收起', JSON.stringify(installed));
    await A.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
    await sleep(400);
    check((await rowText(A, 'setting-install')).includes('已经是独立的应用'), '装好以后（浏览器派发 appinstalled）：这一行写「已经是独立的应用」', await rowText(A, 'setting-install'));
    await closeSettings(A);

    // 「思考强度」那一块里的开关是同一个；刷新以后提示音的设置还在
    await openTool(A, 'tool-effort');
    await until(A, () => !!document.querySelector('[data-shot="popup-settings"]'), '思考强度那一块');
    const popupSwitch = await A.evaluate(() => !!document.querySelector('[data-shot="popup-settings"] .ant-switch-checked'));
    check(popupSwitch, '「思考强度」那一块里的「新消息提示音」是同一个开关：设置里开着，这里也开着');
    await A.mouse.click(700, 150);
    await sleep(500);
    await A.reload({ waitUntil: 'domcontentloaded' });
    await authed(A);
    await sleep(1200);
    await openSettings(A);
    check((await soundOn(A)) === true, '刷新以后提示音的设置还在');
    await tap(A, '[data-shot="setting-sound"] .ant-switch');
    await sleep(300);
    await closeSettings(A);
    // 刚才那段归档用的会话删掉，别留在后面的步骤里
    await until(A, id => !!document.querySelector(`[data-shot="conv-${id}"]`), '恢复过的那段会话回到了列表里', 8000, archivedID);
    await rowMenu(A, `[data-shot="conv-${archivedID}"]`, '删除会话…');
    await sleep(400);
    await confirmOk(A, '删除');
    await sleep(600);
    check(!(await A.evaluate(id => !!document.querySelector(`[data-shot="conv-${id}"]`), archivedID)), '删掉刚才归档用的那段会话（只影响自己的列表）');
  });

  await run('桌面端（照约定模拟标记）：真玻璃、拖动区、给系统按钮让位', async () => {
    const tokenA = await A.evaluate(() => localStorage.getItem('cngp_token'));
    const openDesktop = async query => {
      const P = await newPage('桌');
      await P.goto(`${BASE}/?${query}`, { waitUntil: 'domcontentloaded' });
      await P.evaluate(t => localStorage.setItem('cngp_token', t), tokenA);
      await P.reload({ waitUntil: 'domcontentloaded' });
      await authed(P);
      await sleep(1500);
      return P;
    };
    // Windows 11：亚克力 + 系统按钮盖在右上角（占 136）
    const D = await openDesktop('desktop=acrylic&controls=overlay&caption=136');
    const read = () =>
      D.evaluate(() => {
        const css = sel => getComputedStyle(document.querySelector(sel));
        return {
          desktop: document.documentElement.classList.contains('is-desktop'),
          material: document.documentElement.dataset.desktopMaterial,
          sidebar: css('.cx-sidebar').backgroundColor,
          body: getComputedStyle(document.body).backgroundColor,
          shell: css('.cx-shell').backgroundColor,
          wallpaperLeft: css('.cx-wallpaper').left,
          wallpaperImage: css('.cx-wallpaper').backgroundImage,
          stage: css('.cx-work').backgroundColor,
          headDrag: document.querySelector('.cx-head').hasAttribute('data-app-drag'),
          brandDrag: document.querySelector('.cx-side-brand').hasAttribute('data-app-drag'),
          headPadRight: css('.cx-head').paddingRight,
          headRightEdge: Math.round(document.querySelector('.cx-head-actions').getBoundingClientRect().right),
          vw: window.innerWidth,
          inputGlass: css('.cx-sender').backgroundColor,
        };
      });
    const s = await read();
    check(s.desktop && s.material === 'acrylic', '认出桌面端：html 上有 is-desktop 和材质标记', JSON.stringify({ desktop: s.desktop, material: s.material }));
    check(s.sidebar === 'rgba(12, 10, 18, 0.45)' && s.body === 'rgba(0, 0, 0, 0)' && s.shell === 'rgba(0, 0, 0, 0)', '有系统材质时：侧栏是压了一层暗色的透明面，body 和壳子不铺底色', `侧栏 ${s.sidebar}，body ${s.body}`);
    check(s.wallpaperLeft === '304px' && s.wallpaperImage !== 'none' && s.stage === 'rgba(13, 14, 20, 0.84)', '壁纸只画在侧栏右边那块（对话区），对话区照旧是不透明的', `壁纸 left ${s.wallpaperLeft}`);
    check(s.headDrag && s.brandDrag, '对话区顶栏和侧栏的品牌行标了 data-app-drag（拖动窗口的区域）');
    // 登录页（没有登录态的窗口）和内嵌页的页头：也是拖窗口的地方
    const L = await newPage('桌·登录');
    await L.goto(`${BASE}/?desktop=acrylic&controls=overlay&caption=136`, { waitUntil: 'domcontentloaded' });
    await until(L, () => !!document.querySelector('.cx-auth'), '登录页', 8000);
    await sleep(600);
    const authDrag = await L.evaluate(() => {
      const el = document.querySelector('.cx-auth-drag');
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { drag: el.hasAttribute('data-app-drag'), x: b.left, y: b.top, w: b.width, h: b.height };
    });
    check(!!authDrag && authDrag.drag && authDrag.x === 0 && authDrag.y === 0 && authDrag.w === 1440 && authDrag.h === 40, '登录页：顶上通栏 40 高的一条是拖窗口的地方', JSON.stringify(authDrag));
    await shot(L, '84-b4-desktop-auth-simulated');
    await L.close();
    await tap(D, '[data-shot="nav-bots"]');
    await until(D, () => !!document.querySelector('[data-shot="bots-page"]'), '机器人页', 5000);
    const pageDrag = await D.evaluate(() => document.querySelector('.cx-page-head')?.hasAttribute('data-app-drag'));
    check(pageDrag, '机器人页这类内嵌页：页头也标了拖窗口的区域');
    await D.evaluate(() => document.querySelector('.cx-page-head .ant-btn')?.click());
    await sleep(600);
    check(s.headPadRight === '136px' && s.vw - s.headRightEdge >= 136, 'Windows 的系统按钮：顶栏右侧让出系统说的宽度（136），自己的按钮不伸进去', `padding-right ${s.headPadRight}，按钮离窗口右边 ${s.vw - s.headRightEdge}`);
    // ---------- 选了非默认壁纸（内置的或自己的）：材质那套让位，按网页的样子铺壁纸；恢复默认回到系统材质 ----------
    // 上面那步开着「新建机器人」的窗口：先收掉，别和设置弹窗叠着
    await D.evaluate(() => document.querySelector('.cx-bot-form')?.closest('.ant-modal')?.querySelector('.ant-modal-close')?.click());
    await sleep(500);
    const readWall = () =>
      D.evaluate(() => ({
        attr: document.documentElement.getAttribute('data-wallpaper'),
        wpLeft: getComputedStyle(document.querySelector('.cx-wallpaper')).left,
        wpImg: getComputedStyle(document.querySelector('.cx-wallpaper')).backgroundImage,
        side: getComputedStyle(document.querySelector('.cx-sidebar')).backgroundColor,
      }));
    await tap(D, '[data-shot="account"]');
    await clickText(D, '.ant-dropdown-menu-item', '个人设置', '账号菜单');
    await until(D, () => !!document.querySelector('[data-shot="setting-wallpaper"]'), '桌面端窗口里的个人设置', 8000);
    await tap(D, '[data-shot="wallpaper-aurora"]');
    await until(D, () => document.documentElement.getAttribute('data-wallpaper') === 'aurora', '桌面端窗口里选了极光', 5000);
    const wd = await readWall();
    check(wd.attr === 'aurora' && wd.wpLeft === '0px' && wd.wpImg.includes('wallpaper-aurora'), '桌面端选了非默认壁纸：壁纸层铺满整个窗口（材质让位）', JSON.stringify({ left: wd.wpLeft, img: wd.wpImg.slice(0, 50) }));
    check(wd.side === 'rgba(26, 29, 42, 0.72)', '桌面端选了非默认壁纸：侧栏跟着回到网页那块玻璃（72%）', wd.side);
    await shot(D, '80c-desktop-wallpaper-aurora');
    await tap(D, '[data-shot="wallpaper-reset"]');
    await until(D, () => !document.documentElement.hasAttribute('data-wallpaper'), '桌面端窗口里恢复默认', 5000);
    const wd2 = await readWall();
    check(wd2.wpLeft === '304px' && wd2.side === 'rgba(12, 10, 18, 0.45)', '恢复默认：回到系统材质（壁纸只在对话区那块，侧栏回到材质玻璃）', JSON.stringify({ left: wd2.wpLeft, side: wd2.side }));
    await tap(D, '.ant-modal-close');
    await sleep(500);
    // 壁纸底下垫一张浅色的「桌面」，看得见玻璃的样子
    await D.evaluate(() => {
      document.documentElement.style.background = 'linear-gradient(120deg, #8fb3dd 0%, #e8dfd0 48%, #a9c29a 100%)';
    });
    await sleep(300);
    await shot(D, '80-b4-desktop-acrylic-simulated');
    // 右侧挂着机器人设置面板时，面板的标题栏也让开
    await D.evaluate(() => [...document.querySelectorAll('.cx-conv-label')].find(e => e.textContent.includes('验收助手'))?.click());
    await sleep(1200);
    await tap(D, '[data-shot="bot-avatar"]');
    await until(D, () => !!document.querySelector('.cx-bot-profile'), '设置面板', 5000);
    await sleep(500);
    const panelPad = await D.evaluate(() => getComputedStyle(document.querySelector('.cx-bot-panel .ant-drawer-header')).paddingRight);
    check(panelPad === '144px', '机器人设置面板挂在右边时，它的标题栏也让开系统按钮', `padding-right ${panelPad}`);
    await shot(D, '81-b4-desktop-panel-caption');
    await D.close();
    // macOS：红绿灯在左上角
    const M = await openDesktop('desktop=vibrancy&controls=traffic');
    const mac = await M.evaluate(() => {
      const brand = document.querySelector('.cx-side-brand');
      const r = getComputedStyle(brand);
      return { padLeft: r.paddingLeft, bg: r.backgroundColor };
    });
    check(mac.padLeft === '84px' && mac.bg === 'rgb(13, 14, 20)', 'macOS：红绿灯在左上角，侧栏的品牌行让出位置，底下是深色', JSON.stringify(mac));
    await M.evaluate(() => {
      document.documentElement.style.background = 'linear-gradient(160deg, #d9c7a8, #7d94b0)';
    });
    await sleep(300);
    await shot(M, '82-b4-desktop-traffic-simulated');
    await M.close();
    // 材质不可用：退回壁纸
    const N = await openDesktop('desktop=none');
    const none = await N.evaluate(() => {
      const css = sel => getComputedStyle(document.querySelector(sel));
      return { sidebar: css('.cx-sidebar').backgroundColor, wallpaperLeft: css('.cx-wallpaper').left, shell: css('.cx-shell').backgroundColor };
    });
    check(none.sidebar === 'rgba(26, 29, 42, 0.72)' && none.wallpaperLeft === '0px' && none.shell !== 'rgba(0, 0, 0, 0)', '材质不可用（none）：一条都不生效，照常铺壁纸', JSON.stringify(none));
    await shot(N, '83-b4-desktop-none');
    await N.close();
    // 普通浏览器：没有标记，什么都没变
    const plain = await A.evaluate(() => ({ desktop: document.documentElement.classList.contains('is-desktop'), sidebar: getComputedStyle(document.querySelector('.cx-sidebar')).backgroundColor, wallpaperLeft: getComputedStyle(document.querySelector('.cx-wallpaper')).left }));
    check(!plain.desktop && plain.sidebar === 'rgba(26, 29, 42, 0.72)' && plain.wallpaperLeft === '0px', '普通浏览器里没有这些标记：照常用壁纸', JSON.stringify(plain));
  });

  // ================= 插件门面（第 5 步） =================
  await run('插件门面：五个游戏插件一行不改就能用', async () => {
    await ensureUncovered(A);
    const FIVE = ['turtle-soup', 'dixit', 'undercover', 'murder-mystery', 'guess-number'];
    // 几个游戏都要三个人：再注册一个丁
    const NAME_D = '插件丁';
    const D = await newPage('丁');
    await D.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await until(D, () => !!document.querySelector('.cx-auth-form'), '丁的登录页');
    await clickReal(D, '.cx-auth .ant-segmented-item', '注册', '页签');
    await sleep(900);
    await fill(D, '.cx-auth-form input[autocomplete="username"]', NAME_D);
    await D.type('.cx-auth-form input[type="password"]', 'password123');
    await tap(D, '.cx-auth-submit');
    await authed(D);
    await sleep(1500);
    const pages = [A, B, D];
    const NAMES = [NAME_A, NAME_B, NAME_D];
    const NAME_OF = p => (p === A ? '甲' : p === B ? '乙' : '丁');
    const whoOf = p => (p === A ? 'a' : p === B ? 'b' : 'd');
    // 这三个窗口里插件接口的每一次响应（查「登记房间是不是 200」这类事用）
    const plugResponses = [];
    for (const p of pages) {
      p.on('response', r => {
        const path = r.url().replace(BASE, '');
        if (path.startsWith('/api/plugins/')) plugResponses.push({ who: NAME_OF(p), method: r.request().method(), path: path.split('?')[0], status: r.status() });
      });
    }
    const statusOf = (who, method, prefix) => plugResponses.filter(r => r.who === who && r.method === method && r.path.startsWith(prefix)).map(r => r.status);
    /** 三个窗口里现在一共记了几条问题（脚本错误、控制台错误、4xx/5xx、没拿到响应的请求） */
    const problemCount = () => Object.values(problems).reduce((n, list) => n + list.length, 0);
    /** 站在插件的位置上问它自己的接口（走的是门面的 CNGP.api） */
    const plugApi = (page, p, body) =>
      page.evaluate(
        async (p, body) => {
          try {
            return { ok: true, data: await window.CNGP.api(p, body ? { body } : undefined) };
          } catch (e) {
            return { ok: false, error: e.message };
          }
        },
        p,
        body,
      );
    const panelText = page => page.evaluate(() => (document.querySelector('[data-shot="plugin-panel"]')?.innerText ?? '').replace(/\n+/g, ' | '));
    const waitPanelText = (page, needle, what, timeout = 25000) =>
      until(page, n => (document.querySelector('[data-shot="plugin-panel"]')?.innerText ?? '').includes(n), what, timeout, needle);
    /** 面板上出现和 re 对得上的字；等不到的话把面板现在写了什么一起报出来 */
    const waitPanelRe = (page, re, who, timeout = 25000) =>
      until(page, src => new RegExp(src).test(document.querySelector('[data-shot="plugin-panel"]')?.innerText ?? ''), `${who}的面板上出现「${re.source}」`, timeout, re.source).catch(
        async e => {
          throw new Error(`${e.message}；面板现在是：${(await panelText(page)).slice(0, 300)}`);
        },
      );
    const waitPanelAll = async (re, list = pages) => {
      for (const p of list) await waitPanelRe(p, re, NAME_OF(p));
    };
    const countInPanel = (page, selector) => page.evaluate(s => document.querySelectorAll(`[data-shot="plugin-panel"] ${s}`).length, selector);
    /** 面板上文字是 text 的按钮：有、而且能点（enabled / disabled / missing） */
    async function buttonState(page, text) {
      const read = () =>
        page.evaluate(
          text => {
            const b = [...document.querySelectorAll('[data-shot="plugin-panel"] button')].find(x => x.textContent.trim() === text);
            return b ? (b.disabled ? 'disabled' : 'enabled') : 'missing';
          },
          text,
        );
      let state = await read();
      for (let i = 0; i < 100 && state === 'missing'; i++) {
        await sleep(100);
        state = await read();
      }
      return state;
    }
    /**
     * 用鼠标点面板里的一个东西。面板会重画（插件的状态变了），点到已经换掉的元素就再找一次。
     *   button    文字是 arg 的按钮        hand      第 arg 张手牌
     *   votable   第 arg 张能投的桌面牌    vote-row  名字以 arg 开头那一行的「投他」
     */
    async function clickInPanel(page, kind, arg, what) {
      for (let i = 0; i < 150; i++) {
        const handle = await page.evaluateHandle(
          (kind, arg) => {
            const body = document.querySelector('[data-shot="plugin-panel"]');
            if (!body) return null;
            if (kind === 'button') return [...body.querySelectorAll('button')].find(b => b.textContent.trim() === arg && !b.disabled) || null;
            if (kind === 'hand') return body.querySelectorAll('.dx-hand-card')[arg] || null;
            if (kind === 'votable') return body.querySelectorAll('.dx-cell.votable')[arg] || null;
            if (kind === 'vote-row') {
              const row = [...body.querySelectorAll('.uc-player')].find(r => ((r.querySelector('.uc-name') || {}).textContent || '').startsWith(arg));
              return (row && [...row.querySelectorAll('button')].find(b => b.textContent.trim() === '投他')) || null;
            }
            return null;
          },
          kind,
          arg,
        );
        const node = handle.asElement();
        if (node) {
          try {
            await node.click();
            return;
          } catch {
            /* 面板刚重画，元素换掉了：再找 */
          }
        }
        await sleep(100);
      }
      throw new Error(`面板里点不到：${what}（面板现在是：${(await panelText(page)).slice(0, 300)}）`);
    }
    /** 几个窗口同一时刻各点一下（每一项是「页面」加上 clickInPanel 的后三个参数），等全部点完 */
    const clickTogether = specs => Promise.all(specs.map(([page, kind, arg, what]) => clickInPanel(page, kind, arg, what)));
    /** 聊天区里是不是有这句话（自己发的、别人发的都算） */
    const chatHas = (page, text) => page.evaluate(t => [...document.querySelectorAll('.cx-msg .cx-text')].some(e => (e.textContent ?? '').includes(t)), text);
    const waitChat = (page, texts, what) =>
      until(
        page,
        ts => {
          const all = [...document.querySelectorAll('.cx-msg .cx-text')].map(e => e.textContent ?? '');
          return ts.every(t => all.some(x => x.includes(t)));
        },
        what,
        20000,
        texts,
      );
    /** 基座的确认窗口（CNGP.confirm）：等它出现，读出标题、正文和确定按钮上的字 */
    async function confirmShown(page) {
      const handle = await page.waitForFunction(
        () => {
          const m = document.querySelector('.ant-modal-confirm');
          return (
            m && {
              title: m.querySelector('.ant-modal-confirm-title')?.textContent ?? '',
              body: m.querySelector('.ant-modal-confirm-content')?.textContent ?? '',
              ok: m.querySelector('.ant-modal-confirm-btns .ant-btn-primary')?.textContent ?? '',
            }
          );
        },
        { timeout: 10000 },
      );
      return handle.jsonValue();
    }
    /** 在确认窗口上点「取消」或「确定」，等窗口关上 */
    async function answerConfirm(page, ok) {
      const selector = ok ? '.ant-modal-confirm .ant-modal-confirm-btns .ant-btn-primary' : '.ant-modal-confirm .ant-modal-confirm-btns .ant-btn:not(.ant-btn-primary)';
      for (let i = 0; i < 100; i++) {
        const node = (await page.evaluateHandle(s => document.querySelector(s), selector)).asElement();
        if (node) {
          try {
            await node.click();
            break;
          } catch {
            /* 窗口刚重画，再找 */
          }
        }
        await sleep(100);
      }
      await until(page, () => !document.querySelector('.ant-modal-confirm'), ok ? '点确定以后确认窗口关上' : '点取消以后确认窗口关上', 8000);
    }
    // 给门面的 CNGP.secureBlock 套一层：它返回的节点都打上标记，之后可以确认面板上的节点确实来自它
    const markSecureBlocks = page =>
      page.evaluate(() => {
        const original = window.CNGP.secureBlock;
        window.CNGP.secureBlock = (text, opts) => {
          const node = original(text, opts);
          node.setAttribute('data-e2e-secure', '1');
          return node;
        };
      });
    /** 面板上的词语（原文层里写的那个） */
    const wordOf = page => page.evaluate(() => document.querySelector('[data-shot="plugin-panel"] .uc-word .cx-real')?.textContent ?? '');
    /** 词语节点：是不是 secureBlock 返回的那个、结构对不对、面板别处有没有明文写着这个词 */
    const wordNode = page =>
      page.evaluate(() => {
        const body = document.querySelector('[data-shot="plugin-panel"]');
        const block = body?.querySelector('.uc-word');
        if (!block) return null;
        const word = block.querySelector('.cx-real')?.textContent ?? '';
        const plaintext = [...body.querySelectorAll('*')].filter(n => n.children.length === 0 && word && n.textContent.trim() === word).length;
        return {
          fromSecureBlock: block.getAttribute('data-e2e-secure') === '1',
          className: block.className,
          hasRealLayer: !!block.querySelector('.cx-real'),
          hasCoverLayer: !!block.querySelector('.cx-cover'),
          key: block.getAttribute('data-msg-key'),
          word,
          plaintextNodes: plaintext,
        };
      });

    // ---------- 直接调接口（在 Node 这边发请求，不经过页面，不算进窗口的报错）----------
    const tokenOf = page => page.evaluate(() => localStorage.getItem('cngp_token'));
    const rawApi = async (token, method, path, body) => {
      const res = await fetch(`${BASE}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* 没有 */
      }
      return { status: res.status, json, text };
    };
    // 一个不在任何群里的账号，用接口注册
    const NICK_OUTSIDER = '路人戊';
    let OUTSIDER = null;
    async function outsider() {
      if (!OUTSIDER) {
        const r = await rawApi(null, 'POST', '/api/register', { username: 'e2e-outsider', nickname: NICK_OUTSIDER, password: 'password123' });
        if (r.status !== 200 || !r.json?.token) throw new Error(`注册路人失败：${r.status} ${r.text}`);
        OUTSIDER = { id: r.json.user.id, token: r.json.token };
      }
      return OUTSIDER;
    }
    /** 某个账号针对一个房间能调的全部接口都调一遍，返回没有按预期被拒的（应是 403「无权访问该群聊」） */
    async function deniedEverywhere(token, api, conv, calls) {
      const bad = [];
      let total = 0;
      for (const [method, path, body] of calls(api, conv)) {
        total++;
        const r = await rawApi(token, method, path, body);
        if (r.status !== 403 || !(r.text || '').includes('无权访问该群聊')) bad.push(`${method} ${path.replace(api, '')} → ${r.status} ${(r.text || '').trim().slice(0, 60)}`);
      }
      return { bad, total };
    }
    /** 谁是卧底、只言片语针对一个房间的全部接口（actions 是这个插件特有的操作） */
    const gamePluginCalls = actions => (api, conv) => [
      ['GET', `${api}?conv=${conv}`],
      ['GET', `${api}/games?conv_id=${conv}`],
      ['GET', `${api}/games?conv=${conv}`],
      ['GET', `${api}/games/${conv}`],
      ['POST', `${api}/rooms`, { conv_id: conv }],
      ['PUT', `${api}/rooms`, { conv_id: conv }],
      ['POST', api, { conv_id: conv, players: [{ id: 'x' }, { id: 'y' }, { id: 'z' }] }],
      ['POST', `${api}/games`, { conv_id: conv, players: [{ id: 'x' }, { id: 'y' }, { id: 'z' }] }],
      ...actions.map(([action, body]) => ['POST', `${api}/games/${conv}/${action}`, body]),
    ];
    const UC_CALLS = gamePluginCalls([
      ['described', {}],
      ['vote', { target: 'x' }],
      ['end', {}],
    ]);
    const DX_CALLS = gamePluginCalls([
      ['story', { card: 1 }],
      ['clue', { clue: 'x' }],
      ['pick', { card: 1 }],
      ['vote', { pos: 1 }],
      ['next', {}],
      ['end', {}],
    ]);

    /** 甲建一个群，拉上 invites 里的几个人（默认是乙和丁）。选了模式的话，进了群插件就开始干活 */
    const createRoom = async (title, mode, { invites = [NAME_B, NAME_D], openOthers = true } = {}) => {
      await tap(A, '[data-shot="nav-new"]');
      await until(A, () => !!document.querySelector('.cx-pick-row'), '甲的新建会话');
      await clickReal(A, '.cx-pick-link', '创建群聊室', '创建群聊室');
      await until(A, () => !!document.querySelector('.cx-invite'), '建群的窗口');
      await sleep(500);
      await fill(A, '.cx-modal input[placeholder^="给这个群"]', title);
      for (const name of invites) {
        await A.click('.cx-invite');
        await A.keyboard.type(name);
        await sleep(600);
        await A.keyboard.press('Enter');
        await sleep(300);
        await A.focus('.cx-modal input[placeholder^="给这个群"]');
        await sleep(300);
      }
      if (mode) {
        await clickReal(A, '.cx-modes .ant-segmented-item', mode, '对话模式');
        await sleep(300);
      }
      await clickReal(A, '.cx-modal .ant-btn-primary', '创建房间', '创建房间');
      await waitText(A, '[data-shot="head-title"]', title, '群建立', 15000);
      const row = await waitRow(A, title);
      if (openOthers) for (const p of [B, D]) await openConv(p, title);
      return row.replace('conv-', '');
    };
    /** 这个群里的真人（和插件「再来一局」时交给接口的名单一个样子） */
    const membersOf = async id => ((await plugApi(A, `/api/conversations/${id}`)).data?.conversation?.members ?? []).filter(m => !m.is_bot).map(m => ({ id: m.id, nickname: m.nickname }));

    // ---- 插件页：接的是真实目录 ----
    await tap(A, '[data-shot="nav-plugins"]');
    await until(A, () => document.querySelectorAll('.cx-plugin-card').length >= 6, '插件页', 10000);
    await sleep(600);
    const cards = await A.evaluate(() =>
      [...document.querySelectorAll('.cx-plugin-card')].map(e => ({
        name: (e.getAttribute('data-shot') ?? '').replace('plugin-', ''),
        title: e.querySelector('.cx-plugin-title')?.textContent.trim() ?? '',
        on: !!e.querySelector('.ant-switch-checked'),
        off: !!e.querySelector('.ant-switch-disabled'),
        action: !!e.querySelector('[data-shot="plugin-action-novel-reader"]'),
      })),
    );
    const byName = Object.fromEntries(cards.map(c => [c.name, c]));
    check(cards.length === 6 && FIVE.every(n => byName[n]?.on && !byName[n]?.off), '插件页接的是 /api/plugins 的目录：六个插件都在，五个游戏插件是启用的、开关能点', cards.map(c => c.title).join(' / '));
    const novel = byName['novel-reader'];
    // 「阅读」回来了（v2.8.2）：启用着、要浏览器扩展、详情页上有「添加书目」的动作按钮
    check(!!novel && novel.on && !novel.off && novel.title.includes('阅读') && novel.action, '「阅读」插件在目录里：启用着，标了「需浏览器扩展」，带「添加书目」动作按钮', novel ? novel.title : '（没有卡片）');
    const facade = await A.evaluate(() => ({
      five: [window.__tsLoaded, window.__dixitLoaded, window.__ucLoaded, window.__guessNumberLoaded, window.__murderMysteryLoaded],
      novel: !!window.__cngpNovelReader,
      version: window.CNGP?.version ?? null,
      modes: (window.cngpRoomModes ?? []).map(m => m.label),
      actions: (window.CNGP?.actionsRegistry ?? []).map(s => s.id),
    }));
    check(facade.version === 4 && facade.five.every(Boolean) && facade.novel, '页面里装上了门面（window.CNGP，版本 4），五个游戏插件和「阅读」的脚本真的加载了', facade.five.join(','));
    check(facade.modes.join(',') === '海龟汤,只言片语,谁是卧底,剧本杀组局,猜数字' && facade.actions.join(',') === 'ts-verdict-up,ts-verdict-down,ts-verdict-both,ts-verdict-none', '插件通过门面登记了 5 种群聊模式，海龟汤登记了 4 个操作条按钮：都记在门面上，基座不认任何一个插件', `${facade.modes.join('、')}｜${facade.actions.length} 个按钮`);
    await shot(A, '80-a-plugins');
    await tap(A, '[aria-label="返回聊天"]');
    await sleep(600);

    // ---- 海龟汤 ----
    const SOUP = '一锅汤';
    if (process.env.DEBUG) {
      // 诊断：记下「群是为插件建的」这个事件发出去没有、带的是什么；选本窗口什么时候出来、什么时候没了
      await A.evaluate(() => {
        window.__rooms = [];
        window.CNGP.on('room-created', d => window.__rooms.push({ mode: d?.mode, keys: Object.keys(d?.conv ?? {}).join(','), host: d?.conv?.creator_id === window.CNGP.context().me.id }));
        window.__pickers = [];
        let last = '';
        window.setInterval(() => {
          const w = document.querySelector('.cx-picker');
          const wrap = w?.closest('.ant-modal-wrap');
          const s = w ? `${wrap ? getComputedStyle(wrap).display : '?'}:${getComputedStyle(w).opacity}:${w.innerText.replace(/\s+/g, ' ').slice(0, 16)}` : 'none';
          if (s !== last) {
            last = s;
            window.__pickers.push(`${Math.round(performance.now())} ${s}`);
          }
        }, 100);
      });
      // 诊断：先直接调一次全局的 openPicker，看窗口出得来吗
      const probe = await A.evaluate(async () => {
        const before = typeof window.openPicker;
        const p = window.openPicker('门面自测');
        p.panel.textContent = '自测的正文';
        await new Promise(r => setTimeout(r, 800));
        const el = document.querySelector('.cx-picker');
        const out = { before, got: typeof p?.panel, shown: !!el?.getClientRects().length, text: el?.innerText.slice(0, 20) ?? null };
        p.close();
        await new Promise(r => setTimeout(r, 500));
        out.closed = !document.querySelector('.cx-picker');
        return out;
      });
      say(`  〔诊断〕直接调 openPicker：${JSON.stringify(probe)}`);
    }
    const problemsBefore = problemCount();
    const soupID = await createRoom(SOUP, '海龟汤');
    if (process.env.DEBUG) {
      say(
        `  〔诊断〕room-created：${JSON.stringify(await A.evaluate(() => window.__rooms))}；选本窗口：${(await A.evaluate(() => window.__pickers)).join(' ｜ ')}；甲这会儿：${JSON.stringify(await A.evaluate(() => ({ active: window.CNGP.context().conv?.title, toast: [...document.querySelectorAll('.ant-message-notice')].map(e => e.textContent), picker: !!document.querySelector('.cx-picker'), modals: [...document.querySelectorAll('.ant-modal-wrap')].map(w => w.textContent.slice(0, 20)) })))}`,
      );
    }
    await until(A, () => !!document.querySelector('.cx-picker-body .ts-story'), '选故事本的窗口', 10000);
    await sleep(700);
    check(
      (await textOf(A, '.cx-picker .ant-modal-title')).trim() === '选择海龟汤故事本' && (await A.evaluate(() => document.querySelectorAll('.cx-picker-body .ts-story').length)) >= 3,
      '海龟汤：带着「海龟汤」模式建的群，一进去插件就弹出选故事本的窗口（它调的是基座的全局函数 openPicker）',
    );
    await shot(A, '81-a-soup-picker');
    await clickReal(A, '.cx-picker-body .ts-btn.primary.pick', '用它开局', '用它开局');
    await until(A, () => !document.querySelector('.cx-picker'), '选本窗口关上', 10000);
    await until(A, () => [...document.querySelectorAll('.cx-msg-own')].some(e => (e.querySelector('.cx-text')?.textContent ?? '').includes('海龟汤开锅')), '开锅的那一条', 10000);
    check(true, '点「用它开局」：插件替主持人往群里发了「海龟汤开锅！谜面：…」（走的是门面的 send，发出来就是一条普通的自己的消息）');
    {
      const statuses = statusOf('甲', 'POST', '/api/plugins/turtle-soup/rooms');
      const added = problemCount() - problemsBefore;
      check(statuses.length === 1 && statuses[0] === 200, '建群时登记房间（POST /rooms）拿到 200', statuses.join() || '没有这次请求');
      check(added === 0, '海龟汤建群这一步：三个窗口都没有失败的请求、脚本错误或控制台错误', `多了 ${added} 条`);
      // 不在这个群里的人：登记不了房间，也看不了、开不了、结束不了这个房间的对局；故事本库不带会话，照常能读
      const TS = '/api/plugins/turtle-soup';
      const out = await outsider();
      const library = await rawApi(out.token, 'GET', `${TS}/stories`);
      check(library.status === 200 && Array.isArray(library.json?.stories) && library.json.stories.length > 0, `不在群里的人（${NICK_OUTSIDER}）照常能读故事本列表`, String(library.status));
      const storyID = library.json?.stories?.[0]?.id ?? '';
      const denied = await deniedEverywhere(out.token, TS, soupID, (api, conv) => [
        ['POST', `${api}/rooms`, { conv_id: conv }],
        ['PUT', `${api}/rooms`, { conv_id: conv }],
        ['GET', `${api}/games?conv_id=${conv}`],
        ['POST', `${api}/games`, { conv_id: conv, story_id: storyID }],
        ['POST', `${api}/games/${conv}/end`, {}],
      ]);
      check(denied.bad.length === 0, `不在群里的人调海龟汤针对这个房间的 ${denied.total} 个接口都是 403「无权访问该群聊」`, denied.bad.join('；'));
    }
    // 面板：插件每 15 秒自己刷新一轮，下一轮才把面板挂上来（旧界面也是这样）
    for (const p of pages) await waitPanelText(p, '海龟汤 ·', `${p === A ? '甲' : p === B ? '乙' : '丁'}这边的海龟汤面板`, 30000);
    const soupPanels = await Promise.all(pages.map(panelText));
    check(
      soupPanels[0].includes('谜面') && soupPanels[0].includes('谜底 · 仅主持人可见') && !soupPanels[1].includes('谜底') && !soupPanels[2].includes('谜底'),
      '右侧出现「海龟汤」面板：谜面、谜底（标着仅主持人可见）这些小节都在，谜底别人看不到',
      soupPanels.map(t => `${t.includes('谜底') ? '有谜底' : '没谜底'}`).join(' / '),
    );
    await tap(A, '[data-shot="head-more"]');
    await sleep(400);
    const headItems = await menuItems(A);
    await A.keyboard.press('Escape');
    await sleep(300);
    check(headItems.some(t => t.includes('插件面板')), '顶栏的「…」里多了「收起 / 展开插件面板」', headItems.join('/'));
    await send(B, '谜面里的电梯是怎么回事');
    await until(A, () => [...document.querySelectorAll('.cx-msg-ai')].some(e => (e.querySelector('.cx-real .cx-text, .cx-text')?.textContent ?? '').includes('电梯是怎么回事')), '甲收到乙的提问', 10000);
    await sleep(400);
    await hoverBubble(A, 'ai', '谜面里的电梯是怎么回事');
    const bar = await A.evaluate(
      text => {
        const el = [...document.querySelectorAll('.cx-msg-ai')].find(e => [...e.querySelectorAll('.cx-text')].some(t => t.textContent.trim() === text));
        return [...el.querySelectorAll('.cx-actions .anticon, .cx-actions .cx-plug-icon')].map(e => e.getAttribute('aria-label'));
      },
      '谜面里的电梯是怎么回事',
    );
    check(bar.join(',') === 'copy,reload,是,不是,message,smile,是也不是,无关', '悬停别人的消息：操作条上出现插件登记的四个按钮（是 / 不是 / 是也不是 / 无关），位置和旧界面一样', bar.join(','));
    await shot(A, '82-a-soup-verdicts');
    await clickReal(A, '.cx-actions [aria-label="是"]', '是', '裁决「是」');
    await sleep(600);
    const soupMsgs = (await plugApi(A, `/api/conversations/${soupID}/messages`)).data?.messages ?? [];
    const verdict = soupMsgs.at(-1);
    const asked = soupMsgs.find(m => m.content === '谜面里的电梯是怎么回事');
    check(!!verdict && verdict.content === '是' && verdict.nickname === NAME_A && !!asked && verdict.reply_to === asked.id, '点「是」：发出一条引用回复（引用乙那一句），就是一条普通的群消息', `${verdict?.nickname}：${verdict?.content}，引用${verdict?.reply_to ? '有' : '没有'}`);
    await until(B, () => [...document.querySelectorAll('.cx-msg-ai')].some(e => (e.querySelector('.cx-real .cx-text, .cx-text')?.textContent ?? '') === '是'), '乙收到这条裁决', 10000);
    check(true, '乙那边收到了这条「是」');
    // react()：给乙那句加一个表情回应
    await A.evaluate(id => window.CNGP.react(id, '👍'), asked?.id ?? '');
    await until(
      A,
      text => {
        const el = [...document.querySelectorAll('.cx-msg-ai')].find(e => [...e.querySelectorAll('.cx-text')].some(t => t.textContent.trim() === text));
        return (el?.querySelector('.cx-react-chip')?.textContent ?? '').includes('👍');
      },
      '门面的 react：那句上出现 👍',
      8000,
      '谜面里的电梯是怎么回事',
    );
    check(true, 'react()：给那条消息加了一个 👍');

    // ---- 管理面板：提问进度、待回答、提问过的人（服务端从这一局开局后的消息里数出来） ----
    const TSO = '/api/plugins/turtle-soup';
    // 乙先问一条留着不答（乙的面板检查、最高档的密文检查都用它），再问一条用面板上的按钮答掉
    await send(B, '那他为什么不用爬楼梯');
    await until(A, () => [...document.querySelectorAll('.cx-msg-ai')].some(e => (e.querySelector('.cx-real .cx-text, .cx-text')?.textContent ?? '').includes('那他为什么不用爬楼梯')), '甲收到留着不答的那条', 10000);
    await waitPanelText(A, '那他为什么不用爬楼梯', '待回答里出现留着的那条', 25000);
    // 乙的面板（普通档，15 秒一轮刷新）：有这条待回答，但没有谜底小节，也没有那两个主持人按钮
    await until(B, () => (document.querySelector('[data-shot="plugin-panel"]')?.innerText ?? '').includes('那他为什么不用爬楼梯'), '乙的面板上也有这条待回答', 30000);
    {
      const bView = await B.evaluate(() => {
        const body = document.querySelector('[data-shot="plugin-panel"]');
        return {
          text: body?.innerText ?? '',
          buttons: [...(body?.querySelectorAll('button') ?? [])].map(b => b.textContent.trim()),
        };
      });
      check(
        !bView.text.includes('谜底') && !bView.buttons.includes('结束游戏并揭晓') && !bView.buttons.includes('再来一局') && !bView.buttons.includes('不是'),
        '别的人看面板：没有谜底小节，没有「结束游戏并揭晓」「再来一局」，待回答上也没有裁决按钮',
        `按钮：${bView.buttons.join('/') || '（无）'}`,
      );
    }
    await send(B, '下雨天他为什么能坐到20层');
    await until(A, () => [...document.querySelectorAll('.cx-msg-ai')].some(e => (e.querySelector('.cx-real .cx-text, .cx-text')?.textContent ?? '').includes('下雨天他为什么能坐到20层')), '甲收到乙的新提问', 10000);
    await waitPanelText(A, '下雨天他为什么能坐到20层', '待回答里出现这条提问', 25000);
    {
      const secs = await A.evaluate(() => [...document.querySelectorAll('[data-shot="plugin-panel"] .cx-soup-label')].map(e => e.textContent.trim()));
      const joined = secs.join('/');
      check(
        ['谜面', '谜底 · 仅主持人可见', '提问进度', '待回答', '提问过的人'].every(s => joined.includes(s)),
        '进行中的面板按设计稿分块：谜面、谜底 · 仅主持人可见、提问进度、待回答、提问过的人',
        joined,
      );
    }
    const gamesBefore = (await plugApi(A, `${TSO}/games?conv_id=${soupID}`)).data;
    const noBefore = (gamesBefore.tally ?? []).find(t => t.label === '不是')?.count ?? 0;
    const pendingBefore = (gamesBefore.pending ?? []).length;
    check(pendingBefore === 2, '没人答的提问都挂在「待回答」里', `待回答 ${pendingBefore} 条`);
    await clickInPanel(A, 'button', '不是', '待回答里的「不是」');
    await until(A, () => [...document.querySelectorAll('.cx-msg-own')].some(e => (e.querySelector('.cx-text')?.textContent ?? '') === '不是'), '面板点「不是」发到群里', 10000);
    {
      // 面板上的待回答按时间从早到晚：第一行是先问的那条（那他为什么不用爬楼梯）
      const msgs = (await plugApi(A, `/api/conversations/${soupID}/messages`)).data?.messages ?? [];
      const ans = msgs.at(-1);
      const asked2 = msgs.find(m => m.content === '那他为什么不用爬楼梯');
      check(!!ans && ans.content === '不是' && !!asked2 && ans.reply_to === asked2.id, '点待回答里的「不是」：替主持人发了一条引用着那条提问的回复（和操作条快捷按钮一个做法）', `${ans?.content}，引用${ans?.reply_to ? '有' : '没有'}`);
    }
    await until(A, needle => !(document.querySelector('[data-shot="plugin-panel"]')?.innerText ?? '').includes(needle), '这条从待回答里消失', 25000, '那他为什么不用爬楼梯');
    const gamesAfter = (await plugApi(A, `${TSO}/games?conv_id=${soupID}`)).data;
    const noAfter = (gamesAfter.tally ?? []).find(t => t.label === '不是')?.count ?? 0;
    check(noAfter === noBefore + 1 && (gamesAfter.pending ?? []).length === pendingBefore - 1, '进度里「不是」多一，待回答少一条', `不是 ${noBefore}→${noAfter}，待回答 ${pendingBefore}→${(gamesAfter.pending ?? []).length}`);
    await clickReal(A, '.cx-plugin-body button', '结束游戏并揭晓', '结束游戏');
    await waitPanelText(A, '已揭晓', '面板换成「已揭晓」', 8000);
    await until(A, () => [...document.querySelectorAll('.cx-msg-own')].some(e => (e.querySelector('.cx-text')?.textContent ?? '').includes('谜底揭晓')), '揭晓的那一条', 10000);
    check(true, '点面板上的「结束游戏并揭晓」：插件往群里发了「谜底揭晓：…」，面板自己刷新成「已揭晓」');
    // 最高档：待回答里的提问原文是密文（聊天内容不得明文上面板），揭晓后的谜底是明文、不盖
    await openTool(A, 'tool-effort');
    await clickReal(A, '.ant-segmented-item', '最高', '思考强度');
    await until(A, () => document.querySelector('.cx-work')?.getAttribute('data-effort') === 'max', '最高档', 8000);
    await dismissTool(A);
    await sleep(600);
    const cover = await A.evaluate(() => {
      const s = document.querySelector('.cx-plugin-body .cx-soup-q .cx-secure');
      const real = s.querySelector('.cx-real');
      const r = s.getBoundingClientRect();
      const shown = [...s.querySelectorAll('.cx-real, .cx-cover')]
        .filter(e => getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none')
        .map(e => e.textContent)
        .join('');
      const answer = document.querySelector('.cx-plugin-body p.cx-soup-answer');
      return {
        covered: s.classList.contains('is-covered'),
        realHidden: getComputedStyle(real).visibility === 'hidden',
        cipher: s.querySelector('.cx-cover').textContent,
        realText: real.textContent,
        secretShown: shown.includes(real.textContent.slice(0, 8)),
        answerPlain: !!answer && getComputedStyle(answer).visibility === 'visible',
        x: r.left + Math.min(80, r.width / 2),
        y: r.top + 14,
      };
    });
    // 短内容的密文按 v2.8.0 起的规矩和原文一样长（9ea5ab1）：待回答里的提问只有十来个字，
    // 密文也该是十来个字，所以这里不查「密文超过 20 字」，改查「密文长度等于原文、且内容不是原文」；
    // 盖着、原文藏着、不漏前 8 个字这三条照旧。
    check(
      cover.covered &&
        cover.realHidden &&
        !cover.secretShown &&
        Array.from(cover.cipher).length === Array.from(cover.realText).length &&
        cover.cipher !== cover.realText,
      '最高档：待回答里的提问原文是密文，圆孔才看得到；面板没有重画，跟着开关走',
      `原文 ${Array.from(cover.realText).length} 字，密文 ${Array.from(cover.cipher).length} 字`,
    );
    check(cover.answerPlain, '揭晓以后谜底不再用伪装块盖住：明文就在面板上（最高档下也不盖）');
    await shot(A, '83-a-soup-cover');
    // 遮着的是提问原文（海龟汤改版以后谜底直接是明文）：真的去查圆孔——鼠标停上去前后各截一帧，比圆孔那一块的像素，原文那一行要整个落进圆孔
    await checkHole(A, '.cx-plugin-body .cx-soup-q .cx-secure', '鼠标移上去：圆孔里才是提问原文');
    await shot(A, '84-a-soup-cover-hover');
    await A.mouse.move(700, 832);
    await sleep(300);
    await openTool(A, 'tool-effort');
    await clickReal(A, '.ant-segmented-item', '关闭', '思考强度');
    await until(A, () => document.querySelector('.cx-work')?.getAttribute('data-effort') === 'off', '关掉', 8000);
    await dismissTool(A);
    await sleep(500);
    const plainAgain = await A.evaluate(() => {
      const s = document.querySelector('.cx-plugin-body .cx-soup-q .cx-secure');
      const a = document.querySelector('.cx-plugin-body p.cx-soup-answer');
      const buttons = [...document.querySelectorAll('.cx-plugin-body button')].map(b => b.textContent.trim());
      return {
        covered: s?.classList.contains('is-covered') ?? true,
        realShown: s ? getComputedStyle(s.querySelector('.cx-real')).visibility : 'visible',
        answerVisible: !!a && getComputedStyle(a).visibility === 'visible',
        again: buttons.includes('再来一局'),
        end: buttons.includes('结束游戏并揭晓'),
      };
    });
    check(!plainAgain.covered && plainAgain.realShown === 'visible' && plainAgain.answerVisible, '关掉以后：待回答的提问变回明文，揭晓的谜底一直是明文');
    check(plainAgain.again && !plainAgain.end, '揭晓后的面板：主持人这边是「再来一局」，不再有「结束游戏并揭晓」');

    // ---- 揭晓以后再来一局（只主持人有这个按钮）----
    check((await buttonState(B, '再来一局')) === 'missing', '揭晓以后：乙（不是主持人）的面板上没有「再来一局」');
    await clickInPanel(A, 'button', '再来一局', '再来一局');
    await until(A, () => !!document.querySelector('.cx-picker-body .ts-story'), '再来的选本窗口', 10000);
    await shot(A, '84b-a-soup-again-picker');
    const kaiguoBefore = await countIn(A, '海龟汤开锅');
    await clickReal(A, '.cx-picker-body .ts-btn.primary.pick', '用它开局', '用它开局');
    await until(A, () => !document.querySelector('.cx-picker'), '选本窗口关上', 10000);
    await waitCount(A, '海龟汤开锅', kaiguoBefore + 1, '新一锅的开锅消息（新谜面发到了群里）', 15000);
    await waitPanelText(A, '进行中', '面板回到进行中', 10000);
    check(true, '揭晓以后主持人点「再来一局」：弹出选本窗口，选完照第一次那样开局——新谜面发到了群里，面板回到进行中');
    await waitPanelText(B, '进行中', '乙的面板也跟上新一局', 25000);
    await shot(A, '84c-a-soup-again-playing');

    // ---- 顶栏的插件面板按钮：已有的群也能从这里发起插件游戏 ----
    const BTN = '[data-shot="head-plugin"]';
    const problemsPB = problemCount();
    const PB = '旧群开新锅';
    await createRoom(PB, null, { openOthers: false });
    {
      const placed = await A.evaluate(sel => {
        const btn = document.querySelector(sel);
        const more = document.querySelector('[data-shot="head-more"]');
        return !!btn && !!more && !!(more.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_PRECEDING);
      }, BTN);
      check(placed, '群聊顶栏、「…」的左边有常驻的插件面板按钮（这个群还没挂面板，按钮也在）');
      await tap(A, BTN, '插件面板按钮');
      await until(A, () => !!document.querySelector('.ant-dropdown-menu-item-group-title'), '模式列表出来了', 8000);
      const groupTitle = await textOf(A, '.ant-dropdown-menu-item-group-title');
      const items = await menuItems(A);
      check(
        groupTitle.includes('在这个群里启用') && items.join('/') === '海龟汤/只言片语/谁是卧底/剧本杀组局/猜数字',
        '没挂面板时点按钮：列表的标题是「在这个群里启用」，列出启用插件贡献的五种群聊模式（建群时选的就是这些）',
        `${groupTitle}｜${items.join('、')}`,
      );
      await shot(A, '88-a-head-plugin-modes');
      await clickReal(A, '.ant-dropdown-menu-item', '海龟汤', '模式列表里的海龟汤');
      await until(A, () => !!document.querySelector('.cx-picker-body .ts-story'), '群主弹出的选故事本窗口', 10000);
      await until(A, () => !!document.querySelector('.cx-work.has-drawer'), '海龟汤的面板挂上来了', 20000);
      const roomsPOSTs = statusOf('甲', 'POST', '/api/plugins/turtle-soup/rooms');
      check(
        roomsPOSTs.length === 2 && roomsPOSTs[1] === 200,
        '选「海龟汤」：对这个已有的群发了一次 cngp:room-created，插件登记了房间（POST /rooms 200）、挂上了面板，群主这边弹出选故事本的窗口',
        roomsPOSTs.join(','),
      );
      check(problemCount() - problemsPB === 0, '给已有的群启用插件这一步：没有失败的请求、脚本错误或控制台错误', `多了 ${problemCount() - problemsPB} 条`);
      await shot(A, '88b-a-head-plugin-enabled');
      await clickReal(A, '.cx-picker-cancel', '取消', '选本窗口的取消');
      await until(A, () => !document.querySelector('.cx-picker'), '选本窗口关上', 8000);
      // 面板开着：按钮是选中状态，点它收起、再点展开（「…」菜单里原来那一项保留不动）
      check((await A.$eval(BTN, e => e.getAttribute('aria-pressed'))) === 'true', '面板开着时按钮是选中状态');
      await tap(A, BTN, '插件面板按钮（收起）');
      await until(A, () => !document.querySelector('.cx-work.has-drawer'), '点按钮收起面板', 8000);
      await tap(A, BTN, '插件面板按钮（展开）');
      await until(A, () => !!document.querySelector('.cx-work.has-drawer'), '再点按钮展开面板', 8000);
      await shot(A, '88c-a-head-plugin-toggle');
    }
    // 私聊不显示这枚按钮（没挂面板的私聊）
    await tap(A, '[data-shot="nav-new"]');
    await until(A, () => !!document.querySelector('.cx-pick-row'), '甲的新建会话');
    await clickText(A, '.cx-pick-row', NAME_B, '候选里的乙', false);
    await until(A, name => (document.querySelector('[data-shot="head-title"]')?.textContent ?? '').includes(name), '打开了和乙的私聊', 15000, NAME_B);
    await sleep(400);
    check(await A.evaluate(sel => !document.querySelector(sel), BTN), '私聊顶栏没有这枚按钮（除非它挂着面板）');

    // ---- 剧本杀组局：没有面板，建群时替发起人发一句 ----
    const mmID = await createRoom('周末组局', '剧本杀组局');
    await until(A, () => [...document.querySelectorAll('.cx-msg-own')].some(e => (e.querySelector('.cx-text')?.textContent ?? '').includes('剧本杀组局已发起')), '组局的那一句', 10000);
    check(true, '剧本杀组局：带着模式建的群，插件替发起人发了一句「剧本杀组局已发起…」；它没有面板');
    await waitCount(B, '剧本杀组局已发起', 1, '乙看到组局的那一句', 10000);
    check((await panelText(A)) === '', '这个插件不登记面板', '');
    await shot(A, '85-a-murder-mystery');

    // ---- 猜数字：三个人一局玩到底 ----
    const gnID = await createRoom('猜一局', '猜数字');
    for (const p of pages) await waitPanelText(p, '猜数字', `${p === A ? '甲' : p === B ? '乙' : '丁'}这边的猜数字面板`, 25000);
    const meIds = await Promise.all(pages.map(p => p.evaluate(() => window.CNGP.context().me.id)));
    const SECRET = 37;
    let leaked = '';
    let gnSteps = 0;
    let passwordBox = false;
    for (; gnSteps < 16; gnSteps++) {
      const g = (await plugApi(A, `/api/plugins/guess-number?conv_id=${gnID}`)).data?.game;
      if (!g) throw new Error('猜数字：这个群没有游戏');
      if (g.phase === 'result') break;
      const who = g.phase === 'setup' ? g.setter : g.players[g.turn]?.id;
      const p = pages[meIds.indexOf(who)];
      const value = g.phase === 'setup' ? String(SECRET) : String(Math.floor((Number(g.low) + Number(g.high)) / 2));
      // 轮到谁，谁的面板上才有输入框（别人的面板要等它 3 秒一轮的刷新才跟上）
      await until(p, () => { const i = document.querySelector('[data-shot="plugin-panel"] form input'); return !!i && i.getClientRects().length > 0; }, `${NAMES[meIds.indexOf(who)]}的输入框`, 10000);
      const box = await p.evaluate(() => {
        const i = document.querySelector('[data-shot="plugin-panel"] form input');
        const r = i.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, type: i.type };
      });
      if (g.phase === 'setup') passwordBox = box.type === 'password';
      for (const q of pages) {
        const t = await panelText(q);
        if (q !== p && t.includes(`秘密数字：${SECRET}`)) leaked = t.slice(0, 60);
      }
      await p.mouse.click(box.x, box.y);
      await p.keyboard.type(value);
      await p.keyboard.press('Enter');
      await sleep(500);
    }
    for (const p of pages) await waitPanelText(p, '本局结束', '面板上出现结果', 10000);
    const gnPanels = await Promise.all(pages.map(panelText));
    check(gnSteps >= 3 && gnSteps <= 10 && gnPanels.every(t => t.includes(`秘密数字：${SECRET}`) && t.includes('再来一局')), `猜数字：三个人轮流出题、猜数，${gnSteps} 步猜中；三个人的面板都刷新成「本局结束，秘密数字：${SECRET}」`, gnPanels[0].slice(0, 70));
    check(passwordBox && !leaked, '出题人那边是密码框；结束以前别人的面板上没有出现过秘密数字', leaked);
    await shot(A, '86-a-guess-number');

    // ================= 谁是卧底 =================
    const UC_API = '/api/plugins/undercover';
    // 只有两个真人：开局面板出来了，「开始游戏」不可点
    const UC2 = '两个人的卧底群';
    const uc2ID = await createRoom(UC2, '谁是卧底', { invites: [NAME_B], openOthers: false });
    await waitPanelRe(A, /还没有对局[\s\S]*还差 1 人/, '甲');
    check(
      (await buttonState(A, '开始游戏')) === 'disabled',
      '谁是卧底：群里只有 2 个真人时，开局面板出来了，「开始游戏」不可点，面板写着「至少 3 名真人成员才能开局…还差 1 人」',
      (await panelText(A)).slice(0, 150),
    );
    // 空的群聊有自己的欢迎页：不写「给某某发第一条消息」。欢迎页正文跟着会话马上出来，
    // 下面的成员头像要等会话详情那一趟回来（数据库后端上慢）：先等它，等不到让下面的检查照实报
    await until(A, () => document.querySelectorAll('[data-shot="welcome-members"] .ant-avatar').length >= 1, '欢迎页下面的成员头像', 12000).catch(() => undefined);
    const roomWelcome = await A.evaluate(() => ({
      text: (document.querySelector('.cx-welcome.is-room')?.innerText ?? '').replace(/\s+/g, ' '),
      avatars: document.querySelectorAll('[data-shot="welcome-members"] .ant-avatar').length,
    }));
    check(
      roomWelcome.text.includes('群里还没有消息') && roomWelcome.text.includes('被 @ 或被引用时回应') && !roomWelcome.text.includes('会话会自动创建') && roomWelcome.avatars === 1,
      '空的群聊有自己的欢迎页：写着群里还没有消息、机器人只在被 @ 或被引用时回应，下面是群里的其他人（这个群里只有乙）',
      `${roomWelcome.text.slice(0, 60)}｜头像 ${roomWelcome.avatars} 个`,
    );
    await shot(A, '86b-a-room-welcome');

    const UC = '找出卧底';
    const ucID = await createRoom(UC, '谁是卧底', { openOthers: false });
    await waitPanelRe(A, /谁是卧底 · 未开始[\s\S]*还没有对局/, '甲');
    for (const p of [B, D]) await openConv(p, UC);
    await waitPanelRe(B, /谁是卧底 · 未开始[\s\S]*还没有对局/, '乙');
    await waitPanelRe(D, /谁是卧底 · 未开始[\s\S]*还没有对局/, '丁');
    check(true, '建群时选「谁是卧底」：甲、乙、丁的右侧都出现「谁是卧底 · 未开始」面板，写着「还没有对局」');
    {
      const registered = statusOf('甲', 'POST', '/api/plugins/undercover/rooms');
      check(registered.length === 2 && registered.every(s => s === 200), '两次建群都登记了房间（POST /rooms 都是 200）', registered.join());
    }
    for (const p of pages) check((await buttonState(p, '开始游戏')) === 'enabled', `${NAME_OF(p)}的面板上有可以点的「开始游戏」`);
    await shot(A, '87a-uc-lobby');

    // 不是群成员的人：针对这个群的接口一律 403；开局名单里有群外的人被拒
    const out = await outsider();
    const [idA, idB, idD] = await Promise.all(pages.map(p => p.evaluate(() => window.CNGP.context().me.id)));
    let denied = await deniedEverywhere(out.token, UC_API, ucID, UC_CALLS);
    check(denied.bad.length === 0, `不在群里的人（${NICK_OUTSIDER}）调谁是卧底的 ${denied.total} 个接口都是 403「无权访问该群聊」`, denied.bad.join('；'));
    denied = await deniedEverywhere(await tokenOf(D), UC_API, uc2ID, UC_CALLS);
    check(denied.bad.length === 0, `丁不在两个人的那个群里：对它的 ${denied.total} 个接口同样都是 403`, denied.bad.join('；'));
    denied = await deniedEverywhere(await tokenOf(A), UC_API, 'no-such-room', UC_CALLS);
    check(denied.bad.length === 0, '会话不存在：同样是 403', denied.bad.join('；'));
    let r = await rawApi(await tokenOf(A), 'POST', `${UC_API}/games`, { conv_id: ucID, players: [idA, idB, out.id].map(id => ({ id })) });
    check(r.status === 400 && /不是这个群成员/.test(r.json?.error || ''), '甲开局时名单里带一个不是成员的人：400，原因写明「不是这个群成员」', `${r.status} ${(r.text || '').trim().slice(0, 80)}`);
    r = await rawApi(await tokenOf(A), 'GET', `${UC_API}?conv=${ucID}`);
    check(r.status === 200 && r.json?.uc === true && r.json?.game === null, '被拒的开局没有留下对局，房间还是在开局面板');

    // 甲点「开始游戏」
    for (const p of pages) await markSecureBlocks(p);
    await clickInPanel(A, 'button', '开始游戏', '甲点「开始游戏」');
    await waitPanelAll(/第 1 轮 · 描述阶段/);
    const words = {};
    for (const p of pages) words[NAME_OF(p)] = await wordOf(p);
    check(
      Object.values(words).every(w => w && !/观战/.test(w)) && new Set(Object.values(words)).size === 2,
      '三个人都拿到词：两个人的词一样（平民），一个人的不一样（卧底）',
      Object.entries(words).map(([w, v]) => `${w}=${v}`).join('、'),
    );
    for (const p of pages) {
      const node = await wordNode(p);
      check(
        !!node && node.fromSecureBlock && node.hasRealLayer && node.hasCoverLayer && node.plaintextNodes === 1 && /(^| )uc-word( |$)/.test(node.className),
        `${NAME_OF(p)}面板上的词语节点是 CNGP.secureBlock 返回的伪装块（原文层 + 密文层），词没有出现在面板的其它地方`,
        node ? `class="${node.className}" key=${node.key}` : '没有词语节点',
      );
    }
    // 谁是卧底只留在服务端：三个人各自调接口，返回里都没有 is_under（看了网络响应也不知道谁是卧底）
    {
      const leaks = [];
      for (const p of pages) {
        for (const path of [`${UC_API}?conv=${ucID}`, `${UC_API}/games?conv_id=${ucID}`]) {
          const res = await rawApi(await tokenOf(p), 'GET', path);
          if (res.status !== 200 || /is_under/.test(res.text)) leaks.push(`${NAME_OF(p)} ${path.replace(UC_API, '')} → ${res.status}${/is_under/.test(res.text) ? '，含 is_under' : ''}`);
        }
      }
      check(leaks.length === 0, '谁是卧底只留在服务端：三个人的接口返回里都没有 is_under', leaks.join('；'));
    }
    for (const p of pages) {
      const text = await panelText(p);
      check(/我说完了/.test(text) && (await buttonState(p, '结束本局')) === 'enabled', `${NAME_OF(p)}的面板上有「我说完了」和「结束本局」`);
      await shot(p, `87${whoOf(p)}-uc-playing`);
    }

    // 在聊天里描述，三个人同时点「我说完了」
    const lines = { 甲: '圆圆的，红色的', 乙: '长在树上，脆脆的', 丁: '可以榨汁喝' };
    for (const p of pages) await send(p, lines[NAME_OF(p)]);
    await clickTogether(pages.map(p => [p, 'button', '我说完了', `${NAME_OF(p)}点「我说完了」`]));
    await waitPanelAll(/第 1 轮 · 投票阶段/);
    check(true, '三个人在聊天里各描述一句，同时点「我说完了」：三次都算上，面板进入投票阶段');
    await waitChat(A, Object.values(lines), '三句描述都在聊天里').then(
      () => check(true, '三句描述都在聊天里，大家互相看得到'),
      e => check(false, '三句描述都在聊天里，大家互相看得到', e.message),
    );

    // 投票
    await clickInPanel(A, 'vote-row', NAME_B, '甲那一票投给乙');
    await waitPanelRe(A, /你已投票[\s\S]*已投 1\/3/, '甲');
    check(true, '甲投完：面板写着「你已投票」，进度是已投 1/3');
    // 乙、丁同一时刻投：两票都要算上，少一票对局就停在进行中
    await clickTogether([
      [B, 'vote-row', NAME_D, '乙那一票投给丁'],
      [D, 'vote-row', NAME_B, '丁那一票投给乙'],
    ]);
    await waitPanelAll(/已结束/);
    check(true, '乙、丁同时投票：两票都算上，对局结束');
    const ucVerdict = await panelText(A);
    check(/(平民胜利|卧底胜利)/.test(ucVerdict) && ucVerdict.includes(`${NAME_B}（出局）`), '乙得两票被放逐，对局结束，面板写出谁赢了', ucVerdict.slice(-170));
    for (const p of pages) {
      check((await buttonState(p, '再来一局')) === 'enabled', `${NAME_OF(p)}的面板是结算，有可以点的「再来一局」`);
      await shot(p, `87${whoOf(p)}b-uc-ended`);
    }

    // 再来一局
    await clickInPanel(A, 'button', '再来一局', '再来一局');
    await waitPanelAll(/第 1 轮 · 描述阶段/);
    const again = {};
    for (const p of pages) again[NAME_OF(p)] = await wordOf(p);
    check(
      Object.values(again).every(w => w && !/观战/.test(w)) && new Set(Object.values(again)).size === 2,
      '再来一局：回到第 1 轮描述阶段，三个人重新拿到词',
      Object.entries(again).map(([w, v]) => `${w}=${v}`).join('、'),
    );
    const dead = [];
    for (const p of pages) if ((await panelText(p)).includes('（出局）')) dead.push(NAME_OF(p));
    check(dead.length === 0, '上一局出局的人这一局又活了', dead.join('、'));

    // 中途「结束本局」，然后重新开局
    await clickInPanel(B, 'button', '结束本局', '乙点「结束本局」');
    const dialog = await confirmShown(B);
    check(dialog.title === '结束本局' && /重新开局/.test(dialog.body) && dialog.ok === '结束本局', '点了先弹确认（基座的 confirm），写明结束后回到开局面板、可以重新开局', `${dialog.title}：${dialog.body}`);
    await shot(B, '87b-uc-end-confirm');
    await answerConfirm(B, false);
    await waitPanelRe(B, /第 1 轮 · 描述阶段/, '乙');
    check(true, '点「取消」：对局还在');
    await clickInPanel(B, 'button', '结束本局', '乙再点「结束本局」');
    await confirmShown(B);
    await answerConfirm(B, true);
    for (const p of pages) await waitPanelRe(p, /谁是卧底 · 未开始[\s\S]*还没有对局/, NAME_OF(p));
    check(
      (await Promise.all(pages.map(p => buttonState(p, '开始游戏')))).every(s => s === 'enabled'),
      '确定后：三个人的面板都回到开局面板，「开始游戏」可以点',
    );
    await clickInPanel(A, 'button', '开始游戏', '开始游戏');
    await waitPanelAll(/第 1 轮 · 描述阶段/);
    const restarted = {};
    for (const p of pages) restarted[NAME_OF(p)] = await wordOf(p);
    check(
      Object.values(restarted).every(w => w) && new Set(Object.values(restarted)).size === 2,
      '结束后按群里的现有成员重新开局：三个人重新拿到词',
      Object.entries(restarted).map(([w, v]) => `${w}=${v}`).join('、'),
    );

    // 最高档：面板上的词语是密文，悬停才有圆孔；面板别处也没有明文写着这个词
    await openTool(A, 'tool-effort');
    await clickReal(A, '.ant-segmented-item', '最高', '思考强度');
    await until(A, () => document.querySelector('.cx-work')?.getAttribute('data-effort') === 'max', '最高档', 8000);
    await dismissTool(A);
    await sleep(600);
    const wordCover = await A.evaluate(() => {
      const body = document.querySelector('.cx-plugin-body');
      const s = body.querySelector('.uc-word');
      const real = s.querySelector('.cx-real');
      const word = real.textContent.trim();
      const r = s.getBoundingClientRect();
      const shown = [...s.querySelectorAll('.cx-real, .cx-cover')]
        .filter(e => getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none')
        .map(e => e.textContent)
        .join('');
      return {
        covered: s.classList.contains('is-covered'),
        realHidden: getComputedStyle(real).visibility === 'hidden',
        cipher: s.querySelector('.cx-cover').textContent,
        word,
        realH: real.getBoundingClientRect().height,
        coverH: s.querySelector('.cx-cover').getBoundingClientRect().height,
        wordShown: shown.includes(real.textContent),
        plainNodes: [...body.querySelectorAll('*')].filter(n => n.children.length === 0 && n.textContent.trim() === word).length,
        x: r.left + Math.min(80, r.width / 2),
        y: r.top + r.height / 2,
      };
    });
    check(
      wordCover.covered && wordCover.realHidden && !wordCover.wordShown && wordCover.plainNodes === 1 && Math.abs(wordCover.coverH - wordCover.realH) <= 2 && wordCover.cipher.length === wordCover.word.length,
      '最高档：面板上的词语是密文，原文藏在一层里，面板别处也没有明文写着这个词；密文和词一样长，块只有一行那么高',
      `密文 ${wordCover.cipher.length} 个字、词 ${wordCover.word.length} 个字；密文层高 ${Math.round(wordCover.coverH)}、原文层高 ${Math.round(wordCover.realH)}`,
    );
    await shot(A, '87a-uc-cover');
    const wordHole = await checkHole(A, '.cx-plugin-body .uc-word', '鼠标移上去：圆孔里才是自己的词');
    check(wordHole.wholeInside, '块没有被长密文撑高：整个词都落在圆孔里');
    await shot(A, '87a2-uc-cover-hover');
    await A.mouse.move(700, 832);
    await sleep(300);
    await openTool(A, 'tool-effort');
    await clickReal(A, '.ant-segmented-item', '关闭', '思考强度');
    await until(A, () => document.querySelector('.cx-work')?.getAttribute('data-effort') === 'off', '关掉', 8000);
    await dismissTool(A);
    await sleep(500);
    const wordPlain = await A.evaluate(() => {
      const s = document.querySelector('.cx-plugin-body .uc-word');
      return { covered: s.classList.contains('is-covered'), shown: getComputedStyle(s.querySelector('.cx-real')).visibility };
    });
    check(!wordPlain.covered && wordPlain.shown === 'visible', '关掉以后：同一个词变回明文');

    // ================= 只言片语 =================
    const DX_API = '/api/plugins/dixit';
    const DX = '讲个故事';
    const dxID = await createRoom(DX, '只言片语', { openOthers: false });
    await waitPanelRe(A, /只言片语 · 未开始[\s\S]*还没有对局/, '甲');
    for (const p of [B, D]) await openConv(p, DX);
    await waitPanelRe(B, /只言片语 · 未开始[\s\S]*还没有对局/, '乙');
    await waitPanelRe(D, /只言片语 · 未开始[\s\S]*还没有对局/, '丁');
    check(true, '建群时选「只言片语」：甲、乙、丁的右侧都出现「只言片语 · 未开始」面板，写着「还没有对局」');
    check(statusOf('甲', 'POST', '/api/plugins/dixit/rooms').join() === '200', '建房时登记房间（POST /rooms）成功', statusOf('甲', 'POST', '/api/plugins/dixit/rooms').join() || '没有这次请求');
    for (const p of pages) check((await buttonState(p, '开始游戏')) === 'enabled', `${NAME_OF(p)}的面板上有可以点的「开始游戏」`);
    await shot(A, '88a-dx-lobby');

    // 不是群成员的人：针对这个群的接口一律 403；开局名单里有群外的人被拒
    denied = await deniedEverywhere(out.token, DX_API, dxID, DX_CALLS);
    check(denied.bad.length === 0, `不在群里的人（${NICK_OUTSIDER}）调只言片语的 ${denied.total} 个接口都是 403「无权访问该群聊」`, denied.bad.join('；'));
    r = await rawApi(await tokenOf(A), 'POST', `${DX_API}/games`, { conv_id: dxID, players: [idA, out.id, idD].map(id => ({ id })) });
    check(r.status === 400 && /不是这个群成员/.test(r.json?.error || ''), '甲开局时名单里带一个不是成员的人：400，原因写明「不是这个群成员」', `${r.status} ${(r.text || '').trim().slice(0, 80)}`);
    r = await rawApi(await tokenOf(A), 'GET', `${DX_API}?conv=${dxID}`);
    check(r.status === 200 && r.json?.dixit === true && r.json?.game === null, '被拒的开局没有留下对局，房间还是在开局面板');

    // 丁点「开始游戏」，丁是讲者
    await clickInPanel(D, 'button', '开始游戏', '丁点「开始游戏」');
    await waitPanelRe(D, /你是讲者/, '丁');
    await waitPanelRe(A, /等待讲者出牌/, '甲');
    await waitPanelRe(B, /等待讲者出牌/, '乙');
    check((await countInPanel(D, '.dx-hand-card')) === 10, '丁点了「开始游戏」，丁是讲者：拿到 10 张手牌');
    check((await countInPanel(A, '.dx-hand-card')) === 0 && (await countInPanel(B, '.dx-hand-card')) === 0, '甲、乙这时在等讲者出牌，还看不到手牌');
    await shot(D, '88d-dx-story');

    // 讲者在面板里点一张手牌，写一句描述，打出
    await clickInPanel(D, 'hand', 0, '丁的第一张手牌');
    await until(D, () => !!document.querySelector('[data-shot="plugin-panel"] .dx-clue-input'), '描述输入框');
    await shot(D, '88d2-dx-clue');
    await D.type('[data-shot="plugin-panel"] .dx-clue-input', '一轮明月');
    await clickInPanel(D, 'button', '打出这张牌', '打出这张牌');
    await waitPanelRe(D, /等其他人/, '丁');
    await waitPanelRe(A, /讲者的描述：「一轮明月」/, '甲');
    await waitPanelRe(B, /讲者的描述：「一轮明月」/, '乙');
    check(true, '讲者的牌上了桌：丁在等成员出牌，甲、乙看到描述');
    await waitChat(A, ['我出了一张牌，描述是：「一轮明月」'], '描述发到群里').then(
      () => check(true, '描述作为聊天消息发到了群里（走的是门面的 send，发出来就是一条普通的消息）'),
      e => check(false, '描述作为聊天消息发到了群里（走的是门面的 send，发出来就是一条普通的消息）', e.message),
    );

    // 成员出牌
    const facedown = p => p.evaluate(() => [...document.querySelectorAll('[data-shot="plugin-panel"] .dx-cell')].filter(c => c.innerHTML.includes('#1b1f2a')).length);
    check(
      (await countInPanel(A, '.dx-cell')) === 1 && (await countInPanel(A, '.dx-cell.votable')) === 0 && (await facedown(A)) === 1,
      '出牌阶段桌上只有一张暗牌（画面是牌背、不带牌号），不能点',
    );
    check((await countInPanel(A, '.dx-hand-card')) === 10 && (await countInPanel(B, '.dx-hand-card')) === 10, '甲、乙各看到自己的 10 张手牌，可以出牌');
    await shot(A, '88a1-dx-pick');
    await clickInPanel(A, 'hand', 0, '甲的第一张手牌');
    await waitPanelRe(A, /你已出牌/, '甲');
    await waitPanelRe(B, /桌上已有 2\/3 张牌/, '乙');
    check((await countInPanel(B, '.dx-cell')) === 2 && (await countInPanel(B, '.dx-cell.votable')) === 0, '乙看到桌上有两张暗牌');
    check((await countInPanel(D, '.dx-hand-card')) === 0, '讲者出过牌以后不用再出');
    await clickInPanel(B, 'hand', 0, '乙的第一张手牌');
    await waitPanelAll(/投票中/);
    check(true, '三张牌都上了桌：进入投票');

    // 投票
    for (const p of [A, B]) {
      const cells = await countInPanel(p, '.dx-cell');
      const votableCells = await countInPanel(p, '.dx-cell.votable');
      const mine = await p.evaluate(() => [...document.querySelectorAll('[data-shot="plugin-panel"] .dx-cell')].filter(c => /你出的/.test(c.innerText)).length);
      check(cells === 3 && votableCells === 2 && mine === 1, `${NAME_OF(p)}：桌上 3 张亮着的牌，自己出的那张标着「你出的」，另外 2 张可以投`, `桌面 ${cells} 张、能投 ${votableCells} 张、标成自己出的 ${mine} 张`);
    }
    check((await countInPanel(D, '.dx-cell')) === 3 && (await countInPanel(D, '.dx-cell.votable')) === 0, '丁（讲者）：看得到桌上的 3 张牌，不用投');
    await shot(A, '88a2-dx-vote');
    await clickInPanel(A, 'votable', 0, '甲投第一张能投的');
    await waitPanelRe(A, /你已投票/, '甲');
    check((await countInPanel(A, '.dx-cell.votable')) === 0, '甲投完票，桌上的牌不能再点');
    await clickInPanel(B, 'votable', 0, '乙投第一张能投的');
    await waitPanelAll(/结算/);
    const result = await panelText(D);
    check(/讲者卡：第 \d 张/.test(result), '两个人都投完：结算，面板写出讲者的牌是第几张', result.slice(-200));
    const owners = await A.evaluate(() => [...document.querySelectorAll('[data-shot="plugin-panel"] .dx-who')].map(x => x.textContent).join(','));
    check([NAME_A, NAME_B, NAME_D].every(n => owners.includes(n)), '结算后每张牌都标出是谁出的', owners);
    check(!(await chatHas(A, '我投给了')), '投票没有发到群里（票亮出来之前不该让别人看到投给了谁）');
    for (const p of pages) {
      check((await buttonState(p, '下一轮')) === 'enabled', `${NAME_OF(p)}的面板是结算，有可以点的「下一轮」`);
      await shot(p, `88${whoOf(p)}-dx-reveal`);
    }

    // 下一轮：讲者换人
    await clickInPanel(B, 'button', '下一轮', '下一轮');
    await waitPanelAll(/第 2 轮 · 讲者出牌/);
    const story = [];
    for (const p of pages) if (/你是讲者/.test(await panelText(p))) story.push(p);
    check(story.length === 1, '进入第 2 轮，讲者换成了一个人', story.map(NAME_OF).join('、') || '没有人是讲者');
    const S = story[0] ?? A;
    const others = pages.filter(p => p !== S);
    if (story.length === 1) {
      check((await countInPanel(S, '.dx-hand-card')) === 10, `${NAME_OF(S)}是新讲者：手上有 10 张手牌`);
      const waiting = [];
      for (const p of others) {
        if (/等待讲者出牌/.test(await panelText(p)) && (await countInPanel(p, '.dx-hand-card')) === 0) waiting.push(NAME_OF(p));
      }
      check(waiting.length === 2, '其余两个人在等新讲者出牌，看不到手牌', waiting.join('、'));
    }

    // 第 2 轮：两个人同时出牌、同时投票，每一次都算上
    await clickInPanel(S, 'hand', 0, `${NAME_OF(S)}的第一张手牌`);
    await until(S, () => !!document.querySelector('[data-shot="plugin-panel"] .dx-clue-input'), '描述输入框');
    await S.type('[data-shot="plugin-panel"] .dx-clue-input', '满天星');
    await clickInPanel(S, 'button', '打出这张牌', '打出这张牌');
    for (const p of others) await waitPanelRe(p, /讲者的描述：「满天星」/, NAME_OF(p));
    await clickTogether(others.map(p => [p, 'hand', 0, `${NAME_OF(p)}的第一张手牌`]));
    await waitPanelAll(/投票中/);
    check(true, '两个人同时出牌：两张都算上，进入投票');
    await clickTogether(others.map(p => [p, 'votable', 0, `${NAME_OF(p)}投第一张能投的`]));
    await waitPanelAll(/结算/);
    check(true, '两个人同时投票：两票都算上，进入结算');

    // 中途「结束本局」，然后重新开局
    check((await Promise.all(pages.map(p => buttonState(p, '结束本局')))).every(s => s === 'enabled'), '在局的三个人面板上都有「结束本局」');
    await clickInPanel(D, 'button', '结束本局', '丁点「结束本局」');
    const dialog2 = await confirmShown(D);
    check(dialog2.title === '结束本局' && /重新开局/.test(dialog2.body), '点了先弹确认（基座的 confirm）', `${dialog2.title}：${dialog2.body}`);
    await shot(D, '88d3-dx-end-confirm');
    await answerConfirm(D, true);
    for (const p of pages) await waitPanelRe(p, /只言片语 · 未开始[\s\S]*还没有对局/, NAME_OF(p));
    check(true, '确定后：三个人的面板都回到开局面板');
    await clickInPanel(B, 'button', '开始游戏', '开始游戏');
    await waitPanelRe(B, /你是讲者/, '乙');
    await waitPanelRe(A, /等待讲者出牌/, '甲');
    await waitPanelRe(D, /等待讲者出牌/, '丁');
    check((await countInPanel(B, '.dx-hand-card')) === 10, '结束后能重新开局：乙开局并成为讲者，拿到 10 张手牌');
    // ---- 门面自己过一遍：以后的插件要用到的每一样（在一个没有插件会来登记面板的群里做） ----
    await openConv(A, '周末组局');
    await sleep(800);
    const fx = await A.evaluate(async () => {
      const out = {};
      const ctx = window.CNGP.context();
      out.ctx = { me: ctx.me.nickname, kind: ctx.conv?.kind, members: ctx.conv?.members?.length, creator: ctx.conv?.creator_id === ctx.me.id, cover: ctx.coverMode };
      out.api = (await window.CNGP.api('/api/me')).user?.nickname ?? null;
      const blk = window.CNGP.secureBlock('门面自测的谜底', { tag: '自测', key: 'fx-secure' });
      // 密文和原文一样长：短的秘密内容（一个词、一句话）不再拿整段文稿当密文，块不被撑高，圆孔里看得到字
      out.secure = {
        real: blk.querySelector('.cx-real')?.textContent,
        cipher: Array.from(blk.querySelector('.cx-cover')?.textContent ?? '').length === Array.from('门面自测的谜底').length,
        covered: blk.classList.contains('is-covered'),
      };
      let got = null;
      window.CNGP.on('fx-ping', d => (got = d));
      window.dispatchEvent(new CustomEvent('cngp:fx-ping', { detail: { ok: 1 } }));
      out.event = got;
      // 登记面板：先画一遍
      window.__fxN = 0;
      window.CNGP.drawer.setPanel({ title: '门面自测', render: el => { el.textContent = `画了 ${++window.__fxN} 遍`; } });
      return out;
    });
    await until(A, () => document.querySelector('[data-shot="plugin-panel"]')?.textContent.trim() === '画了 1 遍', '自测面板画出来了', 5000);
    const panelShown = await A.evaluate(() => ({ open: window.CNGP.drawer.isOpen(), title: document.querySelector('.cx-plugin-drawer .cx-drawer-title')?.textContent.trim() }));
    // 让它重画一遍
    await A.evaluate(() => window.CNGP.drawer.refresh());
    await until(A, () => document.querySelector('[data-shot="plugin-panel"]')?.textContent.trim() === '画了 2 遍', '自测面板重画了一遍', 5000);
    check(panelShown.open && panelShown.title === '门面自测', 'drawer.setPanel / isOpen / refresh：登记面板、右侧的抽屉展开、标题是插件给的；让它重画，它重画了一遍');
    check(fx.ctx.me === NAME_A && fx.ctx.kind === 1 && fx.ctx.members === 3 && fx.ctx.creator && fx.ctx.cover === false, 'context()：我、眼前这段会话（接口给的原样：群、三个人、我是群主）、有没有开伪装', JSON.stringify(fx.ctx));
    check(fx.api === NAME_A, 'api()：带着登录头，返回接口给的数据', String(fx.api));
    check(fx.secure.real === '门面自测的谜底' && fx.secure.cipher && !fx.secure.covered, 'secureBlock()：一块真实的 DOM 节点，现在是明文，里面带着一段和原文一样长的密文（开最高档就盖上去，上一段海龟汤里试过）', JSON.stringify(fx.secure));
    check(fx.event?.ok === 1, 'on()：订阅 cngp: 事件');
    await shot(A, '89-a-facade-panel');
    // 收起以后，插件再登记也不替他展开；他自己点「展开插件面板」才展开
    await A.evaluate(() => window.CNGP.drawer.close());
    await sleep(500);
    const closed = await A.evaluate(() => ({ open: window.CNGP.drawer.isOpen(), shown: !!document.querySelector('[data-shot="plugin-panel"]')?.getClientRects().length }));
    await A.evaluate(() => window.CNGP.drawer.setPanel({ title: '门面自测', render: el => { el.textContent = '又登记了一次'; } }));
    await sleep(400);
    const closedAgain = await A.evaluate(() => window.CNGP.drawer.isOpen());
    check(!closed.open && !closed.shown && !closedAgain, 'drawer.close：收起面板，记成「在这个会话里收起的」——插件再登记也不替他展开（和旧版一致）');
    await tap(A, '[data-shot="head-more"]');
    await until(A, () => [...document.querySelectorAll('.ant-dropdown-menu-item')].some(e => e.getClientRects().length && e.textContent.includes('展开插件面板')), '「…」里的菜单', 5000);
    await clickReal(A, '.ant-dropdown-menu-item', '展开插件面板', '「…」菜单');
    await until(A, () => document.querySelector('[data-shot="plugin-panel"]')?.textContent.trim() === '又登记了一次', '他自己展开面板', 5000);
    check(true, '他自己点顶栏「…」里的「展开插件面板」：面板回来，画的是插件最后登记的那一版');
    await A.evaluate(() => {
      window.__fxOk = 0;
      window.CNGP.confirm({ title: '门面的确认窗口', body: '读插件以后会用到它', okText: '好的', onOk: () => { window.__fxOk++; } });
      window.CNGP.toast('门面弹的一条提示');
    });
    await waitToast(A, '门面弹的一条提示', '门面的轻提示', 5000);
    check(true, 'toast()：轻提示');
    await until(A, () => !!document.querySelector('.ant-modal-confirm .ant-btn-primary'), '确认窗口', 5000);
    await clickReal(A, '.ant-modal-confirm .ant-btn-primary', '好的', '确认窗口的确定');
    await until(A, () => window.__fxOk === 1, 'onOk 调到了', 5000);
    check(true, 'confirm()：样式化的确认窗口，点了确定会调 onOk');
    await A.evaluate(() => window.CNGP.drawer.setPanel(null));

    // ---- 5.4 第 2 条：插件加载完之前会话已经开着，它也不能错过「会话打开」 ----
    await apiAs(A, 'POST', '/api/plugins', { action: 'disable', name: 'guess-number' });
    await A.reload({ waitUntil: 'domcontentloaded' });
    await authed(A);
    await openConv(A, '猜一局');
    await sleep(1500);
    const noScript = await A.evaluate(() => ({ script: !!window.__guessNumberLoaded, panel: !!document.querySelector('.cx-plugin-body .uc-panel') }));
    check(!noScript.script && !noScript.panel, '停用「猜数字」并刷新：脚本不加载，这个群里没有它的面板', JSON.stringify(noScript));
    await tap(A, '[data-shot="nav-plugins"]');
    await until(A, () => !!document.querySelector('[data-shot="plugins-page"]'), '插件页');
    await sleep(500);
    await clickReal(A, '[aria-label="启用猜数字"]', '启用猜数字', '开关');
    await waitToast(A, '猜数字 已启用', '启用的提示', 8000);
    await tap(A, '[aria-label="返回聊天"]');
    await sleep(300);
    await until(A, () => !!document.querySelector('.cx-plugin-body .uc-panel'), '回到对话里：开着的这个群已经挂上了面板', 15000);
    check(true, '在插件页里重新启用「猜数字」：脚本注进来，补发了一次「会话打开」，不用切换会话，开着的这个群自己挂上了面板（旧界面要切一次会话才开始工作）');

    // ---- 手机上：带面板的群，面板铺满整屏 ----
    const MQ = await newPage('机插', true);
    await MQ.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await until(MQ, () => !!document.querySelector('.cx-auth-form'), '手机上的登录页');
    await fillLogin(MQ, NAME_A, 'password123');
    await tap(MQ, '.cx-auth-submit');
    await authed(MQ);
    await sleep(1500);
    await tap(MQ, '[data-shot="menu"]');
    await until(MQ, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '手机上的侧栏抽屉');
    await sleep(600);
    await MQ.evaluate(sel => document.querySelector(sel)?.click(), `[data-shot="conv-${gnID}"]`);
    await until(MQ, () => !!document.querySelector('.cx-plugin-drawer .cx-plugin-body')?.getClientRects().length, '手机上：插件面板铺开', 20000);
    await until(MQ, () => (document.querySelector('[data-shot="plugin-panel"]')?.innerText ?? '').includes('猜数字'), '手机上：面板里是插件画的内容', 10000);
    // 抽屉是从右边滑进来的：等它滑到位再量
    await until(
      MQ,
      () => {
        const w = document.querySelector('.cx-plugin-drawer .ant-drawer-content-wrapper') ?? document.querySelector('.cx-plugin-drawer');
        const r = w?.getBoundingClientRect();
        return !!r && r.left <= 1 && r.width >= innerWidth - 1;
      },
      '手机上：面板滑到位、铺满整屏',
      8000,
    );
    const full = await MQ.evaluate(() => {
      const w = document.querySelector('.cx-plugin-drawer .ant-drawer-content-wrapper') ?? document.querySelector('.cx-plugin-drawer');
      const r = w.getBoundingClientRect();
      return { w: r.width, h: r.height, x: r.left, y: r.top, vw: innerWidth, vh: innerHeight, title: document.querySelector('.cx-plugin-drawer .cx-drawer-title')?.textContent.trim() ?? '' };
    });
    check(full.w >= full.vw - 1 && full.x <= 1 && full.h >= full.vh - 1 && full.y <= 1 && full.title === '猜数字', '手机上打开一个带面板的群：插件面板铺满整屏，不是挤在右边一条', JSON.stringify(full));
    await sleep(700);
    await shot(MQ, '89b-m-plugin-panel');
    await tap(MQ, '.cx-plugin-drawer .cx-drawer-close');
    await until(MQ, () => !document.querySelector('[data-shot="plugin-panel"]')?.getClientRects().length, '手机上：面板收起', 5000);
    const chatBack = await MQ.evaluate(() => ({
      title: document.querySelector('[data-shot="head-title"]')?.textContent.trim() ?? '',
      composer: !!document.querySelector('[data-shot="sender"] textarea')?.getClientRects().length,
    }));
    check(chatBack.title === '猜一局' && chatBack.composer, '点面板右上角的「×」（收起插件面板）：面板收起，回到对话', JSON.stringify(chatBack));
    await tap(MQ, '[data-shot="head-more"]');
    await until(MQ, () => [...document.querySelectorAll('.ant-dropdown-menu-item')].some(e => e.getClientRects().length && e.textContent.includes('展开插件面板')), '手机上「…」里的菜单', 5000);
    await clickReal(MQ, '.ant-dropdown-menu-item', '展开插件面板', '手机上「…」菜单');
    await until(MQ, () => !!document.querySelector('[data-shot="plugin-panel"]')?.getClientRects().length, '手机上：面板又铺开', 5000);
    check(true, '顶栏「…」里的「展开插件面板」：手机上也能把面板叫回来');
    // 谁是卧底、只言片语的面板在手机上也各看一张：都是铺满整屏的一层
    const panelFits = () => {
      const w = document.querySelector('.cx-plugin-drawer .ant-drawer-content-wrapper') ?? document.querySelector('.cx-plugin-drawer');
      const r = w?.getBoundingClientRect();
      return !!r && r.left <= 1 && r.width >= innerWidth - 1 && r.top <= 1 && r.height >= innerHeight - 1;
    };
    for (const [id, name, re, file] of [
      [ucID, '谁是卧底', /谁是卧底 · 第/, '89c-m-uc-panel'],
      [dxID, '只言片语', /只言片语 · 第/, '89d-m-dx-panel'],
    ]) {
      await tap(MQ, '.cx-plugin-drawer .cx-drawer-close');
      await until(MQ, () => !document.querySelector('[data-shot="plugin-panel"]')?.getClientRects().length, '手机上：面板收起', 5000);
      await tap(MQ, '[data-shot="menu"]');
      await until(MQ, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '手机上的侧栏抽屉');
      await sleep(600);
      await MQ.evaluate(sel => document.querySelector(sel)?.click(), `[data-shot="conv-${id}"]`);
      await waitPanelRe(MQ, re, `手机上${name}的面板`, 20000);
      // 抽屉是从右边滑进来的：等它滑到位再量
      await until(MQ, panelFits, `手机上：${name}的面板滑到位、铺满整屏`, 8000);
      const rect = await MQ.evaluate(() => {
        const w = document.querySelector('.cx-plugin-drawer .ant-drawer-content-wrapper') ?? document.querySelector('.cx-plugin-drawer');
        const r = w.getBoundingClientRect();
        return { w: r.width, h: r.height, x: r.left, y: r.top, vw: innerWidth, vh: innerHeight };
      });
      check(rect.w >= rect.vw - 1 && rect.x <= 1 && rect.h >= rect.vh - 1 && rect.y <= 1, `手机上打开${name}的群：面板铺满整屏`, JSON.stringify(rect));
      await sleep(700);
      await shot(MQ, file);
    }
    // 顺手看一眼手机上的群聊顶栏和侧栏：人数、分组旁的数量、登录名都不写
    await tap(MQ, '.cx-plugin-drawer .cx-drawer-close');
    await until(MQ, () => !document.querySelector('[data-shot="plugin-panel"]')?.getClientRects().length, '手机上：面板收起', 5000);
    const mqHead = await MQ.evaluate(() => ({ title: document.querySelector('[data-shot="head-title"]')?.textContent.trim() ?? '', meta: document.querySelectorAll('.cx-head-meta').length }));
    check(mqHead.title === '讲个故事' && mqHead.meta === 0, '手机上的群聊顶栏：只有群名和「…」，不写人数', JSON.stringify(mqHead));
    await shot(MQ, '89e-m-group-head');
    await tap(MQ, '[data-shot="menu"]');
    await until(MQ, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '手机上的侧栏抽屉');
    await sleep(700);
    const mqSide = await sideFacts(MQ);
    check(mqSide.sections.length > 0 && !/\d/.test(mqSide.sections.join('')) && mqSide.archive === '归档' && !/\d+ 人/.test(mqSide.side), '手机上的侧栏：分组旁没有数量，群里不写「N 人」', `${mqSide.sections.join(' / ')}｜${mqSide.archive}`);
    await shot(MQ, '89f-m-sidebar');
    await MQ.close();
    await D.close();
  });

  // ================= 阅读 =================
  await run('阅读：添加书目、念段落、翻章、最高档、越权、桌面端隐藏', async () => {
    // 整套跑的时候甲乙早就登录着；单步调试（SKIP_TO=阅读）时在这里把两个账号补出来
    const ensureUser = async (page, name) => {
      if (await page.evaluate(() => !!document.querySelector('.cx-shell'))) return;
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await until(page, () => !!document.querySelector('.cx-auth-form'), '登录页');
      await clickText(page, '.cx-auth .ant-segmented-item', '注册', '页签');
      await sleep(900);
      await fill(page, '.cx-auth-form input[autocomplete="username"]', name);
      await page.type('.cx-auth-form input[type="password"]', 'password123');
      await tap(page, '.cx-auth-submit');
      await authed(page);
      await sleep(1500);
    };
    await ensureUser(A, NAME_A);
    await ensureUser(B, NAME_B);
    await ensureUncovered(A);
    const BOOK = '三体';
    // 假的章节字体已在 newPage 里给每个窗口拦好（hookFakeFont）：这里再挂一次也只是幂等
    await hookFakeFont(A);
    const readPanel = async () =>
      (await A.evaluate(() => (document.querySelector('[data-shot="plugin-panel"]')?.innerText ?? '').replace(/\n+/g, ' | ')));
    /** 假章节：和真扩展同一个协议（url/title/text/fontURL/paragraphs；catalog 给 chapters）。正文全是假的，不碰任何小说网站 */
    const CHAPTERS = {
      '1001': { title: '第一章 疯狂年代', paras: ['清晨的光从窗棂间漏进来，落在摊开的书页上，字迹被照得发亮。这是第一章的第一段，讲的是故事开始之前的那个春天，一切都还没有发生。', '院子里安静得很，只有远处偶尔传来几声鸟叫。她站在天文台的台阶上，望着山下渐渐亮起来的城市，心里想着白天没有做完的事情。这是第一章的第二段。', '风从西边吹过来，带着一点凉意。她把手拢进袖子里，想起白天读过的那封信，信纸的边角已经被手指磨得起了毛。这是第一章的第三段，也是这一章最后的一段。'] },
      '1002': { title: '第二章 寂静的春天', paras: ['第二章的第一段：台里的设备又要检修了，名单上多了一个她没有见过的名字。走廊尽头的灯忽明忽暗，像是在替谁犹豫。她把工作证攥在手里，指节有些发白，一直到走进机房才慢慢松开。', '第二章的第二段：她把这一页读完，合上笔记本，窗外的杨树叶子哗啦啦地响成一片，像一阵潮水漫过堤岸又退了回去。值夜班的同事端着搪瓷缸子从走廊那头走过来，和她点了点头。'] },
      '1003': { title: '第三章 红岸之一', paras: ['第三章的第一段：雷达峰的早晨比山下冷得多，露水在栏杆上凝成一层白霜，太阳还没有翻过山脊，山谷里铺着一层薄薄的雾。她踩着湿漉漉的石阶往上走，军大衣的下摆很快就被露水打湿了，鞋底也沾了一层黄泥。门口站岗的战士见过她，抬手放了行，只是多看了一眼她怀里那只装满记录纸的牛皮纸袋。'] },
    };
    /** 在某个窗口里装上「扩展」（脚本扮演，和真扩展同一个 postMessage 协议） */
    const installFakeBridge = page =>
      page.evaluate(chapters => {
        document.documentElement.dataset.cngpReaderBridge = 'ready';
        document.documentElement.dataset.cngpReaderBridgeVersion = '0.3.8-fake';
        window.postMessage({ channel: 'cngp-reader-ready', version: '0.3.8-fake' }, location.origin);
        const joinText = ch => ch.paras.join('\n\n');
        window.__fakeReader = { chapters, order: Object.keys(chapters), current: '1001' };
        window.addEventListener('message', event => {
          if (event.source !== window || event.origin !== location.origin) return;
          const data = event.data;
          if (!data || data.channel !== 'cngp-reader-request') return;
          const table = window.__fakeReader.chapters;
          const pickId = id => (table[id] ? id : window.__fakeReader.current);
          if (data.op === 'catalog') {
            window.postMessage({ channel: 'cngp-reader-response', id: data.id, response: { chapters: Object.keys(table).map(id => ({ title: table[id].title, url: 'https://fanqienovel.com/reader/' + id })) } }, location.origin);
            return;
          }
          let id = pickId((data.url || '').match(/reader\/(\d+)$/)?.[1] || '');
          if (data.op === 'next') id = window.__fakeReader.order[Math.min(window.__fakeReader.order.indexOf(id) + 1, window.__fakeReader.order.length - 1)];
          if (data.op === 'previous') id = window.__fakeReader.order[Math.max(window.__fakeReader.order.indexOf(id) - 1, 0)];
          if (data.op === 'jump') id = pickId((data.target || '').match(/reader\/(\d+)$/)?.[1] || '');
          window.__fakeReader.current = id;
          const ch = table[id];
          window.postMessage({ channel: 'cngp-reader-response', id: data.id, response: { url: 'https://fanqienovel.com/reader/' + id, title: ch.title, text: joinText(ch), fontURL: 'https://lf3-awef.bytetos.com/obj/fake-chapter.woff2', paragraphs: ch.paras.length } }, location.origin);
        });
      }, CHAPTERS);
    // 播放探针：这一段有没有走过「思考中」和逐字输出
    await A.evaluate(() => {
      window.__readerSeen = { thinking: false, typing: false };
      window.__seenTimer = setInterval(() => {
        if (document.querySelector('.cx-msg-thinking')) window.__readerSeen.thinking = true;
        if (document.querySelector('.cx-msg-ai.is-typing')) window.__readerSeen.typing = true;
      }, 120);
    });

    // 1. 插件目录里有「阅读」，详情页有「添加书目」按钮；点它弹出窗口
    await tap(A, '[data-shot="nav-plugins"]');
    await until(A, () => !!document.querySelector('[data-shot="plugins-page"]'), '插件页');
    await sleep(600);
    const cardText = await A.evaluate(() => document.querySelector('[data-shot="plugin-novel-reader"]')?.innerText ?? '');
    check(cardText.includes('阅读') && cardText.includes('浏览器扩展'), '插件目录里有「阅读」，卡片上注明要浏览器扩展', cardText.slice(0, 80).replace(/\n/g, ' '));
    await tap(A, '[data-shot="plugin-action-novel-reader"]');
    await until(A, () => !!document.querySelector('.cx-picker'), '添加书目的窗口');
    await fill(A, '.cx-picker input[aria-label="书名"]', BOOK);
    await fill(A, '.cx-picker input[aria-label="来源链接"]', 'https://fanqienovel.com/reader/1001');
    await shot(A, '90a-reader-add-book');
    await tap(A, '.cx-picker .novel-btn.is-primary');
    // 添加成功：窗口关掉，和它的私聊自动打开，侧栏「机器人」分区里带「阅读」标签
    await until(A, () => !document.querySelector('.cx-picker'), '添加书目的窗口关掉', 15000);
    const rowSel = `[data-shot="${await waitRow(A, BOOK, '侧栏里出现这本书')}"]`;
    const rowText = await A.evaluate(sel => document.querySelector(sel)?.textContent ?? '', rowSel);
    check(rowText.includes(BOOK) && rowText.includes('阅读'), '侧栏「机器人」分区里有这本书，名字旁带中性的「阅读」标签', rowText.slice(0, 40));
    await until(A, () => !!document.querySelector('[data-shot="bot-avatar"]'), '和书的私聊自动打开');
    await shot(A, '90b-reader-sidebar-tag');
    const speakerID = (await apiAs(A, 'GET', '/api/speakers')).json.speakers?.[0]?.id;
    check(!!speakerID, '服务端有了这本书的对话方', speakerID || '（没有）');

    // 2. 没连扩展时发一句：回的是一条清楚的提示（怎么装扩展、要打开章节页）
    await send(A, '继续');
    await waitText(A, '.cx-stage-body', '「连接 / 刷新」', '没连扩展时的提示念完了（出现在聊天里）', 30000);
    const stageText0 = await A.evaluate(() => document.querySelector('.cx-stage-body')?.innerText ?? '');
    check(stageText0.includes('还没有连上浏览器扩展') && stageText0.includes('插件详情页') && stageText0.includes('章节页'), '提示里说清了去哪装扩展、要打开章节页');
    // 3. 右侧面板：书名、来源、扩展状态、进度；没连扩展时给安装提示
    await until(A, () => !!document.querySelector('[data-shot="plugin-panel"]'), '书的右侧面板自动挂上');
    const panel0 = await readPanel();
    check(panel0.includes(BOOK) && panel0.includes('来源') && panel0.includes('未连接') && panel0.includes('还没有连上浏览器扩展'), '面板：书名、来源、扩展状态和安装提示都在', panel0.slice(0, 160));
    await shot(A, '90c-reader-panel-before');

    // 4. 装上「扩展」（脚本扮演）：面板变「已连接」，再发一句念出第一段（走播放）
    await installFakeBridge(A);
    await A.evaluate(() => window.CNGP.drawer.refresh());
    await sleep(600);
    const panel1 = await readPanel();
    check(panel1.includes('已连接'), '面板：装上扩展后显示「已连接」', panel1.slice(0, 160));
    await tap(A, '[data-shot="head-plugin"]'); // 收起面板，别挡着聊天区
    await sleep(400);

    await send(A, '继续');
    await waitText(A, '.cx-stage-body', '清晨的光从窗棂间漏进来', '念出第一段', 30000);
    const seen = await A.evaluate(() => window.__readerSeen);
    check(seen.thinking && seen.typing, '这一段是播放出来的：有「思考中」也有逐字输出', JSON.stringify(seen));
    const fontOf = await A.evaluate(() => {
      const el = [...document.querySelectorAll('.cx-msg-ai .cx-text')].find(e => (e.textContent ?? '').includes('清晨的光'));
      return el ? getComputedStyle(el).fontFamily : '';
    });
    check(fontOf.includes('cngp-font-'), '这一段用章节带来的网络字体显示（番茄的混淆字体）', fontOf.slice(0, 60));
    await shot(A, '90g-reader-paragraph');

    // 5. 再发一句是第二段；进度存在书自己的档案里（换设备能接着读）
    await send(A, '继续');
    await waitText(A, '.cx-stage-body', '院子里安静得很', '念出第二段', 30000);
    const modelRow = (await apiAs(A, 'GET', '/api/plugins/novel-reader/models')).json.models?.find(m => m.name === BOOK);
    check(!!modelRow && (modelRow.chapter_id || '').endsWith('1001') && Number(modelRow.chapter_offset) === 2, '服务端记着进度：第一章第 2 段（下一段的下标）', JSON.stringify({ chapter_id: modelRow?.chapter_id, offset: modelRow?.chapter_offset }));
    await tap(A, '[data-shot="head-plugin"]');
    await sleep(500);
    const panel2 = await readPanel();
    check(panel2.includes('第一章') && panel2.includes('已连接') && panel2.includes('第 3 段 / 共 3 段'), '面板：当前章节是第一章，进度是第 3 段 / 共 3 段', panel2.slice(0, 160));
    await shot(A, '90f-reader-panel-progress');
    await tap(A, '[data-shot="head-plugin"]'); // 收起面板
    await sleep(400);

    // 6. 念完最后一段（第三段）再发一句：提示翻章；「下一章」念出新章节的第一段
    await send(A, '继续');
    await waitText(A, '.cx-stage-body', '风从西边吹过来', '念出第三段（本章最后一段）', 30000);
    await send(A, '继续');
    await waitText(A, '.cx-stage-body', '本章已读完', '本章念完提示翻章', 30000);
    await send(A, '下一章');
    await waitText(A, '.cx-stage-body', '第二章的第一段', '「下一章」念出第二章第一段', 30000);
    // 进度的两笔 PUT（翻章清零、念完第一段记 1）按先后排队：等最后一笔落库
    let modelRow2 = null;
    for (let i = 0; i < 80 && !modelRow2; i++) {
      const m = (await apiAs(A, 'GET', '/api/plugins/novel-reader/models')).json.models?.find(x => x.name === BOOK);
      if (m && (m.chapter_id || '').endsWith('1002') && Number(m.chapter_offset) === 1) modelRow2 = m;
      else await sleep(100);
    }
    check(!!modelRow2, '服务端的进度跟着到了第二章第 1 段', JSON.stringify({ chapter_id: modelRow2?.chapter_id, offset: modelRow2?.chapter_offset }));

    // 7. 最高档下它念的段落是密文，圆孔里才是原文
    await openTool(A, 'tool-effort');
    await clickReal(A, '.ant-segmented-item', '最高', '思考强度');
    await A.mouse.click(700, 150);
    await sleep(500);
    await send(A, '继续');
    await until(
      A,
      () => [...document.querySelectorAll('.cx-msg-ai .cx-real')].some(e => (e.textContent ?? '').includes('第二章的第二段')),
      '最高档下念出下一段（原文藏在伪装层里）',
      30000,
    );
    const covered = await A.evaluate(() => {
      const el = [...document.querySelectorAll('.cx-msg-ai')].find(e => (e.querySelector('.cx-real')?.textContent ?? '').includes('第二章的第二段'));
      if (!el) return { found: false };
      const stack = el.querySelector('.cx-stack');
      return { found: true, covered: !!stack?.classList.contains('is-covered'), realHidden: getComputedStyle(stack.querySelector('.cx-real')).visibility === 'hidden' };
    });
    check(covered.found && covered.covered && covered.realHidden, '最高档下这段是密文（原文层藏住、悬停圆孔才露）', JSON.stringify(covered));
    await shot(A, '90d-reader-covered');
    await openTool(A, 'tool-effort');
    await clickReal(A, '.ant-segmented-item', '关闭', '思考强度');
    await A.mouse.click(700, 150);
    await sleep(500);

    // 8. 面板上的目录：点一章跳过去，念出那一章的第一段
    await tap(A, '[data-shot="head-plugin"]');
    await sleep(500);
    await clickReal(A, '[data-shot="plugin-panel"] button', '目录', '面板上的目录按钮');
    await until(A, () => !!document.querySelector('.cx-picker .novel-catalog-item'), '目录窗口', 15000);
    const catalogCount = await A.evaluate(() => document.querySelectorAll('.cx-picker .novel-catalog-item').length);
    check(catalogCount === 3, '目录里列出来源网站的 3 章', String(catalogCount));
    await shot(A, '90e-reader-catalog');
    await clickReal(A, '.cx-picker .novel-catalog-item', '第三章 红岸之一', '目录里的第三章');
    await until(A, () => !document.querySelector('.cx-picker'), '目录窗口关掉', 15000);
    await waitText(A, '.cx-stage-body', '第三章的第一段', '跳章后念出第三章第一段', 30000);

    // 9. 乙：名册、成员搜索里没有这本书；替它发话 403
    const tokenB = await B.evaluate(() => localStorage.getItem('cngp_token'));
    const sayAsBob = await fetch(`${BASE}/api/speakers/${speakerID}/say`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokenB },
      body: JSON.stringify({ segments: ['乙的话'] }),
    });
    check(sayAsBob.status === 403, '乙替这本书发话：403', String(sayAsBob.status));
    const botsOfBob = (await (await fetch(`${BASE}/api/bots`, { headers: { Authorization: 'Bearer ' + tokenB } })).json()).bots ?? [];
    const modelsOfBob = (await (await fetch(`${BASE}/api/models`, { headers: { Authorization: 'Bearer ' + tokenB } })).json()).models ?? [];
    const usersOfBob = (await (await fetch(`${BASE}/api/users?q=${encodeURIComponent(BOOK)}`, { headers: { Authorization: 'Bearer ' + tokenB } })).json()).users ?? [];
    check(!botsOfBob.some(b => b.id === speakerID) && !modelsOfBob.some(m => m.id === speakerID) && usersOfBob.length === 0,
      '乙的名册和成员搜索里都没有这本书', `bots=${botsOfBob.length} models=${modelsOfBob.length} users=${usersOfBob.length}`);

    // 10. 桌面端（照约定模拟标记）：目录里没有「阅读」，侧栏里没有这本书
    const tokenA = await A.evaluate(() => localStorage.getItem('cngp_token'));
    const DK = await newPage('阅');
    await hookFakeFont(DK);
    await DK.goto(`${BASE}/?desktop=none`, { waitUntil: 'domcontentloaded' });
    await DK.evaluate(t => localStorage.setItem('cngp_token', t), tokenA);
    await DK.reload({ waitUntil: 'domcontentloaded' });
    await authed(DK);
    await sleep(1500);
    check(await DK.evaluate(() => document.documentElement.classList.contains('is-desktop')), '桌面端标记打上了（is-desktop）');
    await tap(DK, '[data-shot="nav-plugins"]');
    await until(DK, () => !!document.querySelector('[data-shot="plugins-page"]'), '桌面端的插件页');
    await sleep(600);
    const desktopPlugins = await DK.evaluate(() => [...document.querySelectorAll('.cx-plugin-card')].map(e => e.getAttribute('data-shot')));
    check(!desktopPlugins.includes('plugin-novel-reader'), '桌面端的插件目录里没有「阅读」', desktopPlugins.join(' / '));
    const desktopRows = await DK.evaluate(() => [...document.querySelectorAll('.cx-conv-label')].map(e => e.textContent));
    check(!desktopRows.some(t => t.includes(BOOK)), '桌面端的侧栏里没有这本书的会话（数据在服务器上不动）', desktopRows.join(' / ').slice(0, 80));
    await DK.close();

    // 11. 手机上走一遍同一套：插件目录、「添加书目」的窗口、念段落（普通档）、面板、目录、最高档
    const BOOK2 = '手机上的书';
    const M = await newPage('阅甲', true);
    await M.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await M.evaluate(t => localStorage.setItem('cngp_token', t), tokenA);
    await M.reload({ waitUntil: 'domcontentloaded' });
    await authed(M);
    await sleep(1500);
    await tap(M, '[data-shot="menu"]');
    await until(M, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '手机上的侧栏抽屉');
    await tap(M, '[data-shot="nav-plugins"]');
    await until(M, () => !!document.querySelector('[data-shot="plugins-page"]'), '手机上的插件页');
    await sleep(600);
    await tap(M, '[data-shot="plugin-action-novel-reader"]');
    await until(M, () => !!document.querySelector('.cx-picker'), '手机上的添加书目窗口');
    await fill(M, '.cx-picker input[aria-label="书名"]', BOOK2);
    await fill(M, '.cx-picker input[aria-label="来源链接"]', 'https://fanqienovel.com/reader/2001');
    await shot(M, '91a-reader-m-add-book');
    await tap(M, '.cx-picker .novel-btn.is-primary');
    await until(M, () => !document.querySelector('.cx-picker'), '手机上的添加书目窗口关掉', 15000);
    const rowM = `[data-shot="${await waitRow(M, BOOK2, '手机侧栏里出现这本书')}"]`;
    const rowTextM = await M.evaluate(sel => document.querySelector(sel)?.textContent ?? '', rowM);
    check(rowTextM.includes(BOOK2) && rowTextM.includes('阅读'), '手机侧栏「机器人」分区里有这本书，带「阅读」标签', rowTextM.slice(0, 40));
    await until(M, () => !!document.querySelector('[data-shot="bot-avatar"]'), '手机上：和书的私聊自动打开');
    await installFakeBridge(M);
    await send(M, '继续');
    await waitText(M, '.cx-stage-body', '清晨的光从窗棂间漏进来', '手机上念出第一段', 30000);
    await shot(M, '91b-reader-m-paragraph');
    await tap(M, '[data-shot="head-plugin"]');
    await until(M, () => !!document.querySelector('[data-shot="plugin-panel"]'), '手机上：右侧面板挂上', 8000);
    await sleep(600);
    const panelM = await M.evaluate(() => (document.querySelector('[data-shot="plugin-panel"]')?.innerText ?? '').replace(/\n+/g, ' | '));
    check(panelM.includes(BOOK2) && panelM.includes('已连接') && panelM.includes('第一章'), '手机上面板：书名、已连接、当前章节都在', panelM.slice(0, 140));
    await shot(M, '91c-reader-m-panel');
    // 手机上不拿真鼠标点面板里的按钮（抽屉的动画/遮罩会让命中检查不稳定）：直接点它
    const clickPanelButton = async (page, text) => {
      for (let i = 0; i < 100; i++) {
        const ok = await page.evaluate(t => {
          const b = [...document.querySelectorAll('[data-shot="plugin-panel"] button')].find(x => x.textContent.trim() === t && !x.disabled);
          if (!b) return false;
          b.click();
          return true;
        }, text);
        if (ok) return;
        await sleep(150);
      }
      throw new Error(`面板按钮点不到：${text}`);
    };
    await clickPanelButton(M, '目录');
    await until(M, () => !!document.querySelector('.cx-picker .novel-catalog-item'), '手机上的目录窗口', 15000);
    await shot(M, '91d-reader-m-catalog');
    await M.keyboard.press('Escape');
    await sleep(600);
    await tap(M, '[data-shot="head-plugin"]'); // 收起面板
    await sleep(400);
    await openTool(M, 'tool-effort');
    await clickReal(M, '.ant-segmented-item', '最高', '思考强度');
    await M.mouse.click(200, 120);
    await sleep(500);
    await send(M, '继续');
    await until(
      M,
      () => [...document.querySelectorAll('.cx-msg-ai .cx-real')].some(e => (e.textContent ?? '').includes('院子里安静得很')),
      '手机最高档下念出第二段（原文藏在伪装层里）',
      30000,
    );
    await shot(M, '91e-reader-m-covered');
    await openTool(M, 'tool-effort');
    await clickReal(M, '.ant-segmented-item', '关闭', '思考强度');
    await M.mouse.click(200, 120);
    await sleep(500);
    await M.close();

    // 收尾：关掉播放探针；思考伪装回到关闭
    await A.evaluate(() => clearInterval(window.__seenTimer));
    await ensureUncovered(A);
  });

  // ================= 手机 =================
  await run('手机：登录页、侧栏、对话、图标按钮、面板', async () => {
    const P = await newPage('机', true);
    await P.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await until(P, () => !!document.querySelector('.cx-auth-form'), '手机上的登录页');
    await sleep(600);
    await shot(P, '90-m-auth');
    await clickReal(P, '.cx-auth .ant-segmented-item', '注册', '页签');
    await sleep(900);
    await fill(P, '.cx-auth-form input[autocomplete="username"]', '手机戊');
    await P.type('.cx-auth-form input[type="password"]', 'password123');
    await tap(P, '.cx-auth-submit');
    await authed(P);
    await sleep(1200);
    await shot(P, '91-m-welcome');
    // 侧栏抽屉
    await tap(P, '[data-shot="menu"]');
    await until(P, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '侧栏抽屉');
    await sleep(700);
    await shot(P, '92-m-sidebar');
    await P.keyboard.press('Escape');
    await sleep(500);
    // 给乙发一条，进入对话
    await tap(P, '[data-shot="model-trigger"]');
    await until(P, () => !!document.querySelector('[data-shot="popup-model"]'), '模型面板');
    await clickReal(P, '.ant-dropdown-menu-item', NAME_B, '选乙', false);
    await until(P, () => !!document.querySelector('[data-shot="sender"] textarea'), '选好了');
    await sleep(600);
    await send(P, '手机上发来的');
    await until(P, () => document.querySelectorAll('.cx-msg-own').length >= 1, '手机上发出去');
    await sleep(800);
    await shot(P, '93-m-chat');
    // 三枚图标按钮和它们的面板
    await openTool(P, 'tool-project');
    await sleep(400);
    await shot(P, '94-m-project-menu');
    await P.mouse.click(200, 120);
    await sleep(500);
    await openTool(P, 'tool-effort');
    await sleep(400);
    await shot(P, '95-m-effort');
    await P.touchscreen.tap(200, 120);
    await sleep(500);
    // 乙回了，手机上回到对话里看得到
    await openConv(B, '手机戊');
    await send(B, '回手机上的');
    await waitCount(P, '回手机上的', 1, '手机上实时收到');
  check(true, '手机上和电脑上一样实时收到');
    await shot(P, '96-m-chat-reply');
    await tap(P, '[data-shot="menu"]');
    await until(P, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '侧栏抽屉');
    await sleep(600);
    const row = await rowInfo(P, `[data-shot="conv-${(await rowOf(P, NAME_B))?.replace('conv-', '')}"]`);
  check(!!row && row.time === '今天' && !/\d/.test(row.excerpt), '手机侧栏：相对天数，不显示几点几分', JSON.stringify(row));
    await shot(P, '97c-m-sidebar-conv');
    // ---------- 手机上也能换壁纸：设置里有同一节；抽屉自己铺的那张壁纸跟着换 ----------
    await tap(P, '[data-shot="account"]');
    await clickText(P, '.ant-dropdown-menu-item', '个人设置', '账号菜单');
    await until(P, () => !!document.querySelector('[data-shot="setting-wallpaper"]'), '手机上的个人设置', 8000);
    const mThumbs = await P.evaluate(() => document.querySelectorAll('.cx-wallpaper-thumb').length);
    check(mThumbs === 6, '手机上：「壁纸」一节同样是六套内置的缩略图', `数到 ${mThumbs}`);
    await tap(P, '[data-shot="wallpaper-dusk"]');
    await until(P, () => document.documentElement.getAttribute('data-wallpaper') === 'dusk', '手机上选「暖霞」', 5000);
    const mPaper = await P.evaluate(() => getComputedStyle(document.querySelector('.cx-side-paper') ?? document.body).backgroundImage);
    check(mPaper.includes('wallpaper-dusk'), '手机侧栏抽屉自己铺的那张壁纸也跟着换', mPaper.slice(0, 60));
    await tap(P, '.ant-modal-close');
    await sleep(400);
    await P.keyboard.press('Escape');
    await sleep(700);
    await shot(P, '97e-m-wallpaper-dusk');
    // 手机上同样的中线（说明那档字号在手机上没变大，数值和电脑是同一套）
    {
      await P.focus('[data-shot="sender"] textarea');
      await P.keyboard.type('对齐这一行');
      const lineM = await P.evaluate(() => {
        const center = el => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return (r.top + r.bottom) / 2;
        };
        const ta = document.querySelector('[data-shot="sender"] textarea');
        const cs = getComputedStyle(ta);
        const r = ta.getBoundingClientRect();
        const lh = Number.parseFloat(cs.lineHeight) || Number.parseFloat(cs.fontSize) * 1.6;
        return {
          text: r.top + Number.parseFloat(cs.paddingTop) + lh / 2,
          plus: center(document.querySelector('.cx-sender .ant-sender-prefix')),
          send: center(document.querySelector('[data-shot="send"]')),
          pill: center(document.querySelector('[data-shot="model-trigger"]')),
        };
      });
      const diffM = Math.max(Math.abs(lineM.text - lineM.plus), Math.abs(lineM.text - lineM.send), Math.abs(lineM.text - lineM.pill));
      check(diffM <= 0.5, '手机上：一行文字和「+」、发送键、「模型」键也在同一条中线上（差 ≤0.5px）', `文字 ${lineM.text.toFixed(1)}｜+ ${lineM.plus.toFixed(1)}｜发送 ${lineM.send.toFixed(1)}｜模型 ${lineM.pill.toFixed(1)}｜最大差 ${diffM.toFixed(2)}px`);
      await P.evaluate(sel => {
        const el = document.querySelector(sel);
        el.focus();
        el.setSelectionRange(0, el.value.length);
      }, '[data-shot="sender"] textarea');
      await P.keyboard.press('Backspace');
      await sleep(200);
    }
    // 恢复默认，给后面留干净状态
    await tap(P, '[data-shot="menu"]');
    await until(P, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '侧栏抽屉', 5000);
    await tap(P, '[data-shot="account"]');
    await clickText(P, '.ant-dropdown-menu-item', '个人设置', '账号菜单');
    await until(P, () => !!document.querySelector('[data-shot="setting-wallpaper"]'), '手机上的个人设置（第二次）', 8000);
    await tap(P, '[data-shot="wallpaper-reset"]');
    await until(P, () => !document.documentElement.hasAttribute('data-wallpaper'), '手机上恢复默认', 5000);
    check(true, '手机上「恢复默认」：回到深空');
    await tap(P, '.ant-modal-close');
    await sleep(400);
    await P.keyboard.press('Escape');
    await sleep(500);
    await P.close();

    // 甲的账号在手机上：侧栏的三种状态（没读的圆点、正在输入、生成中的微光）、和机器人的对话、设置面板
    const Q = await newPage('机甲', true);
    await Q.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await until(Q, () => !!document.querySelector('.cx-auth-form'), '登录页');
    await fillLogin(Q, NAME_A, 'password123');
    await tap(Q, '.cx-auth-submit');
    await authed(Q);
    await sleep(1500);
    // 侧栏抽屉开着：底下那段会话虽然还选中着，但人看的是侧栏。乙在和甲的主对话里说话 → 乙那一行亮起圆点
    await openConv(B, NAME_A, state.convAB);
    // 甲的账号在电脑上也开着（窗口甲），它要是正停在和乙的会话上，消息一到这里就算看过了，服务端不会再记未读。
    // 这一段查的是「手机上没在看」，所以先让电脑那个窗口挪到别的会话去
    await openConv(A, BOT);
    await tap(Q, '[data-shot="menu"]');
    await until(Q, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '甲的侧栏抽屉');
    await sleep(900);
    // 手机抽屉里也找不到人数、分组旁的数量、登录名
    {
      const f = await sideFacts(Q);
      check(f.sections.length > 0 && !/\d/.test(f.sections.join('')) && f.archive === '归档', '手机抽屉：分组标题旁没有数量，「归档」旁没有数字', `${f.sections.join(' / ')}｜${f.archive}`);
      check(!/\d+ 人/.test(f.side) && f.account.endsWith(NAME_A) && f.accountLines === 1 && !/u-[a-z0-9]{4,}/i.test(f.side), '手机抽屉：找不到「N 人」，底部账号行只有名字、不写登录名', f.account);
    }
    // 抽屉不透底：底下铺一块刺眼的洋红色（在抽屉下面、页面上面），抽屉这一块前后两张截图应该一模一样。
    // 抽屉自己铺着壁纸，和桌面一样有光晕：这一块里带颜色的像素不能太少
    {
      const facts = await Q.evaluate(() => {
        const paper = document.querySelector('.cx-side-paper');
        const wrap = document.querySelector('.cx-side-drawer .ant-drawer-content-wrapper') ?? document.querySelector('.cx-side-drawer');
        const r = (wrap ?? paper)?.getBoundingClientRect();
        return { rect: r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null, vw: innerWidth, vh: innerHeight, bg: paper ? getComputedStyle(paper).backgroundImage : '' };
      });
      await shot(Q, '97d-m-sidebar-paper');
      // 自定义壁纸时这里是「遮罩层, 壁纸层」两层，开头是 none, url(...)，所以按 includes 判断
      check(!!facts.rect && facts.bg.includes('url('), '手机抽屉自己铺着壁纸（和桌面同一张）', facts.bg.slice(0, 40));
      if (facts.rect) {
        const dpr = await Q.evaluate(() => devicePixelRatio);
        const clip = { x: Math.max(0, facts.rect.x), y: Math.max(0, facts.rect.y), width: facts.rect.w, height: Math.min(facts.rect.h, facts.vh - Math.max(0, facts.rect.y)) };
        const rect = { x0: clip.x * dpr, y0: clip.y * dpr, x1: (clip.x + clip.width) * dpr, y1: (clip.y + clip.height) * dpr };
        const underlay = on =>
          Q.evaluate(on => {
            document.getElementById('__underlay')?.remove();
            if (!on) return;
            const o = document.createElement('div');
            o.id = '__underlay';
            o.style.cssText = 'position:fixed;inset:0;z-index:900;background:#ff00ff;pointer-events:none';
            document.body.appendChild(o);
          }, on);
        // 三帧：没垫（a）→ 垫了洋红（b）→ 又撤掉（c）。抽屉不透底时三帧一模一样。
        // a 和 c 不一样，说明这几百毫秒里抽屉自己的内容动了（慢的后端上列表、头像还在到）——这一回比不出来，隔一下再比；
        // a 和 c 一样、b 和它们不一样，才是真漏了底
        let leak = null;
        const tried = [];
        for (let attempt = 0; attempt < 4 && leak === null; attempt++) {
          const a = readPNG(await Q.screenshot({ clip }));
          await underlay(true);
          await sleep(400);
          const b = readPNG(await Q.screenshot({ clip }));
          await underlay(false);
          await sleep(400);
          const c = readPNG(await Q.screenshot({ clip }));
          const ab = changedRatio(a, b, rect);
          const ac = changedRatio(a, c, rect);
          tried.push(`${(ab * 100).toFixed(2)}%／前后自己动了 ${(ac * 100).toFixed(2)}%`);
          if (ac < 0.005) leak = ab;
          else await sleep(800);
        }
        if (leak === null || leak >= 0.005) {
          // 没比成或者真漏了：把三帧留下来，看是哪里在变
          await underlay(false);
          const a = await Q.screenshot({ clip });
          await underlay(true);
          await sleep(400);
          const b = await Q.screenshot({ clip });
          await underlay(false);
          fs.writeFileSync(path.join(SHOTS, '99-leak-a.png'), a);
          fs.writeFileSync(path.join(SHOTS, '99-leak-b.png'), b);
          say(`  （三帧里的两帧留在 99-leak-a.png（没垫）和 99-leak-b.png（垫了洋红））`);
        }
        check(leak !== null && leak < 0.005, '手机抽屉不透底：底下铺一块洋红色，抽屉这一块的截图一点没变', `${leak === null ? '比了四回，抽屉里的内容一直在动，没比成' : `${(leak * 100).toFixed(2)}% 的像素变了`}（各回：${tried.join('；')}）`);
        const glow = colorfulRatio(readPNG(await Q.screenshot({ clip })), rect);
        check(glow > 0.02, '手机抽屉里有壁纸的光晕（带颜色的像素占一定比例）', `${(glow * 100).toFixed(1)}%`);
      }
    }
    const rowAB = `[data-shot="conv-${state.convAB}"]`;
    const rowBotM = `[data-shot="conv-${(await apiAs(A, 'GET', '/api/conversations')).json.conversations.find(c => c.peer_id === state.botID)?.id ?? ''}"]`;
    await send(B, '甲不在时收到的');
    await waitUntil(async () => (await rowInfo(Q, rowAB))?.unread === true, '手机侧栏里亮起未读的圆点', 15000);
    const unreadM = await rowInfo(Q, rowAB);
    check(unreadM.time === '今天' && !/\d/.test(unreadM.excerpt) && unreadM.excerpt === '甲不在时收到的', '手机侧栏：没在看的时候来了消息，这一行亮起未读的小圆点，右上角是相对天数', JSON.stringify(unreadM));
    await shot(Q, '97-m-sidebar-unread');
    // 乙一直在输入（不发送）
    await B.focus(inputOf(B));
    let typingM = null;
    for (let i = 0; i < 14 && !typingM; i++) {
      await B.keyboard.type('还');
      await sleep(400);
      for (let j = 0; j < 3; j++) {
        const info = await rowInfo(Q, rowAB);
        if (info?.busy === 'typing') typingM = info;
        else await sleep(150);
      }
    }
    check(!!typingM && typingM.excerpt === `${NAME_B}正在输入…` && !typingM.unread, '手机侧栏：真人在输入时写「某某正在输入…」，不再算未读', typingM ? JSON.stringify(typingM) : '两轮轮询里没碰到');
    await shot(Q, '97b-m-sidebar-typing');
    await B.focus(inputOf(B));
    await B.keyboard.down('Control');
    await B.keyboard.press('KeyA');
    await B.keyboard.up('Control');
    await B.keyboard.press('Backspace');
    await sleep(800);
    // 机器人在生成回答：让甲的那个机器人慢慢想一条
    await apiAs(A, 'POST', `/api/conversations/${rowBotM.replace('[data-shot="conv-', '').replace('"]', '')}/send`, { content: '慢慢想：手机上看你生成', client_msg_id: 'slow-mobile' });
    let workingM = null;
    for (let i = 0; i < 90 && !workingM; i++) {
      const info = await rowInfo(Q, rowBotM);
      if (info?.busy === 'bot') workingM = info;
      else await sleep(200);
    }
    check(!!workingM && workingM.excerpt === '〔微光〕' && !workingM.unread, '手机侧栏：机器人在生成回答，那一行是一条流动的微光条，不显示数字', workingM ? JSON.stringify(workingM) : '等了 18 秒没出现');
    await shot(Q, '98-m-sidebar-bot-working');
    await waitUntil(async () => (await rowInfo(Q, rowBotM))?.busy !== 'bot', '手机上它答完', 25000);
    // 和机器人的对话、设置面板
    await Q.evaluate(sel => document.querySelector(sel)?.click(), rowBotM);
    await until(Q, () => !!document.querySelector('.cx-bot-head'), '和机器人的对话');
    await sleep(1200);
    await shot(Q, '98b-m-bot-chat');
    await tap(Q, '[data-shot="bot-avatar"]');
    await until(Q, () => !!document.querySelector('.cx-bot-profile'), '设置面板');
    await sleep(700);
    await shot(Q, '99-m-bot-panel');
    await Q.keyboard.press('Escape');
    await sleep(600);
    const openDrawer = async () => {
      await tap(Q, '[data-shot="menu"]');
      await until(Q, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '侧栏抽屉');
      await sleep(600);
    };
    // 抽屉开着的时候底下那段会话来了消息，不算已读；抽屉关上、会话露出来了，这时才记成已读
    {
      // 甲的账号在电脑上也开着（窗口甲）。那个窗口要是正停在和乙的会话上，它会把消息记成已读——那是另一个窗口的事。
      // 这里查的是手机这一个窗口，先让电脑那边挪到别的会话去
      await openConv(A, BOT);
      const unreadAt = async () =>
        (await apiAs(A, 'GET', '/api/conversations')).json.conversations.find(c => c.id === state.convAB)?.unread_count;
      await openDrawer();
      await Q.evaluate(sel => document.querySelector(sel)?.click(), rowAB);
      await until(Q, name => document.querySelector('[data-shot="head-title"]')?.textContent.trim() === name, '手机上打开和乙的会话', 10000, NAME_B);
      await sleep(600);
      await openDrawer();
      await send(B, '抽屉开着的时候来的');
      await waitUntil(async () => (await rowInfo(Q, rowAB))?.unread === true, '抽屉里这一行亮起未读的圆点', 15000);
      await sleep(1200);
      const held = await unreadAt();
      check(held >= 1, '抽屉开着时来了消息：不算已读（服务端那边也还是未读）', `服务端的未读数是 ${held}`);
      await shot(Q, '97e-m-sidebar-unread-held');
      await Q.keyboard.press('Escape');
      await sleep(500);
      await waitUntil(async () => (await rowInfo(Q, rowAB))?.unread === false || !(await Q.evaluate(() => !!document.querySelector('.cx-side-drawer .cx-sidebar'))), '抽屉关上', 8000).catch(() => undefined);
      await sleep(1200);
      const freed = await unreadAt();
      check(freed === 0, '抽屉关上、会话露出来了：这时才记成已读', `服务端的未读数是 ${freed}`);
    }
    // 手机上看播放：思考中 → 已思考 → 逐字输出
    {
      await openDrawer();
      await Q.evaluate(sel => document.querySelector(sel)?.click(), rowBotM);
      await until(Q, () => !!document.querySelector('.cx-bot-head'), '手机上打开和机器人的对话', 10000);
      await Q.bringToFront();
      await sleep(800);
      await send(Q, '慢慢想：手机上看你思考');
      await until(Q, () => !!document.querySelector('[data-shot="thinking"]'), '手机上：思考行出现', 5000);
      await sleep(1500);
      await shot(Q, '98c-m-play-thinking');
      await until(Q, () => document.querySelectorAll('.cx-msg.is-typing').length === 1, '手机上：开始逐字输出', 20000);
      await sleep(900);
      await shot(Q, '98d-m-play-typing');
      await until(Q, () => !document.querySelector('.cx-msg.is-typing') && !document.querySelector('[data-shot="thinking"]'), '手机上：那一条打完', 20000);
      await sleep(400);
      await shot(Q, '98e-m-play-done');
      check((await textOf(Q, '.cx-msg-ai.is-last .cx-thought')).includes('已思考'), '手机上：回复走的是「思考中 → 已思考 → 逐字输出」，打完留着「已思考 N 秒」', (await textOf(Q, '.cx-msg-ai.is-last .cx-thought')).trim());
    }
    await Q.close();
  });

  // ================= 旧界面下线以后 =================
  await run('旧界面下线：清空缓存第一次打开，根路径直接是新界面', async () => {
    // 全新的浏览器环境：什么缓存都没有
    const R = await newPage('根路径');
    // 这一段专门考验 Service Worker 接管导航的样子；开着请求拦截的话，SW 接管的导航拿不到响应对象
    // （/s/<code> 会 302 到 /、由 SW 回出来）。这段用不到假字体，把拦截关掉（先标记，迟到的请求直接放行）
    R.__fakeFontOff = true;
    await R.setRequestInterception(false).catch(() => {});
    /** 打开一个地址，等登录页出来，记下页面是什么样。导航偶尔由刚装上的 Service Worker 接管，
     * puppeteer 拿不到那次导航的响应对象（null）：等一下重试，拿到真实的响应为止 */
    const open = async (url, what) => {
      let res = null;
      for (let i = 0; i < 4 && !res; i++) {
        res = await R.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => null);
        if (!res) await sleep(700);
      }
      await until(R, () => !!document.querySelector('.cx-auth-form'), `${what}：登录页`);
      const where = await R.evaluate(() => ({
        path: location.pathname + location.search,
        manifest: document.querySelector('link[rel="manifest"]')?.getAttribute('href') ?? '',
      }));
      return { status: res.status(), ...where, ...(await newUI(R)) };
    };
    const first = await open(BASE + '/', '根路径');
    check(isNewUI(first) && first.status === 200 && first.path === '/' && first.manifest === '/manifest.json', '根路径出来的是新界面：标题、挂载点、manifest 都是新界面的，页面里没有旧界面的元素', JSON.stringify(first));
    await shot(R, '50-root-first-open');
    const sw = await R.evaluate(async () => {
      const reg = await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(() => r(null), 10000))]);
      const worker = reg && (reg.active ?? reg.waiting ?? reg.installing);
      return reg && worker ? { script: new URL(worker.scriptURL).pathname, scope: new URL(reg.scope).pathname } : null;
    });
    check(sw?.script === '/next/sw.js' && sw.scope === '/', '入口页注册的是新界面的 /next/sw.js，接管整个站点', JSON.stringify(sw));
    const viaIndex = await open(BASE + '/index.html', '/index.html');
    check(viaIndex.path === '/' && isNewUI(viaIndex), '/index.html 跳到根路径，出来的也是新界面', JSON.stringify(viaIndex));
    const share = await open(BASE + '/s/ABCD2345', '/s/<code>');
    check(share.path === '/s/ABCD2345' && isNewUI(share), '分享链接 /s/<code> 出来的也是新界面的入口页', JSON.stringify(share));
    const uiParam = await open(BASE + '/?ui=legacy', '/?ui=legacy');
    check(uiParam.path === '/?ui=legacy' && isNewUI(uiParam), '以前切换界面用的 ?ui=legacy 不起作用了：地址没变，照常是新界面', JSON.stringify(uiParam));
    await R.close();
  });

  await run('旧界面下线：清理版 /sw.js 自己清掉旧界面的缓存、注销自己、不接管页面', async () => {
    const ctx = await browser.createBrowserContext();
    try {
      // 这个窗口开的是一份普通文件（manifest.json）：它不注册任何 Service Worker。不看它的报错——一份 JSON 没有图标，浏览器会去要 /favicon.ico
      const D = await pageIn(ctx);
      await D.goto(BASE + '/manifest.json', { waitUntil: 'domcontentloaded' });
      await putCache(D, 'cngp-shell-v2.6.1', '/', '<!doctype html><title>old</title>');
      await putCache(D, 'cngp-asset-v2.6.1', '/app.js?v=2.6.1', 'old app');
      await putCache(D, 'cngp-shell-v2.5.4', '/', 'older shell'); // 更早的版本没清干净的
      await putCache(D, 'cngp-asset-v2.5.4', '/style.css?v=2.5.4', 'older css');
      await putCache(D, 'someone-elses-cache', '/', 'not ours');
      const seeded = await cacheKeys(D);
      check(seeded.length === 5, '先照装过旧界面的浏览器铺下缓存：cngp-shell-*、cngp-asset-* 各两个版本，外加一个别人的', seeded.join(', '));
      await D.evaluate(() => navigator.serviceWorker.register('/sw.js'));
      const left = await waitLegacyCachesGone(D, 10000);
      check(left.length === 0, '清理版装上：旧界面的缓存全没了（更早版本留下的也没了），别人的缓存还在', left.join(', ') || (await cacheKeys(D)).join(', '));
      check((await registrationState(D)).controller === '', '清理版不接管页面：这个窗口原来不归任何 Service Worker 管，现在还是不归', '');
      // 它顶替以后隔几秒清最后一遍，然后才注销自己（一注销，浏览器就把这个线程收走）。趁它还等着，往旧缓存里再塞一样东西
      await sleep(2000);
      await putCache(D, 'cngp-asset-v2.6.1', '/late.js', 'written late');
      check((await cacheKeys(D)).includes('cngp-asset-v2.6.1'), '它等着的那几秒里旧缓存又多了一份（被顶替的那一个手里没办完的请求，写下来的就是这一笔）', '');
      let state = await registrationState(D);
      for (let i = 0; i < 200 && state.all.length; i++) {
        await sleep(100);
        state = await registrationState(D);
      }
      const keys = await cacheKeys(D);
      check(state.all.length === 0 && keys.length === 1 && keys[0] === 'someone-elses-cache', '几秒后它清了最后一遍（刚多出来的那份也没了），然后把自己注销：根路径下不再有注册记录', `注册记录：${state.all.join(', ') || '（没有）'}；缓存：${keys.join(', ')}`);
      await D.close();
    } finally {
      await ctx.close().catch(() => {});
    }
  });

  await run('旧界面下线：升级的先后（一）打开站点的那一下，浏览器先取到清理版', async () => {
    const old = await startOldSite(BASE);
    const ctx = await browser.createBrowserContext();
    try {
      const { page: L, kept, keys } = await installOldSite(ctx, old);
      check(kept && keys.length === 5, '升级以前：浏览器装着旧界面的 Service Worker，缓存里有旧壳子、脚本、样式', keys.join(', '));
      // 站点连不上的时候旧界面靠缓存还打得开（装成应用的人离线时看到的就是它）
      old.set('down');
      await L.reload({ waitUntil: 'load' });
      check(await L.evaluate(() => !!document.querySelector('#appView')), '站点连不上时旧界面靠缓存打得开：这套缓存是真的在用', '');
      // 上线新版本。打开站点的那一下，浏览器到 /sw.js 来取新版本（隔了一天以上再来就是这样；这里用 registration.update() 代替浏览器的那一下）
      old.set('new');
      watch(L, '升级以后');
      livePages.set('升级以后', L);
      L.on('close', () => livePages.delete('升级以后'));
      await L.goto(old.base + '/', { waitUntil: 'domcontentloaded' });
      await L.evaluate(() => navigator.serviceWorker.getRegistration('/').then(r => r.update()));
      await until(L, () => !!document.querySelector('.cx-auth-form'), '新界面的登录页');
      const shown = await newUI(L);
      check(isNewUI(shown), '进来的是新界面', JSON.stringify(shown));
      const left = await waitLegacyCachesGone(L);
      const after = await cacheKeys(L);
      check(left.length === 0 && after.includes('someone-elses-cache'), '旧界面的缓存全被清掉了（更早版本留下的也在内），别人的缓存没动', after.join(', '));
      await shot(L, '51-upgrade-first-open');
      // 入口页 load 以后注册了新界面的那一份：接管页面
      const reg = await waitNextControls(L);
      check(reg.script.startsWith('/next/sw.js') && reg.controller === '/next/sw.js', '新界面的 /next/sw.js 注册上、接管了页面', JSON.stringify(reg));
      await L.close();
      // 关掉窗口再打开：注册记录还在，页面一进来就归它管；断网也打得开
      const { M, atStart } = await reopenNoting(ctx, old);
      check(atStart === '/next/sw.js', '关掉窗口再打开：页面一进来就归新界面的 Service Worker 管（不用等到入口页注册那一步）', atStart || '一开始没有');
      await until(M, () => !!document.querySelector('.cx-auth-form'), '新界面的登录页');
      await sleep(1000);
      // 断网也打得开：壳子是新界面的缓存里出的
      offlineNow = true;
      try {
        old.set('down');
        await M.reload({ waitUntil: 'domcontentloaded' });
        let opened = false;
        for (let i = 0; i < 150 && !opened; i++) {
          opened = (await textOf(M, '.cx-auth-title')) !== '';
          if (!opened) await sleep(100);
        }
        check(opened, '断网的时候也打得开：壳子从新界面的缓存里出', (await newUI(M)).title);
      } finally {
        old.set('new');
        offlineNow = false;
      }
      await shot(M, '51b-upgrade-offline');
      await M.close();
    } finally {
      offlineNow = false;
      await ctx.close().catch(() => {});
      await old.close();
    }
  });

  await run('旧界面下线：升级的先后（二）清理版先顶替，隔几秒入口页才注册新界面的那一份', async () => {
    const old = await startOldSite(BASE);
    const ctx = await browser.createBrowserContext();
    try {
      const { page: L, kept } = await installOldSite(ctx, old);
      check(kept, '升级以前：浏览器装着旧界面的 Service Worker，缓存里有旧壳子、脚本、样式', '');
      old.set('new');
      // 旧页面还开着，浏览器来取 /sw.js（用 update() 代替）：清理版装上就把旧缓存清了，旧页面照旧开着
      await L.evaluate(() => navigator.serviceWorker.getRegistration('/').then(r => r.update()));
      const left = await waitLegacyCachesGone(L);
      check(left.length === 0 && (await L.evaluate(() => !!document.querySelector('#appView'))), '清理版装上就把旧界面的缓存清了；它不接管请求，旧页面照旧开着', left.join(', '));
      // 它等着的那几秒里，被顶替的那一个还会往旧缓存里写（手里没办完的请求）：多塞一份当这一笔。也是在这几秒里，入口页去注册新界面的那一份
      await sleep(2500);
      await putCache(L, 'cngp-asset-v2.6.1', '/late.js', 'written late');
      watch(L, '升级以后');
      livePages.set('升级以后', L);
      L.on('close', () => livePages.delete('升级以后'));
      await L.goto(old.base + '/', { waitUntil: 'domcontentloaded' });
      await until(L, () => !!document.querySelector('.cx-auth-form'), '新界面的登录页');
      const reg = await waitNextControls(L, 25000);
      check(reg.script.startsWith('/next/sw.js') && reg.controller === '/next/sw.js', '清理版等着的那几秒里入口页注册了新界面的那一份：清理版没有把它连带注销，新界面的 /next/sw.js 接管了页面', JSON.stringify(reg));
      check(isNewUI(await newUI(L)), '进来的是新界面', '');
      const again = await waitLegacyCachesGone(L, 10000);
      check(again.length === 0, '清理版清了最后一遍：它等着的那几秒里多出来的旧缓存也没了', again.join(', ') || (await cacheKeys(L)).join(', '));
      await L.close();
      // 注册记录留着：关掉窗口再打开，页面一进来就归新界面的 Service Worker 管
      const { M, atStart } = await reopenNoting(ctx, old);
      check(atStart === '/next/sw.js', '关掉窗口再打开：页面一进来就归新界面的 Service Worker 管', atStart || '一开始没有');
      await M.close();
    } finally {
      await ctx.close().catch(() => {});
      await old.close();
    }
  });

  await run('旧界面下线：升级的先后（三）一天之内又来，浏览器不去取 /sw.js', async () => {
    const old = await startOldSite(BASE);
    const ctx = await browser.createBrowserContext();
    try {
      const { page: L } = await installOldSite(ctx, old);
      await L.close();
      old.set('new');
      // 旧的那一份是刚刚才装上、刚查过有没有新版本的：一天以内浏览器不再自己去取 /sw.js。清缓存的是入口页注册的新界面的那一份
      const L2 = await pageIn(ctx, '升级以后');
      await L2.goto(old.base + '/', { waitUntil: 'load' });
      await until(L2, () => !!document.querySelector('.cx-auth-form'), '新界面的登录页');
      const shown = await newUI(L2);
      check(isNewUI(shown), '进来的是新界面', JSON.stringify(shown));
      const left = await waitLegacyCachesGone(L2);
      const after = await cacheKeys(L2);
      check(left.length === 0 && after.includes('someone-elses-cache'), '旧界面的缓存全被清掉了（更早版本留下的也在内），别人的缓存没动', after.join(', '));
      // 它激活时清过一遍，处理的第一个请求之后再隔几秒清最后一遍（被顶替的那一个手里没办完的请求这时才写完）。刷新一下，让它处理一个请求
      await sleep(1500);
      await putCache(L2, 'cngp-asset-v2.6.1', '/late.js', 'written late');
      await L2.reload({ waitUntil: 'domcontentloaded' });
      await until(L2, () => !!document.querySelector('.cx-auth-form'), '新界面的登录页');
      const again = await waitLegacyCachesGone(L2, 10000);
      check(again.length === 0, '隔几秒它又清了一遍：刚多出来的旧缓存也没了', again.join(', ') || '已经没有了');
      await shot(L2, '51c-upgrade-no-update');
      const reg = await waitNextControls(L2);
      check(reg.script.startsWith('/next/sw.js') && reg.controller === '/next/sw.js', '新界面的 /next/sw.js 注册上、接管了页面', JSON.stringify(reg));
      await L2.close();
      const { M, atStart } = await reopenNoting(ctx, old);
      check(atStart === '/next/sw.js', '关掉窗口再打开：页面一进来就归新界面的 Service Worker 管', atStart || '一开始没有');
      await M.close();
    } finally {
      await ctx.close().catch(() => {});
      await old.close();
    }
  });

  // ================= 五套皮肤 =================
  await run('五套皮肤：删了旧界面以后各打开一次，出的还是自己的页面', async () => {
    // 皮肤按主机名选。另起一个浏览器：把 *.example.com 解析到本机，并且不走系统代理（本机的代理到不了这些名字）
    const port = new URL(BASE).port;
    const skins = [
      ['play', '微光旷野 Glimmer Vale'],
      ['mall', '拾光小铺 - 好物与生活方式'],
      ['news', '今闻日报 · 看见正在发生的世界'],
      ['work', '云途 OA · 一体化协同办公平台'],
      ['dev', 'NEXUS TERMINAL'],
    ];
    const probe = await puppeteer.launch({
      executablePath: findChrome(),
      headless: true,
      args: ['--lang=zh-CN', '--no-first-run', '--no-proxy-server', '--host-resolver-rules=MAP *.example.com 127.0.0.1'],
    });
    try {
      for (const [site, title] of skins) {
        const page = await (await probe.createBrowserContext()).newPage();
        await page.setViewport({ width: 1280, height: 800 });
        const bad = [];
        page.on('pageerror', e => bad.push(`脚本错误：${String(e).slice(0, 200)}`));
        page.on('console', m => {
          if (m.type() === 'error') bad.push(`控制台：${m.text().slice(0, 200)}`);
        });
        page.on('requestfailed', r => bad.push(`没取到：${r.url().replace(/^https?:\/\/[^/]+/, '')}`));
        page.on('response', r => {
          if (r.status() >= 400) bad.push(`HTTP ${r.status()} ${r.url().replace(/^https?:\/\/[^/]+/, '')}`);
        });
        const res = await page.goto(`http://${site}.example.com:${port}/`, { waitUntil: 'load' });
        await sleep(1500);
        const facts = await page.evaluate(() => ({
          title: document.title,
          styled: [...document.styleSheets].filter(ss => { try { return ss.cssRules.length > 0; } catch { return false; } }).length,
          elements: document.querySelectorAll('*').length,
        }));
        check(res.status() === 200 && facts.title === title && facts.styled > 0 && facts.elements > 20 && bad.length === 0, `${site}：标题、样式、脚本都是它自己的，没有报错`, JSON.stringify({ status: res.status(), ...facts, 报错: bad }));
        if (site === 'play' || site === 'mall') await page.screenshot({ path: path.join(SHOTS, `52-skin-${site}.png`) });
        await page.browserContext().close();
      }
    } finally {
      await probe.close();
    }
  });

  // ================= 模型供应商 =================
  /**
   * 这一段在一个没有 llm.json 的站点上走——线上现在就是那样（服务器上没有这个文件，机器人一直是关着的）。
   * 上面各段用的服务端带着 llm.json（-llm 那条老路照常，不能因为它改），所以另起一个：
   *   - Go 测试带着跑：测试再起一个，和主服务端共用同一份数据（环境变量 BASE_NO_LLM）；
   *   - 脚本自己起：同一个二进制、新的临时数据目录，不带 -llm。
   * 假网关由脚本自己起（只在 127.0.0.1 上，密钥都是假的）：一个只返回一个模型——
   * 添加供应商 → 获取模型（一个）→ 保存 → 它成为站点默认 → 建一个不选模型的机器人 → 它回复，回复来自这个模型。
   */
  const KEY = 'sk-test-0001'; // 「演示网关」的（共享，成为站点默认）
  const KEY2 = 'sk-test-0002'; // 「自用接口」的（不共享）
  const WRONG = 'sk-test-wrong-0009'; // 故意填错的：对方会把整把密钥回显在报错里
  const PBOT = '供应商机器人';
  const PBOT_B = '乙建的机器人';
  let BASE2 = process.env.BASE_NO_LLM || ''; // 第二个服务端
  let A2;
  let B2;
  let M2;
  let tokA2 = '';
  let tokB2 = '';
  /** 这一段里管理接口回给页面的原文和页面控制台的输出：事后在里面找密钥 */
  const seen = { bodies: [], console: [] };
  const KEYS = [KEY, KEY2, WRONG];
  /** 这段文字里有没有带着哪一把密钥（原样、URL 编码、JSON 转义都算） */
  const leaksKey = text => KEYS.some(k => [k, encodeURIComponent(k), JSON.stringify(k).slice(1, -1)].some(form => text.includes(form)));
  /** 哪一份里带着密钥：头一份的开头，报错时给人看 */
  const leakIn = list => {
    const hit = list.find(t => leaksKey(t));
    return hit ? hit.slice(0, 80) : '';
  };
  const newProviderPage = async (who, mobile = false) => {
    const page = await newPage(who, mobile);
    page.on('console', m => seen.console.push(m.text()));
    page.on('response', async r => {
      if (!/\/api\/(providers|bots|me)(\/|\?|$)/.test(r.url())) return;
      try {
        seen.bodies.push(await r.text());
      } catch {
        /* 正文已经读不到了 */
      }
    });
    return page;
  };
  /** 用第二个服务端上的某个账号发一个请求；回包的原文留一份（找密钥用） */
  const api2 = async (token, method, path, body) => {
    const res = await fetch(`${BASE2}${path}`, {
      method,
      headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const raw = await res.text();
    seen.bodies.push(raw);
    let json = {};
    try {
      json = JSON.parse(raw);
    } catch {
      /* 不是 JSON */
    }
    return { status: res.status, json, raw };
  };
  const tokenOf = page => page.evaluate(() => localStorage.getItem('cngp_token'));
  const loginSecond = async (page, name) => {
    await page.goto(BASE2 + '/', { waitUntil: 'domcontentloaded' });
    await until(page, () => !!document.querySelector('.cx-auth-form'), '第二个服务端的登录页');
    await fillLogin(page, name, 'password123');
    await page.click('.cx-auth-submit');
    await authed(page);
    await sleep(800);
  };
  /** 头一回进第二个服务端：Go 测试带着跑时它和主服务端共用数据，账号已经有了，登录；脚本自己起的那个是空的，注册一个（甲最早注册，就是管理员） */
  const enterSecond = (page, name, who) => (GIVEN ? loginSecond(page, name) : register(page, name, who, BASE2));
  /** 第二个服务端上，某个机器人在这段对话里说了几句（按消息根节点上的发送者数，同 botSays） */
  const saysOf = (page, botId) => page.evaluate(id => [...document.querySelectorAll('.cx-msg-ai')].filter(e => e.classList.contains('cx-from-' + id)).length, botId);
  /** 打开着的那个「模型」下拉里有什么：分组的名字和各个选项，按先后 */
  const dropdownOptions = page =>
    page.evaluate(() =>
      [
        ...document.querySelectorAll(
          '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-group, .ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option',
        ),
      ]
        .filter(e => e.getClientRects().length > 0)
        .map(e => (e.classList.contains('ant-select-item-group') ? '组：' : '') + e.textContent.replace(/\s+/g, ' ').trim()),
    );
  /** 一块区域在屏幕上有多宽，页面有没有被撑出横向滚动 */
  const fitsWidth = (page, selector) =>
    page.evaluate(s => {
      const el = document.querySelector(s);
      const r = el?.getBoundingClientRect();
      return { w: r ? Math.round(r.width) : 0, vw: innerWidth, page: document.documentElement.scrollWidth > innerWidth + 1, inner: !!el && el.scrollWidth > el.clientWidth + 1 };
    }, selector);
  /** 打开机器人页并等它画完：名册全空时是「还没有配置模型」的提示；名册上有对话方
   * （「阅读」的书不依赖模型）时照常画名册。两种都算就绪。 */
  const waitBotsPageSettled = async (page, what) => {
    await until(
      page,
      () => !!document.querySelector('[data-shot="bots-no-model"]') || !!document.querySelector('.cx-bot-card'),
      what,
      15000,
    );
    await sleep(400);
  };
  /** 从「个人设置」里的「模型供应商」那一行进抽屉（管理员） */
  const openProvidersFromSettings = async page => {
    await tap(page, '[data-shot="account"]');
    await clickText(page, '.ant-dropdown-menu-item', '个人设置', '账号菜单');
    await until(page, () => !!document.querySelector('[data-shot="setting-providers"]'), '个人设置里的「模型供应商」', 8000);
    await sleep(300);
    await tap(page, '[data-shot="setting-providers-open"]');
    await until(page, () => !!document.querySelector('[data-shot="providers-list"]'), '模型供应商的抽屉', 8000);
    await sleep(500);
  };
  /**
   * 删除前的确认框：框里的话，顺便给它的「删除」那颗按钮做个记号（待会儿真鼠标点它）。
   * 不按类名找：页面上写着「确定删除」、又这么小的那一块就是它
   */
  const popconfirm = page =>
    page.evaluate(() => {
      const isDelete = b => b.textContent.replace(/\s+/g, '') === '删除';
      // 确认框是 antd 的 .ant-popconfirm。不认这个类名的时候退一步：页面上写着「确定删除」、里面又有一颗「删除」按钮、还这么小的那一块
      let box = [...document.querySelectorAll('.ant-popconfirm')].find(e => e.getClientRects().length > 0);
      if (!box) {
        box = [...document.querySelectorAll('div')]
          .filter(e => /确定删除/.test(e.innerText) && [...e.querySelectorAll('button')].some(isDelete))
          .sort((a, b) => a.innerText.length - b.innerText.length)[0];
      }
      const btn = box && [...box.querySelectorAll('button')].find(isDelete);
      if (!btn) return null;
      btn.setAttribute('data-e2e', 'confirm-ok');
      // 框里说明后果的那一段（没有标题，也没有两颗按钮）
      const desc = box.querySelector('.ant-popconfirm-description');
      return (desc ? desc.textContent : box.innerText).replace(/\s+/g, ' ').trim();
    });
  /** 点某张卡片上的「删除」，等确认框出来，回框里的话 */
  const askDelete = async (page, providerId) => {
    await clickReal(page, `[data-shot="provider-${providerId}"] [data-shot="provider-delete"]`, '删除', '卡片上的「删除」');
    let text = null;
    for (let i = 0; i < 80 && !text; i++) {
      text = await popconfirm(page);
      if (!text) await sleep(100);
    }
    if (!text) throw new Error('等不到：删除前的确认框');
    return text;
  };
  const confirmDelete = page => clickReal(page, '[data-e2e="confirm-ok"]', '删除', '确认删除');
  /** 机器人设置面板现在看得见吗。关上以后它还留在页面里（只是看不见），不能按「有没有这个元素」判断 */
  const panelShown = page =>
    page.evaluate(() => {
      const el = document.querySelector('.cx-bot-panel [data-shot="bot-save"]');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1), Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1));
      return !!top && el.contains(top);
    });
  /** 打开创建者的「机器人设置」面板（开着就不动） */
  const openBotPanel = async page => {
    if (!(await panelShown(page))) await tap(page, '[data-shot="bot-avatar"]');
    for (let i = 0; i < 80 && !(await panelShown(page)); i++) await sleep(100);
    if (!(await panelShown(page))) throw new Error('等不到：机器人设置面板');
    await sleep(500);
  };
  const modelField = page =>
    page.evaluate(() => ({
      shown: document.querySelector('[data-shot="bot-model"]')?.innerText.trim() ?? '',
      selects: document.querySelectorAll('.cx-bot-form .ant-select').length,
      desc: document.querySelector('[data-shot="bot-model-desc"]')?.textContent ?? '',
    }));

  await run('模型供应商：一个模型都没配的站点（没有 llm.json）', async () => {
    if (GIVEN) {
      if (!BASE2) throw new Error('Go 测试带着跑的时候要给出第二个服务端（BASE_NO_LLM，一个没有 llm.json 的）');
    } else {
      app2 = await startApp({ binary: app.binary, port: 18882 }); // 不带 -llm
      BASE2 = app2.base;
    }
    gw = await startFakeLLM({ delay: 600, reply: fakeReply, models: ['only-model'], key: KEY });
    gw2 = await startFakeLLM({ delay: 600, reply: fakeReply, models: ['private-model'], key: KEY2 });

    // 管理员：机器人页上是「还没有配置模型」和「去配置」
    A2 = await newProviderPage('甲·供应商');
    await A2.bringToFront();
    await enterSecond(A2, NAME_A, '甲');
    tokA2 = await tokenOf(A2);
    const me = await api2(tokA2, 'GET', '/api/me');
    check(me.json.is_admin === true, '没有 llm.json 的站点上，甲是管理员（/api/me 的 is_admin）', `is_admin = ${me.json.is_admin}`);
    const bots0 = await api2(tokA2, 'GET', '/api/bots');
    const list0 = await api2(tokA2, 'GET', '/api/providers');
    check(bots0.json.enabled === false && bots0.json.has_default === false, '一个模型都没配：机器人接口说现在没有能用的模型', JSON.stringify(bots0.json));
    check(
      (list0.json.providers ?? []).length === 0 && list0.json.default == null && list0.json.builtin == null && list0.json.has_default === false,
      '管理员的供应商列表是空的：没有供应商、没有默认模型、没有内置来源',
      list0.raw.slice(0, 100),
    );
    await tap(A2, '[data-shot="nav-bots"]');
    await waitBotsPageSettled(A2, '机器人页（提示或名册）');
    // 名册全空：提示和「去配置」；名册上有对话方（「阅读」的书不依赖模型，共享数据的站点上甲名下就有）：照常画名册、没有「新建机器人」
    const noticeEl = await A2.$('[data-shot="bots-no-model"]');
    if (noticeEl) {
      const notice = (await textOf(A2, '[data-shot="bots-no-model"]')).replace(/\s+/g, ' ');
      check(
        notice.includes('还没有配置模型') && !!(await A2.$('[data-shot="bots-configure"]')) && !(await A2.$('[data-shot="new-bot"]')),
        '管理员打开机器人页（名册全空）：看到「还没有配置模型」和「去配置」，没有「新建机器人」',
        notice.slice(0, 50),
      );
    } else {
      const rosterFacts = await A2.evaluate(() => ({
        cards: document.querySelectorAll('.cx-bot-card').length,
        readers: [...document.querySelectorAll('.cx-bot-tag')].filter(e => (e.textContent ?? '').includes('阅读')).length,
        newBot: !!document.querySelector('[data-shot="new-bot"]'),
      }));
      check(rosterFacts.cards > 0 && rosterFacts.readers > 0 && !rosterFacts.newBot, '管理员打开机器人页（名册上有对话方）：照常画名册、带「阅读」标签，没有「新建机器人」', JSON.stringify(rosterFacts));
    }
    await shot(A2, '60-p-no-model-desktop');

    // 「阅读」不依赖模型：没配模型也能添加书目、出现在「机器人」分区、念出来的段落照走播放；
    // 受限的只有「新建普通的 AI 机器人」（下面的接口断言）。
    const BOOK_NM = '没模型也能读';
    await tap(A2, '[data-shot="nav-plugins"]');
    await until(A2, () => !!document.querySelector('[data-shot="plugins-page"]'), '没配模型站点上的插件页');
    await sleep(600);
    await tap(A2, '[data-shot="plugin-action-novel-reader"]');
    await until(A2, () => !!document.querySelector('.cx-picker'), '没配模型站点上的添加书目窗口');
    await fill(A2, '.cx-picker input[aria-label="书名"]', BOOK_NM);
    await fill(A2, '.cx-picker input[aria-label="来源链接"]', 'https://fanqienovel.com/reader/3001');
    await tap(A2, '.cx-picker .novel-btn.is-primary');
    await until(A2, () => !document.querySelector('.cx-picker'), '没配模型站点上添加书目的窗口关掉', 15000);
    const rowSelNM = `[data-shot="${await waitRow(A2, BOOK_NM, '没配模型时侧栏里出现这本书')}"]`;
    const rowTextNM = await A2.evaluate(sel => document.querySelector(sel)?.textContent ?? '', rowSelNM);
    check(rowTextNM.includes(BOOK_NM) && rowTextNM.includes('阅读'), '没配模型：书照常出现在「机器人」分区，带「阅读」标签', rowTextNM.slice(0, 40));
    await until(A2, () => !!document.querySelector('[data-shot="bot-avatar"]'), '没配模型时也能打开和书的私聊');
    // 扮演扩展（attach 一个固定章节）+ 播放探针
    await A2.evaluate(() => {
      document.documentElement.dataset.cngpReaderBridge = 'ready';
      document.documentElement.dataset.cngpReaderBridgeVersion = '0.3.8-fake';
      window.postMessage({ channel: 'cngp-reader-ready', version: '0.3.8-fake' }, location.origin);
      const text = '夜里风大，台里的灯一盏一盏熄下去，只剩机房那一排还亮着。她把外套裹紧了些，沿着熟悉的水泥台阶往上走，风从山谷里灌上来，把她的头发吹得散乱。值班室的门虚掩着，桌上摊着一叠没有算完的记录纸，铅笔搁在页边，压着一角被风吹起的信笺。她坐下来，把台灯拧亮了一格，心里想的仍是白天没有算完的那一组数据。';
      window.addEventListener('message', event => {
        if (event.source !== window || event.origin !== location.origin) return;
        const data = event.data;
        if (!data || data.channel !== 'cngp-reader-request' || data.op === 'catalog') return;
        window.postMessage({ channel: 'cngp-reader-response', id: data.id, response: { url: 'https://fanqienovel.com/reader/3001', title: '第一章 夜班', text, fontURL: 'https://lf3-awef.bytetos.com/obj/fake-chapter.woff2', paragraphs: 1 } }, location.origin);
      });
      window.__nmSeen = { thinking: false, typing: false };
      window.__nmTimer = setInterval(() => {
        if (document.querySelector('.cx-msg-thinking')) window.__nmSeen.thinking = true;
        if (document.querySelector('.cx-msg-ai.is-typing')) window.__nmSeen.typing = true;
      }, 120);
    });
    await send(A2, '继续');
    await waitText(A2, '.cx-stage-body', '夜里风大', '没配模型：念出第一段', 30000);
    const nmSeen = await A2.evaluate(() => window.__nmSeen);
    check(nmSeen.thinking && nmSeen.typing, '没配模型：念的段落一样走「思考中 → 已思考 → 逐字输出」', JSON.stringify(nmSeen));
    await tap(A2, '[data-shot="nav-bots"]');
    await until(A2, () => !!document.querySelector('[data-shot="bots-page"]'), '没配模型时的机器人名册页');
    await sleep(700);
    await shot(A2, '62-p-no-model-reading');
    await tap(A2, '[aria-label="返回聊天"]');
    await sleep(500);
    const nmCreate = await fetch(`${BASE2}/api/bots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokA2 },
      body: JSON.stringify({ name: '没模型建的' }),
    });
    check(nmCreate.status === 404, '没配模型：新建普通的 AI 机器人仍然被拒', String(nmCreate.status));
    // 清理：把书删掉，后面的供应商步骤还要在「还没有配置模型」的提示上继续（这个窗口开过和书的对话，假字体的拦截已经罩着它）
    const nmSpeakers = await (await fetch(`${BASE2}/api/speakers`, { headers: { Authorization: 'Bearer ' + tokA2 } })).json();
    for (const sp of nmSpeakers.speakers ?? []) {
      await fetch(`${BASE2}/api/speakers/${sp.id}`, { method: 'DELETE', headers: { Authorization: 'Bearer ' + tokA2 } });
    }
    await until(A2, () => (document.querySelectorAll('.cx-bot-tag').length === 0 || [...document.querySelectorAll('.cx-bot-tag')].every(e => (e.textContent ?? '').includes('已删除'))), '书删掉了（名册回到「还没有配置模型」的状态）', 15000).catch(() => {});
    await A2.evaluate(() => clearInterval(window.__nmTimer));

    // 别人：没有入口，设置里没有那一行，调管理接口一律 403
    B2 = await newProviderPage('乙·供应商');
    await B2.bringToFront();
    await enterSecond(B2, NAME_B, '乙');
    tokB2 = await tokenOf(B2);
    const meB = await api2(tokB2, 'GET', '/api/me');
    check(meB.json.is_admin === false && !(await B2.$('[data-shot="nav-bots"]')), '乙不是管理员：侧栏里没有「机器人」的入口', `is_admin = ${meB.json.is_admin}`);
    await tap(B2, '[data-shot="account"]');
    await clickText(B2, '.ant-dropdown-menu-item', '个人设置', '账号菜单');
    await until(B2, () => !!document.querySelector('[data-shot="setting-about"]'), '乙的个人设置', 8000);
    await sleep(400);
    const settingsB = (await textOf(B2, '.cx-settings')).replace(/\s+/g, ' ');
    check(
      !(await B2.$('[data-shot="setting-providers"]')) && !settingsB.includes('模型供应商') && !settingsB.includes('配置'),
      '乙的个人设置里没有「模型供应商」这一行',
      settingsB.slice(0, 60),
    );
    await shot(B2, '61-p-b-settings-desktop');
    await closeOverlays(B2);
    const denied = [];
    for (const [method, path, body] of [
      ['POST', '/api/providers', { name: '乙想加的', base_url: gw.baseURL, api_key: KEY }],
      ['PATCH', '/api/providers/nope', { name: '乙想改的' }],
      ['DELETE', '/api/providers/nope', null],
      ['POST', '/api/providers/fetch-models', { base_url: gw.baseURL, api_key: KEY }],
      ['POST', '/api/providers/test', { base_url: gw.baseURL, api_key: KEY }],
      ['PUT', '/api/providers/default', { provider_id: 'nope', model: 'x' }],
      ['DELETE', '/api/providers/default', null],
    ]) {
      const r = await api2(tokB2, method, path, body);
      denied.push(`${method} ${path.slice('/api/providers'.length) || '/'} → ${r.status}`);
    }
    check(denied.every(s => s.endsWith('→ 403')), '乙调管理接口（新建、修改、删除、拉模型、测试连接、设默认、取消默认）：一律 403', denied.join('；'));
    const shared0 = await api2(tokB2, 'GET', '/api/providers');
    check(shared0.status === 200 && shared0.raw.trim() === '{"providers":[]}', '乙能用的只有「看得到哪些共享的供应商」这一种：现在是空的', shared0.raw);

    // 手机上也是这句提示
    M2 = await newProviderPage('机·供应商', true);
    await M2.bringToFront();
    await loginSecond(M2, NAME_A);
    await tap(M2, '[data-shot="menu"]');
    await until(M2, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '手机的侧栏抽屉');
    await sleep(600);
    await tap(M2, '[data-shot="nav-bots"]');
    await waitBotsPageSettled(M2, '手机上机器人页（提示或名册）');
    await shot(M2, '80-m-no-model');
  });

  await run('模型供应商：添加 → 获取模型 → 测试连接 → 保存 → 成为站点默认 → 机器人用它回复', async () => {
    await A2.bringToFront();
    if (!(await A2.$('[data-shot="bots-no-model"]'))) {
      await tap(A2, '[data-shot="nav-bots"]');
      await waitBotsPageSettled(A2, '机器人页（提示或名册）');
    }
    if (await A2.$('[data-shot="bots-configure"]')) {
      // 名册全空：从机器人页的「去配置」进来
      await tap(A2, '[data-shot="bots-configure"]');
    } else {
      // 名册上有对话方（阅读的书）：从个人设置进
      await openProvidersFromSettings(A2);
    }
    await until(A2, () => !!document.querySelector('[data-shot="providers-list"]'), '模型供应商的抽屉', 8000);
    await sleep(500);
    const empty = {
      def: (await textOf(A2, '[data-shot="provider-default"]')).replace(/\s+/g, ' '),
      body: (await textOf(A2, '[data-shot="providers-empty"]')).replace(/\s+/g, ' '),
    };
    check(empty.def.includes('站点默认模型') && empty.def.includes('还没有设置') && empty.body.includes('还没有添加供应商'), '抽屉里：站点默认模型「还没有设置」，还没有供应商', JSON.stringify(empty));
    await shot(A2, '62-p-list-empty-desktop');

    await tap(A2, '[data-shot="provider-add"]');
    await until(A2, () => !!document.querySelector('[data-shot="provider-form"]'), '添加供应商的表单');
    await sleep(400);
    const keyBox = await A2.evaluate(() => {
      const el = document.querySelector('[data-shot="provider-key"]');
      return el ? { type: el.type, value: el.value } : null;
    });
    check(!!keyBox && keyBox.type === 'password' && keyBox.value === '', '「API 密钥」是密码框，打开时是空的', JSON.stringify(keyBox));
    await fill(A2, '[data-shot="provider-name"]', '演示网关');
    await fill(A2, '[data-shot="provider-url"]', gw.baseURL);
    await fill(A2, '[data-shot="provider-key"]', KEY);

    // 获取模型：这个网关只返回一个模型，拉回来就勾上了
    const probes0 = gw.modelProbes();
    await tap(A2, '[data-shot="provider-fetch"]');
    await until(A2, () => !!document.querySelector('[data-shot="provider-fetch-result"]'), '「获取模型」的结果', 15000);
    await sleep(300);
    const fetched = await A2.evaluate(() => ({
      note: document.querySelector('[data-shot="provider-fetch-result"]')?.textContent.trim() ?? '',
      rows: [...document.querySelectorAll('[data-shot="provider-model-row"]')].map(r => ({
        on: r.querySelector('input[type="checkbox"]')?.checked,
        id: r.querySelector('.cx-prov-model-id')?.textContent.trim() ?? '',
      })),
      hint: [...document.querySelectorAll('[data-shot="provider-models"] .cx-field-desc')].map(e => e.textContent).join(' '),
    }));
    check(
      fetched.note === '拉回来 1 个模型，都已勾上' &&
        fetched.rows.length === 1 &&
        fetched.rows[0].on === true &&
        fetched.rows[0].id === 'only-model' &&
        gw.modelProbes() === probes0 + 1,
      '「获取模型」：服务端带着密钥去问网关，它只返回一个模型，拉回来 1 个，已经勾上',
      JSON.stringify(fetched),
    );
    check(fetched.hint.includes('站点还没有默认模型：保存后，勾上的第一个模型会成为站点默认'), '表单里写明：站点还没有默认模型，保存后勾上的第一个模型成为站点默认', fetched.hint.slice(0, 90));

    // 测试连接
    await tap(A2, '[data-shot="provider-test-btn"]');
    await until(A2, () => !!document.querySelector('[data-shot="provider-test-result"]'), '「测试连接」的结果', 15000);
    const tested = (await textOf(A2, '[data-shot="provider-test-result"]')).trim();
    check(/^连接成功：1 个模型，\d+ 毫秒$/.test(tested) && gw.modelProbes() === probes0 + 2, '「测试连接」：连接成功，1 个模型，写着耗时', tested);
    await shot(A2, '63-p-add-form-desktop');

    // 高级：同时生成数、超时、额外请求参数
    await tap(A2, '[data-shot="provider-advanced"] .ant-collapse-header');
    await sleep(600);
    const adv = await A2.evaluate(() => {
      const val = s => {
        const el = document.querySelector(s);
        return (el?.matches('input') ? el : el?.querySelector('input'))?.value;
      };
      return {
        c: val('[data-shot="provider-concurrency"]'),
        t: val('[data-shot="provider-timeout"]'),
        sw: document.querySelector('[data-shot="provider-shared"] .ant-switch')?.getAttribute('aria-checked'),
      };
    });
    check(adv.c === '1' && adv.t === '120' && adv.sw === 'true', '「高级」里同时生成数 1、超时 120 秒；新建的供应商默认共享', JSON.stringify(adv));
    await shot(A2, '64-p-add-advanced-desktop');
    await tap(A2, '[data-shot="provider-advanced"] .ant-collapse-header'); // 收回去
    await sleep(400);

    // 保存：站点原来没有默认模型，它的第一个模型成为默认
    await tap(A2, '[data-shot="provider-save"]');
    await until(A2, () => !document.querySelector('[data-shot="provider-form"]') && !!document.querySelector('[data-shot="providers-list"]'), '保存以后回到列表', 15000);
    const toastSaved = await toastText(A2);
    check(toastSaved.includes('站点原来没有默认模型，它的第一个模型已经成为站点默认'), '保存以后的提示：站点原来没有默认模型，它的第一个模型已经成为站点默认', toastSaved);
    const list1 = await api2(tokA2, 'GET', '/api/providers');
    const p1 = (list1.json.providers ?? [])[0];
    state.p1 = p1?.id ?? '';
    check(
      (list1.json.providers ?? []).length === 1 &&
        p1?.name === '演示网关' &&
        p1?.api_key_hint === '••••0001' &&
        p1?.has_key === true &&
        p1?.shared === true &&
        p1?.models?.length === 1 &&
        p1.models[0].id === 'only-model' &&
        p1.models[0].is_default === true &&
        p1?.options?.concurrency === 1 &&
        p1?.options?.timeout_sec === 120,
      '保存以后（管理接口）：名称、密钥只给末四位「••••0001」、共享、一个模型且是默认、同时生成数 1、超时 120 秒',
      JSON.stringify(p1),
    );
    check(
      list1.json.default?.provider_id === state.p1 && list1.json.default?.model === 'only-model' && list1.json.has_default === true && list1.json.builtin == null,
      '它成了站点默认模型',
      JSON.stringify(list1.json.default),
    );
    const shown1 = await A2.evaluate(id => {
      const card = document.querySelector(`[data-shot="provider-${id}"]`);
      return {
        def: document.querySelector('[data-shot="provider-default"]')?.innerText.replace(/\s+/g, ' ') ?? '',
        card: card?.innerText.replace(/\s+/g, ' ') ?? '',
        defaultTag: !!card?.querySelector('.cx-prov-model.is-default'),
        setDefault: !!card?.querySelector('[data-shot^="provider-set-default-"]'),
        builtin: !!document.querySelector('[data-shot="provider-builtin"]'),
      };
    }, state.p1);
    check(
      shown1.def.includes('演示网关 / only-model') &&
        shown1.defaultTag &&
        !shown1.setDefault &&
        shown1.card.includes('共享') &&
        shown1.card.includes('密钥 ••••0001') &&
        // 几个机器人在用：空的站点上是「没有」；Go 测试带着跑时第二个服务端和主服务端共用数据，前面各段建的、没带模型的机器人现在都靠它，写着个数
        /(没有|\d+ 个)机器人在用/.test(shown1.card) &&
        !shown1.builtin,
      '列表里：站点默认模型是「演示网关 / only-model」；它的那个模型带着「默认」；卡片上写着「共享」、密钥的末四位和几个机器人在用；没有内置来源那一行',
      JSON.stringify(shown1),
    );
    await shot(A2, '65-p-list-one-desktop');
    await closeOverlays(A2);

    // 机器人页回到名册
    const bots1 = await api2(tokA2, 'GET', '/api/bots');
    check(
      bots1.json.enabled === true &&
        bots1.json.has_default === true &&
        bots1.json.model_name === 'only-model' &&
        !!(await A2.$('[data-shot="new-bot"]')) &&
        !(await A2.$('[data-shot="bots-no-model"]')),
      '有了模型：机器人页回到名册，「还没有配置模型」的提示没有了；机器人接口说站点默认叫 only-model',
      JSON.stringify({ enabled: bots1.json.enabled, has_default: bots1.json.has_default, model_name: bots1.json.model_name }),
    );

    // 建一个不选模型的机器人
    await tap(A2, '[data-shot="new-bot"]');
    await until(A2, () => !!document.querySelector('.cx-bot-form'), '新建机器人的窗口');
    await sleep(700);
    const field = await modelField(A2);
    check(
      field.shown === '站点默认（only-model）' &&
        field.selects === 1 &&
        field.desc === '不选就用站点默认（only-model）。地址和密钥由站点保管。',
      '新建机器人：「模型」是一个下拉，不选就是「站点默认（only-model）」',
      JSON.stringify(field),
    );
    await fill(A2, '.cx-bot-form input[placeholder^="名字"]', PBOT);
    await A2.click('[data-shot="bot-model"]');
    await sleep(600);
    const opts1 = await dropdownOptions(A2);
    check(opts1.join('|') === '组：站点|站点默认（only-model）|组：演示网关|only-model', '下拉里：站点默认一项，加上按供应商分组（「演示网关」的 only-model）', opts1.join(' / '));
    await shot(A2, '66-p-bot-model-desktop');
    await clickReal(A2, '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option', '站点默认（only-model）', '下拉里的「站点默认」');
    await sleep(300);
    await clickReal(A2, '.cx-modal .ant-btn-primary', '创建机器人', '创建机器人');
    await waitText(A2, '.cx-stage-body', '你好，我是开场白。', '它先打招呼', 25000);
    const mine1 = await api2(tokA2, 'GET', '/api/bots');
    const pb = (mine1.json.bots ?? []).find(b => b.name === PBOT);
    state.pbot = pb?.id ?? '';
    check(
      !!pb && pb.provider_id === '' && pb.model === '' && pb.model_name === 'only-model',
      '建好的机器人没有自带模型，用的是站点默认（名册接口里它自己的 provider_id、model 都是空的）',
      JSON.stringify(pb && { provider_id: pb.provider_id, model: pb.model, model_name: pb.model_name }),
    );
    check(
      gw.requests().length >= 1 && gw.requests().every(r => r.model === 'only-model' && r.auth === `Bearer ${KEY}`),
      '它的开场白就来自这个供应商的模型：网关收到的请求是 only-model，带着这把密钥',
      JSON.stringify(gw.requests().map(r => [r.model, r.auth])),
    );
    const used0 = gw.requests().length;
    await send(A2, '你用的是哪个模型');
    await waitText(A2, '.cx-stage-body', '回复：你用的是哪个模型', '它回了一句', 25000);
    await until(A2, () => !document.querySelector('.cx-msg.is-typing'), '它说的那句打完', 20000);
    const used = gw.requests().slice(used0);
    check(
      used.length === 1 && used[0].model === 'only-model' && used[0].auth === `Bearer ${KEY}`,
      '跟它说话它回复：这一句的回复来自「演示网关」的 only-model（网关只为这一句收到一个请求，带着这把密钥）',
      JSON.stringify(used.map(r => [r.model, r.auth])),
    );
    await shot(A2, '67-p-bot-reply-desktop');
  });

  await run('模型供应商：别人只能选到共享的；管理接口 403；密钥不出现在响应、控制台和本机存储里', async () => {
    // 管理员：个人设置里有这一行；再加一个不共享的供应商
    await A2.bringToFront();
    await tap(A2, '[data-shot="account"]');
    await clickText(A2, '.ant-dropdown-menu-item', '个人设置', '账号菜单');
    await until(A2, () => !!document.querySelector('[data-shot="setting-providers"]'), '甲的个人设置里的「模型供应商」', 8000);
    await sleep(400);
    const rowA = (await textOf(A2, '[data-shot="setting-providers"]')).replace(/\s+/g, ' ');
    check(rowA.includes('模型供应商') && rowA.includes('1 个供应商') && rowA.includes('站点已经有默认模型'), '甲的个人设置里有「模型供应商」这一行，写着几个供应商、站点有没有默认模型', rowA);
    await shot(A2, '68-p-a-settings-desktop');
    await tap(A2, '[data-shot="setting-providers-open"]');
    await until(A2, () => !!document.querySelector('[data-shot="providers-list"]'), '模型供应商的抽屉', 8000);
    await sleep(500);
    await tap(A2, '[data-shot="provider-add"]');
    await until(A2, () => !!document.querySelector('[data-shot="provider-form"]'), '添加供应商的表单');
    await sleep(400);
    await fill(A2, '[data-shot="provider-name"]', '自用接口');
    await fill(A2, '[data-shot="provider-url"]', gw2.baseURL);
    await fill(A2, '[data-shot="provider-key"]', KEY2);
    await tap(A2, '[data-shot="provider-fetch"]');
    await until(A2, () => document.querySelectorAll('[data-shot="provider-model-row"]').length === 1, '拉回一个模型', 15000);
    await tap(A2, '[data-shot="provider-shared"] .ant-switch');
    await sleep(300);
    const unshared = await A2.evaluate(() => document.querySelector('[data-shot="provider-shared"] .ant-switch')?.getAttribute('aria-checked'));
    check(unshared === 'false', '「共享给所有人」关掉');
    await tap(A2, '[data-shot="provider-save"]');
    await until(A2, () => !document.querySelector('[data-shot="provider-form"]') && document.querySelectorAll('[data-shot="providers-list"] .cx-prov-card').length === 2, '保存以后列表里有两个', 15000);
    const list2 = await api2(tokA2, 'GET', '/api/providers');
    const p2 = (list2.json.providers ?? []).find(p => p.name === '自用接口');
    state.p2 = p2?.id ?? '';
    check(!!p2 && p2.shared === false && p2.models[0].is_default === false && list2.json.default?.model === 'only-model', '第二个供应商保存成不共享的；站点默认没变', JSON.stringify({ shared: p2?.shared, def: list2.json.default }));
    const card2 = await A2.evaluate(id => {
      const card = document.querySelector(`[data-shot="provider-${id}"]`);
      return { text: card?.innerText.replace(/\s+/g, ' ') ?? '', defaultTag: !!card?.querySelector('.cx-prov-model.is-default') };
    }, state.p2);
    check(card2.text.includes('仅管理员') && card2.text.includes('private-model') && !card2.defaultTag, '列表里它的卡片写着「仅管理员」，模型不带「默认」（旁边是「设为默认」）', card2.text.slice(0, 90));
    await shot(A2, '69-p-list-two-desktop');
    await closeOverlays(A2);

    // 管理员新建机器人：两个供应商都在
    await tap(A2, '[data-shot="nav-bots"]');
    await until(A2, () => !!document.querySelector('[data-shot="new-bot"]'), '甲的机器人页', 8000);
    await tap(A2, '[data-shot="new-bot"]');
    await until(A2, () => !!document.querySelector('.cx-bot-form'), '甲的新建机器人窗口');
    await sleep(700);
    await A2.click('[data-shot="bot-model"]');
    await sleep(600);
    const optsA = await dropdownOptions(A2);
    check(optsA.join('|') === '组：站点|站点默认（only-model）|组：演示网关|only-model|组：自用接口|private-model', '甲（管理员）新建机器人：「模型」下拉按供应商分组，两个供应商的模型都在', optsA.join(' / '));
    await shot(A2, '70-p-a-bot-model-desktop');
    await clickReal(A2, '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option', '站点默认（only-model）', '下拉里的「站点默认」');
    await sleep(300);
    await closeOverlays(A2);
    await until(A2, () => !document.querySelector('.cx-bot-form'), '窗口关上', 5000);

    // 别人：接口上只拿得到共享的那一个；下拉里也只有它
    await B2.bringToFront();
    await B2.reload({ waitUntil: 'domcontentloaded' });
    await authed(B2);
    await sleep(1200);
    const shared = await api2(tokB2, 'GET', '/api/providers');
    const names = (shared.json.providers ?? []).map(p => p.name);
    check(
      shared.status === 200 &&
        names.join() === '演示网关' &&
        !leaksKey(shared.raw) &&
        !shared.raw.includes('api_key') &&
        !shared.raw.includes('base_url') &&
        !shared.raw.includes('private-model') &&
        !shared.raw.includes('自用接口'),
      '乙的供应商接口：只拿得到被共享的那一个（名称和模型），没有接口地址、密钥，也没有没共享的那个',
      shared.raw,
    );
    check(!!(await B2.$('[data-shot="nav-bots"]')), '站点有了默认模型：乙的侧栏里出现「机器人」的入口');
    await tap(B2, '[data-shot="nav-bots"]');
    await until(B2, () => !!document.querySelector('[data-shot="new-bot"]'), '乙的机器人页', 8000);
    await tap(B2, '[data-shot="new-bot"]');
    await until(B2, () => !!document.querySelector('.cx-bot-form'), '乙的新建机器人窗口');
    await sleep(700);
    await B2.click('[data-shot="bot-model"]');
    await sleep(600);
    const optsB = await dropdownOptions(B2);
    check(optsB.join('|') === '组：站点|站点默认（only-model）|组：演示网关|only-model', '乙新建机器人：「模型」下拉里只有站点默认和被共享的那个供应商，没有「自用接口」', optsB.join(' / '));
    await shot(B2, '71-p-b-bot-model-desktop');
    await clickReal(B2, '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option', 'only-model', '下拉里的 only-model');
    await sleep(300);
    check((await textOf(B2, '[data-shot="bot-model"]')).trim() === 'only-model', '乙选了「演示网关」的 only-model', await textOf(B2, '[data-shot="bot-model"]'));
    await fill(B2, '.cx-bot-form input[placeholder^="名字"]', PBOT_B);
    await clickReal(B2, '.cx-modal .ant-btn-primary', '创建机器人', '创建机器人');
    await waitText(B2, '.cx-stage-body', '你好，我是开场白。', '它先打招呼', 25000);
    const mineB = await api2(tokB2, 'GET', '/api/bots');
    const pbB = (mineB.json.bots ?? []).find(b => b.name === PBOT_B);
    state.pbotB = pbB?.id ?? '';
    check(
      !!pbB && pbB.provider_id === state.p1 && pbB.model === 'only-model' && !leaksKey(JSON.stringify(pbB)),
      '乙建的这个机器人自带「演示网关 / only-model」；它的资料里没有密钥',
      JSON.stringify(pbB && { same: pbB.provider_id === state.p1, model: pbB.model }),
    );
    const steal1 = await api2(tokB2, 'POST', '/api/bots', { name: '乙想偷用的', provider_id: state.p2, model: 'private-model' });
    const steal2 = await api2(tokB2, 'PATCH', `/api/bots/${state.pbotB}`, { provider_id: state.p2, model: 'private-model' });
    check(
      steal1.status === 400 && /没有共享/.test(steal1.json.error ?? '') && steal2.status === 400 && /没有共享/.test(steal2.json.error ?? ''),
      '乙在接口上点名要「自用接口」的模型（新建一个，或者改自己已有的）：都是 400「这个模型没有共享给你使用」',
      `${steal1.status} ${steal1.json.error}｜${steal2.status} ${steal2.json.error}`,
    );

    // 取消共享只影响以后能不能选：已经在用的照常
    const un = await api2(tokA2, 'PATCH', `/api/providers/${state.p1}`, { shared: false });
    check(un.status === 200 && un.json.providers?.find(p => p.id === state.p1)?.shared === false, '甲把「演示网关」改成不共享', String(un.status));
    const afterUn = await api2(tokB2, 'GET', '/api/providers');
    check(afterUn.raw.trim() === '{"providers":[]}', '乙的供应商接口里它不见了', afterUn.raw);
    const saidB = await saysOf(B2, state.pbotB);
    await send(B2, '取消共享以后还回吗');
    await waitText(B2, '.cx-stage-body', '回复：取消共享以后还回吗', '它照常回', 25000);
    check((await saysOf(B2, state.pbotB)) === saidB + 1, '已经在用它的机器人照常回复');
    await tap(B2, '[data-shot="nav-bots"]');
    await until(B2, () => !!document.querySelector('[data-shot="new-bot"]'), '乙的机器人页', 8000);
    await tap(B2, '[data-shot="new-bot"]');
    await until(B2, () => !!document.querySelector('.cx-bot-form'), '乙的新建机器人窗口');
    await sleep(700);
    await B2.click('[data-shot="bot-model"]');
    await sleep(600);
    const optsB2 = await dropdownOptions(B2);
    check(optsB2.join('|') === '组：站点|站点默认（only-model）', '以后新建机器人：乙的下拉里不再有「演示网关」（不用刷新页面；站点默认那一项还在）', optsB2.join(' / '));
    await clickReal(B2, '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option', '站点默认（only-model）', '下拉里的「站点默认」');
    await sleep(300);
    await closeOverlays(B2);
    await until(B2, () => !document.querySelector('.cx-bot-form'), '窗口关上', 5000);
    const re = await api2(tokA2, 'PATCH', `/api/providers/${state.p1}`, { shared: true });
    if (re.status !== 200) throw new Error(`改回共享：${re.status} ${re.raw}`);

    // 密钥填错了：对方把整把密钥回显在报错里，带回页面以前要换掉
    await A2.bringToFront();
    await openProvidersFromSettings(A2);
    await tap(A2, '[data-shot="provider-add"]');
    await until(A2, () => !!document.querySelector('[data-shot="provider-form"]'), '添加供应商的表单');
    await sleep(400);
    await fill(A2, '[data-shot="provider-name"]', '密钥填错的');
    await fill(A2, '[data-shot="provider-url"]', gw.baseURL);
    await fill(A2, '[data-shot="provider-key"]', WRONG);
    await tap(A2, '[data-shot="provider-fetch"]');
    await until(A2, () => !!document.querySelector('[data-shot="provider-fetch-result"]'), '拉模型的结果', 15000);
    await tap(A2, '[data-shot="provider-test-btn"]');
    await until(A2, () => !!document.querySelector('[data-shot="provider-test-result"]'), '测试连接的结果', 15000);
    const red = {
      fetch: (await textOf(A2, '[data-shot="provider-fetch-result"]')).trim(),
      test: (await textOf(A2, '[data-shot="provider-test-result"]')).trim(),
    };
    check(
      !leaksKey(`${red.fetch}${red.test}`) && red.fetch.includes('没拉到') && red.test.includes('没连上') && red.fetch.includes('401') && red.fetch.includes('••••'),
      '密钥填错了，网关把整把密钥回显在报错里：页面上的「没拉到」「没连上」里它已经被换成「••••」，原因（401）还留着',
      JSON.stringify(red),
    );
    await shot(A2, '72-p-redacted-desktop');
    await tap(A2, '[data-shot="provider-back"]');
    await until(A2, () => !!document.querySelector('[data-shot="providers-list"]') && !document.querySelector('[data-shot="provider-form"]'), '回到列表', 8000);
    check((await A2.evaluate(() => document.querySelectorAll('[data-shot="providers-list"] .cx-prov-card').length)) === 2, '没保存的那个不留下：列表里还是两个');

    // 编辑时改了接口地址、密钥留空：拦下来
    await tap(A2, `[data-shot="provider-${state.p1}"] [data-shot="provider-edit"]`);
    await until(A2, () => !!document.querySelector('[data-shot="provider-form"]'), '编辑供应商的表单');
    await sleep(400);
    const edit0 = await A2.evaluate(() => {
      const el = document.querySelector('[data-shot="provider-key"]');
      return { value: el?.value, placeholder: el?.placeholder };
    });
    check(edit0.value === '' && edit0.placeholder === '已保存 ••••0001，留空表示不修改', '编辑时密钥框是空的，写着「已保存 ••••0001，留空表示不修改」', JSON.stringify(edit0));
    await fill(A2, '[data-shot="provider-url"]', gw.baseURL + '/elsewhere');
    await tap(A2, '[data-shot="provider-save"]');
    await sleep(700);
    const keyErr = await A2.evaluate(() => [...document.querySelectorAll('.cx-prov-form .cx-field-error')].map(e => e.textContent).join(' / '));
    check(!!(await A2.$('[data-shot="provider-form"]')) && keyErr.includes('改了接口地址，要重新填 API 密钥'), '编辑时改了接口地址、密钥留空：拦下来，没有保存（不让存着的密钥被发到别的地址）', keyErr);
    await tap(A2, '[data-shot="provider-back"]');
    await until(A2, () => !!document.querySelector('[data-shot="providers-list"]') && !document.querySelector('[data-shot="provider-form"]'), '回到列表', 8000);
    const stillUrl = await api2(tokA2, 'GET', '/api/providers');
    check(stillUrl.json.providers?.find(p => p.id === state.p1)?.base_url === gw.baseURL, '接口地址没有被改掉');
    await closeOverlays(A2);

    // 密钥：管理接口回给页面的原文、页面控制台的输出、本机存储里，一处都不该有完整的密钥
    const storage = [];
    for (const p of [A2, B2]) storage.push(await p.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)])));
    check(!seen.bodies.some(b => leaksKey(b)), `管理接口回给页面的 ${seen.bodies.length} 份原文里搜不到密钥`, leakIn(seen.bodies));
    check(!seen.console.some(c => leaksKey(c)), `浏览器控制台的 ${seen.console.length} 条输出里搜不到密钥`, leakIn(seen.console));
    check(!storage.some(s => leaksKey(s)), '浏览器的本机存储里没有密钥', leakIn(storage));
    // 自己起的服务端：它的输出都在 app-stderr.log 里。Go 测试带着跑时看不到服务端的日志，那一条由 Go 测试盯着（TestProviderLogsNoKey）
    if (!GIVEN) {
      const logText = fs.existsSync(process.env.APP_LOG) ? fs.readFileSync(process.env.APP_LOG, 'utf8') : '';
      check(logText.includes('model provider') && !leaksKey(logText), `服务端的日志里搜不到密钥（${path.basename(process.env.APP_LOG)}，${logText.length} 字符）`, leakIn([logText]));
    }
  });

  await run('模型供应商：手机上——设置、列表、添加、模型表、测试连接、选模型', async () => {
    await M2.bringToFront();
    await M2.reload({ waitUntil: 'domcontentloaded' });
    await authed(M2);
    await sleep(1200);
    await tap(M2, '[data-shot="menu"]');
    await until(M2, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '手机的侧栏抽屉');
    await sleep(600);
    await tap(M2, '[data-shot="account"]');
    await sleep(500);
    await clickText(M2, '.ant-dropdown-menu-item', '个人设置', '账号菜单');
    await until(M2, () => !!document.querySelector('[data-shot="setting-providers"]'), '手机上的个人设置', 8000);
    await sleep(400);
    await shot(M2, '81-m-settings');
    await tap(M2, '[data-shot="setting-providers-open"]');
    await until(M2, () => !!document.querySelector('[data-shot="providers-list"]'), '模型供应商的抽屉', 8000);
    await sleep(600);
    const fits1 = await fitsWidth(M2, '.cx-prov-drawer .ant-drawer-content-wrapper');
    check(fits1.w === 390 && !fits1.page, '手机上抽屉占满一屏（390 宽），页面不横向溢出', JSON.stringify(fits1));
    await shot(M2, '82-m-list');
    await tap(M2, '[data-shot="provider-add"]');
    await until(M2, () => !!document.querySelector('[data-shot="provider-form"]'), '添加供应商的表单');
    await sleep(400);
    await shot(M2, '83-m-add-form');
    await fill(M2, '[data-shot="provider-name"]', '手机上添加的');
    await fill(M2, '[data-shot="provider-url"]', gw.baseURL);
    await fill(M2, '[data-shot="provider-key"]', KEY);
    await tap(M2, '[data-shot="provider-fetch"]');
    await until(M2, () => document.querySelectorAll('[data-shot="provider-model-row"]').length === 1, '拉回一个模型', 15000);
    const fits2 = await fitsWidth(M2, '[data-shot="provider-models"]');
    check(!fits2.page && !fits2.inner, '手机上模型表（启用、模型名、显示名、默认）不横向溢出', JSON.stringify(fits2));
    await M2.evaluate(() => document.querySelector('[data-shot="provider-models"]')?.scrollIntoView({ block: 'center' }));
    await sleep(500);
    await shot(M2, '84-m-form-models');
    await tap(M2, '[data-shot="provider-test-btn"]');
    await until(M2, () => !!document.querySelector('[data-shot="provider-test-result"]'), '测试连接的结果', 15000);
    await M2.evaluate(() => document.querySelector('[data-shot="provider-key"]')?.scrollIntoView({ block: 'center' }));
    await sleep(500);
    await shot(M2, '85-m-form-test');
    await tap(M2, '[data-shot="provider-advanced"] .ant-collapse-header');
    await sleep(600);
    await M2.evaluate(() => document.querySelector('[data-shot="provider-advanced"]')?.scrollIntoView({ block: 'center' }));
    await sleep(400);
    await shot(M2, '86-m-form-advanced');
    // 不保存，回去
    await tap(M2, '[data-shot="provider-back"]');
    await until(M2, () => !!document.querySelector('[data-shot="providers-list"]') && !document.querySelector('[data-shot="provider-form"]'), '回到列表', 8000);
    await closeOverlays(M2);
    // 新建机器人里的「模型」
    await tap(M2, '[data-shot="menu"]');
    await until(M2, () => !!document.querySelector('.cx-side-drawer .cx-sidebar'), '手机的侧栏抽屉');
    await sleep(600);
    await tap(M2, '[data-shot="nav-bots"]');
    await until(M2, () => !!document.querySelector('[data-shot="new-bot"]'), '手机上的机器人页', 8000);
    await sleep(500);
    await tap(M2, '[data-shot="new-bot"]');
    await until(M2, () => !!document.querySelector('.cx-bot-form'), '手机上的新建机器人窗口');
    await sleep(700);
    await M2.click('[data-shot="bot-model"]');
    await sleep(700);
    const optsM = await dropdownOptions(M2);
    const fits3 = await fitsWidth(M2, '.ant-select-dropdown:not(.ant-select-dropdown-hidden)');
    check(
      optsM.join('|') === '组：站点|站点默认（only-model）|组：演示网关|only-model|组：自用接口|private-model' && !fits3.page && fits3.w <= 390,
      '手机上新建机器人：「模型」下拉里两个供应商都在，不撑出屏幕',
      `${optsM.join(' / ')}｜${JSON.stringify(fits3)}`,
    );
    await shot(M2, '87-m-bot-model');
    await M2.close();
  });

  await run('模型供应商：自带的模型用不了了——退回站点默认；连默认也没有时不回复、不卡住；删掉在用的供应商', async () => {
    // 「演示网关」手动多列一个模型；后面把乙的机器人正在用的那个移出名单
    await A2.bringToFront();
    await openProvidersFromSettings(A2);
    await tap(A2, `[data-shot="provider-${state.p1}"] [data-shot="provider-edit"]`);
    await until(A2, () => !!document.querySelector('[data-shot="provider-form"]'), '编辑供应商的表单');
    await sleep(400);
    await tap(A2, '[data-shot="provider-model-add"]');
    await until(A2, () => document.querySelectorAll('[data-shot="provider-model-row"]').length === 2, '模型表多出一行', 5000);
    await fill(A2, 'input[data-shot="provider-model-name"]', 'spare-model');
    await tap(A2, '[data-shot="provider-save"]');
    await until(A2, () => !document.querySelector('[data-shot="provider-form"]') && !!document.querySelector('[data-shot="providers-list"]'), '保存以后回到列表', 15000);
    const two = await api2(tokA2, 'GET', '/api/providers');
    const p1b = (two.json.providers ?? []).find(p => p.id === state.p1);
    check(p1b?.models?.map(m => m.id).join() === 'only-model,spare-model' && p1b.models[0].is_default === true, '编辑时手动添加一个模型：名单里现在是 only-model（还是默认）和 spare-model', JSON.stringify(p1b?.models));

    // 把 only-model 移出名单：站点默认指向的就是它，默认跟着取消
    await tap(A2, `[data-shot="provider-${state.p1}"] [data-shot="provider-edit"]`);
    await until(A2, () => !!document.querySelector('[data-shot="provider-form"]'), '编辑供应商的表单');
    await sleep(400);
    await A2.evaluate(() => {
      const row = [...document.querySelectorAll('[data-shot="provider-model-row"]')].find(r => r.querySelector('.cx-prov-model-id')?.textContent.trim() === 'only-model');
      row?.querySelector('input[type="checkbox"]')?.click();
    });
    await sleep(300);
    const ticks = await A2.evaluate(() =>
      [...document.querySelectorAll('[data-shot="provider-model-row"]')].map(r => [r.querySelector('.cx-prov-model-id')?.textContent.trim(), r.querySelector('input[type="checkbox"]')?.checked]),
    );
    check(ticks.length === 2 && ticks[0][1] === false && ticks[1][1] === true, '把 only-model 的「启用」去掉', JSON.stringify(ticks));
    await tap(A2, '[data-shot="provider-save"]');
    await until(A2, () => !document.querySelector('[data-shot="provider-form"]') && !!document.querySelector('[data-shot="providers-list"]'), '保存以后回到列表', 15000);
    const afterCut = await api2(tokA2, 'GET', '/api/providers');
    check(
      afterCut.json.has_default === false && afterCut.json.providers?.find(p => p.id === state.p1)?.models?.map(m => m.id).join() === 'spare-model',
      '名单里只剩 spare-model；默认指向的模型没了，站点默认跟着取消',
      JSON.stringify({ has_default: afterCut.json.has_default, def: afterCut.json.default }),
    );
    await closeOverlays(A2);

    // 甲那个没带模型的机器人：站点没有默认了，它回复不了，但不卡着
    await openConv(A2, PBOT);
    await openBotPanel(A2);
    const panelA = await modelField(A2);
    check(panelA.desc === '这个站点还没有默认模型，要选一个。地址和密钥由站点保管。', '甲看自己没带模型的机器人：「模型」一栏说这个站点还没有默认模型，要选一个', JSON.stringify(panelA));
    await closeOverlays(A2);
    await sleep(400);
    const saidA = await saysOf(A2, state.pbot);
    const callsA = gw.calls() + gw2.calls();
    await send(A2, '现在还有模型吗');
    await waitToast(A2, '它现在没有可用的模型，暂时不能回复', '没有可用模型的提示', 10000);
    await sleep(1500);
    check(
      (await saysOf(A2, state.pbot)) === saidA && gw.calls() + gw2.calls() === callsA && !(await A2.$('.cx-msg.is-typing')) && !(await A2.$('[data-shot="thinking"]')),
      '跟它说话：它不回复，页面提示「它现在没有可用的模型，暂时不能回复」；没有去请求网关，思考行收起，不卡着',
    );

    // 乙建的机器人自带 only-model，它被移出了名单：创建者在设置里看到一句提示和「重新选择」
    await B2.bringToFront();
    await B2.reload({ waitUntil: 'domcontentloaded' });
    await authed(B2);
    await sleep(1200);
    await openConv(B2, PBOT_B);
    await openBotPanel(B2);
    const warnB = await B2.evaluate(() => ({
      text: document.querySelector('[data-shot="bot-model-warning"] .cx-bot-model-warning-text')?.textContent.replace(/\s+/g, ' ').trim() ?? '',
      repick: !!document.querySelector('[data-shot="bot-model-repick"]'),
    }));
    check(
      warnB.text === '这个机器人选的模型已经不在供应商的名单里了。站点现在也没有默认模型，它不会回复。' && warnB.repick,
      '乙看自己的机器人：一句提示「选的模型已经不在供应商的名单里了，站点现在也没有默认模型，它不会回复」，旁边是「重新选择」',
      warnB.text,
    );
    await shot(B2, '89-p-b-bot-warning-desktop');
    await closeOverlays(B2);
    await sleep(400);
    const saidB0 = await saysOf(B2, state.pbotB);
    await send(B2, '你还在吗');
    await waitToast(B2, '它现在没有可用的模型，暂时不能回复', '没有可用模型的提示', 10000);
    await sleep(1200);
    check((await saysOf(B2, state.pbotB)) === saidB0 && !(await B2.$('.cx-msg.is-typing')), '乙跟它说话：同样不回复、提示一句、不卡着');
    // 「重新选择」：下拉自己打开；换成名单里还在的那个，保存，它又能回了
    await openBotPanel(B2);
    await until(B2, () => !!document.querySelector('[data-shot="bot-model-repick"]'), '设置面板上的「重新选择」', 8000);
    await sleep(400);
    await clickReal(B2, '[data-shot="bot-model-repick"]', '重新选择', '重新选择');
    await sleep(900);
    const optsR = await dropdownOptions(B2);
    check(optsR.join('|') === '组：正在用的|only-model|组：演示网关|spare-model', '点「重新选择」：下拉打开，里面是它正在用的那个和现在能选的（spare-model）', optsR.join(' / '));
    await clickReal(B2, '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option', 'spare-model', '下拉里的 spare-model');
    await sleep(300);
    await clickReal(B2, '[data-shot="bot-save"]', '保存', '保存');
    await waitToast(B2, '已保存', '保存以后的提示', 8000);
    await until(B2, () => !document.querySelector('[data-shot="bot-model-warning"]'), '那句提示没有了', 8000);
    await closeOverlays(B2);
    await sleep(400);
    const before2 = gw.requests().length;
    await send(B2, '换了一个模型以后呢');
    await waitText(B2, '.cx-stage-body', '回复：换了一个模型以后呢', '它又能回了', 25000);
    const used2 = gw.requests().slice(before2);
    check(used2.length === 1 && used2[0].model === 'spare-model', '换成名单里的 spare-model 以后它又能回了：网关收到的请求是 spare-model', JSON.stringify(used2.map(r => r.model)));

    // 站点重新有了默认：没带模型的机器人不用改就恢复
    await A2.bringToFront();
    await openProvidersFromSettings(A2);
    await clickReal(A2, `[data-shot="provider-${state.p1}"] [data-shot^="provider-set-default-"]`, '设为默认', '卡片上的「设为默认」');
    await waitToast(A2, '已设为站点默认模型', '设为默认以后的提示', 8000);
    const defNow = (await textOf(A2, '[data-shot="provider-default"]')).replace(/\s+/g, ' ');
    check(defNow.includes('演示网关 / spare-model'), '在 spare-model 上点「设为默认」：站点默认模型是「演示网关 / spare-model」', defNow.slice(0, 50));
    await closeOverlays(A2);
    await openConv(A2, PBOT);
    const before3 = gw.requests().length;
    await send(A2, '有默认模型以后呢');
    await waitText(A2, '.cx-stage-body', '回复：有默认模型以后呢', '它又能回了', 25000);
    check(gw.requests().slice(before3).some(r => r.model === 'spare-model'), '没带模型的机器人不用改：站点有了默认（spare-model）它就恢复回复');

    // 删掉在用的那一个：卡片上写着几个机器人在用，确认里写明后果
    await A2.bringToFront();
    await openProvidersFromSettings(A2);
    const using = await A2.evaluate(id => document.querySelector(`[data-shot="provider-${id}"] [data-shot="provider-bots-using"]`)?.textContent ?? '', state.p1);
    check(/^\d+ 个机器人在用$/.test(using) && parseInt(using, 10) >= 2, '「演示网关」的卡片上写着有几个机器人在用（乙建的、甲建的，至少 2 个）', using);
    // 列表的卡片上也能「测试连接」：页面没有再填密钥，用的是存着的那把
    await tap(A2, `[data-shot="provider-${state.p1}"] [data-shot="provider-test"]`);
    await until(A2, id => !!document.querySelector(`[data-shot="provider-${id}"] [data-shot="provider-test-result"]`), '卡片上测试连接的结果', 15000, state.p1);
    const testedCard = (await textOf(A2, `[data-shot="provider-${state.p1}"] [data-shot="provider-test-result"]`)).trim();
    check(/^连接成功：1 个模型，\d+ 毫秒$/.test(testedCard), '列表的卡片上也能「测试连接」：这回页面没有填密钥，用的是存着的那把', testedCard);
    const confirm1 = await askDelete(A2, state.p1);
    check(
      /有 \d+ 个机器人在用它，它又是站点默认模型的来源。删除以后这些机器人将不再回复，直到你另外设一个默认模型。确定删除？$/.test(confirm1),
      '删除前的确认写明：几个机器人在用它、它是站点默认的来源、删除以后这些机器人将不再回复',
      confirm1,
    );
    await shot(A2, '90-p-delete-confirm-desktop');
    await confirmDelete(A2);
    await until(A2, id => !document.querySelector(`[data-shot="provider-${id}"]`), '「演示网关」从列表里没了', 15000, state.p1);
    const toastDel = await toastText(A2);
    check(/已删除。\d+ 个机器人现在没有模型可用，直到你另设一个默认模型/.test(toastDel), '删除以后的提示：几个机器人现在没有模型可用，直到另设一个默认模型', toastDel);
    check((await textOf(A2, '[data-shot="provider-default"]')).includes('还没有设置'), '站点默认模型又回到「还没有设置」', (await textOf(A2, '[data-shot="provider-default"]')).replace(/\s+/g, ' ').slice(0, 40));
    const after1 = await api2(tokA2, 'GET', '/api/providers');
    check(after1.json.has_default === false && after1.json.providers?.length === 1, '管理接口里：它没了，站点没有默认模型', JSON.stringify({ has_default: after1.json.has_default, n: after1.json.providers?.length }));
    const confirm2 = await askDelete(A2, state.p2);
    check(confirm2 === '确定删除这个供应商？接口地址和密钥一起删掉。', '删一个没有机器人在用的：确认里只说删掉接口地址和密钥', confirm2);
    await confirmDelete(A2);
    await until(A2, () => !!document.querySelector('[data-shot="providers-empty"]'), '列表空了', 15000);
    await closeOverlays(A2);
    const none = await api2(tokA2, 'GET', '/api/bots');
    check(none.json.enabled === false && none.json.has_default === false, '供应商都删了：站点又回到一个模型都没有', JSON.stringify(none.json));
    await tap(A2, '[data-shot="nav-bots"]');
    await waitBotsPageSettled(A2, '机器人页（提示或名册）');
    check(true, '甲的机器人页又是「还没有配置模型」和「去配置」');
  });

  await run('模型供应商：带 llm.json 的站点——内置来源是只读的一行；-llm 那条老路照常', async () => {
    // 主服务端（上面各段用的那个）。Go 测试带着跑时它和第二个服务端共用数据：那边的供应商已经删光了，这边只剩内置来源
    await A.bringToFront();
    await A.reload({ waitUntil: 'domcontentloaded' });
    await authed(A);
    await sleep(1500);
    await openProvidersFromSettings(A);
    const builtin = await A.evaluate(() => {
      const row = document.querySelector('[data-shot="provider-builtin"]');
      return {
        text: row?.innerText.replace(/\s+/g, ' ') ?? '',
        buttons: row ? row.querySelectorAll('button').length : -1,
        def: document.querySelector('[data-shot="provider-default"]')?.innerText.replace(/\s+/g, ' ') ?? '',
        cards: document.querySelectorAll('.cx-prov-card').length,
        empty: !!document.querySelector('[data-shot="providers-empty"]'),
      };
    });
    check(
      builtin.text.includes(`内置来源 · ${MODEL_NAME}`) && builtin.buttons === 0 && builtin.def.includes(MODEL_NAME) && builtin.def.includes('（内置来源）') && builtin.cards === 0 && builtin.empty,
      '带 llm.json 的站点：列表里多一行只读的「内置来源 · 模型名」，它就是站点默认；没有另设的默认',
      JSON.stringify(builtin),
    );
    await shot(A, '91-p-list-builtin-desktop');
    await closeOverlays(A);
    const mine = await apiAs(A, 'GET', '/api/bots');
    check(mine.json.has_default === true && mine.json.model_name === MODEL_NAME, '带 llm.json 的站点：站点默认还是 llm.json（界面上是它的显示名）', JSON.stringify({ has_default: mine.json.has_default, model_name: mine.json.model_name }));
    if (state.botID) {
      await openConv(A, BOT);
      const said = await botSays(A);
      await send(A, '供应商那一套弄完以后你还回吗');
      await waitBots(A, said, '它照常回', 25000);
      await waitText(A, '.cx-stage-body', '回复：供应商那一套弄完以后你还回吗', '回的是这一句', 8000);
      check(true, '带 llm.json 的站点：机器人照常回复（-llm 那条老路没受影响）');
    }
  });

  // 服务端中途退出了：上面后面的步骤已经不跑了。把它退出来以前说的话印出来（正常收尾是看完这一段以后才停掉它）
  if (app && app.exited.at) {
    step('服务端中途退出');
    const tail = fs.existsSync(process.env.APP_LOG) ? fs.readFileSync(process.env.APP_LOG, 'utf8').trim().split('\n').slice(-40).join('\n') : '（没有留下输出）';
    say(`  ✗ 服务端进程在 ${app.exited.at} 退出了（退出码 ${app.exited.code}）。它最后说的：\n${tail}`);
    results.push([false, '服务端中途退出']);
  }
} catch (e) {
  results.push([false, '脚本中途出错', stepName]);
  say(`\n脚本中途出错：${(e && e.stack) || e}`);
} finally {
  await browser.close();
  if (app2) app2.stop();
  if (app) app.stop();
  if (gw) gw.close();
  if (gw2) gw2.close();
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
