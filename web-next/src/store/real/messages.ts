/**
 * 消息：读历史、往上翻更早的、发出去、实时收、断线以后补上漏掉的；还有消息上的那些小动作
 * （编辑、撤回、表情回应、引用回复）。
 *
 * 流程照着旧界面来：发消息以 WebSocket 为主，连接不在眼前这个会话上就走 HTTP；
 * 断线重连以后按 after_ts 把断开期间的消息补回来，按消息 id 去重。
 * 机器人的回复不直接显示，交给播放队列（playback.ts）：「思考中 → 已思考 → 逐字输出」。人发的、断线重连以后补拉回来的、历史里的照旧直接显示。
 */

import { ChatSocket, type WsEvent } from '../../api/ws';
import { api, errMsg } from '../../api/http';
import { compressAndUploadImage, warmImage } from '../../api/images';
import { prefs } from '../../lib/settings';
import { thoughtsOf } from '../../lib/thought';
import { flushPlayback, playerFailed, playerSettled, playerTyping, takeReply } from './playback';
import { notifyIncoming } from './notify';
import { toast } from '../../lib/toast';
import { app, listAppend, listPatch, noteListEdit, notePeople, patchConv, sessionId, viewing, uniq, OK, FAIL, findMsg } from './state';
import { RECALLED, toMsg, type ApiMessage } from './format';
import { convDetailOf } from './conversations';
import { emit } from '../../compat/cngp';
import type { Conv, Gate, HistoryState, Msg } from '../types';

const PAGE = 200;
const OLDER = 100;
/** 自己发出去的那一条，这么久还没被服务端认领，就当它没发出去 */
const ECHO_TIMEOUT_MS = 15000;
/** 「某某正在输入」过这么久没有新的动静就消失（服务端那边的登记是 5 秒） */
const TYPING_HOLD_MS = 6000;
const RECONNECT_MS = 2500;
const MAX_BYTES = 6000;

let sock: ChatSocket | null = null;
let sockConv: string | null = null;
let sockGen = 0;
let loadGen = 0;
let reconnectTimer: number | undefined;
let typingTimer: number | undefined;
let readTimer: number | undefined;
let readConv: string | null = null;
let lastTypingAt = 0;
let sending = false;
let syncing = false;
let listening = false;

/** 每个会话里已经放进界面的消息 id（去重用） */
const seen = new Map<string, Set<string>>();
/** 自己发出去、还没被服务端认领的那几条：client_msg_id → 在哪个会话 */
const pending = new Map<string, { convId: string; timer: number }>();
/** 每个会话里手里最新的那条消息是什么时候的（补拉、判断手里的旧不旧都用它） */
const cursor = new Map<string, number>();
/**
 * 播放队列手里正拿着的消息（排着还没播的、正在打字的）。
 * 回复到了、正在排队的那一小会儿里，侧栏那一轮轮询可能正好发现「列表里的最后一条比手里的新」而去补拉一次，
 * 补回来的就有它自己。这时不能直接放进界面（那会绕开播放：没有「已思考」、不逐字输出），它归播放队列管。
 */
const held = new Map<string, Set<string>>();
export const holdForPlayback = (convId: string, msgId: string) => {
  let set = held.get(convId);
  if (!set) held.set(convId, (set = new Set()));
  set.add(msgId);
};
export const unholdForPlayback = (convId: string, msgId: string) => {
  held.get(convId)?.delete(msgId);
};
/** 播放队列手里正拿着这一条（排着，或者正在打） */
export const heldForPlayback = (convId: string, msgId: string) => !!held.get(convId)?.has(msgId);

const byteLen = (text: string) => new TextEncoder().encode(text).length;
const lastOf = (convId: string) => app.get().messages[convId]?.at(-1);

const NO_HISTORY: HistoryState = { loaded: false, loading: false, done: false };

function setHistory(convId: string, patch: Partial<HistoryState>) {
  app.set(s => ({ history: { ...s.history, [convId]: { ...NO_HISTORY, ...s.history[convId], ...patch } } }));
}

/** 侧栏的摘要立刻跟到这条消息（比它新的不动）。 */
function bumpLast(convId: string, msg: Msg | undefined) {
  if (msg) patchConv(convId, c => ({ ...c, lastMsg: c.lastMsg && c.lastMsg.ts > msg.ts ? c.lastMsg : msg }));
}

