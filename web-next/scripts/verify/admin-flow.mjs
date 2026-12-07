/**
 * 「后台」那一段验收（v2.9.0）：管理员在后台里走一遍完整的流程，顺带把主站前端跟着改的四处也验掉。
 *
 *   node scripts/verify/admin-flow.mjs        # 自己 go build、起临时服务端（没有 llm.json，机器人关闭不碍事）
 *   BIN=/path/to/chatnogpt node …             # 用现成的二进制
 *   SHOTS=/某目录 node …                      # 截图目录（默认 web-next/.tmp/shots-admin/）
 *
 * 流程：管理员登录后台 → 封禁一个账号（它登不进、令牌作废）→ 解封 → 全站停用海龟汤（普通用户的目录里没有、
 * /api/me 里也没有）→ 再启用 → 后台传两张图到只言片语的牌库（另外 58 张走接口补齐，免得开局发到的 10 张
 * 恰好不含那两张）→ 乙在聊天站点开一局只言片语：手牌全是上传的图，不再矢量 → 概览里只言片语今天 ≥1 局 →
 * 后台注销戊（手输名字确认）→ 它登录被拒、名册和搜索里消失 → 乙看到「已注销的模型」、那段私聊只读 →
 * 公告条开着时聊天界面最上面出现、注册关了登录页照实提示 → 操作记录里能翻到封禁 / 解封 / 停用 / 上传 / 注销 / 站点设置。
 *
 * 每一项都通过、并且几个窗口没有脚本错误和 4xx/5xx 请求时，退出码是 0。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { findChrome, sleep, startApp } from './common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(process.env.SHOTS || path.join(HERE, '..', '.tmp', 'shots-admin'));
fs.mkdirSync(SHOTS, { recursive: true });
const PAUSE = Number(process.env.PAUSE || 0);

const out = [];
const say = (...a) => {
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

// ---------- 服务端 ----------
process.env.APP_LOG = process.env.APP_LOG || path.join(SHOTS, 'app-stderr.log');
const app = await startApp({ binary: process.env.BIN || undefined, port: 18855 });
const BASE = app.base;
say(`服务端：${BASE}（数据目录 ${app.dir}）`);

// ---------- 假数据 ----------
const PASSWORD = 'admin-flow-password';
const users = {};
async function api(path, { method, token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  let payload = body !== undefined ? JSON.stringify(body) : undefined;
  if (form) {
    payload = form;
  } else if (payload !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const resp = await fetch(BASE + path, { method: method ?? (payload !== undefined ? 'POST' : 'GET'), headers, body: payload });
  const data = await resp.json().catch(() => ({}));
  return { status: resp.status, data };
}
async function register(username, nickname) {
  const { status, data } = await api('/api/register', { body: { username, nickname, password: PASSWORD } });
  if (status !== 200 || !data.token) throw new Error(`register ${nickname}: ${status} ${JSON.stringify(data)}`);
  users[nickname] = { nickname, username, token: data.token, id: data.user.id };
}

/** 一张最小的 png（渐变色块，验收只认「是不是这张图」，不看好不好看）。 */
function png(width, height, rgb) {
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) for (let c = 0; c < 3; c++) row[1 + x * 3 + c] = Math.max(0, Math.min(255, rgb[c] + Math.round((x / width) * 60 - 30)));
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff;
    for (const b of body) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([len, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

step('铺假数据（测试甲乙丙丁戊，全在临时目录）');
await register('flow-admin', '测试甲'); // 最早注册 = 管理员（CHATNOGPT_ADMINS 未配置）
await register('flow-yi', '测试乙');
await register('flow-bing', '测试丙');
await register('flow-ding', '测试丁');
await register('flow-wu', '测试戊');
check(!!users['测试甲']?.token && !!users['测试戊']?.token, '五个账号都注册上了');

const admin = users['测试甲'];
const room = (await api('/api/rooms', { token: admin.token, body: { title: '牌局验收群', invite: ['测试乙', '测试丙'] } })).data.conversation;
check(!!room?.id, '甲建了「牌局验收群」，把乙丙拉进来', room?.id ?? '');
const reg = await api('/api/plugins/dixit/rooms', { token: admin.token, body: { conv_id: room.id } });
check(reg.status === 200, '把这个群登记成只言片语房间（服务端同一条契约）');

// 乙和戊的私聊，戊说一句（注销以后这句话要显示成「已注销的模型」、会话变只读）
const peerWu = (await api('/api/me', { token: users['测试戊'].token })).data.user.id;
const dmWu = (await api('/api/conversations/with', { token: users['测试乙'].token, body: { peer_id: peerWu } })).data.conversation.id;
const sentWu = await api(`/api/conversations/${dmWu}/send`, { token: users['测试戊'].token, body: { content: '注销前我说过一句话' } });
check(!!dmWu && sentWu.status === 200, '乙和戊的私聊建好，戊发了一句');

// ---------- 浏览器 ----------
const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--lang=zh-CN', '--no-first-run', '--window-size=1440,900'], defaultViewport: { width: 1440, height: 900 } });
const problems = {};
const watch = (page, who) => {
  problems[who] = [];
  page.on('pageerror', e => problems[who].push(`[${stepName}] 脚本错误：${String(e).slice(0, 300)}`));
  page.on('console', m => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (text.includes('Failed to load resource') && (text.includes('/api/login') || text.includes('/api/site'))) return; // 故意的失败
    problems[who].push(`[${stepName}] 控制台错误：${text.slice(0, 300)}`);
  });
  page.on('response', r => {
    const url = r.url().replace(/^https?:\/\/[^/]+/i, '');
    const expected = url === '/api/me' || url === '/api/login' || url === '/api/site' || url === '/api/register';
    if (r.status() >= 400 && !expected) problems[who].push(`[${stepName}] HTTP ${r.status()} ${r.request().method()} ${url.slice(0, 120)}`);
  });
};
const shot = async (page, name) => {
  await page.screenshot({ path: path.join(SHOTS, name) });
  say(`  📷 ${name}`);
};
const pause = async () => PAUSE && (await sleep(PAUSE));

// ---------- ① 管理员登录后台 ----------
step('① 管理员登录后台');
// 每个账号一个独立的浏览器 context：同一 origin 的 localStorage 是共享的，不隔开就互相顶令牌
const ctxA = await browser.createBrowserContext();
const pa = await ctxA.newPage();
watch(pa, 'admin');
await pa.bringToFront();
await pa.goto(BASE + '/admin/', { waitUntil: 'networkidle0' });
await pa.type('input[placeholder*="聊天站点"]', '测试甲');
await pa.type('input[type="password"]', PASSWORD);
await pa.click('button[type="submit"]');
try {
  await pa.waitForFunction(() => document.body.innerText.includes('概览') && document.body.innerText.includes('后台管理'), { timeout: 15000 });
  check(true, '用聊天站点的账号进了后台');
} catch {
  check(false, '用聊天站点的账号进了后台', (await pa.evaluate(() => document.body.innerText.slice(0, 200))).replace(/\n/g, '|'));
}
await shot(pa, 'admin-01-overview.png');
await pause();

// 非管理员进不去：丙在自己的 context 里登录（普通账号），打开后台要被请回登录页
step('② 不是管理员进不去');
const ctxP = await browser.createBrowserContext();
const pp = await ctxP.newPage();
watch(pp, 'outsider');
await pp.bringToFront();
await pp.goto(BASE + '/admin/', { waitUntil: 'networkidle0' });
await pp.type('input[placeholder*="聊天站点"]', '测试丙');
await pp.type('input[type="password"]', PASSWORD);
await pp.click('button[type="submit"]');
await sleep(1200);
const outsider = await pp.evaluate(() => document.body.innerText.includes('进入后台') && !document.body.innerText.includes('操作记录'));
check(outsider, '丙登进去了，但看到的是登录页（后台不收非管理员）');
await pp.close();

// ---------- ③ 封禁 / 解封 ----------
step('③ 封禁一个账号，它登不进；解封恢复');
const nav = async (page, label) => {
  await page.bringToFront();
  await page.evaluate(l => {
    const item = [...document.querySelectorAll('.ant-menu-item')].find(el => el.textContent.includes(l));
    if (item) item.click();
    else location.hash = '#/' + ({ 账号: 'accounts', 插件: 'plugins', 素材库: 'assets', 站点设置: 'site', 操作记录: 'ops', 概览: 'overview' })[l];
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  }, label);
  await sleep(700);
};
await nav(pa, '账号');
const clickRowBtn = async (page, nickname, label) => {
  await page.bringToFront();
  return page.evaluate((nick, lbl) => {
    const row = [...document.querySelectorAll('.ant-table-row')].find(el => el.textContent.includes(nick));
    if (!row) return 'no-row';
    const btn = [...row.querySelectorAll('button')].find(b => b.textContent.trim() === lbl);
    if (!btn) return 'no-btn';
    btn.click();
    return 'ok';
  }, nickname, label);
};
// Popconfirm 的确认：等一个「看得见」的弹层出来再点确定，点完等它消失。
// （不这样写的话，上一个弹层关掉以后 antd 还留着隐藏的容器，第二次会点到旧的确认按钮上。）
const confirmPop = async page => {
  await page.bringToFront();
  await page.waitForFunction(() => [...document.querySelectorAll('.ant-popconfirm')].some(p => p.offsetParent !== null && p.querySelector('.ant-btn-primary')), { timeout: 6000 });
  await page.evaluate(() => {
    [...document.querySelectorAll('.ant-popconfirm')].find(p => p.offsetParent !== null && p.querySelector('.ant-btn-primary')).querySelector('.ant-btn-primary').click();
  });
  await page.waitForFunction(() => ![...document.querySelectorAll('.ant-popconfirm')].some(p => p.offsetParent !== null), { timeout: 6000 });
};
if ((await clickRowBtn(pa, '测试丁', '封禁')) !== 'ok') check(false, '点了「封禁」');
await confirmPop(pa);
await pa.waitForFunction(() => document.body.innerText.includes('封禁中'), { timeout: 8000 }).catch(() => {});
check(await pa.evaluate(() => [...document.querySelectorAll('.ant-table-row')].some(r => r.textContent.includes('测试丁') && r.textContent.includes('封禁中'))), '后台列表里测试丁标着「封禁中」');

const dingLogin = await api('/api/login', { body: { name: '测试丁', password: PASSWORD } });
check(dingLogin.status === 400 && String(dingLogin.data.error ?? '').includes('封禁'), '丁的登录被拒，说明是封禁', `status=${dingLogin.status} ${dingLogin.data.error ?? ''}`);
const dingMe = await api('/api/me', { token: users['测试丁'].token });
check(dingMe.status === 401, '丁的旧令牌已经失效（/api/me 401）');

if ((await clickRowBtn(pa, '测试丁', '解封')) !== 'ok') check(false, '点了「解封」');
await confirmPop(pa);
await pa.waitForFunction(() => ![...document.querySelectorAll('.ant-table-row')].some(r => r.textContent.includes('测试丁') && r.textContent.includes('封禁中')), { timeout: 8000 }).catch(() => {});
check(await pa.evaluate(() => ![...document.querySelectorAll('.ant-table-row')].some(r => r.textContent.includes('测试丁') && r.textContent.includes('封禁中'))), '后台列表里「封禁中」没有了');
const dingLogin2 = await api('/api/login', { body: { name: '测试丁', password: PASSWORD } });
check(dingLogin2.status === 200 && !!dingLogin2.data.token, '解封以后丁能登录了');
await pause();

// ---------- ④ 全站停用一个插件 ----------
step('④ 全站停用海龟汤，普通用户的目录里没有了');
await nav(pa, '插件');
const toggled = await pa.bringToFront().then(() =>
  pa.evaluate(() => {
    const card = [...document.querySelectorAll('.ant-card')].find(el => el.textContent.includes('海龟汤'));
    if (!card) return 'no-card';
    const sw = card.querySelector('.ant-switch');
    if (!sw) return 'no-switch';
    sw.click();
    return 'ok';
  }),
);
check(toggled === 'ok', '在插件页把海龟汤的开关关掉', toggled);
await pa.waitForFunction(() => [...document.querySelectorAll('.ant-card')].some(el => el.textContent.includes('海龟汤') && el.textContent.includes('全站停用')), { timeout: 8000 }).catch(() => {});
check(await pa.evaluate(() => [...document.querySelectorAll('.ant-card')].some(el => el.textContent.includes('海龟汤') && el.textContent.includes('全站停用'))), '卡片上标着「全站停用」');

const bingPlugins = await api('/api/plugins', { token: users['测试丙'].token });
check(!(bingPlugins.data.plugins ?? []).some(p => p.name === 'turtle-soup'), '丙的插件目录里没有海龟汤了');
const bingMe = await api('/api/me', { token: users['测试丙'].token });
check(!(bingMe.data.plugins ?? []).includes('turtle-soup'), '丙的 /api/me 清单里也没有');
const bingSoup = await api('/api/plugins/turtle-soup', { token: users['测试丙'].token, body: {} });
check(bingSoup.status === 403, '海龟汤的接口对普通用户一律 403', `status=${bingSoup.status}`);
const adminSoup = await api('/api/plugins/turtle-soup', { token: admin.token, body: {} });
check(adminSoup.status === 403, '管理员也一样 403（停用不认人）');

// 启用回来（后面乙还要在聊天站点玩只言片语，海龟汤不影响；这里恢复原状）
await pa.bringToFront();
await pa.evaluate(() => {
  const card = [...document.querySelectorAll('.ant-card')].find(el => el.textContent.includes('海龟汤'));
  card.querySelector('.ant-switch').click();
});
await sleep(800);
const bingPlugins2 = await api('/api/plugins', { token: users['测试丙'].token });
check((bingPlugins2.data.plugins ?? []).some(p => p.name === 'turtle-soup'), '再启用：丙的目录里海龟汤回来了');
await pause();

// ---------- ⑤ 上传两张图到只言片语的牌库 ----------
step('⑤ 后台上传两张图到只言片语的牌库');
const img1 = png(320, 440, [66, 133, 244]);
const img2 = png(320, 440, [219, 68, 55]);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cngp-admin-flow-'));
const f1 = path.join(tmp, 'deck-ui-1.png');
const f2 = path.join(tmp, 'deck-ui-2.png');
fs.writeFileSync(f1, img1);
fs.writeFileSync(f2, img2);
await nav(pa, '素材库');
await pa.bringToFront();
await pa.waitForFunction(() => !!document.querySelector('input[type=file]'), { timeout: 8000 }).catch(() => {});
// 素材库进来自动选第一个有槽位的插件（只言片语 / 牌库）
check(await pa.evaluate(() => document.body.innerText.includes('只言片语') && document.body.innerText.includes('牌库')), '素材库自动选中「只言片语 / 牌库」');
// 每次传之前重新抓输入框：第一张卡片出现后页面重画过，旧的元素句柄会失效
const uploadAsset = async file => {
  const before = await pa.evaluate(() => document.querySelectorAll('.ant-card-cover').length);
  const input = await pa.$('input[type=file][accept^="image"]');
  await input.uploadFile(file);
  await pa.waitForFunction(n => document.querySelectorAll('.ant-card-cover').length > n, { timeout: 15000 }, before).catch(() => {});
};
await uploadAsset(f1);
await uploadAsset(f2);
const cardCount = await pa.evaluate(() => document.querySelectorAll('.ant-card-cover').length);
check(cardCount === 2, '页面上出现两张素材卡', `count=${cardCount}`);
await shot(pa, 'admin-02-assets.png');

const assetList = await api('/api/admin/assets?plugin=dixit', { token: admin.token });
const assets = assetList.data.assets ?? [];
check(assets.length === 2, '接口的清单里也是两张', `count=${assets.length}`);
const file1 = await fetch(`${BASE}/api/admin/assets/${assets.find(a => a.sort === 0)?.id}/file`, { headers: { Authorization: 'Bearer ' + admin.token } });
const file2 = await fetch(`${BASE}/api/admin/assets/${assets.find(a => a.sort === 1)?.id}/file`, { headers: { Authorization: 'Bearer ' + admin.token } });
const got1 = Buffer.from(await file1.arrayBuffer());
const got2 = Buffer.from(await file2.arrayBuffer());
check(got1.equals(img1) && got2.equals(img2), '第 1、2 张牌的图就是刚传的那两份字节');

// 中途先核一遍操作记录（只有封禁 / 解封 / 停用 / 启用 / 上传这几件，都在第一页）；
// 等下还有 58 张补传的记录会把它顶到后面，最终核对走接口翻全量。
step('⑤b 中途核对操作记录（界面第一页就能看到这几件）');
await nav(pa, '操作记录');
await pa.bringToFront();
await sleep(600);
const midOps = await pa.evaluate(() => document.body.innerText);
const midList = (await api('/api/admin/ops?limit=30', { token: admin.token })).data.ops ?? [];
check(midList.some(o => o.action === 'ban' && o.target?.includes('测试丁') && o.detail?.includes('解封')), '记录：解封测试丁（连同封禁）', `ops=${midList.length}`);
check(midList.filter(o => o.action === 'plugin_toggle').length >= 2, '记录：全站停用 + 再启用海龟汤');
check(midList.filter(o => o.action === 'asset_upload').length >= 2, '记录：上传素材两条');
check(midOps.includes('测试丁') && midOps.includes('上传素材'), '操作记录页（界面）能看到这些');
await nav(pa, '素材库');
await sleep(600);

// 其余 58 张走接口补齐：不补的话开局发到的 10 张手里恰好有第 1、2 张的概率只有 2.5%，这一步没法确定性地验
for (let i = 3; i <= 60; i++) {
  const form = new FormData();
  form.append('plugin', 'dixit');
  form.append('slot', 'deck');
  form.append('file', new Blob([png(320, 440, [(i * 37) % 255, (i * 53) % 255, (i * 71) % 255])]), `card-${i}.png`);
  const r = await api('/api/admin/assets', { token: admin.token, method: 'POST', form });
  if (r.status !== 200) {
    check(false, `第 ${i} 张补传失败`);
    break;
  }
}
const deckList = await api('/api/plugins/dixit/deck', { token: users['测试乙'].token });
check((deckList.data.cards ?? []).length === 60, '牌库清单：60 个牌号都有图（乙自己也能看到清单）');
await pause();

// ---------- ⑥ 开一局：手牌全是上传的图 ----------
step('⑥ 乙在聊天站点开一局只言片语：手牌显示上传的图');
const ctxB = await browser.createBrowserContext();
const pb = await ctxB.newPage();
watch(pb, 'chat');
await pb.bringToFront();
await pb.goto(BASE + '/', { waitUntil: 'networkidle0' });
await pb.type('input[autocomplete="username"]', '测试乙');
await pb.type('input[type="password"]', PASSWORD);
await pb.click('.cx-auth-submit');
try {
  await pb.waitForFunction(() => !!document.querySelector('.cx-shell'), { timeout: 20000 });
  check(true, '乙登录进了聊天站点');
} catch {
  check(false, '乙登录进了聊天站点', (await pb.evaluate(() => document.body.innerText.slice(0, 200))).replace(/\n/g, '|'));
}
await sleep(1200); // 会话列表进来
await pb.bringToFront();
await pb.evaluate(title => {
  const row = [...document.querySelectorAll('.cx-conv-name')].find(el => el.textContent.includes(title));
  (row?.closest('.cx-conv-label') ?? row)?.click();
}, '牌局验收群');
await sleep(1500);
try {
  await pb.waitForFunction(() => !!document.querySelector('#dixitPanel'), { timeout: 15000 });
  check(true, '群打开以后只言片语的面板出来了');
} catch {
  check(false, '群打开以后只言片语的面板出来了');
}
await pb.bringToFront();
const startClicked = await pb.evaluate(() => {
  const b = [...document.querySelectorAll('#dixitPanel button')].find(x => x.textContent.includes('开始游戏'));
  if (!b || b.disabled) return 'no-btn';
  b.click();
  return 'ok';
});
check(startClicked === 'ok', '点了「开始游戏」（甲乙丙三个真人）', startClicked);
try {
  await pb.waitForFunction(() => document.querySelectorAll('#dixitPanel .dx-hand-card').length > 0, { timeout: 15000 });
  check(true, '手牌发下来了');
} catch {
  check(false, '手牌发下来了');
}
await sleep(1500); // 等牌图取完（取完面板会自己重画）
await pb.bringToFront();
const hand = await pb.evaluate(() =>
  [...document.querySelectorAll('#dixitPanel .dx-hand-card')].map(c => {
    const img = c.querySelector('img');
    const svg = c.querySelector('svg');
    return img ? { kind: 'img', alt: img.getAttribute('alt') ?? '', data: img.src.startsWith('data:image/') } : svg ? { kind: 'svg' } : { kind: 'other' };
  }),
);
check(hand.length === 10, '乙的手牌是 10 张', `count=${hand.length}`);
check(hand.every(c => c.kind === 'img' && c.data), '每一张都是上传的图（data: 开头），不再是矢量卡面', hand.filter(c => c.kind !== 'img').map(c => c.kind).join(',') || '全部 img');
const altOf12 = hand.find(c => c.kind === 'img' && /牌 (1|2)$/.test(c.alt));
if (altOf12) {
  const n = Number(altOf12.alt.replace('牌 ', ''));
  const src = await pb.evaluate(n => document.querySelector(`#dixitPanel .dx-hand-card img[alt="牌 ${n}"]`).src.slice(0, 64), n);
  check(src.startsWith('data:image/'), `正巧发到第 ${n} 张：它显示的就是上传的那张`);
} else {
  say('  （这一局的手牌里没有第 1、2 张——它们显示成图这件事已经由「全部 10 张都是 img」和清单 60 张证明了）');
}
await shot(pb, 'admin-03-dixit-hand.png');

const overview = await api('/api/admin/overview', { token: admin.token });
const dixitPlays = (overview.data.plugin_plays ?? []).find(p => p.name === 'dixit')?.plays ?? 0;
check(dixitPlays >= 1, '概览里只言片语今天 ≥1 局（一局开始记一次用量）', `plays=${dixitPlays}`);
await pause();

// ---------- ⑦ 注销一个账号 ----------
step('⑦ 后台注销测试戊（手输名字确认）');
await nav(pa, '账号');
if ((await clickRowBtn(pa, '测试戊', '注销')) !== 'ok') check(false, '点了「注销」');
await pa.bringToFront();
await pa.waitForFunction(() => !!document.querySelector('.ant-modal input'), { timeout: 5000 }).catch(() => {});
const okDisabled = await pa.evaluate(() => document.querySelector('.ant-modal .ant-btn-dangerous')?.disabled ?? true);
check(okDisabled === true, '不输名字时「确认注销」是灰的');
await pa.type('.ant-modal input', '测试戊');
await sleep(200);
check(await pa.evaluate(() => document.querySelector('.ant-modal .ant-btn-dangerous')?.disabled === false), '名字对上了才放开');
await shot(pa, 'admin-04-deactivate.png');
await pa.evaluate(() => document.querySelector('.ant-modal .ant-btn-dangerous').click());
try {
  await pa.waitForFunction(() => [...document.querySelectorAll('.ant-table-row')].some(r => r.textContent.includes('测试戊') && r.textContent.includes('已注销')), { timeout: 8000 });
  check(true, '后台列表里测试戊标着「已注销」');
} catch {
  check(false, '后台列表里测试戊标着「已注销」', (await pa.evaluate(() => document.body.innerText.slice(0, 200))).replace(/\n/g, '|'));
}

const wuLogin = await api('/api/login', { body: { name: '测试戊', password: PASSWORD } });
check(wuLogin.status === 400 && String(wuLogin.data.error ?? '').includes('注销'), '戊的登录被拒，说明是注销');
const roster = await api('/api/models', { token: users['测试丙'].token });
check(!(roster.data.models ?? []).some(m => m.name === '测试戊'), '名册里没有戊了');
const search = await api('/api/users?q=' + encodeURIComponent('测试戊'), { token: users['测试丙'].token });
check((search.data.users ?? []).length === 0, '搜索也搜不到');

// ---------- ⑧ 乙眼里的已注销：历史显示「已注销的模型」、私聊只读 ----------
step('⑧ 乙眼里的戊：历史显示「已注销的模型」，那段私聊只读');
await pb.bringToFront();
await pb.reload({ waitUntil: 'networkidle0' });
await sleep(1500);
const hasTag = await pb.evaluate(() => [...document.querySelectorAll('.cx-conv-line')].some(el => el.textContent.includes('已注销')));
check(hasTag, '侧栏里那段私聊的名字旁标着「已注销」');
await pb.evaluate(() => {
  const row = [...document.querySelectorAll('.cx-conv-line')].find(el => el.textContent.includes('已注销'));
  row?.click();
});
await sleep(1500);
const goneName = await pb.evaluate(() => document.body.innerText.includes('已注销的模型'));
check(goneName, '历史里戊那句话的发送者显示成「已注销的模型」');
const placeholder = await pb.evaluate(() => document.querySelector('.cx-composer textarea, .cx-composer [role="textbox"]')?.getAttribute('placeholder') ?? document.body.innerText.slice(0, 100));
check(String(placeholder).includes('只读'), '输入框的占位写着只读', String(placeholder).slice(0, 40));
const sendBlocked = await pb.evaluate(() => {
  const box = document.querySelector('.cx-composer textarea, .cx-composer [role="textbox"]');
  if (!box) return 'no-box';
  box.focus();
  document.execCommand('insertText', false, '还想说一句');
  return 'typed';
});
await sleep(400);
const notSent = await pb.evaluate(() => {
  const box = document.querySelector('.cx-composer textarea, .cx-composer [role="textbox"]');
  const btn = [...document.querySelectorAll('.cx-composer button')].find(b => !b.disabled && b.getAttribute('aria-label'));
  return { value: box ? box.value : '', anyEnabledSend: !!btn };
});
check(sendBlocked === 'typed' && !notSent.anyEnabledSend, '发送被拦住了（输入框置灰，没有能点的发送）');
await shot(pb, 'admin-05-readonly.png');
await pause();

// ---------- ⑨ 公告条和注册关闭 ----------
step('⑨ 公告条出现在聊天界面最上面；注册关了登录页照实提示');
await nav(pa, '站点设置');
await pa.bringToFront();
await pa.evaluate(() => {
  const ta = document.querySelector('textarea');
  if (ta) {
    ta.focus();
    document.execCommand('selectall');
    document.execCommand('insertText', false, '后台验收：这条公告会出现在聊天界面最上面。');
  }
});
await pa.evaluate(() => {
  const switches = [...document.querySelectorAll('.ant-switch')];
  switches[0]?.click(); // 注册：开 → 关
  switches[1]?.click(); // 公告：关 → 开
});
await sleep(300);
await pa.evaluate(() => {
  const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '保存设置');
  btn?.click();
});
await sleep(800);
const site = await api('/api/site');
check(site.data.register_open === false && site.data.announcement?.on === true && String(site.data.announcement?.text ?? '').includes('公告'), '/api/site：注册关着、公告开着');

