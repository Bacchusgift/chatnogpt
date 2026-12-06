/**
 * 游戏插件的三账号实测（旧界面 web/）：谁是卧底、只言片语从建群、开局一路玩到结束，
 * 海龟汤建群时不再有失败的请求。
 *
 *   node tools/verify-plugins/games-e2e.mjs                       # 先 go build，再用临时数据目录（文件存储）起服务
 *   BIN=/某个/chatnogpt node tools/verify-plugins/games-e2e.mjs   # 用现成的二进制
 *   SHOTS=/某个目录 node tools/verify-plugins/games-e2e.mjs       # 截图存到这里（默认是系统临时目录）
 *   ONLY=undercover node tools/verify-plugins/games-e2e.mjs       # 只跑某几段：undercover / dixit / turtlesoup
 *   LOG=/某个文件 node tools/verify-plugins/games-e2e.mjs         # 结果也写一份到这个文件
 *
 * 三个账号各开一个无头的 Chrome 窗口，像真人一样点：注册、建群、点面板上的按钮、在聊天里说话。
 * 每一项都通过、并且三个窗口都没有脚本错误、控制台错误、失败的请求（4xx/5xx 和没拿到响应的），
 * 服务端日志里也没有 panic 时，退出码是 0。
 *
 * 浏览器用本机装的 Chrome 或 Edge（环境变量 CHROME 可以指定）。puppeteer-core 默认用
 * web-next/node_modules 里那一份（这个脚本只读它，不需要另外装）；别处有一份的话用环境变量
 * PUPPETEER_CORE 指向它所在的目录。
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHOTS = process.env.SHOTS || path.join(os.tmpdir(), 'chatnogpt-plugins-shots');
const ONLY = (process.env.ONLY || '').split(',').map(s => s.trim()).filter(Boolean);
const PASSWORD = 'password123';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const run = name => !ONLY.length || ONLY.includes(name);

fs.mkdirSync(SHOTS, { recursive: true });
const out = [];
const say = (...a) => out.push(a.join(' '));
const results = [];
let stepName = '（开始）';
const step = title => { stepName = title; say(`\n■ ${title}`); };
const check = (ok, what, detail = '') => { results.push([ok, what]); say(`  ${ok ? '✓' : '✗'} ${what}${detail ? '  — ' + detail : ''}`); };

// ---------- 起服务、找浏览器 ----------

function findChrome() {
  const chrome = [
    process.env.CHROME,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(p => p && fs.existsSync(p));
  if (!chrome) throw new Error('没有找到 Chrome 或 Edge（可以用环境变量 CHROME 指定）');
  return chrome;
}

async function loadPuppeteer() {
  const dirs = [process.env.PUPPETEER_CORE, path.join(REPO, 'web-next', 'node_modules', 'puppeteer-core')].filter(Boolean);
  for (const dir of dirs) {
    const pkg = path.join(dir, 'package.json');
    if (!fs.existsSync(pkg)) continue;
    const entry = createRequire(pkg).resolve('puppeteer-core');
    const mod = await import(pathToFileURL(entry).href);
    const loaded = mod.default && mod.default.launch ? mod.default : mod.default && mod.default.default;
    if (loaded && loaded.launch) return loaded;
  }
  throw new Error('找不到 puppeteer-core：在 web-next/ 里 npm install 一次，或者用环境变量 PUPPETEER_CORE 指向它所在的目录');
}

function portFree(port) {
  return new Promise(res => {
    const s = net.connect(port, '127.0.0.1');
    s.on('connect', () => { s.destroy(); res(false); });
    s.on('error', () => res(true));
  });
}

async function pickPort(preferred) {
  if (await portFree(preferred)) return preferred;
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => res(port)); });
  });
}

// 临时服务端：全新的数据目录（文件存储）。服务端的输出由这个脚本转写进目录里的 server.log，跑完一起看有没有 panic。
// 不让服务端自己持有日志文件：进程退出之前文件被占着，Windows 上目录删不掉。
async function startApp(binary) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cngp-plugins-e2e-'));
  const log = path.join(dir, 'server.log');
  if (!binary) {
    binary = path.join(dir, process.platform === 'win32' ? 'chatnogpt.exe' : 'chatnogpt');
    execFileSync('go', ['build', '-o', binary, '.'], { cwd: REPO, stdio: 'inherit' });
  }
  const port = await pickPort(18873);
  const fd = fs.openSync(log, 'w');
  const proc = spawn(binary, ['-addr', `127.0.0.1:${port}`, '-data', path.join(dir, 'data'), '-open=false'], { stdio: ['ignore', 'pipe', 'pipe'], cwd: dir });
  for (const stream of [proc.stdout, proc.stderr]) {
    stream.on('data', chunk => { try { fs.writeSync(fd, chunk); } catch {} });
  }
  // 停服务端：等它真的退出，关掉日志，再删临时目录（文件还被占着时重试几次）
  const stop = async () => {
    const exited = new Promise(resolve => { if (proc.exitCode !== null) resolve(); else proc.once('exit', resolve); });
    try { proc.kill(); } catch {}
    await Promise.race([exited, sleep(5000)]);
    try { fs.closeSync(fd); } catch {}
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (e) {
      say(`临时目录没有删掉：${dir}（${e.message}）`);
    }
  };
  // 脚本中途出错直接退出时，至少把服务端停掉
  process.on('exit', () => { try { proc.kill(); } catch {} });
  for (let i = 0; i < 600 && (await portFree(port)); i++) await sleep(50);
  if (await portFree(port)) throw new Error(`端口 ${port} 一直没起来（服务端日志：${fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '没有'}）`);
  const readLog = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  return { base: `http://127.0.0.1:${port}`, readLog, stop };
}

// ---------- 驱动旧界面 ----------

const puppeteer = await loadPuppeteer();
const app = await startApp(process.env.BIN || undefined);
const BASE = app.base;
const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--lang=zh-CN', '--no-first-run'] });

const WHO = ['jia', 'yi', 'bing'];
const NICK = { jia: '游戏甲', yi: '游戏乙', bing: '游戏丙', outsider: '路人丁' };
const IDS = {};
const label = who => ({ jia: '甲', yi: '乙', bing: '丙' })[who];
const P = {};
// 每个窗口里出的问题：脚本错误、控制台错误、没拿到响应的请求、4xx/5xx；以及收到的每一个响应
const problems = {};
const responses = {};

async function newPage(who) {
  const page = await (await browser.createBrowserContext()).newPage();
  await page.setViewport({ width: 1440, height: 900 });
  problems[who] = [];
  responses[who] = [];
  page.on('pageerror', e => problems[who].push(`[${stepName}] 脚本错误：${e}`));
  page.on('console', m => { if (m.type() === 'error') problems[who].push(`[${stepName}] 控制台错误：${m.text()}`); });
  page.on('requestfailed', r => problems[who].push(`[${stepName}] 请求没拿到响应：${r.method()} ${r.url().replace(BASE, '')}（${r.failure()?.errorText}）`));
  page.on('response', r => {
    const path = r.url().replace(BASE, '');
    responses[who].push({ method: r.request().method(), path, status: r.status() });
    // 登录之前那一次 /api/me 的 401 是正常的
    if (r.status() >= 400 && path !== '/api/me') problems[who].push(`[${stepName}] HTTP ${r.status()} ${r.request().method()} ${path}`);
  });
  return page;
}
const problemCount = () => WHO.reduce((n, who) => n + (problems[who] || []).length, 0);

const until = (page, fn, what, timeout = 20000, ...args) =>
  page.waitForFunction(fn, { timeout }, ...args).catch(() => { throw new Error(`等不到：${what}`); });
const appShown = page => until(page, () => {
  const app = document.getElementById('appView'), auth = document.getElementById('authView');
  return app && !app.classList.contains('hidden') && auth.classList.contains('hidden');
}, '进入主界面');
const drawerText = page => page.evaluate(() => (document.getElementById('drawerBody') || {}).innerText || '');
// 右侧面板里出现这段文字
async function waitDrawer(page, re, who) {
  try {
    await page.waitForFunction(src => {
      const drawer = document.getElementById('rightDrawer');
      const body = document.getElementById('drawerBody');
      return drawer && body && !drawer.classList.contains('hidden') && new RegExp(src).test(body.innerText);
    }, { timeout: 20000 }, re.source);
  } catch (e) {
    throw new Error(`等不到：${who}的面板上出现「${re}」；面板现在是：${(await drawerText(page)).replace(/\n/g, ' | ').slice(0, 300)}`);
  }
}
const waitDrawerAll = async (re, except) => { for (const who of WHO) if (who !== except) await waitDrawer(P[who], re, label(who)); };
const messagesText = page => page.evaluate(() => document.getElementById('messages').innerText);
async function waitMessages(page, needle, count, what) {
  for (let i = 0; i < 200; i++) {
    const t = await messagesText(page);
    if (t.split(needle).length - 1 >= count) return;
    await sleep(100);
  }
  throw new Error(`等不到：${what}（消息区现在是：${(await messagesText(page)).slice(-300).replace(/\n/g, ' | ')}）`);
}
async function clickMatching(page, selector, matches, what) {
  for (let i = 0; i < 100; i++) {
    if (await page.evaluate((selector, matches) => {
      const el = [...document.querySelectorAll(selector)].find(e => e.textContent.trim() === matches);
      if (!el) return false;
      el.click();
      return true;
    }, selector, matches)) return;
    await sleep(100);
  }
  throw new Error(`找不到文字是「${matches}」的控件（${what}）`);
}
// 像真人一样打字，再点发送
async function sayIn(page, text) {
  await page.evaluate(() => { document.getElementById('input').value = ''; });
  await page.type('#input', text);
  await page.evaluate(() => document.getElementById('btnSend').click());
}
async function shot(page, name) {
  await page.screenshot({ path: path.join(SHOTS, name + '.png') });
  say(`  📷 ${name}.png`);
}

// 用鼠标点击右侧面板里的一个元素。面板每几秒会重画一次，点到已经换掉的元素就再找一次。
//   button    文字是 arg 的按钮          hand      第 arg 张手牌
//   votable   第 arg 张能投的桌面卡      vote-row  昵称以 arg 开头那一行的「投他」
async function clickInDrawer(page, kind, arg, what) {
  for (let i = 0; i < 150; i++) {
    const handle = await page.evaluateHandle((kind, arg) => {
      const body = document.getElementById('drawerBody');
      if (!body) return null;
      if (kind === 'button') return [...body.querySelectorAll('button')].find(b => b.textContent.trim() === arg && !b.disabled) || null;
      if (kind === 'hand') return body.querySelectorAll('.dx-hand-card')[arg] || null;
      if (kind === 'votable') return body.querySelectorAll('.dx-cell.votable')[arg] || null;
      if (kind === 'vote-row') {
        const row = [...body.querySelectorAll('.uc-player')].find(r => ((r.querySelector('.uc-name') || {}).textContent || '').startsWith(arg));
        return (row && [...row.querySelectorAll('button')].find(b => b.textContent.trim() === '投他')) || null;
      }
      return null;
    }, kind, arg);
    const node = handle.asElement();
    if (node) {
      try { await node.click(); return; } catch (e) { /* 面板刚重画，元素换掉了：再找 */ }
    }
    await sleep(100);
  }
  throw new Error(`面板里点不到：${what}（面板现在是：${(await drawerText(page)).replace(/\n/g, ' | ').slice(0, 300)}）`);
}
// 几个窗口同一时刻各点一下（每一项是「页面」加上 clickInDrawer 的后三个参数），等全部点完
const clickTogether = specs => Promise.all(specs.map(([page, kind, arg, what]) => clickInDrawer(page, kind, arg, what)));