/** 按时间插进它该在的位置（大多数时候就是接在最后）。同一秒里的保持先后顺序。 */
function insertSorted(list: Msg[], msg: Msg): Msg[] {
  if (!list.length || msg.ts >= list[list.length - 1].ts) return [...list, msg];
  let at = list.length - 1;
  while (at > 0 && list[at - 1].ts > msg.ts) at--;
  return [...list.slice(0, at), msg, ...list.slice(at)];
}

/**
 * 把服务端给的一批消息并进界面，返回其中新放进来的那几条。
 * 已经有的跳过；自己发出去还没被认领的那条，换成服务端的版本。
 * place 是 before 时，这一页都在手里最上面那条的前面（翻历史取回来的）：按服务端给的先后整段接在最前面。
 * 按时间插不行：同一秒里的消息会插到已有那几条的后面，看起来跑到了游标的下一条去。
 */
function ingest(convId: string, apiMsgs: ApiMessage[], place: 'sorted' | 'before' = 'sorted'): ApiMessage[] {
  const known = seen.get(convId) ?? new Set<string>();
  seen.set(convId, known);
  const added: ApiMessage[] = [];
  // 以前实时收到时记下的「已思考 N 秒」：刷新以后历史消息上还带着这一行
  const thought = thoughtsOf(app.get().me.id, convId);
  app.set(s => {
    let list = s.messages[convId] ?? [];
    const fresh: Msg[] = [];
    for (const m of apiMsgs) {
      // 播放队列手里拿着的：等它播到的时候自己放进来
      if (held.get(convId)?.has(m.id)) continue;
      const msg = toMsg(m);
      if (thought[m.id]) msg.thoughtSec = thought[m.id];
      const wait = m.client_msg_id ? pending.get(m.client_msg_id) : undefined;
      if (wait) {
        if (wait.convId !== convId) continue;
        window.clearTimeout(wait.timer);
        pending.delete(m.client_msg_id as string);
        const at = list.findIndex(x => x.clientMsgId === m.client_msg_id);
        if (at >= 0) list = list.map((x, i) => (i === at ? msg : x));
        else if (!known.has(m.id)) fresh.push(msg);
        known.add(m.id);
        continue;
      }
      if (known.has(m.id)) continue;
      known.add(m.id);
      fresh.push(msg);
      added.push(m);
    }
    if (!fresh.length && list === s.messages[convId]) return {};
    if (place === 'before') list = [...fresh, ...list];
    else for (const msg of fresh) list = insertSorted(list, msg);
    return { messages: { ...s.messages, [convId]: list } };
  });
  const last = lastOf(convId);
  if (last) cursor.set(convId, Math.max(cursor.get(convId) ?? 0, last.ts));
  return added;
}

/** 这条消息是不是已经在界面里了（去重用的那份名单里有它）。 */
export const isKnown = (convId: string, msgId: string) => !!seen.get(convId)?.has(msgId);

// ---------- 读历史 ----------

/** 打开一段会话：把手里的消息清掉重新读一遍最近的消息，然后连上这个会话。返回消息读出来没有（没读出来就不该记成已读）。 */
export async function openInMessages(convId: string): Promise<boolean> {
  // 还没播完的先落定：列表马上要清掉重读，正在打字的那条不能跟着没了
  flushPlayback();
  const my = sessionId();
  const gen = ++loadGen;
  seen.set(convId, new Set());
  cursor.delete(convId);
  app.set(s => ({ messages: { ...s.messages, [convId]: [] }, history: { ...s.history, [convId]: { loaded: false, loading: true, done: false } } }));
  let ok = false;
  try {
    const d = await api<{ messages: ApiMessage[] }>(`/api/conversations/${encodeURIComponent(convId)}/messages`);
    if (my !== sessionId() || gen !== loadGen) return false;
    const msgs = [...(d.messages ?? [])].sort((a, b) => a.ts - b.ts);
    ingest(convId, msgs);
    setHistory(convId, { loaded: true, loading: false, done: msgs.length < PAGE });
    for (const m of msgs) if (m.image_id) warmImage(m.image_id);
    ok = true;
  } catch (e) {
    if (my !== sessionId() || gen !== loadGen) return false;
    setHistory(convId, { loaded: true, loading: false });
    toast.error(errMsg(e, '消息加载失败'));
  }
  if (app.get().activeId === convId) connect(convId);
  // 「记成已读」由会话那一层在打开以后做（conversations.ts 的 openConversation）：这里只管把消息读出来
  return ok;
}