await pb.bringToFront();
await pb.reload({ waitUntil: 'networkidle0' });
await sleep(1500);
check(await pb.evaluate(() => !!document.querySelector('.cx-announce') && document.querySelector('.cx-announce').textContent.includes('公告')), '聊天界面最上面出现了公告条');
const barTop = await pb.evaluate(() => {
  const bar = document.querySelector('.cx-announce');
  return bar ? Math.round(bar.getBoundingClientRect().top + window.scrollY) : -1;
});
check(barTop === 0, '公告条就贴在最上面', `top=${barTop}`);
await pb.evaluate(() => localStorage.clear());
await pb.reload({ waitUntil: 'networkidle0' });
await sleep(800);
check(await pb.evaluate(() => document.body.innerText.includes('注册（已关闭）')), '登录页的注册页签写着「注册（已关闭）」');
await pb.evaluate(() => {
  const opt = [...document.querySelectorAll('.ant-segmented-item')].find(el => el.textContent.includes('注册'));
  opt?.click();
});
await sleep(400);
check(await pb.evaluate(() => [...document.querySelectorAll('button')].some(b => b.textContent.includes('注册已关闭') && b.disabled)), '注册的按钮禁用，写着「注册已关闭」');
await shot(pb, 'admin-06-register-closed.png');
await pause();

