/**
 * 后端接口逐条走一遍：第 2 步前半补的那些接口（会话列表带最后一条消息、置顶、谁正在输入、
 * 机器人头像、一段主对话、开场白、改回「私人」、群里的触发、模型显示名）。
 *
 *   node scripts/verify/api-walk.mjs            # 先 go build，再起假模型和临时服务端，跑完打印每一步的请求和响应
 *   BIN=/path/to/chatnogpt node scripts/verify/api-walk.mjs
 *
 * 全是 HTTP 和 WebSocket 请求，不开浏览器；最后一步都通过时退出码是 0。
 * 临时数据目录和构建出来的二进制在系统临时目录里，跑完就删。
 */
import fs from 'node:fs';
import path from 'node:path';
import { startApp, startFakeLLM } from './common.mjs';

const LLM_DELAY = 3000; // 假模型「生成」要多久：够看清「处理中」的中间状态
const LOG = process.env.LOG || ''; // 写了就把输出也写进这个文件
const out = [];
const say = (...a) => out.push(a.join(' '));
const cut = (s, n = 700) => (s.length > n ? s.slice(0, n) + '…' : s);
const results = [];
const check = (ok, what) => { results.push([ok, what]); say(`    ${ok ? '✓' : '✗'} ${ok ? '' : '  <—— 没通过'}`); };

const llm = await startFakeLLM({
  delay: LLM_DELAY,
  reply: body => {
    const last = [...(body.messages || [])].reverse().find(m => m.role === 'user');
    const said = (last?.content || '').replace(/\s+/g, ' ').slice(0, 24);
    return `（假模型）收到：「${said}」`;
  },
});
const app = await startApp({ binary: process.env.BIN || undefined, llm, displayName: 'GLM-5.3（演示）', port: 18851 });
const BASE = app.base;
const cleanup = () => { app.stop(); llm.close(); };