/**
 * 往上翻到头了再取更早的 100 条，接在前面。返回「有没有接上」（接上了要把滚动位置补回去）。
 * 游标是手里最上面那条：文件后端按存着的先后取它前面的那一段，数据库后端按（时间、id），两边都能一页一页取到头。
 */
export async function loadOlder(convId: string): Promise<boolean> {
  const h = app.get().history[convId];
  if (!h?.loaded || h.loading || h.done) return false;
  const first = app.get().messages[convId]?.[0];
  if (!first) {
    setHistory(convId, { done: true });
    return false;
  }
  const my = sessionId();
  setHistory(convId, { loading: true });
  const page = async (query: string) => {
    const d = await api<{ messages: ApiMessage[]; has_more?: boolean }>(`/api/conversations/${encodeURIComponent(convId)}/messages?${query}&limit=${OLDER}`);
    const list = [...(d.messages ?? [])].sort((a, b) => a.ts - b.ts);
    for (const m of list) if (m.image_id) warmImage(m.image_id);
    return list;
  };
  try {
    let older = await page(`before_ts=${first.ts}&before_id=${encodeURIComponent(first.id)}`);
    if (my !== sessionId()) return false;
    let added = ingest(convId, older, 'before');
    if (!added.length && older.length >= OLDER && first.ts > 0) {
      // 一整页都是手里已有的（服务端要是按时间、id 比而不是按先后取，同一秒里消息太多时会这样）：
      // 把这一秒整个跳过去再来一次，免得卡在这儿一次次白取
      older = await page(`before_ts=${first.ts - 1}`);
      if (my !== sessionId()) return false;
      added = ingest(convId, older, 'before');
    }
    // 到头了：这一页没装满
    setHistory(convId, { loading: false, done: older.length < OLDER });
    return added.length > 0;
  } catch (e) {
    if (my !== sessionId()) return false;
    setHistory(convId, { loading: false });
    toast.error(errMsg(e, '更早的消息加载失败'));
    return false;
  }
}

/**
 * 放掉那些手里已经旧了的消息（不是眼前这个会话、列表里显示它有了新消息的）：摘要改用列表给的。
 * 眼前这个会话要是也落后了，说明这条连接可能早断了，补拉一次。
 */
export function pruneStale(convs: Conv[]) {
  const activeId = app.get().activeId;
  app.set(s => {
    let changed = false;
    const messages = { ...s.messages };
    for (const id of Object.keys(messages)) {
      if (id === activeId || !s.history[id]?.loaded) continue;
      const last = convs.find(c => c.id === id)?.lastMsg;
      const mine = lastOf(id);
      // 列表里的最后一条比手里的新（或者同一秒里多了一条自己没有的）
      if (last && mine && (last.ts > mine.ts || (last.ts === mine.ts && last.id !== mine.id))) {
        delete messages[id];
        changed = true;
      }
    }
    return changed ? { messages } : {};
  });
  const current = convs.find(c => c.id === activeId)?.lastMsg;
  const mine = activeId ? lastOf(activeId) : undefined;
  // 连接一直开着，所以补回来的机器人回复是「正在发生的」：交给播放队列，不当成补拉回来的历史
  if (current && sock?.open && mine && (current.ts > mine.ts || current.id !== mine.id)) void syncMissed(activeId as string, true);
}

// ---------- WebSocket ----------

/** 断开连接、忘掉手里的一切（切换会话前的收尾由调用方做，这里只管这条连接）。 */
export function closeSocket() {
  sockGen++;
  window.clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  const old = sock;
  sock = null;
  sockConv = null;
  old?.close();
}

/** 退出登录：连接、没确认的发送、去重记录全部清掉。 */
export function teardownMessages() {
  flushPlayback();
  closeSocket();
  loadGen++;
  window.clearTimeout(typingTimer);
  window.clearTimeout(readTimer);
  window.clearTimeout(flushTimer);
  flushTimer = undefined;
  inbox = [];
  typingTimer = readTimer = undefined;
  pending.forEach(p => window.clearTimeout(p.timer));
  pending.clear();
  seen.clear();
  cursor.clear();
  held.clear();
  sending = false;
  syncing = false;
  lastTypingAt = 0;
}