async function register(page, name) {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await until(page, () => {
    const auth = document.getElementById('authView');
    return auth && !auth.classList.contains('hidden');
  }, '登录页');
  await page.click('#tabRegister');
  await sleep(800); // 切到「注册」时页面会自动建议一个模型名，等它填完再清掉
  await page.evaluate(() => { document.getElementById('regName').value = ''; });
  await page.type('#regName', name);
  await page.type('#regPassword', PASSWORD);
  await page.click('#registerForm button[type=submit]');
  await appShown(page);
  // 插件脚本注入完才建群（建房那一刻要靠脚本登记房间）
  await until(page, () => !!(window.__ucLoaded && window.__dixitLoaded && window.__tsLoaded), '插件脚本加载完');
  await markSecureBlocks(page);
}
// 建群：creator 填标题、拉人、选对话模式、点「创建房间」。返回新群的 id
async function createRoom(creator, title, invites, mode) {
  // 建群的人可能正开着上一个群：要等它切到「另一个」群，不能一看到是群聊就算建好了
  const before = await creator.evaluate(() => state.cur);
  await creator.click('#btnNewConv');
  await clickMatching(creator, '.picker-panel button', '＋ 创建群聊室', '新建会话的面板');
  await creator.type('.rmodal-input[placeholder="给这个群起个名字"]', title);
  for (const name of invites) {
    await creator.type('.rmodal-search-input', name);
    await creator.keyboard.press('Enter');
    await sleep(150);
  }
  const chips = await creator.evaluate(() => [...document.querySelectorAll('.rmodal-chip')].map(c => c.textContent.trim().replace(/×$/, '').trim()));
  if (chips.join('|') !== invites.join('|')) throw new Error(`建群「${title}」：邀请成员不对，面板上是 ${JSON.stringify(chips)}，应为 ${JSON.stringify(invites)}`);
  await clickMatching(creator, '.rmodal-seg-btn', mode, '对话模式');
  await clickMatching(creator, '.rmodal-primary', '创建房间', '创建房间的按钮');
  await until(creator, (before, title) => !!state.cur && state.cur !== before && !!state.curInfo && state.curInfo.kind === 1 && state.curInfo.title === title,
    `群聊「${title}」建立并打开`, 20000, before, title).catch(async e => {
      throw new Error(`${e.message}（现在开着：${await creator.evaluate(() => JSON.stringify({ cur: state.cur, title: state.curInfo && state.curInfo.title, toast: (document.getElementById('toast') || {}).textContent }))}）`);
    });
  const id = await creator.evaluate(() => state.cur);
  await until(creator, () => state.wsConv === state.cur, '建群的人连上群');
  const members = await creator.evaluate(() => (state.curInfo.members || []).map(m => m.nickname));
  if (members.length !== invites.length + 1) throw new Error(`建群「${title}」：群里只有 ${JSON.stringify(members)}`);
  return id;
}
async function openConversation(page, id, who) {
  await page.evaluate(id => selectConv(id), id);
  await until(page, id => state.cur === id && state.wsConv === state.cur, `${who}打开群`, 20000, id).catch(async e => {
    const info = await page.evaluate(() => JSON.stringify({ me: state.me && state.me.nickname, cur: state.cur, wsConv: state.wsConv, toast: (document.getElementById('toast') || {}).textContent }));
    throw new Error(`${e.message}（页面状态 ${info}）`);
  });
}
const countInDrawer = (page, selector) => page.evaluate(selector => (document.getElementById('drawerBody') || document).querySelectorAll(selector).length, selector);
// 「开始游戏」这类按钮：有、而且能点（enabled / disabled / missing）
async function buttonState(page, text) {
  const read = () => page.evaluate(text => {
    const b = [...document.querySelectorAll('#drawerBody button')].find(x => x.textContent.trim() === text);
    return b ? (b.disabled ? 'disabled' : 'enabled') : 'missing';
  }, text);
  let state = await read();
  for (let i = 0; i < 100 && state === 'missing'; i++) { await sleep(100); state = await read(); }
  return state;
}
const wordOf = page => page.evaluate(() => { const el = document.querySelector('#drawerBody .uc-word .ai-body'); return el ? el.textContent : ''; });
// 给基座的 CNGP.secureBlock 套一层：它返回的节点都打上标记，之后可以确认面板上的节点确实来自它
async function markSecureBlocks(page) {
  await page.evaluate(() => {
    const original = CNGP.secureBlock;
    CNGP.secureBlock = (text, opts) => { const node = original(text, opts); node.setAttribute('data-e2e-secure', '1'); return node; };
  });
}
// 面板上的词语节点：是不是 secureBlock 返回的那个、结构对不对、有没有别的地方明文写着这个词
const wordNode = page => page.evaluate(() => {
  const body = document.getElementById('drawerBody');
  const block = body.querySelector('.uc-word');
  if (!block) return null;
  const real = block.querySelector('.real-wrap .ai-body');
  const word = real ? real.textContent : '';
  const plaintext = [...body.querySelectorAll('*')].filter(n => n.children.length === 0 && word && n.textContent.trim() === word).length;
  return {
    fromSecureBlock: block.getAttribute('data-e2e-secure') === '1',
    className: block.className,
    hasRealLayer: !!real,
    hasCoverLayer: !!block.querySelector('.cover-layer'),
    key: block.getAttribute('data-msg-key'),
    word,
    plaintextNodes: plaintext,
  };
});
const statusOf = (who, method, prefix) => (responses[who] || []).filter(r => r.method === method && r.path.startsWith(prefix)).map(r => r.status);

