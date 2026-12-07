/**
 * 伪装播放队列（正式数据）：机器人的回复不直接出现，而是排队播放——
 * 「思考中 · Ns」→「已思考 N 秒」→ 逐字打字机（思考伪装·最高档下打在密文层上）。同一时刻只播一条。
 * 人发的消息照旧直接显示。
 *
 * 几条规矩（MIGRATION.md 4.1 和第 7 节第 3 步）：
 * - 只有眼前这段会话里到达的回复才进队列。别的会话、页面在后台时到的、历史消息和断线补拉回来的，都是完整消息，不重放。
 * - 机器人一边生成一边发 typing 心跳（带着 elapsed_ms）：先摆出「思考中」，秒数从它开始生成那一刻算起，
 *   所以「已思考 N 秒」是真实的时长，不靠本机时钟猜。上一条还在逐字输出时它就开始了下一轮，思考行照样摆（排在打字的那条下面）。
 * - 切换会话：正在打字的那条和排队的都落成完整消息，不丢，也不在新会话里冒出来；切回来不重放。
 * - 机器人这一轮没生成出来（bot_error）：收起思考行、提示一句，排着的不受影响。
 * - 队列和定时器都放在这个模块里，不放组件里；作废靠「代数号」（gen），和旧版的 state.gen 一个意思。
 * - 排着还没播的那几条归这里管：这期间补拉、重读历史带回来同一条，不直接放进界面（见 messages.ts 的 held）。
 *
 * 队列本身不认「机器人」：它只问 isPlayer（这个人发来的消息要不要播）。现在只有机器人是要播的；
 * 以后的「虚拟对话方」（比如一个把书一段一段念给你听的阅读插件）只要让 isPlayer 认它，排队、思考时长、
 * 打字机、密文这些就都是现成的——见 MIGRATION.md 4.1 末尾。
 */

import { app, listPatch, viewing } from './state';
import { heldForPlayback, holdForPlayback, isKnown, noteArrival, unholdForPlayback } from './messages';
import { rememberThought } from '../../lib/thought';
import type { ApiMessage } from './format';

/** 排着等播的一条回复。thinkSec 为空 = 不知道它想了多久（心跳没收到过）。 */
interface Queued {
  convId: string;
  msg: ApiMessage;
  thinkSec: number | null;
  gen: number;
}

/** 不知道它想了多久时（比如心跳没收到过），先演这么久的「思考中」 */
const FAKE_THINK_MIN_MS = 800;
const FAKE_THINK_MAX_MS = 2000;
/** 已经看着它想完了：消息到了稍等一下再开始打字 */
const START_DELAY_MIN_MS = 150;
const START_DELAY_MAX_MS = 400;
/** 这么久没有新的心跳，思考行就收起（机器人卡住了，或者被删了） */
const IDLE_MS = 30000;
/** 正在打字的那条迟迟不报「打完了」（组件被换掉了之类）：这么久以后自己收尾，不让后面的一直等 */
const WATCHDOG_MS = 60000;

let queue: Queued[] = [];
/** 有一条正在播（思考中，或者正在打字） */
let playing = false;
let gen = 0;
let timer: number | undefined;
let watchdog: number | undefined;
/** 正在打字的那条 */
let live: { convId: string; msgId: string; senderId: string } | null;

/**
 * 眼前这段会话里谁正在生成（typing 心跳里来的）：从什么时候开始、叫什么。每位各记各的，思考行同一时刻只摆一位。
 * 开始时间取心跳里的 elapsed_ms 往前折算，所以「已思考 N 秒」是真实时长，不靠本机时钟猜。
 */
const generating = new Map<string, { since: number; nickname: string }>();
const idleTimers = new Map<string, number>();
const keyOf = (convId: string, senderId: string) => convId + '|' + senderId;
/** 排到了、还没开始打字的那一条：这短短一段里思考行演它（「思考中 · Ns」换成「已思考 N 秒」） */
let staged: { convId: string; senderId: string; nickname: string; since: number } | null = null;
/**
 * 已经从队列里拿出来、思考行演着还没开始打字的那一条。
 * 它不在 queue 里，只被那个「稍等一下开始打字」的定时器拿着：这会儿切走了会话，定时器一撤它就没了，
 * 所以单独记着，flushPlayback 好把它落定（不然这条回复在这个页面里再也出不来）。
 */
let starting: Queued | null = null;

/** 这个人发来的消息要不要播。现在只有机器人；以后要加「虚拟对话方」，在这里认。 */
function isPlayer(senderId: string): boolean {
  const s = app.get();
  return !!s.people[senderId]?.isBot || s.bots.some(b => b.id === senderId);
}