/** 连到眼前这个会话上。已经连着（或正在连）就不重复连。 */
export function connect(convId: string) {
  window.clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  if (!prefs.token() || app.get().activeId !== convId) return;
  if (sock && sockConv === convId) return;
  closeSocket();
  const gen = sockGen;
  sockConv = convId;
  sock = new ChatSocket(convId, {
    onOpen: () => {
      if (gen !== sockGen) return;
      void syncMissed(convId);
    },
    onEvent: ev => {
      if (gen !== sockGen) return;
      enqueueEvent(ev, convId);
    },
    onClose: () => {
      if (gen !== sockGen) return;
      sock = null;
      scheduleReconnect(convId);
    },
  });
}

function scheduleReconnect(convId: string) {
  if (reconnectTimer || !prefs.token() || app.get().activeId !== convId) return;
  reconnectTimer = window.setTimeout(async () => {
    reconnectTimer = undefined;
    if (!prefs.token() || app.get().activeId !== convId) return;
    // 先确认登录态还在（登录失效由会话列表那一轮轮询去处理）；网络还没好就等下一轮
    try {
      await api('/api/me', { quiet401: true });
    } catch {
      scheduleReconnect(convId);
      return;
    }
    if (app.get().activeId === convId) connect(convId);
  }, RECONNECT_MS);
}

/** 网络恢复了、或者切回这个页面：连接断了就马上重连，顺便把漏掉的补上。 */
function wake() {
  const activeId = app.get().activeId;
  if (!activeId || !prefs.token() || app.get().modal?.kind === 'logout') return;
  if (!document.hidden) markRead(activeId, true);
  if (sock?.open) void syncMissed(activeId, true);
  else connect(activeId);
}

/** 只挂一次那两个监听（登录时调用）。 */
export function listenWake() {
  if (listening) return;
  listening = true;
  window.addEventListener('online', wake);
  // 没网了这条连接就废了：先掐掉。不然发消息时它看着还是「开着的」，会把消息丢在一条死连接上
  window.addEventListener('offline', closeSocket);
  document.addEventListener('visibilitychange', wake);
  // 手机上侧栏抽屉盖着的时候，底下那段会话来了消息不算已读（见 viewing）。抽屉关上、会话又露出来了，这时再记成已读
  let covered = app.get().mobileSidebar;
  app.subscribe(() => {
    const now = app.get().mobileSidebar;
    if (covered && !now) revealActive();
    covered = now;
  });
}

/** 抽屉刚关上：正开着的那段会话里这段时间攒下的未读清掉，并告诉服务端。 */
function revealActive() {
  const s = app.get();
  const id = s.activeId;
  if (!id || document.hidden || !prefs.token()) return;
  if (s.convs.some(c => c.id === id && c.unread)) patchConv(id, c => ({ ...c, unread: 0 }));
  markRead(id, true);
}

/**
 * 把漏掉的消息补回来：从手里最新那条的时间起（连同一秒的也带上），按 id 去重。
 *
 * live：连接一直开着、人正看着这段会话（列表刷新发现手里落后了，或者刚切回这个页面）。这时补回来的机器人回复是正在发生的，
 * 和实时到的一样交给播放队列。连接上来的事件会先攒一小会儿再处理（见 BATCH_MS），那一小会儿里列表刷新正好轮到的话，
 * 这里会把那条回复先拿来：直接放进界面的话，它就没有「思考中 → 逐字输出」了，整条一下子冒出来。
 * 断线重连以后补的不播（那时人看到的就是补回来的历史）。
 */