// ---------- ⑩ 操作记录 ----------
step('⑩ 操作记录里能看到这几件事');
await nav(pa, '操作记录');
await pa.bringToFront();
await sleep(600);
const opsText = await pa.evaluate(() => document.body.innerText);
const ops = await api('/api/admin/ops?limit=200', { token: admin.token });
const list = ops.data.ops ?? [];
const has = (action, target) => list.some(o => o.action === action && (!target || (o.target ?? '').includes(target)));
check(has('ban', '测试丁') && list.some(o => o.action === 'ban' && o.detail?.includes('解封')), '记录：封禁和解封测试丁');
check(has('plugin_toggle', 'turtle-soup'), '记录：全站停用海龟汤');
check(list.filter(o => o.action === 'asset_upload').length >= 60, '记录：上传素材（界面上两张 + 补齐的 58 张）', `count=${list.filter(o => o.action === 'asset_upload').length}`);
check(has('deactivate', '测试戊'), '记录：注销测试戊');
check(has('site_settings'), '记录：站点设置');
check(list.every(o => o.admin_name === '测试甲'), '每一条都记着管理员是谁');
// 界面上（第一页，最新的在前）能看到最近那几条：注销和站点设置
check(opsText.includes('测试戊') && opsText.includes('站点设置'), '后台的操作记录页能看到最近这几条（界面核对）');
await shot(pa, 'admin-07-ops.png');

// ---------- 收尾 ----------
await browser.close();
const bad = Object.entries(problems).filter(([, list]) => list.length);
for (const [who, list] of bad) for (const line of list) say(`⚠ ${who}: ${line}`);
const failed = results.filter(([ok]) => !ok);
say('');
say(`—— 后台验收：${results.length - failed.length}/${results.length} 项通过${failed.length ? '，失败 ' + failed.length + ' 项' : ''} ——`);
for (const [, what, where] of failed) say(`  ✗ ${what}  （${where}）`);
app.stop();
process.exit(failed.length || bad.length ? 1 : 0);
