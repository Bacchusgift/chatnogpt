/**
 * 旧界面的双账号冒烟：用无头 Chrome 开两个账号，像真人一样点——注册、登录、建会话、互发消息、
 * 机器人的新建 / 设置 / 进会话 / 发消息、建群、改回「仅自己」。后端改了接口以后跑一遍，确认旧界面没被改坏。
 *
 *   node scripts/verify/legacy-smoke.mjs            # 先 go build，再起假模型和临时服务端
 *   BIN=/path/to/chatnogpt node scripts/verify/legacy-smoke.mjs
 *   SHOTS=/某个目录 node scripts/verify/legacy-smoke.mjs   # 截图存到这里（默认是 web-next/.tmp/shots/）
 *
 * 需要本机装了 Chrome 或 Edge。每一项都通过、并且两个窗口都没有脚本错误和 4xx/5xx 请求时，退出码是 0。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { findChrome, REPO, sleep, startApp, startFakeLLM } from './common.mjs';

const SHOTS = process.env.SHOTS || path.join(REPO, 'web-next', '.tmp', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const LLM_DELAY = 1200;
const out = [];
const say = (...a) => out.push(a.join(' '));
const results = [];
let stepName = '（开始）';
const step = title => { stepName = title; say(`\n■ ${title}`); };
const check = (ok, what, detail = '') => { results.push([ok, what]); say(`  ${ok ? '✓' : '✗'} ${what}${detail ? '  — ' + detail : ''}`); };

const llm = await startFakeLLM({
  delay: LLM_DELAY,
  reply: body => {
    const last = [...(body.messages || [])].reverse().find(m => m.role === 'user');
    const said = (last?.content || '').replace(/\s+/g, ' ').slice(0, 20);
    return `收到「${said}」`;
  },
});
const app = await startApp({ binary: process.env.BIN || undefined, llm, port: 18861 });
const BASE = app.base;

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--lang=zh-CN', '--no-first-run'] });
const problems = { A: [], B: [] };
async function newPage(who) {
  const page = await (await browser.createBrowserContext()).newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', e => problems[who].push(`[${stepName}] 脚本错误：${e}`));
  page.on('console', m => { if (m.type() === 'error') problems[who].push(`[${stepName}] 控制台错误：${m.text()}`); });
  // 登录之前那一次 /api/me 的 401 是正常的
  page.on('response', r => { if (r.status() >= 400 && !r.url().endsWith('/api/me')) problems[who].push(`[${stepName}] HTTP ${r.status()} ${r.request().method()} ${r.url().replace(BASE, '')}`); });
  return page;
}
// 等页面里的条件成立
const until = (page, fn, what, timeout = 20000) => page.waitForFunction(fn, { timeout }).catch(() => { throw new Error(`等不到：${what}`); });
const appShown = page => until(page, () => !document.getElementById('appView').classList.contains('hidden') && document.getElementById('authView').classList.contains('hidden'), '进入主界面');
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
  throw new Error(`找不到文字是「${matches}」的按钮（${what}）`);
}
// 按钮里除了名字还有标签和介绍（比如「冒烟助手 机器人 一句介绍」）：只要包含这段文字就算
async function clickIncluding(page, selector, text, what) {
  for (let i = 0; i < 100; i++) {
    if (await page.evaluate((selector, text) => {
      const el = [...document.querySelectorAll(selector)].find(e => e.textContent.includes(text));
      if (!el) return false;
      el.click();
      return true;
    }, selector, text)) return;
    await sleep(100);
  }
  throw new Error(`找不到包含「${text}」的按钮（${what}）`);
}
const messagesText = page => page.evaluate(() => document.getElementById('messages').innerText);
async function waitMessages(page, needle, count, what) {
  for (let i = 0; i < 200; i++) {
    const t = await messagesText(page);
    if (t.split(needle).length - 1 >= count) return;
    await sleep(100);
  }
  throw new Error(`等不到：${what}（消息区现在是：${(await messagesText(page)).slice(-300).replace(/\n/g, ' | ')}）`);
}
// 像真人一样打字，再点发送（和真人点的是同一个按钮；被侧栏挡住时也点得到）
async function sayIn(page, text) {
  await page.evaluate(() => { document.getElementById('input').value = ''; });
  await page.type('#input', text);
  await page.evaluate(() => document.getElementById('btnSend').click());
}
const cur = page => page.evaluate(() => ({ cur: state.cur, title: document.getElementById('convTitle').textContent }));

try {
  const A = await newPage('A'), B = await newPage('B');

  step('注册（填表单）');
  const nick = {};
  for (const [page, who, name] of [[A, 'A', '冒烟甲'], [B, 'B', '冒烟乙']]) {
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await until(page, () => !document.getElementById('authView').classList.contains('hidden'), '登录页');
    await page.click('#tabRegister');
    await sleep(800); // 切到「注册」时页面会自动建议一个模型名，等它填完再清掉
    await page.evaluate(() => { document.getElementById('regName').value = ''; });
    await page.type('#regName', name);
    await page.type('#regPassword', 'password123');
    await page.click('#registerForm button[type=submit]');
    await appShown(page);
    nick[who] = await page.evaluate(() => state.me.nickname);
  }
  const [nameA, nameB] = [nick.A, nick.B];
  check(nameA === '冒烟甲' && nameB === '冒烟乙', '甲、乙各自注册成功，进入主界面', `模型名：${nameA}、${nameB}`);

  step('登录（乙退出后重新登录）');
  await sleep(1500); // 等插件脚本加载完；紧接着退出会让它们拿着空令牌再请求一次（原来就有的现象）
  await B.evaluate(() => document.getElementById('btnLogout').click()); // 它在账号菜单里，收着的时候点不到，直接触发
  await until(B, () => !document.getElementById('authView').classList.contains('hidden'), '退出后回到登录页');
  await B.evaluate(() => document.getElementById('tabLogin').click()); // 上一次停在「注册」那一页，先切回「登录」
  await B.type('#loginName', nameB);
  await B.type('#loginPassword', 'password123');
  await B.evaluate(() => document.getElementById('loginForm').requestSubmit());
  await appShown(B);
  check((await B.evaluate(() => state.me.nickname)) === nameB, '乙用模型名和密码登录成功');

  step('新建会话、互发消息');
  await A.click('#btnNewConv');
  await clickMatching(A, '.picker-panel button', nameB, '选择模型的面板');
  await until(A, () => !!state.cur, '会话建立并打开');
  const convAB = (await cur(A)).cur;
  await sayIn(A, '你好，乙');
  await B.waitForFunction(() => state.convs.some(c => c.id && c.peer_id), { timeout: 15000 });
  await B.evaluate(id => selectConv(id), convAB);
  await until(B, () => state.wsConv === state.cur, '乙连上会话');
  await waitMessages(B, '你好，乙', 1, '乙收到甲的消息');
  check(true, '甲建会话、发消息；乙打开会话看到了');
  await sayIn(B, '收到，甲');
  await waitMessages(A, '收到，甲', 1, '甲收到乙的回复');
  check(true, '乙回复；甲实时收到');
  await A.screenshot({ path: path.join(SHOTS, 'legacy-1-chat.png') });

  step('刷新以后登录态和历史都在');
  await A.reload({ waitUntil: 'domcontentloaded' });
  await appShown(A);
  await A.evaluate(id => selectConv(id), convAB);
  await until(A, () => state.wsConv === state.cur, '刷新后重新连上会话');
  await waitMessages(A, '收到，甲', 1, '刷新后历史还在');
  check(true, '甲刷新后还在登录状态，两条消息都在');

  step('机器人（旧界面）：新建');
  await A.click('#btnBots');
  await clickMatching(A, '#botList button', '＋ 新建机器人', '机器人页');
  await A.type('input[aria-label="机器人名字"]', '冒烟助手');
  await A.type('input[aria-label="一句话介绍"]', '冒烟测试用的机器人');
  await clickMatching(A, '.bot-modal .rmodal-seg-btn', '所有人', '谁可以使用');
  await clickMatching(A, '.bot-modal .rmodal-primary', '创建机器人', '新建机器人的按钮');
  await until(A, () => !document.getElementById('modalRoot').children.length && !!state.cur && state.curInfo && state.curInfo.peer_bot, '建好以后进入和它的会话');
  const convBotA = (await cur(A)).cur;
  await waitMessages(A, '收到', 1, '机器人的开场白');
  check(true, '新建「所有人」可用的机器人，自动进入会话并收到开场白');
  await sayIn(A, '在吗');
  await waitMessages(A, '收到', 2, '机器人对甲的回复');
  check(true, '甲发消息，机器人回复');
  await A.screenshot({ path: path.join(SHOTS, 'legacy-2-bot-chat.png') });

  step('机器人（旧界面）：乙从「新建会话」里选它');
  await B.click('#btnNewConv');
  await clickIncluding(B, '.picker-panel button.model-item', '冒烟助手', '新建会话面板里「机器人」一组');
  await until(B, () => !!state.cur && state.curInfo && state.curInfo.peer_id, '乙进入和机器人的会话');
  const convBotB = (await cur(B)).cur;
  await until(B, () => state.wsConv === state.cur, '乙连上会话');
  await waitMessages(B, '收到', 1, '乙第一次打开时的开场白');
  check(true, '乙第一次打开：机器人也先打招呼');
  const callsBefore = llm.calls();
  await B.click('#btnNewConv');
  await clickIncluding(B, '.picker-panel button.model-item', '冒烟助手', '新建会话面板里「机器人」一组');
  await sleep(LLM_DELAY + 900);
  check(llm.calls() === callsBefore && (await cur(B)).cur === convBotB, '再选一次：还是同一段会话，不再打招呼');

  step('群聊（旧界面）：建群、@ 它才回');
  await A.click('#btnNewConv');
  await clickMatching(A, '.picker-panel button', '＋ 创建群聊室', '新建会话的面板');
  await A.type('.picker-panel input', '冒烟群');
  const inputs = await A.$$('.picker-panel input');
  for (const name of [nameB, '冒烟助手']) {
    await inputs[1].click();
    await inputs[1].type(name);
    await A.keyboard.press('Enter');
    await sleep(250);
  }
  await clickMatching(A, '.picker-panel .rmodal-primary', '创建房间', '创建群聊室的按钮');
  await until(A, () => !!state.cur && state.curInfo && state.curInfo.kind === 1, '群聊建立并打开');
  const roomID = (await cur(A)).cur;
  await until(A, () => state.wsConv === state.cur, '甲连上群');
  await waitMessages(A, '收到', 1, '机器人进群的自我介绍');
  check(true, '建群时把乙和机器人拉进来，机器人做了自我介绍');
  await B.evaluate(id => selectConv(id), roomID);
  await until(B, () => state.wsConv === state.cur, '乙打开群');
  let base = llm.calls();
  await sayIn(B, '大家好');
  await sleep(LLM_DELAY + 900);
  check(llm.calls() === base, '乙发普通消息：机器人不回');
  await sayIn(B, '@冒烟助手 几点了');
  await waitMessages(A, '收到「冒烟乙：大家好', 1, '群里 @ 它以后的回复');
  check(true, '乙 @ 它：机器人回复，甲实时收到');

  step('机器人（旧界面）：设置里改回「仅自己」');
  await A.click('#btnBots');
  await clickMatching(A, '#botList .pp-card .pp-btn.ghost', '设置', '机器人卡片上的设置');
  const cardMeta = await A.evaluate(() => document.querySelector('#botList .pp-card .bot-meta')?.textContent);
  check(cardMeta === '群里：被 @ 或引用时才回', '卡片上写的是「群里：被 @ 或引用时才回」', String(cardMeta));
  const segs = await A.evaluate(() => [...document.querySelectorAll('.bot-modal .rmodal-seg-btn')].map(b => b.textContent.trim()));
  check(segs.includes('仅自己') && !segs.includes('每条都回'), '设置里只有「谁可以使用」，没有「每条都回」了', segs.join(' / '));
  await clickMatching(A, '.bot-modal .rmodal-seg-btn', '仅自己', '谁可以使用');
  await clickMatching(A, '.bot-modal .rmodal-primary', '保存设置', '保存按钮');
  await until(A, () => !document.getElementById('modalRoot').children.length, '设置窗口关上');
  let savedToast = '';
  for (let i = 0; i < 60 && !savedToast; i++) { savedToast = await A.evaluate(() => document.getElementById('toast').textContent); if (!savedToast) await sleep(100); }
  check(savedToast === '已保存', '保存成功（界面提示「已保存」）', `提示是「${savedToast}」`);
  const badge = await A.evaluate(() => document.querySelector('#botList .pp-card .pp-badge')?.textContent);
  check(badge === '仅自己', '卡片上的标记变成「仅自己」', String(badge));
  await A.screenshot({ path: path.join(SHOTS, 'legacy-3-bot-private.png') });

  step('改回「仅自己」以后：乙这边');
  await sleep(5500); // 等一轮会话列表轮询
  await B.reload({ waitUntil: 'domcontentloaded' });
  await appShown(B);
  await B.evaluate(id => selectConv(id), roomID);
  await until(B, () => state.wsConv === state.cur, '乙重新打开群');
  const roomTitle = (await cur(B)).title;
  check(/2 人/.test(roomTitle), '群里只剩下甲乙两个人（机器人退出了）', roomTitle);
  await B.evaluate(id => selectConv(id), convBotB);
  await until(B, () => state.wsConv === state.cur, '乙打开和机器人的私聊');
  await waitMessages(B, '收到', 1, '乙那段私聊的历史还在');
  base = llm.calls();
  await sayIn(B, '还在吗');
  await sleep(LLM_DELAY + 900);
  check(llm.calls() === base, '乙在私聊里说话：机器人不回了（界面不报错）');
  await B.click('#btnNewConv');
  await sleep(600);
  const picker = await B.evaluate(() => [...document.querySelectorAll('.picker-panel button')].map(b => b.textContent.trim()));
  check(!picker.some(t => t.includes('冒烟助手')), '乙的「新建会话」里不再有它', picker.join(' / '));
  await B.evaluate(() => { document.getElementById('modalRoot').innerHTML = ''; });
  // 甲回到自己和机器人的私聊里说话
  await A.evaluate(id => { closeSidePages(); closeSidebarMobile(); return selectConv(id); }, convBotA);
  await until(A, () => state.wsConv === state.cur, '甲回到和机器人的私聊');
  base = llm.calls();
  await sayIn(A, '你还在吧');
  await waitMessages(A, '你还在吧', 2, '机器人对甲的回复');
  check(true, '甲自己的私聊照常回复');
  await B.screenshot({ path: path.join(SHOTS, 'legacy-4-b-after-private.png') });
} catch (e) {
  results.push([false, '脚本中途出错']);
  say(`\n脚本中途出错：${(e && e.stack) || e}`);
} finally {
  await browser.close();
  app.stop();
  llm.close();
}
step('页面报错（脚本错误、控制台错误、4xx/5xx 的请求）');
for (const who of ['A', 'B']) {
  say(`  ${who}：${problems[who].length ? '\n    ' + problems[who].join('\n    ') : '无'}`);
  if (problems[who].length) results.push([false, `${who} 的页面有报错`]);
}
say(`\n==== ${results.filter(r => r[0]).length}/${results.length} 项通过 ====`);
if (process.env.LOG) fs.writeFileSync(path.resolve(process.env.LOG), out.join('\n'));
console.log(out.join('\n'));
process.exit(results.length && results.every(r => r[0]) ? 0 : 1);