async function syncMissed(convId: string, live = false) {
  if (syncing || !prefs.token()) return;
  syncing = true;
  const my = sessionId();
  try {
    const after = Math.max(0, (cursor.get(convId) ?? 0) - 1);
    const d = await api<{ messages: ApiMessage[] }>(`/api/conversations/${encodeURIComponent(convId)}/messages?after_ts=${after}`);
    if (my !== sessionId() || !app.get().history[convId]?.loaded) return;
    const msgs = [...(d.messages ?? [])].sort((a, b) => a.ts - b.ts);
    for (const m of msgs) if (m.image_id) warmImage(m.image_id);
    // 不播的（人不在、不是机器人）takeReply 会说不用管，下面照旧并进界面
    if (live) for (const m of msgs) takeReply(convId, m);
    const added = ingest(convId, msgs);
    // 补进来的别人的消息：正看着就算读了，没在看就记成未读
    const others = added.filter(m => m.sender_id !== app.get().me.id);
    if (others.length) {
      patchConv(convId, c => ({ ...c, unread: viewing(convId) ? 0 : (c.unread ?? 0) + others.length }));
      if (viewing(convId)) markRead(convId, true);
      // 人不在眼前的时候补回来的：提醒一下（同一个会话的通知只留一条，所以只报最后那条）
      else notifyIncoming(convId, others.at(-1)?.id ?? '');
    }
    if (added.length) bumpLast(convId, lastOf(convId));
    // 补进来的别人的消息：谁发的，谁就不算还在输入了；是机器人的回复的话，它这一轮也结束了（思考行收起）
    const done = new Set(added.map(m => m.sender_id));
    if (done.size) app.set(s => (s.typingIn.some(id => done.has(id)) ? { typingIn: s.typingIn.filter(id => !done.has(id)) } : {}));
    for (const id of done) if (id !== app.get().me.id) playerSettled(convId, id);
  } catch {
    /* 补不到就等下次 */
  } finally {
    syncing = false;
  }
}

/**
 * 连接上来的事件先攒一小会儿（60 毫秒）再一起处理。
 * 一下子涌进来很多条时（重连以后补拉、群里刷屏），一条一条地改状态就是一条一条地重画整个列表，
 * React 把这种一刻不停的重画算成「嵌套更新」，攒到 50 次就报错、整页挂掉。
 * 攒一下：一批只重画一次，批和批之间有空档。先来后到不变，60 毫秒也看不出来。
 */
const BATCH_MS = 60;
let inbox: WsEvent[] = [];
let flushTimer: number | undefined;

function enqueueEvent(ev: WsEvent, convId: string) {
  inbox.push(ev);
  if (flushTimer !== undefined) return;
  flushTimer = window.setTimeout(() => {
    flushTimer = undefined;
    const batch = inbox;
    inbox = [];
    // 会话已经切走了也照处理：这几条本来就是它的事实，只是不再实时滚到底、记已读
    for (const item of batch) handleEvent(item, convId);
  }, BATCH_MS);
}

function handleEvent(ev: WsEvent, convId: string) {
  if (ev.conv_id && ev.conv_id !== convId) return;
  switch (ev.type) {
    case 'msg':
      onIncoming(convId, ev as unknown as ApiMessage);
      break;
    case 'message_update':
      onUpdated(convId, ev.message as ApiMessage);
      break;
    case 'reaction':
      onReaction(convId, String(ev.msg_id ?? ''), String(ev.emoji ?? ''), String(ev.nickname ?? ''), !!ev.added);
      break;
    case 'typing':
      if (ev.sender_id && ev.sender_id !== app.get().me.id) onTyping(convId, String(ev.sender_id), String(ev.nickname ?? ''), Number(ev.elapsed_ms) || 0);
      break;
    case 'bot_error':
      onBotError(convId, ev);
      break;
    default:
      break;
  }
}

/**
 * 把一条消息放进界面：并进列表、认识这个人、更新侧栏的摘要、该记已读的记已读。返回它是不是新放进来的。
 * 播放队列播到一条回复的时候也走这里，带上 typing（正在逐字输出）和 thoughtSec（「已思考 N 秒」）。
 */
export function noteArrival(convId: string, m: ApiMessage, extra: { typing?: boolean; thoughtSec?: number } = {}): boolean {
  if (!m?.id) return false;
  const mine = m.sender_id === app.get().me.id;
  const claimed = !!m.client_msg_id && pending.has(m.client_msg_id);
  const isNew = !isKnown(convId, m.id) && !claimed;
  const added = ingest(convId, [m]);
  if (!added.length && !claimed) return false;
  if (extra.typing || extra.thoughtSec) {
    app.set(s => ({ messages: listPatch(s.messages, convId, m.id, old => ({ ...old, typing: !!extra.typing, thoughtSec: extra.thoughtSec ?? old.thoughtSec })) }));
  }
  if (m.image_id) warmImage(m.image_id);
  notePeople([{ id: m.sender_id, nickname: m.nickname }]);
  bumpLast(convId, app.get().messages[convId]?.find(x => x.id === m.id));
  if (!mine && isNew) {
    patchConv(convId, c => ({ ...c, unread: viewing(convId) ? 0 : (c.unread ?? 0) + 1 }));
    if (viewing(convId)) markRead(convId, true);
  }
  return true;
}