function hideThinking() {
  if (app.get().thinking) app.set({ thinking: null });
}

/**
 * 思考行该摆谁，照着手里的两份记录重算一遍：排到了还没开打的那一条优先，不然是在生成的那些里最早开始的那一位。
 * 上一条还在逐字输出的时候机器人已经开始了下一轮，是常有的事——这时思考行照样摆出来（排在打字的那条下面），不等人。
 */
function syncThinking() {
  let pick = staged;
  if (!pick) {
    for (const [key, g] of generating) {
      const at = key.lastIndexOf('|');
      const cand = { convId: key.slice(0, at), senderId: key.slice(at + 1), nickname: g.nickname, since: g.since };
      if (!pick || cand.since < pick.since) pick = cand;
    }
  }
  const cur = app.get().thinking;
  if (!pick) {
    hideThinking();
    return;
  }
  // 思考行摆的就是这位、开始时间也对得上：不动（它自己每 300 毫秒重算秒数）
  if (cur && cur.convId === pick.convId && cur.senderId === pick.senderId && cur.since === pick.since) return;
  app.set({ thinking: { ...pick, isBot: true } });
}

/** 把「谁在生成、从什么时候开始」记下来，思考行跟着重算。 */
function noteThinking(convId: string, senderId: string, nickname: string, since: number) {
  const key = keyOf(convId, senderId);
  const known = generating.get(key);
  // 心跳里的开始时间只会往早的对（第一下心跳也许没收到）
  if (!known || since < known.since) generating.set(key, { since, nickname: known?.nickname || nickname });
  window.clearTimeout(idleTimers.get(key));
  idleTimers.set(
    key,
    window.setTimeout(() => forgetThinking(convId, senderId), IDLE_MS),
  );
  syncThinking();
}

function forgetThinking(convId: string, senderId: string) {
  const key = keyOf(convId, senderId);
  generating.delete(key);
  window.clearTimeout(idleTimers.get(key));
  idleTimers.delete(key);
  syncThinking();
}

/** 它开始生成了（typing 心跳）。elapsedMs 是它已经生成多久，秒数从这里接回去。 */
export function playerTyping(convId: string, senderId: string, nickname: string, elapsedMs: number) {
  if (!viewing(convId) || !isPlayer(senderId)) return;
  noteThinking(convId, senderId, nickname, Date.now() - (Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0));
}

/** 这一轮没生成出来：它的思考行收起来（排着的不受影响）。 */
export function playerFailed(convId: string, senderId: string) {
  forgetThinking(convId, senderId);
}

/**
 * 它的一条回复没经播放就进了界面（断线以后补回来的、重读历史带回来的）：这一轮已经结束了，
 * 思考行收起来，侧栏那一行的「处理中」也停（它还有排着的、在打的的话照旧）。
 */
export function playerSettled(convId: string, senderId: string) {
  forgetThinking(convId, senderId);
  release(convId, senderId);
}

/**
 * 一条回复到了。要播就收下（等播到的时候才放进界面），返回 true；返回 false 的照旧直接显示。
 * 补拉、历史里带来的、别的会话的、页面在后台时到的，都不播。
 */
export function takeReply(convId: string, m: ApiMessage): boolean {
  const s = app.get();
  const player = !!m?.id && isPlayer(m.sender_id);
  if (!player || !viewing(convId) || !s.history[convId]?.loaded) {
    // 不播（人不在、历史还没读出来）：它这一轮已经结束了，思考行别留着
    if (player) forgetThinking(convId, m.sender_id);
    return false;
  }
  // 手里已经有了（断线重连补拉的时候放进去的），或者正排在队列里（列表刷新先把它拿来了）：这条就当处理过了
  if (isKnown(convId, m.id) || heldForPlayback(convId, m.id)) return true;
  const key = keyOf(convId, m.sender_id);
  const g = generating.get(key);
  const since = g?.since;
  const thinkSec = since === undefined ? null : Math.max(1, Math.round((Date.now() - since) / 1000));
  forgetThinking(convId, m.sender_id);
  queue.push({ convId, msg: m, thinkSec, gen });
  // 排着的这一小会儿里，补拉、重读历史带回来同一条也不直接放进界面
  holdForPlayback(convId, m.id);
  pump();
  return true;
}

/** 正在打字的那条打完了（界面上的打字机报上来的）。 */
export function onTyped(convId: string, msgId: string) {
  if (live && live.convId === convId && live.msgId === msgId) finish();
}