async function api(method, p, token, body, show = true) {
  const res = await fetch(BASE + p, {
    method,
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (show) say(`    ${method} ${p}${body !== undefined ? '  ' + cut(JSON.stringify(body), 200) : ''}\n      → ${res.status} ${cut(text)}`);
  return { status: res.status, json };
}
const step = title => say(`\n■ ${title}`);
const convRow = async (token, id) => ((await api('GET', '/api/conversations', token)).json.conversations || []).find(c => c.id === id);
const shown = c => c && JSON.stringify({ title: c.title, last_ts: c.last_ts, last_msg_id: c.last_msg_id, last_sender_id: c.last_sender_id, last_preview: c.last_preview, last_image_id: c.last_image_id, pinned_at: c.pinned_at, typing_ids: c.typing_ids, member_count: c.member_count, peer_id: c.peer_id });
const botMsgs = async (token, id, botID) => ((await api('GET', `/api/conversations/${id}/messages`, token, undefined, false)).json.messages || []).filter(m => m.sender_id === botID);
const waitBotMsgs = async (token, id, botID, n) => {
  for (let i = 0; i < 200; i++) { if ((await botMsgs(token, id, botID)).length >= n) return true; await new Promise(r => setTimeout(r, 100)); }
  return false;
};
const wsTyping = (convID, token) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws?conv=${convID}&token=${token}`);
  ws.onopen = () => { ws.send(JSON.stringify({ type: 'typing' })); setTimeout(() => { ws.close(); resolve(); }, 300); };
  ws.onerror = () => reject(new Error('websocket error'));
});
const tinyWebP = () => { const b = Buffer.alloc(26); b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(18, 4); b.write('WEBPVP8L', 8, 'ascii'); b.writeUInt32LE(5, 16); b[20] = 0x2f; return b; };
async function upload(token, buf) {
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'avatar.webp');
  const res = await fetch(BASE + '/api/images', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: fd });
  return { status: res.status, json: await res.json() };
}

try {
  step('准备：注册甲、乙两个账号');
  const a = await api('POST', '/api/register', '', { username: 'walk-a', nickname: '甲', password: 'password123' });
  const b = await api('POST', '/api/register', '', { username: 'walk-b', nickname: '乙', password: 'password123' });
  const [tokA, uidA, tokB, uidB] = [a.json.token, a.json.user.id, b.json.token, b.json.user.id];

  step('1 会话列表带最后一条消息');
  const ab = (await api('POST', '/api/conversations/with', tokA, { peer_id: uidB })).json.conversation.id;
  say(`    乙的列表里这一行（还没有消息）：${shown(await convRow(tokB, ab))}`);
  check(!('last_msg_id' in (await convRow(tokB, ab))), '没有消息时没有 last_* 字段');
  await api('POST', `/api/conversations/${ab}/send`, tokA, { content: '  第一行\n第二行\t\t有   空格  ', client_msg_id: 'w1' });
  say(`    甲发了一条文字以后，乙看到的：${shown(await convRow(tokB, ab))}`);
  let row = await convRow(tokB, ab);
  check(row.last_sender_id === uidA && row.last_preview === '第一行 第二行 有 空格' && row.last_msg_id, '文字消息：last_sender_id 是甲，预览压成一行');
  const up = await upload(tokB, tinyWebP());
  say(`    乙上传图片：POST /api/images → ${up.status} ${JSON.stringify(up.json)}`);
  await api('POST', `/api/conversations/${ab}/send`, tokB, { image_id: up.json.id, client_msg_id: 'w2' });
  row = await convRow(tokA, ab);
  say(`    只发图片：${shown(row)}`);
  check(row.last_preview === '[图片]' && row.last_image_id === up.json.id, '图片消息是「[图片]」，带 last_image_id');
  const withCap = (await api('POST', `/api/conversations/${ab}/send`, tokB, { image_id: up.json.id, content: '看这个', client_msg_id: 'w3' })).json.message;
  row = await convRow(tokA, ab);
  say(`    图片带文字：${shown(row)}`);
  check(row.last_preview === '[图片] 看这个', '图片带文字是「[图片] 文字」');
  await api('DELETE', `/api/conversations/${ab}/messages/${withCap.id}`, tokB);
  row = await convRow(tokA, ab);
  say(`    乙把最后一条撤回：${shown(row)}`);
  check(row.last_preview === '消息已撤回' && !row.last_image_id, '撤回的消息是占位的「消息已撤回」');
  await api('POST', `/api/conversations/${ab}/send`, tokA, { content: '长'.repeat(120), client_msg_id: 'w4' });
  row = await convRow(tokA, ab);
  say(`    120 个字的消息：预览 ${row.last_preview.length} 个字，结尾是「${row.last_preview.slice(-1)}」`);
  check(row.last_preview.length === 81, '预览截到 80 个字加省略号');

  step('3 置顶（按账号记，置顶的排最前面）');
  const empty = (await api('POST', '/api/conversations', tokA, { title: '空会话' })).json.conversation.id;
  const order = async tok => (await api('GET', '/api/conversations', tok, undefined, false)).json.conversations.map(c => c.title).join(' , ');
  say(`    甲的列表：${await order(tokA)}`);
  await api('PUT', `/api/conversations/${empty}/pin`, tokA);
  say(`    置顶「空会话」以后：${await order(tokA)}；这一行 = ${shown(await convRow(tokA, empty))}`);
  check((await order(tokA)).startsWith('空会话') && (await convRow(tokA, empty)).pinned_at > 0, '置顶的排到最前面，带 pinned_at');
  check((await convRow(tokB, ab)).pinned_at === undefined, '乙那边看不到甲的置顶');
  await api('DELETE', `/api/conversations/${empty}/pin`, tokA);
  say(`    取消置顶以后：${await order(tokA)}`);
  check(!(await order(tokA)).startsWith('空会话'), '取消后回到按时间排');

  step('4 机器人头像；9 模型显示名');
  const created = await api('POST', '/api/bots', tokA, { name: '小助手', bio: '什么都会一点', avatar_preset: 3, public: true });
  const bot = created.json.bot, botID = bot.id, dmA = created.json.conversation.id;
  check(bot.avatar_preset === 3 && bot.avatar_image === '' && bot.model_name === 'GLM-5.3（演示）', '创建时选了预设形象 3；model_name 来自 llm.json 的 display_name');
  check(!JSON.stringify(created.json).includes('fake-model-id'), '响应里没有真正的模型名');
  const bad = await api('POST', '/api/bots', tokA, { name: '坏形象', avatar_preset: 13 });
  check(bad.status === 400, '形象编号 13 被拒绝');
  const listB = await api('GET', '/api/bots', tokB);
  say(`    乙看 /api/bots：${cut(JSON.stringify(listB.json.bots), 500)}`);
  const img = await upload(tokA, tinyWebP());
  const patched = await api('PATCH', `/api/bots/${botID}`, tokA, { avatar_image: img.json.id });
  check(patched.json.bot.avatar_image === img.json.id && patched.json.bot.avatar_preset === 0, '换成上传的图片以后，形象编号清掉');
  const asB = await fetch(`${BASE}/api/images/${img.json.id}`, { headers: { Authorization: 'Bearer ' + tokB } });
  const anon = await fetch(`${BASE}/api/images/${img.json.id}`);
  say(`    读头像图片：乙 → ${asB.status} ${asB.headers.get('content-type')}，Cache-Control: ${asB.headers.get('cache-control')}；没登录 → ${anon.status}`);
  check(asB.status === 200 && asB.headers.get('cache-control') === 'private, max-age=86400' && anon.status === 401, '能用这个机器人的人（乙）能读它的头像，可以缓存一天；没登录不行');
  await api('PATCH', `/api/bots/${botID}`, tokA, { avatar_preset: 5 });
  const models = await api('GET', '/api/models', tokB);
  say(`    乙的模型选择器里：${cut(JSON.stringify(models.json.models.find(m => m.id === botID)), 300)}`);
  const users = await api('GET', '/api/users?q=小助手', tokB);
  say(`    乙搜成员：${cut(JSON.stringify(users.json.users), 300)}`);
  check(models.json.models.find(m => m.id === botID).avatar_preset === 5 && users.json.users[0].avatar_preset === 5, '换成预设形象 5 以后各处都带着');

  step('5 一段主对话；6 谁第一次打开都打招呼');
  const n1 = await api('POST', '/api/conversations/new', tokB, { peer_id: botID });
  const n2 = await api('POST', '/api/conversations/new', tokB, { peer_id: botID });
  const w1 = await api('POST', '/api/conversations/with', tokB, { peer_id: botID });
  check(n1.json.conversation.id === n2.json.conversation.id && n1.json.conversation.id === w1.json.conversation.id, '乙对机器人点两次「新建会话」、再 /with：都是同一段');
  const dmB = n1.json.conversation.id;
  const h1 = await api('POST', '/api/conversations/new', tokB, { peer_id: uidA });
  const h2 = await api('POST', '/api/conversations/new', tokB, { peer_id: uidA });
  check(h1.json.conversation.id !== h2.json.conversation.id, '对方是真人时照旧每点一次多一段');
  const greeted = await waitBotMsgs(tokB, dmB, botID, 1);
  say(`    （等了 ${LLM_DELAY / 1000} 秒多）乙这段私聊里机器人的消息：${cut(JSON.stringify(await botMsgs(tokB, dmB, botID)), 400)}`);
  check(greeted, '乙第一次打开，机器人先开口打招呼');
  const before = llm.calls();
  await api('GET', `/api/conversations/${dmB}`, tokB);
  await api('POST', '/api/conversations/new', tokB, { peer_id: botID });
  await new Promise(r => setTimeout(r, LLM_DELAY + 800));
  check(llm.calls() === before && (await botMsgs(tokB, dmB, botID)).length === 1, '再打开一次：不重复打招呼');

  step('2 谁正在输入（会话列表里带 typing_ids）');
  say(`    之前：乙看到的 AB 会话 = ${JSON.stringify((await convRow(tokB, ab)).typing_ids)}`);
  await wsTyping(ab, tokA);
  const typingB = await convRow(tokB, ab), typingA = await convRow(tokA, ab);
  say(`    甲在 AB 会话里输入（WebSocket 发 typing）以后：乙看到 typing_ids = ${JSON.stringify(typingB.typing_ids)}；甲自己看到 ${JSON.stringify(typingA.typing_ids)}`);
  check(JSON.stringify(typingB.typing_ids) === JSON.stringify([uidA]) && typingA.typing_ids === undefined, '别人看得见，自己看不见自己');
  await new Promise(r => setTimeout(r, 5500));
  check((await convRow(tokB, ab)).typing_ids === undefined, '5 秒半没有再发 typing：自动消失');
  await api('POST', `/api/conversations/${dmB}/send`, tokB, { content: '帮我起个名字', client_msg_id: 'b1' });
  const busy = await convRow(tokB, dmB);
  say(`    乙给机器人发了一条消息，模型还在生成（假模型要 ${LLM_DELAY / 1000} 秒）：typing_ids = ${JSON.stringify(busy.typing_ids)}（机器人 id 是 ${botID}）`);
  check(JSON.stringify(busy.typing_ids) === JSON.stringify([botID]), '机器人生成回答的这段时间在 typing_ids 里');
  await waitBotMsgs(tokB, dmB, botID, 2);
  check((await convRow(tokB, dmB)).typing_ids === undefined, '回复发出以后就不在了');

  step('8 群里被 @ 或被引用才回（没有「每条都回」了）');
  const room = await api('POST', '/api/rooms', tokA, { title: '验收群', invite: ['乙', '小助手'] });
  const roomID = room.json.conversation.id;
  await waitBotMsgs(tokB, roomID, botID, 1);
  say(`    建群后机器人的自我介绍：${cut(JSON.stringify(await botMsgs(tokB, roomID, botID)), 300)}`);
  let calls = llm.calls();
  await api('POST', `/api/conversations/${roomID}/send`, tokB, { content: '大家好', client_msg_id: 'r1' });
  await new Promise(r => setTimeout(r, LLM_DELAY + 600));
  check(llm.calls() === calls, '普通消息：不回');
  await api('POST', `/api/conversations/${roomID}/send`, tokB, { content: '@小助手 几点了', client_msg_id: 'r2' });
  await waitBotMsgs(tokB, roomID, botID, 2);
  say(`    @ 它以后机器人的消息：${cut(JSON.stringify(await botMsgs(tokB, roomID, botID)), 400)}`);
  check(llm.calls() === calls + 1, '@ 它：回了一次');
  const stale = await api('PATCH', `/api/bots/${botID}`, tokA, { bio: '什么都会一点', reply_all: true });
  calls = llm.calls();
  await api('POST', `/api/conversations/${roomID}/send`, tokB, { content: '随便聊聊', client_msg_id: 'r3' });
  await new Promise(r => setTimeout(r, LLM_DELAY + 600));
  check(stale.status === 200 && !('reply_all' in stale.json.bot) && llm.calls() === calls, '带着 reply_all 保存：成功，但字段没有了，普通消息照样不回');

  step('7 可见范围改回「仅自己」');
  const back = await api('PATCH', `/api/bots/${botID}`, tokA, { public: false });
  const detail = await api('GET', `/api/conversations/${roomID}`, tokB);
  say(`    群详情：member_count = ${detail.json.conversation.member_count}，成员 = ${detail.json.conversation.members.map(m => m.nickname).join('、')}`);
  check(back.json.bot.public === false && detail.json.conversation.member_count === 2, '机器人从群里退出了');
  check((await botMsgs(tokB, roomID, botID)).length === 2, '它在群里说过的话还在');
  calls = llm.calls();
  await api('POST', `/api/conversations/${dmB}/send`, tokB, { content: '还在吗', client_msg_id: 'b2' });
  await new Promise(r => setTimeout(r, LLM_DELAY + 600));
  check(llm.calls() === calls, '乙在私聊里说话：它不再回');
  const again = await api('POST', '/api/conversations/with', tokB, { peer_id: botID });
  check(again.status !== 200, '乙再也打不开它');
  await api('POST', `/api/conversations/${dmA}/send`, tokA, { content: '你还在吧', client_msg_id: 'a1' });
  check(await waitBotMsgs(tokA, dmA, botID, 1), '创建者自己的私聊照常回');
  await api('PATCH', `/api/bots/${botID}`, tokA, { public: true });
  await api('POST', `/api/conversations/${dmB}/send`, tokB, { content: '又见面了', client_msg_id: 'b3' });
  check(await waitBotMsgs(tokB, dmB, botID, 3), '再改回「所有人」：乙又能接着聊');
} catch (e) {
  results.push([false, '脚本出错']);
  say(`\n脚本出错：${(e && e.stack) || e}`);
} finally {
  cleanup();
}
say(`\n==== ${results.filter(r => r[0]).length}/${results.length} 项通过 ====`);
if (LOG) fs.writeFileSync(path.resolve(LOG), out.join('\n'));
console.log(out.join('\n'));
process.exit(results.length && results.every(r => r[0]) ? 0 : 1);