function onIncoming(convId: string, m: ApiMessage) {
  if (!m?.id) return;
  const mine = m.sender_id === app.get().me.id;
  // 别人来的消息（机器人的也算）：到的时候就提醒。正看着这段会话、窗口又有焦点的话不会弹通知，只响一声
  if (!mine) notifyIncoming(convId, m.id);
  // 机器人的回复交给播放队列（排队、思考、逐字输出，播到的时候才放进界面）。「我」在别处发来的不算
  if (!mine && takeReply(convId, m)) return;
  if (!noteArrival(convId, m)) return;
  app.set(s => (s.typingIn.includes(m.sender_id) ? { typingIn: s.typingIn.filter(id => id !== m.sender_id) } : {}));
}

function onUpdated(convId: string, m: ApiMessage) {
  if (!m?.id) return;
  app.set(s => ({
    messages: listPatch(s.messages, convId, m.id, old => {
      const next = toMsg(m);
      const recalled = m.content === RECALLED && !m.image_id;
      return { ...next, thoughtSec: old.thoughtSec, typing: old.typing, reactions: recalled ? {} : next.reactions ?? old.reactions };
    }),
  }));
}

function onReaction(convId: string, msgId: string, emoji: string, nickname: string, added: boolean) {
  if (!msgId || !emoji || !nickname) return;
  app.set(s => ({
    messages: listPatch(s.messages, convId, msgId, m => {
      const reactions = { ...(m.reactions ?? {}) };
      const list = uniq(reactions[emoji] ?? []);
      const next = added ? uniq([...list, nickname]) : list.filter(n => n !== nickname);
      if (next.length) reactions[emoji] = next;
      else delete reactions[emoji];
      return { ...m, reactions };
    }),
  }));
}

function onTyping(convId: string, senderId: string, nickname: string, elapsedMs: number) {
  app.set(s => (s.activeId === convId && !s.typingIn.includes(senderId) ? { typingIn: [...s.typingIn, senderId] } : {}));
  // 要播的那位（机器人）在生成：眼前这段会话里摆出「思考中」，秒数从它开始生成那一刻算起
  playerTyping(convId, senderId, nickname, elapsedMs);
  window.clearTimeout(typingTimer);
  typingTimer = window.setTimeout(() => app.set(s => (s.typingIn.length ? { typingIn: [] } : {})), TYPING_HOLD_MS);
}

function onBotError(convId: string, ev: WsEvent) {
  const sender = String(ev.sender_id ?? '');
  // 它这一轮没生成出来：思考行收起（排着的不受影响）
  playerFailed(convId, sender);
  app.set(s => (s.typingIn.includes(sender) ? { typingIn: s.typingIn.filter(id => id !== sender) } : {}));
  // gone = 机器人被删除或移出了会话，那时只收起不提示；
  // nomodel = 它现在没有能用的模型（自带的那个被移出了名单，站点也没有默认模型）：照实说一句，谁都看到同一句，不引导谁去配置
  if (ev.reason === 'nomodel') toast.info('它现在没有可用的模型，暂时不能回复');
  else if (ev.reason !== 'gone') toast.info('模型暂时没有回应，请稍后再试');
}

// ---------- 发送 ----------

/** 现在能不能发、发给谁。 */
function gate(): Gate {
  const s = app.get();
  const conv = s.activeId ? s.convs.find(c => c.id === s.activeId) : null;
  if (conv?.peerBotDeleted) return FAIL('这个机器人已删除，不会再回应');
  if (conv?.peerDeactivated) return FAIL('对方已注销，这段对话只读');
  if (!conv && !s.targetId) return FAIL('请先选择一个模型');
  return OK;
}

function newClientId() {
  return crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2);
}

function onEchoTimeout(convId: string, clientId: string, text: string) {
  pending.delete(clientId);
  app.set(s => {
    const list = s.messages[convId];
    if (!list?.some(m => m.clientMsgId === clientId)) return {};
    return { messages: { ...s.messages, [convId]: list.filter(m => m.clientMsgId !== clientId) } };
  });
  if (app.get().activeId === convId) app.set({ prefill: text });
  toast.warning('消息没有发出去，已放回输入框');
}

interface Payload {
  content: string;
  image_id: string;
  client_msg_id: string;
  reply_to: string;
}