function pump() {
  if (playing) return;
  const item = queue.shift();
  if (!item) return;
  if (item.gen !== gen || isKnown(item.convId, item.msg.id)) {
    unholdForPlayback(item.convId, item.msg.id);
    pump();
    return;
  }
  if (!viewing(item.convId)) {
    // 这会儿人已经不在这段会话里了：直接落成完整消息
    settle(item);
    pump();
    return;
  }
  playing = true;
  starting = item;
  const started = item.thinkSec == null ? Date.now() : Date.now() - (item.thinkSec as number) * 1000;
  staged = { convId: item.convId, senderId: item.msg.sender_id, nickname: item.msg.nickname, since: started };
  syncThinking();
  const wait = item.thinkSec == null
    ? FAKE_THINK_MIN_MS + Math.random() * (FAKE_THINK_MAX_MS - FAKE_THINK_MIN_MS)
    : START_DELAY_MIN_MS + Math.random() * (START_DELAY_MAX_MS - START_DELAY_MIN_MS);
  timer = window.setTimeout(() => {
    timer = undefined;
    starting = null;
    if (item.gen !== gen || !playing) return;
    if (!viewing(item.convId)) {
      settle(item);
      done();
      return;
    }
    startTyping(item, Math.max(1, Math.round((Date.now() - started) / 1000)));
  }, wait);
}

function startTyping(item: Queued, thoughtSec: number) {
  // 这一条不演思考了。它要是已经在生成下一句，思考行接着摆下一句的
  staged = null;
  syncThinking();
  rememberThought(app.get().me.id, item.convId, item.msg.id, thoughtSec);
  live = { convId: item.convId, msgId: item.msg.id, senderId: item.msg.sender_id };
  unholdForPlayback(item.convId, item.msg.id);
  if (!noteArrival(item.convId, item.msg, { typing: true, thoughtSec })) {
    // 没放进去（这期间补拉已经把它放进去了）：这条就算播完了
    live = null;
    done();
    return;
  }
  watchdog = window.setTimeout(finish, WATCHDOG_MS);
}

/** 正在打字的那条落定，接着播下一条。 */
function finish() {
  window.clearTimeout(watchdog);
  watchdog = undefined;
  const was = live;
  live = null;
  if (was) {
    app.set(s => ({ messages: listPatch(s.messages, was.convId, was.msgId, m => (m.typing ? { ...m, typing: false } : m)) }));
    release(was.convId, was.senderId);
  }
  done();
}

function done() {
  playing = false;
  staged = null;
  syncThinking();
  pump();
}

/** 不播了，直接是完整消息。 */
function settle(item: Queued) {
  if (item.thinkSec != null && item.thinkSec >= 1) rememberThought(app.get().me.id, item.convId, item.msg.id, item.thinkSec);
  unholdForPlayback(item.convId, item.msg.id);
  noteArrival(item.convId, item.msg);
  release(item.convId, item.msg.sender_id);
}

/** 它在这段会话里没有在播的、没有排着的、也没有在生成的了：侧栏那一行的「处理中」可以停了。 */
function release(convId: string, senderId: string) {
  if (live && live.convId === convId && live.senderId === senderId) return;
  if (queue.some(q => q.convId === convId && q.msg.sender_id === senderId)) return;
  if (generating.has(keyOf(convId, senderId))) return;
  app.set(s => (s.typingIn.includes(senderId) ? { typingIn: s.typingIn.filter(id => id !== senderId) } : {}));
}

/**
 * 把没播完的都落定：正在打字的那条写完整，排着的直接放进界面。
 * 切换会话、退出登录、重新读这段会话的消息之前调用——不丢消息，也不在新会话里冒出来。
 */
export function flushPlayback() {
  gen++;
  // 排着的，加上已经拿出来、还没开始打字的那一条（它按先后来在最前面）：都要落定
  const pending = starting ? [starting, ...queue] : queue;
  starting = null;
  queue = [];
  window.clearTimeout(timer);
  window.clearTimeout(watchdog);
  timer = watchdog = undefined;
  for (const t of idleTimers.values()) window.clearTimeout(t);
  idleTimers.clear();
  generating.clear();
  staged = null;
  const was = live;
  live = null;
  if (was) app.set(s => ({ messages: listPatch(s.messages, was.convId, was.msgId, m => (m.typing ? { ...m, typing: false } : m)) }));
  playing = false;
  hideThinking();
  for (const item of pending) {
    if (isKnown(item.convId, item.msg.id)) unholdForPlayback(item.convId, item.msg.id);
    else settle(item);
  }
}