// ---------- 直接调接口（在 Node 里发请求，不经过页面，不算进窗口的报错）----------
const tokenOf = page => page.evaluate(() => state.token);
async function apiAs(token, method, path, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
// 某个账号针对一个房间能调的全部接口都调一遍，返回没有按预期被拒的（应是 403「无权访问该群聊」）
async function deniedEverywhere(token, api, conv, calls) {
  const bad = [];
  let total = 0;
  for (const [method, path, body] of calls(api, conv)) {
    total++;
    const r = await apiAs(token, method, path, body);
    if (r.status !== 403 || !(r.text || '').includes('无权访问该群聊')) {
      bad.push(`${method} ${path.replace(api, '')} → ${r.status} ${(r.text || '').trim().slice(0, 60)}`);
    }
  }
  return { bad, total };
}
// 一个不在任何群里的账号（路人丁），用接口注册
let OUTSIDER = null;
async function outsider() {
  if (!OUTSIDER) {
    const r = await apiAs(null, 'POST', '/api/register', { name: NICK.outsider, password: PASSWORD });
    if (r.status !== 200) throw new Error(`注册路人失败：${r.status} ${r.text}`);
    OUTSIDER = { id: r.json.user.id, token: r.json.token };
  }
  return OUTSIDER;
}
// 谁是卧底、只言片语针对一个房间的全部接口（actions 是这个插件特有的操作）
const gamePluginCalls = actions => (api, conv) => [
  ['GET', `${api}?conv=${conv}`], ['GET', `${api}/games?conv_id=${conv}`],
  ['GET', `${api}/games?conv=${conv}`], ['GET', `${api}/games/${conv}`],
  ['POST', `${api}/rooms`, { conv_id: conv }], ['PUT', `${api}/rooms`, { conv_id: conv }],
  ['POST', api, { conv_id: conv, players: [{ id: 'x' }, { id: 'y' }, { id: 'z' }] }],
  ['POST', `${api}/games`, { conv_id: conv, players: [{ id: 'x' }, { id: 'y' }, { id: 'z' }] }],
  ...actions.map(([action, body]) => ['POST', `${api}/games/${conv}/${action}`, body]),
];
const UC_CALLS = gamePluginCalls([['described', {}], ['vote', { target: 'x' }], ['end', {}]]);
const DX_CALLS = gamePluginCalls([['story', { card: 1 }], ['clue', { clue: 'x' }], ['pick', { card: 1 }], ['vote', { pos: 1 }], ['next', {}], ['end', {}]]);
// 旧界面的确认弹窗：等它出现，读出标题、正文和确定按钮上的字
async function confirmShown(page) {
  const handle = await page.waitForFunction(() => {
    const modal = document.querySelector('#modalRoot .confirm-modal');
    return modal && {
      title: modal.querySelector('h3').textContent,
      body: modal.querySelector('.confirm-body').textContent,
      ok: modal.querySelector('.confirm-ok').textContent,
    };
  }, { timeout: 10000 });
  return handle.jsonValue();
}
// 在确认弹窗上点「取消」或「确定」，等弹窗关上
async function answerConfirm(page, ok) {
  const selector = ok ? '#modalRoot .confirm-modal .confirm-ok' : '#modalRoot .confirm-modal .confirm-cancel';
  for (let i = 0; i < 100; i++) {
    const node = (await page.evaluateHandle(sel => document.querySelector(sel), selector)).asElement();
    if (node) {
      try { await node.click(); break; } catch (e) { /* 弹窗刚重画，再找 */ }
    }
    await sleep(100);
  }
  await until(page, () => !document.querySelector('#modalRoot .confirm-modal'), ok ? '点确定后' : '点取消后').catch(() => { throw new Error(`确认弹窗没有关上`); });
}

try {
  step('三个账号各自注册');
  for (const who of WHO) {
    P[who] = await newPage(who);
    await register(P[who], NICK[who]);
  }
  const nicks = [];
  for (const who of WHO) {
    nicks.push(await P[who].evaluate(() => state.me.nickname));
    IDS[who] = await P[who].evaluate(() => state.me.id);
  }
  check(nicks.join('|') === WHO.map(w => NICK[w]).join('|'), '甲、乙、丙各自注册成功，进入主界面，插件脚本都加载完了', nicks.join('、'));

  if (run('undercover')) {
    step('谁是卧底：只有两个真人时，开局面板出来但「开始游戏」不可点');
    const room2 = await createRoom(P.jia, '两个人的卧底群', [NICK.yi], '谁是卧底');
    await waitDrawer(P.jia, /还没有对局[\s\S]*还差 1 人/, '甲');
    check((await buttonState(P.jia, '开始游戏')) === 'disabled', '群里只有 2 个真人：按钮不可点，面板写着「至少 3 名真人…还差 1 人」',
      (await drawerText(P.jia)).replace(/\n/g, ' | ').slice(0, 140));
    await shot(P.jia, 'undercover-lobby-two-players-jia');

    step('谁是卧底：建群，三个人都看到开局面板');
    const room = await createRoom(P.jia, '谁是卧底群', [NICK.yi, NICK.bing], '谁是卧底');
    await waitDrawer(P.jia, /谁是卧底 · 未开始[\s\S]*还没有对局/, '甲');
    await openConversation(P.yi, room, '乙');
    await openConversation(P.bing, room, '丙');
    await waitDrawer(P.yi, /谁是卧底 · 未开始[\s\S]*还没有对局/, '乙');
    await waitDrawer(P.bing, /谁是卧底 · 未开始[\s\S]*还没有对局/, '丙');
    check(true, '建房时选「谁是卧底」：甲、乙、丙的右侧都出现「谁是卧底 · 未开始」面板，写着「还没有对局」');
    const registered = statusOf('jia', 'POST', '/api/plugins/undercover/rooms');
    check(registered.length === 2 && registered.every(s => s === 200), '两次建房都登记了房间（POST /rooms 都是 200）', registered.join());
    for (const who of WHO) {
      check((await buttonState(P[who], '开始游戏')) === 'enabled', `${label(who)}的面板上有可以点的「开始游戏」`);
      await shot(P[who], `undercover-lobby-${who}`);
    }

    step('谁是卧底：不是群成员的人调用接口被拒；开局名单里有群外的人被拒');
    const UC = '/api/plugins/undercover';
    const out = await outsider();
    let denied = await deniedEverywhere(out.token, UC, room, UC_CALLS);
    check(denied.bad.length === 0, `不在群里的人（${NICK.outsider}）调谁是卧底的 ${denied.total} 个接口都是 403「无权访问该群聊」`, denied.bad.join('；'));
    denied = await deniedEverywhere(await tokenOf(P.bing), UC, room2, UC_CALLS);
    check(denied.bad.length === 0, `丙不在两个人的那个群里：对它的 ${denied.total} 个接口同样都是 403`, denied.bad.join('；'));
    denied = await deniedEverywhere(await tokenOf(P.jia), UC, 'no-such-room', UC_CALLS);
    check(denied.bad.length === 0, '会话不存在：同样是 403', denied.bad.join('；'));
    let r = await apiAs(await tokenOf(P.jia), 'POST', `${UC}/games`, { conv_id: room, players: [IDS.jia, IDS.yi, out.id].map(id => ({ id })) });
    check(r.status === 400 && /不是这个群成员/.test((r.json || {}).error || ''), '甲开局时名单里带一个不是成员的人：400，原因写明「不是这个群成员」', `${r.status} ${(r.text || '').trim()}`);
    r = await apiAs(await tokenOf(P.jia), 'GET', `${UC}?conv=${room}`);
    check(r.status === 200 && r.json && r.json.uc === true && r.json.game === null, '被拒的开局没有留下对局，房间还是在开局面板');

    step('谁是卧底：甲点「开始游戏」');
    await clickInDrawer(P.jia, 'button', '开始游戏', '开始游戏');
    await waitDrawerAll(/第 1 轮 · 描述阶段/);
    const words = {};
    for (const who of WHO) words[who] = await wordOf(P[who]);
    const wordList = Object.entries(words).map(([w, v]) => `${label(w)}=${v}`).join('、');
    check(Object.values(words).every(w => w && !/观战/.test(w)) && new Set(Object.values(words)).size === 2,
      '三个人都拿到词：两个人的词一样（平民），一个人的不一样（卧底）', wordList);
    // 旧界面的 secureBlock 本身有缺陷（密文层不显示），所以这里只验节点来源：它是 secureBlock 返回的节点，
    // 结构是基座的伪装块（原文层 + 密文层），词没有出现在面板的其它地方
    for (const who of WHO) {
      const node = await wordNode(P[who]);
      check(!!node && node.fromSecureBlock && node.hasRealLayer && node.hasCoverLayer && node.plaintextNodes === 1 && /(^| )uc-word( |$)/.test(node.className),
        `${label(who)}面板上的词语节点是 CNGP.secureBlock 返回的伪装块`, node ? `class="${node.className}" key=${node.key}` : '没有词语节点');
    }
    // 谁是卧底只留在服务端：三个人各自调接口，返回里都没有 is_under（看了网络响应也不知道谁是卧底）
    {
      const leaks = [];
      for (const who of WHO) {
        for (const path of [`${UC}?conv=${room}`, `${UC}/games?conv_id=${room}`]) {
          const r = await apiAs(await tokenOf(P[who]), 'GET', path);
          if (r.status !== 200 || /is_under/.test(r.text)) leaks.push(`${label(who)} ${path.replace(UC, '')} → ${r.status}${/is_under/.test(r.text) ? '，含 is_under' : ''}`);
        }
      }
      check(leaks.length === 0, '谁是卧底只留在服务端：三个人的接口返回里都没有 is_under', leaks.join('；'));
    }
    for (const who of WHO) {
      const text = await drawerText(P[who]);
      check(/我说完了/.test(text) && (await buttonState(P[who], '结束本局')) === 'enabled', `${label(who)}的面板上有「我说完了」和「结束本局」`);
      await shot(P[who], `undercover-playing-${who}`);
    }

    step('谁是卧底：在聊天里描述，三个人同时点「我说完了」');
    const lines = { jia: '圆圆的，红色的', yi: '长在树上，脆脆的', bing: '可以榨汁喝' };
    for (const who of WHO) await sayIn(P[who], lines[who]);
    await clickTogether(WHO.map(who => [P[who], 'button', '我说完了', `${label(who)}点「我说完了」`]));
    await waitDrawerAll(/第 1 轮 · 投票阶段/);
    check(true, '三个人同时点「我说完了」：三次都算上，面板进入投票阶段，「我说完了」没了');
    for (let i = 0; i < 200; i++) {
      const chat = await messagesText(P.jia);
      if (Object.values(lines).every(t => chat.includes(t))) { check(true, '三句描述都在聊天里，大家互相看得到'); break; }
      if (i === 199) check(false, '三句描述都在聊天里，大家互相看得到', chat.slice(-200).replace(/\n/g, ' | '));
      await sleep(100);
    }

    step('谁是卧底：投票');
    await clickInDrawer(P.jia, 'vote-row', NICK.yi, '甲那一票投给乙');
    await waitDrawer(P.jia, /你已投票[\s\S]*已投 1\/3/, '甲');
    check(true, '甲投完：面板写着「你已投票」，进度是已投 1/3');
    // 乙、丙同一时刻投：两票都要算上，少一票对局就停在进行中
    await clickTogether([
      [P.yi, 'vote-row', NICK.bing, '乙那一票投给丙'],
      [P.bing, 'vote-row', NICK.yi, '丙那一票投给乙'],
    ]);
    await waitDrawerAll(/已结束/);
    check(true, '乙、丙同时投票：两票都算上，对局结束');
    const verdict = (await drawerText(P.jia)).replace(/\n/g, ' | ');
    check(/(平民胜利|卧底胜利)/.test(verdict) && /游戏乙（出局）/.test(verdict), '乙得两票被放逐，对局结束，面板写出谁赢了', verdict.slice(-170));
    for (const who of WHO) {
      check((await buttonState(P[who], '再来一局')) === 'enabled', `${label(who)}的面板是结算，有可以点的「再来一局」`);
      await shot(P[who], `undercover-ended-${who}`);
    }

    step('谁是卧底：再来一局');
    await clickInDrawer(P.jia, 'button', '再来一局', '再来一局');
    await waitDrawerAll(/第 1 轮 · 描述阶段/);
    const again = {};
    for (const who of WHO) again[who] = await wordOf(P[who]);
    check(Object.values(again).every(w => w && !/观战/.test(w)) && new Set(Object.values(again)).size === 2,
      '回到第 1 轮描述阶段，三个人重新拿到词', Object.entries(again).map(([w, v]) => `${label(w)}=${v}`).join('、'));
    const dead = [];
    for (const who of WHO) if (/（出局）/.test(await drawerText(P[who]))) dead.push(label(who));
    check(dead.length === 0, '上一局出局的人这一局又活了', dead.join('、'));

    step('谁是卧底：中途「结束本局」，然后重新开局');
    await clickInDrawer(P.yi, 'button', '结束本局', '乙点「结束本局」');
    const dialog = await confirmShown(P.yi);
    check(dialog.title === '结束本局' && /重新开局/.test(dialog.body) && dialog.ok === '结束本局',
      '点了先弹确认，写明结束后回到开局面板、可以重新开局', `${dialog.title}：${dialog.body}`);
    await shot(P.yi, 'undercover-end-confirm-yi');
    await answerConfirm(P.yi, false);
    await waitDrawer(P.yi, /第 1 轮 · 描述阶段/, '乙');
    check(true, '点「取消」：对局还在');
    await clickInDrawer(P.yi, 'button', '结束本局', '乙再点「结束本局」');
    await confirmShown(P.yi);
    await answerConfirm(P.yi, true);
    for (const who of WHO) await waitDrawer(P[who], /谁是卧底 · 未开始[\s\S]*还没有对局/, label(who));
    check((await Promise.all(WHO.map(who => buttonState(P[who], '开始游戏')))).every(s => s === 'enabled'),
      '确定后：三个人的面板都回到开局面板，「开始游戏」可以点');
    await clickInDrawer(P.jia, 'button', '开始游戏', '开始游戏');
    await waitDrawerAll(/第 1 轮 · 描述阶段/);
    const restarted = {};
    for (const who of WHO) restarted[who] = await wordOf(P[who]);
    check(Object.values(restarted).every(w => w) && new Set(Object.values(restarted)).size === 2,
      '结束后按群里的现有成员重新开局：三个人重新拿到词', Object.entries(restarted).map(([w, v]) => `${label(w)}=${v}`).join('、'));
  }

  if (run('dixit')) {
    step('只言片语：建群，三个人都看到开局面板');
    const room = await createRoom(P.jia, '只言片语群', [NICK.yi, NICK.bing], '只言片语');
    await waitDrawer(P.jia, /只言片语 · 未开始[\s\S]*还没有对局/, '甲');
    await openConversation(P.yi, room, '乙');
    await openConversation(P.bing, room, '丙');
    await waitDrawer(P.yi, /只言片语 · 未开始[\s\S]*还没有对局/, '乙');
    await waitDrawer(P.bing, /只言片语 · 未开始[\s\S]*还没有对局/, '丙');
    check(true, '建房时选「只言片语」：甲、乙、丙的右侧都出现「只言片语 · 未开始」面板，写着「还没有对局」');
    check(statusOf('jia', 'POST', '/api/plugins/dixit/rooms').join() === '200', '建房时登记房间（POST /rooms）成功');
    step('只言片语：开局面板（三个人都可以点「开始游戏」）');
    for (const who of WHO) check((await buttonState(P[who], '开始游戏')) === 'enabled', `${label(who)}的面板上有可以点的「开始游戏」`);
    for (const who of WHO) await shot(P[who], `dixit-lobby-${who}`);

    step('只言片语：不是群成员的人调用接口被拒；开局名单里有群外的人被拒');
    const DX = '/api/plugins/dixit';
    const out = await outsider();
    let denied = await deniedEverywhere(out.token, DX, room, DX_CALLS);
    check(denied.bad.length === 0, `不在群里的人（${NICK.outsider}）调只言片语的 ${denied.total} 个接口都是 403「无权访问该群聊」`, denied.bad.join('；'));
    let r = await apiAs(await tokenOf(P.jia), 'POST', `${DX}/games`, { conv_id: room, players: [IDS.jia, out.id, IDS.bing].map(id => ({ id })) });
    check(r.status === 400 && /不是这个群成员/.test((r.json || {}).error || ''), '甲开局时名单里带一个不是成员的人：400，原因写明「不是这个群成员」', `${r.status} ${(r.text || '').trim()}`);
    r = await apiAs(await tokenOf(P.jia), 'GET', `${DX}?conv=${room}`);
    check(r.status === 200 && r.json && r.json.dixit === true && r.json.game === null, '被拒的开局没有留下对局，房间还是在开局面板');

    step('只言片语：丙点「开始游戏」，丙是讲者');
    await clickInDrawer(P.bing, 'button', '开始游戏', '开始游戏');
    await waitDrawer(P.bing, /你是讲者/, '丙');
    await waitDrawer(P.jia, /等待讲者出牌/, '甲');
    await waitDrawer(P.yi, /等待讲者出牌/, '乙');
    check((await countInDrawer(P.bing, '.dx-hand-card')) === 10, '丙拿到 10 张手牌');
    check((await countInDrawer(P.jia, '.dx-hand-card')) === 0 && (await countInDrawer(P.yi, '.dx-hand-card')) === 0, '甲、乙这时还看不到手牌（讲者还没出牌）');

    step('只言片语：讲者出牌并写一句描述');
    await clickInDrawer(P.bing, 'hand', 0, '丙的第一张手牌');
    await until(P.bing, () => !!document.querySelector('#drawerBody .dx-clue-input'), '描述输入框');
    await shot(P.bing, 'dixit-clue-bing');
    await P.bing.type('.dx-clue-input', '一轮明月');
    await clickInDrawer(P.bing, 'button', '打出这张牌', '打出这张牌');
    await waitDrawer(P.bing, /等其他人/, '丙');
    await waitDrawer(P.jia, /讲者的描述：「一轮明月」/, '甲');
    await waitDrawer(P.yi, /讲者的描述：「一轮明月」/, '乙');
    check(true, '讲者的牌上了桌：丙在等成员出牌，甲、乙看到描述');
    for (let i = 0; i < 200; i++) {
      if ((await messagesText(P.jia)).includes('我出了一张牌，描述是：「一轮明月」')) { check(true, '描述作为聊天消息发到了群里'); break; }
      if (i === 199) check(false, '描述作为聊天消息发到了群里');
      await sleep(100);
    }

    step('只言片语：成员出牌');
    const facedown = () => P.jia.evaluate(() => [...document.querySelectorAll('#drawerBody .dx-cell')].filter(c => c.innerHTML.includes('#1b1f2a')).length);
    check((await countInDrawer(P.jia, '.dx-cell')) === 1 && (await countInDrawer(P.jia, '.dx-cell.votable')) === 0 && (await facedown()) === 1,
      '出牌阶段桌上只有一张暗牌（画面是牌背、不带牌号），不能点');
    check((await countInDrawer(P.jia, '.dx-hand-card')) === 10 && (await countInDrawer(P.yi, '.dx-hand-card')) === 10, '甲、乙各看到自己的 10 张手牌，可以出牌');
    await clickInDrawer(P.jia, 'hand', 0, '甲的第一张手牌');
    await waitDrawer(P.jia, /你已出牌/, '甲');
    await waitDrawer(P.yi, /桌上已有 2\/3 张牌/, '乙');
    check((await countInDrawer(P.yi, '.dx-cell')) === 2 && (await countInDrawer(P.yi, '.dx-cell.votable')) === 0, '乙看到桌上有两张暗牌');
    check((await countInDrawer(P.bing, '.dx-hand-card')) === 0, '讲者出过牌以后不用再出');
    await clickInDrawer(P.yi, 'hand', 0, '乙的第一张手牌');
    await waitDrawerAll(/投票中/);
    check(true, '三张牌都上了桌：进入投票');

    step('只言片语：投票');
    for (const who of ['jia', 'yi']) {
      const cells = await countInDrawer(P[who], '.dx-cell');
      const votableCells = await countInDrawer(P[who], '.dx-cell.votable');
      const mine = await P[who].evaluate(() => [...document.querySelectorAll('#drawerBody .dx-cell')].filter(c => /你出的/.test(c.innerText)).length);
      check(cells === 3 && votableCells === 2 && mine === 1, `${label(who)}：桌上 3 张亮着的牌，自己出的那张标着「你出的」，另外 2 张可以投`,
        `桌面 ${cells} 张、能投 ${votableCells} 张、标成自己出的 ${mine} 张`);
    }
    check((await countInDrawer(P.bing, '.dx-cell')) === 3 && (await countInDrawer(P.bing, '.dx-cell.votable')) === 0, '丙（讲者）：看得到桌上的 3 张牌，不用投');
    for (const who of WHO) await shot(P[who], `dixit-playing-${who}`);
    await clickInDrawer(P.jia, 'votable', 0, '甲投第一张能投的');
    await waitDrawer(P.jia, /你已投票/, '甲');
    check((await countInDrawer(P.jia, '.dx-cell.votable')) === 0, '甲投完票，桌上的牌不能再点');
    await clickInDrawer(P.yi, 'votable', 0, '乙投第一张能投的');
    await waitDrawerAll(/结算/);
    const result = (await drawerText(P.bing)).replace(/\n/g, ' | ');
    check(/讲者卡：第 \d 张/.test(result), '两个人都投完：结算，面板写出讲者的牌是第几张', result.slice(-200));
    const owners = await P.jia.evaluate(() => [...document.querySelectorAll('#drawerBody .dx-who')].map(x => x.textContent).join(','));
    check(WHO.map(w => NICK[w]).every(n => owners.includes(n)), '结算后每张牌都标出是谁出的', owners);
    check(!/我投给了/.test(await messagesText(P.jia)), '投票没有发到群里（票亮出来之前不该让别人看到投给了谁）');
    for (const who of WHO) {
      check((await buttonState(P[who], '下一轮')) === 'enabled', `${label(who)}的面板是结算，有可以点的「下一轮」`);
      await shot(P[who], `dixit-ended-${who}`);
    }

    step('只言片语：下一轮');
    await clickInDrawer(P.yi, 'button', '下一轮', '下一轮');
    await waitDrawerAll(/第 2 轮 · 讲者出牌/);
    const nextStory = [];
    for (const who of WHO) if (/你是讲者/.test(await drawerText(P[who]))) nextStory.push(who);
    check(nextStory.length === 1, '进入第 2 轮，讲者换成了一个人', nextStory.map(label).join('、') || '没有人是讲者');
    if (nextStory.length === 1) {
      check((await countInDrawer(P[nextStory[0]], '.dx-hand-card')) === 10, `${label(nextStory[0])}是新讲者：手上有 10 张手牌`);
      const waiting = [];
      for (const who of WHO.filter(w => w !== nextStory[0])) {
        if (/等待讲者出牌/.test(await drawerText(P[who])) && (await countInDrawer(P[who], '.dx-hand-card')) === 0) waiting.push(label(who));
      }
      check(waiting.length === 2, '其余两个人在等新讲者出牌，看不到手牌', waiting.join('、'));
    }

    step('只言片语（第 2 轮）：两个人同时出牌、同时投票，每一次都算上');
    await clickInDrawer(P.jia, 'hand', 0, '甲的第一张手牌');
    await until(P.jia, () => !!document.querySelector('#drawerBody .dx-clue-input'), '描述输入框');
    await P.jia.type('.dx-clue-input', '满天星');
    await clickInDrawer(P.jia, 'button', '打出这张牌', '打出这张牌');
    await waitDrawer(P.yi, /讲者的描述：「满天星」/, '乙');
    await waitDrawer(P.bing, /讲者的描述：「满天星」/, '丙');
    // 乙、丙同一时刻各出一张牌：两张都上桌才会进入投票，少一张就停在出牌阶段
    await clickTogether([
      [P.yi, 'hand', 0, '乙的第一张手牌'],
      [P.bing, 'hand', 0, '丙的第一张手牌'],
    ]);
    await waitDrawerAll(/投票中/);
    check(true, '乙、丙同时出牌：两张都算上，进入投票');
    // 两人同一时刻投票：两票都算上才会结算
    await clickTogether([
      [P.yi, 'votable', 0, '乙投第一张能投的'],
      [P.bing, 'votable', 0, '丙投第一张能投的'],
    ]);
    await waitDrawerAll(/结算/);
    check(true, '乙、丙同时投票：两票都算上，进入结算');

    step('只言片语：中途「结束本局」，然后重新开局');
    check((await Promise.all(WHO.map(who => buttonState(P[who], '结束本局')))).every(s => s === 'enabled'), '在局的三个人面板上都有「结束本局」');
    await clickInDrawer(P.bing, 'button', '结束本局', '丙点「结束本局」');
    const dialog = await confirmShown(P.bing);
    check(dialog.title === '结束本局' && /重新开局/.test(dialog.body), '点了先弹确认', `${dialog.title}：${dialog.body}`);
    await shot(P.bing, 'dixit-end-confirm-bing');
    await answerConfirm(P.bing, true);
    for (const who of WHO) await waitDrawer(P[who], /只言片语 · 未开始[\s\S]*还没有对局/, label(who));
    check(true, '确定后：三个人的面板都回到开局面板');
    await clickInDrawer(P.yi, 'button', '开始游戏', '开始游戏');
    await waitDrawer(P.yi, /你是讲者/, '乙');
    await waitDrawer(P.jia, /等待讲者出牌/, '甲');
    await waitDrawer(P.bing, /等待讲者出牌/, '丙');
    check((await countInDrawer(P.yi, '.dx-hand-card')) === 10, '结束后能重新开局：乙开局并成为讲者，拿到 10 张手牌');
  }
  if (run('turtlesoup')) {
    step('海龟汤：建群（全新的数据目录、文件存储）');
    const before = problemCount();
    const tsRoom = await createRoom(P.jia, '海龟汤群', [NICK.yi], '海龟汤');
    await waitDrawer(P.jia, /海龟汤 · 未开始/, '甲');
    const statuses = statusOf('jia', 'POST', '/api/plugins/turtle-soup/rooms');
    check(statuses.length === 1 && statuses[0] === 200, '建房时登记房间（POST /rooms）拿到 200', statuses.join() || '没有这次请求');
    const after = problemCount();
    check(after === before, '建群这一步三个窗口都没有新的失败请求、脚本错误或控制台错误', `新增 ${after - before} 条`);
    check(/选择故事本/.test(await drawerText(P.jia)), '面板出来了（群主看得到「选择故事本」）');
    await shot(P.jia, 'turtlesoup-room-jia');
    const soup = await P.jia.evaluate(async () => { const d = await api('/api/plugins/turtle-soup/games?conv_id=' + state.cur); return d.soup; });
    check(soup === true, '接口认得这个房间是海龟汤房间', `soup=${soup}`);
    // 不在这个群里的人：登记不了房间，也看不了、开不了、结束不了这个房间的对局；故事本库不带会话，照常能读
    const TS = '/api/plugins/turtle-soup';
    const out = await outsider();
    const library = await apiAs(out.token, 'GET', `${TS}/stories`);
    check(library.status === 200 && Array.isArray(library.json && library.json.stories) && library.json.stories.length > 0, `不在群里的人（${NICK.outsider}）照常能读故事本列表`);
    const storyID = library.json && library.json.stories && library.json.stories[0] ? library.json.stories[0].id : '';
    const denied = await deniedEverywhere(out.token, TS, tsRoom, (api, conv) => [
      ['POST', `${api}/rooms`, { conv_id: conv }], ['PUT', `${api}/rooms`, { conv_id: conv }],
      ['GET', `${api}/games?conv_id=${conv}`],
      ['POST', `${api}/games`, { conv_id: conv, story_id: storyID }],
      ['POST', `${api}/games/${conv}/end`, {}],
    ]);
    check(denied.bad.length === 0, `不在群里的人调海龟汤针对这个房间的 ${denied.total} 个接口都是 403「无权访问该群聊」`, denied.bad.join('；'));
  }
} catch (e) {
  results.push([false, '脚本中途出错']);
  say(`\n脚本中途出错：${(e && e.stack) || e}`);
}
const log = app.readLog();
await browser.close();
await app.stop();
step('页面和服务端的报错');
for (const who of WHO) {
  if (!problems[who]) continue;
  say(`  ${label(who)}：${problems[who].length ? '\n    ' + problems[who].join('\n    ') : '无'}`);
  if (problems[who].length) results.push([false, `${label(who)} 的页面有报错`]);
}
const panicLines = log.split(/\r?\n/).filter(l => /panic serving|chatnogpt\/plugins\./.test(l));
say(`  服务端：${panicLines.length ? `${panicLines.filter(l => /panic serving/.test(l)).length} 处 panic` : '日志里没有 panic'}`);
for (const l of panicLines.slice(0, 12)) say('    ' + l.trim());
if (panicLines.length) results.push([false, '服务端有 panic']);
say(`\n==== ${results.filter(r => r[0]).length}/${results.length} 项通过 ====`);
say(`截图：${SHOTS}`);
if (process.env.LOG) fs.writeFileSync(path.resolve(process.env.LOG), out.join('\n'));
console.log(out.join('\n'));
process.exit(results.length && results.every(r => r[0]) ? 0 : 1);