/**
 * 把一条消息交出去：眼前这个会话的连接是通的，就先在界面上放一条自己的，同时从连接发出去，
 * 服务端认领以后换成真的那一条；否则走 HTTP。HTTP 失败会抛出来。
 */
async function dispatch(convId: string, payload: Payload, image?: Msg['image']): Promise<void> {
  const live = !!sock?.open && sockConv === convId && app.get().activeId === convId && !!app.get().history[convId]?.loaded;
  if (live) {
    const who = app.get().me;
    const optimistic: Msg = {
      id: 'local-' + payload.client_msg_id,
      clientMsgId: payload.client_msg_id,
      senderId: who.id,
      nickname: who.nickname,
      text: payload.content,
      image,
      ts: Math.floor(Date.now() / 1000),
      replyTo: payload.reply_to || undefined,
    };
    app.set(st => ({ messages: listAppend(st.messages, convId, optimistic) }));
    cursor.set(convId, Math.max(cursor.get(convId) ?? 0, optimistic.ts));
    pending.set(payload.client_msg_id, { convId, timer: window.setTimeout(() => onEchoTimeout(convId, payload.client_msg_id, payload.content), ECHO_TIMEOUT_MS) });
    sock?.send({ type: 'msg', ...payload });
    return;
  }
  const d = await api<{ message: ApiMessage }>(`/api/conversations/${encodeURIComponent(convId)}/send`, { body: payload });
  if (app.get().history[convId]?.loaded) {
    ingest(convId, [d.message]);
    if (d.message?.image_id) warmImage(d.message.image_id);
    bumpLast(convId, toMsg(d.message));
  }
}

/** 发一条消息。文本去掉首尾空白，图片先压缩再上传。发失败了输入框里的原文不动。 */
export async function sendMessage(text: string): Promise<Gate> {
  const blocked = gate();
  if (!blocked.ok) return blocked;
  const trimmed = text.trim();
  const att = app.get().attachment;
  if (!trimmed && !att) return FAIL('');
  if (byteLen(trimmed) > MAX_BYTES) return FAIL('消息太长了（最多 6000 字节，一个汉字算 3 个）');
  if (sending) return FAIL('上一条还在发送，请稍等');

  const my = sessionId();
  const s = app.get();
  const conv = s.activeId ? s.convs.find(c => c.id === s.activeId) ?? null : null;
  const replyTo = s.replyTo;
  const targetId = s.targetId;
  sending = true;
  try {
    const imageId = att?.file ? await compressAndUploadImage(att.file) : '';
    if (my !== sessionId()) return FAIL('');
    let convId = conv?.id ?? '';
    let fresh = false;
    if (!convId && targetId) {
      // 欢迎页上直接发：先建出这段会话
      const d = await api<{ conversation: { id: string } }>('/api/conversations/with', { body: { peer_id: targetId } });
      convId = d.conversation.id;
      fresh = true;
    }
    if (!convId) return FAIL('请先选择一个模型');
    await dispatch(convId, { content: trimmed, image_id: imageId, client_msg_id: newClientId(), reply_to: replyTo?.msgId ?? '' },
      att ? { src: att.src, w: att.w, h: att.h, alt: att.name, imageId } : undefined);
    if (my !== sessionId()) return OK;
    const now = app.get();
    app.set({
      ...(now.attachment === att ? { attachment: null } : {}),
      ...(now.replyTo === replyTo ? { replyTo: null } : {}),
    });
    // 告诉插件「用户在某个会话里发了一句话」（通用事件，cngp:sent；detail 带会话 id、会话详情、文本）。
    // 「阅读」插件靠它决定念下一段还是翻章。发成功了才发；图片-only 的那条不带文本
    emit('sent', { convId, conv: convDetailOf(convId), text: trimmed });
    // 新建的会话：打开它（消息已经在里面了）
    if (fresh && targetId) await openFresh(convId, targetId);
    return OK;
  } catch (e) {
    if (my === sessionId()) toast.error(errMsg(e, '没有发出去'));
    return FAIL(errMsg(e, '没有发出去'));
  } finally {
    sending = false;
  }
}

let openFresh: (convId: string, peerId: string) => Promise<void> = async () => undefined;
/** 「欢迎页上直接发」建出了新会话以后，要由会话那一层把它打开（那边才知道怎么打开）。 */
export const bindOpenFresh = (fn: (convId: string, peerId: string) => Promise<void>) => {
  openFresh = fn;
};

/** 引用着某条消息直接发出去（海龟汤的裁决按钮就是这么用的）。 */
export async function sendQuoteReply(convId: string, msgId: string, text: string): Promise<Gate> {
  const content = text.trim();
  if (!content) return FAIL('');
  try {
    await dispatch(convId, { content, image_id: '', client_msg_id: newClientId(), reply_to: msgId });
    emit('sent', { convId, conv: convDetailOf(convId), text: content });
    return OK;
  } catch (e) {
    toast.error(errMsg(e, '没有发出去'));
    return FAIL(errMsg(e));
  }
}

/**
 * 替插件发一条消息（CNGP.send）。走手动发送的同一条通道，所以它发的照旧直接显示、最高档下照旧换密文。
 * 不动输入框里的草稿和待发送的图片（那是人正在写的）。发不出去时提示一句。
 */
export function sendForPlugin(convId: string, text: string, replyTo: string): void {
  void dispatch(convId, { content: text, image_id: '', client_msg_id: newClientId(), reply_to: replyTo || '' }).catch(e => {
    toast.error(errMsg(e, '没有发出去'));
  });
}

/** 在输入框里打字的时候叫一声：告诉同会话的其他人「我在输入」。一秒多最多一次。 */
export function sendTyping(text: string) {
  if (!text.trim() || !sock?.open) return;
  const t = Date.now();
  if (t - lastTypingAt < 1800) return;
  lastTypingAt = t;
  sock.send({ type: 'typing' });
}

/** 把一段会话记成已读（界面上已经先清成 0 了，这里只是告诉服务端）。半秒内的合并成一次。 */
export function markRead(convId: string, force = false) {
  if (!force && !app.get().convs.some(c => c.id === convId && c.unread)) return;
  noteListEdit(); // 刚记成已读：正在路上的那一轮列表带着旧的未读数，回来时不该把圆点带回来
  readConv = convId;
  if (readTimer) return;
  readTimer = window.setTimeout(() => {
    readTimer = undefined;
    const id = readConv;
    readConv = null;
    if (id) void api(`/api/conversations/${encodeURIComponent(id)}/read`, { method: 'POST' }).catch(() => undefined);
  }, 250);
}

// ---------- 消息上的小动作 ----------

export async function toggleReaction(convId: string, msgId: string, emoji: string): Promise<Gate> {
  try {
    const d = await api<{ added: boolean }>(`/api/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(msgId)}/react`, { body: { emoji } });
    // 服务端也会把这次回应广播回来（包括给自己），这里先改好，界面不用等
    onReaction(convId, msgId, emoji, app.get().me.nickname, !!d.added);
    return OK;
  } catch (e) {
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}

export function startReply(convId: string, msgId: string) {
  const s = app.get();
  const m = findMsg(s, convId, msgId);
  if (!m) return;
  app.set({
    replyTo: {
      msgId,
      nickname: m.nickname,
      snippet: m.image && !m.text ? '[图片]' : m.text.replace(/\s+/g, ' ').slice(0, 60),
      own: m.senderId === s.me.id,
    },
  });
}

export async function editMessage(convId: string, msgId: string, text: string): Promise<Gate> {
  const content = text.trim();
  if (!content) return FAIL('');
  if (byteLen(content) > MAX_BYTES) return FAIL('消息太长了（最多 6000 字节，一个汉字算 3 个）');
  try {
    const d = await api<{ message: ApiMessage }>(`/api/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(msgId)}`, {
      method: 'PATCH',
      body: { content },
    });
    onUpdated(convId, d.message);
    return OK;
  } catch (e) {
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}

/** 撤回：气泡里只剩一句「消息已撤回」，原文放回输入框。 */
export async function recallMessage(convId: string, msgId: string): Promise<Gate> {
  const old = findMsg(app.get(), convId, msgId);
  if (!old || old.recalled) return FAIL('');
  if (old.clientMsgId && pending.has(old.clientMsgId)) return FAIL('消息还在发送，等一下再撤回');
  try {
    const d = await api<{ message: ApiMessage }>(`/api/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(msgId)}`, { method: 'DELETE' });
    onUpdated(convId, d.message);
    if (!viewing(convId)) return OK;
    app.set(s => ({ prefill: s.prefill.trim() ? old.text + '\n' + s.prefill : old.text }));
    return OK;
  } catch (e) {
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}
