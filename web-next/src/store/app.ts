/**
 * 设计稿的应用状态与动作。真实迁移时，这里的动作就是原来 app.js 里那些顶层函数的对应物，
 * 只是数据来源从 WebSocket / REST 换成了假数据。
 */

import { createStore } from '../lib/store';
import type { AccentId } from '../theme/tokens';
import {
  BOTS, CONVS, ME, MESSAGES, MOCK_NOW, PLUGINS, PROJECTS, who,
  type Bot, type Conv, type ImageRef, type Msg, type PluginMeta, type Project,
} from '../mock/data';
import { playIncoming, resetPlayback } from './playback';

export type Effort = 'off' | 'max';
export type View = 'chat' | 'bots' | 'plugins';
export type Vote = 'up' | 'down';

export type ModalState =
  | { kind: 'newConv' }
  | { kind: 'createRoom'; draft?: { title?: string; invite?: string[]; mode?: string } }
  | { kind: 'members'; convId: string }
  | { kind: 'botNew'; draft?: Partial<Bot> }
  | { kind: 'rename'; convId: string }
  | { kind: 'delete'; convId: string }
  | { kind: 'search'; scope: 'all' | 'conv' }
  | { kind: 'settings' }
  | { kind: 'logout' }
  | null;

export interface Attachment {
  uid: string;
  name: string;
  size: number;
  src: string;
  w: number;
  h: number;
}

/** 「思考中 · Ns」那一行当前属于谁。frozenSec 只给截图用：把秒数定住。 */
export interface Thinking {
  convId: string;
  senderId: string;
  nickname: string;
  isBot: boolean;
  since: number;
  frozenSec?: number;
}

export interface ReplyTo {
  msgId: string;
  nickname: string;
  snippet: string;
}

export interface AppState {
  me: typeof ME;
  accent: AccentId;
  effort: Effort;
  access: string;
  sound: boolean;
  view: View;
  activeId: string | null;
  mobileSidebar: boolean;
  convs: Conv[];
  messages: Record<string, Msg[]>;
  bots: Bot[];
  plugins: PluginMeta[];
  projects: Project[];
  thinking: Thinking | null;
  /** 输入框里选中的模型 / 机器人 */
  targetId: string | null;
  replyTo: ReplyTo | null;
  attachment: Attachment | null;
  modal: ModalState;
  /** 用户在哪个会话里手动收起过面板（该会话内不再自动展开） */
  drawerClosedFor: string | null;
  notifBanner: boolean;
  /** 搜索 / 引用跳转后要高亮一下的消息 */
  flashMsgId: string | null;
  projectOpen: Record<string, boolean>;
  showArchived: boolean;
  votes: Record<string, Vote>;
  /** 截图用：预先填进输入框的文字 */
  prefill: string;
  /** 截图用：打字机停在某个节奏上 */
  typingRate: { step: number; interval: number } | null;
  /** 截图用：不再自动安排对方回复 */
  holdReplies: boolean;
  /** 正在原地点开编辑的自己那条消息 */
  editingId: string | null;
  /** 透视圆孔光圈的可见度（%） */
  revealOpacity: number;
  /** 插件面板（右侧抽屉）是否展开 */
  drawerOpen: boolean;
  /** 机器人对话右侧的资料与配置面板是否展开 */
  botPanelOpen: boolean;
}

const initialState: AppState = {
  me: ME,
  accent: 'electric',
  effort: 'off',
  access: '完全访问',
  sound: true,
  view: 'chat',
  activeId: 'hotpot',
  mobileSidebar: false,
  convs: CONVS,
  messages: MESSAGES,
  bots: BOTS,
  plugins: PLUGINS,
  projects: PROJECTS,
  thinking: null,
  targetId: null,
  replyTo: null,
  attachment: null,
  modal: null,
  drawerClosedFor: null,
  notifBanner: true,
  flashMsgId: null,
  projectOpen: { p_read: true, p_work: true },
  showArchived: false,
  votes: {},
  prefill: '',
  typingRate: null,
  holdReplies: false,
  editingId: null,
  revealOpacity: 100,
  drawerOpen: false,
  botPanelOpen: false,
};

export const app = createStore<AppState>(initialState);

// ---------- 小工具 ----------

let seq = 0;
export const newId = (prefix = 'm') => `${prefix}_${Date.now().toString(36)}_${(++seq).toString(36)}`;

/** 假时钟：新消息的时间从「现在」往后一秒秒走。 */
let clock = MOCK_NOW;
export const tick = () => ++clock;

const appendMsg = (all: Record<string, Msg[]>, convId: string, m: Msg) => ({
  ...all,
  [convId]: [...(all[convId] ?? []), m],
});

const patchMsg = (all: Record<string, Msg[]>, convId: string, msgId: string, fn: (m: Msg) => Msg) => ({
  ...all,
  [convId]: (all[convId] ?? []).map(m => (m.id === msgId ? fn(m) : m)),
});

const findMsg = (s: AppState, convId: string, msgId: string) =>
  (s.messages[convId] ?? []).find(m => m.id === msgId);

const activeConv = (s: AppState) => (s.activeId ? s.convs.find(c => c.id === s.activeId) ?? null : null);

export { activeConv, findMsg };

// ---------- 导航 ----------

export function openConversation(id: string, opts: { botPanel?: boolean } = {}) {
  resetPlayback();
  const s = app.get();
  const conv = s.convs.find(c => c.id === id);
  app.set({
    view: 'chat',
    activeId: id,
    mobileSidebar: false,
    replyTo: null,
    attachment: null,
    flashMsgId: null,
    drawerOpen: panelOpenFor(s, id),
    botPanelOpen: !!opts.botPanel && isBotChat(conv),
    // 私聊：输入框里的模型就是对方
    targetId: conv?.kind === 'dm' ? conv.peerId ?? null : s.targetId,
    convs: conv?.unread
      ? s.convs.map(c => (c.id === id ? { ...c, unread: 0 } : c))
      : s.convs,
  });
}

/** 这个会话有没有插件面板（设计稿里只有海龟汤做了面板）。 */
export function hasPanel(conv?: Conv | null) {
  return !!conv && conv.mode === 'turtle-soup';
}

/** 插件面板该不该展开：会话有面板就自动展开，除非用户在这个会话里手动收起过。 */
function panelOpenFor(s: AppState, convId: string) {
  return hasPanel(s.convs.find(c => c.id === convId)) && s.drawerClosedFor !== convId;
}

/** 这是不是一段「和机器人的私聊」。 */
export function isBotChat(conv?: Conv | null) {
  return !!conv && conv.kind === 'dm' && !!conv.peerId && app.get().bots.some(b => b.id === conv.peerId);
}

/** 点对话顶栏上的头像：展开或收起这个机器人的资料与配置面板。 */
export function toggleBotPanel(open?: boolean) {
  app.set({ botPanelOpen: open ?? !app.get().botPanelOpen });
}

export function toggleDrawer(open?: boolean) {
  const s = app.get();
  const next = open ?? !s.drawerOpen;
  app.set({ drawerOpen: next, drawerClosedFor: next ? null : s.activeId });
}

export function openView(view: View) {
  app.set({ view, mobileSidebar: false, modal: null });
}

/** 输入框里换模型。在私聊里换 = 换到（或新建）和它的那段对话；欢迎页上只是改掉输入框的目标。 */
export function selectTarget(id: string) {
  const s = app.get();
  const cur = activeConv(s);
  if (cur?.kind === 'dm' && cur.peerId !== id) startChatWith(id);
  else app.set({ targetId: id });
}

/**
 * 和某个人（或机器人）开始私聊：已经有就打开，没有就建一个。
 * 每个人和同一个机器人只有这一段主对话——名册、侧栏、模型菜单里点到的都是它。
 */
export function startChatWith(peerId: string, opts: { botPanel?: boolean } = {}): string {
  const s = app.get();
  const existing = s.convs.find(c => c.kind === 'dm' && c.peerId === peerId);
  if (existing) {
    app.set({ modal: null });
    openConversation(existing.id, opts);
    return existing.id;
  }
  const w = who(peerId);
  const conv: Conv = { id: newId('c'), kind: 'dm', title: w?.nickname ?? '', peerId };
  app.set({ convs: [conv, ...s.convs], modal: null });
  openConversation(conv.id, opts);
  // 只有创建者打开自己的机器人时，它会先开口；别人的团队机器人要等你先说话
  const bot = s.bots.find(b => b.id === peerId);
  if (bot && !bot.deleted && bot.ownerId === s.me.id && !s.holdReplies) playIncoming(conv.id, peerId, greetingFor(bot));
  return conv.id;
}

/** 机器人的开场白（真实实现里这句由模型生成，这里用固定文案代替）。 */
export function greetingFor(bot: Bot) {
  if (bot.persona.includes('深夜')) return '……你好，我是' + bot.name + ' ' + bot.emoji + '。睡不着的话，可以跟我说说。';
  const ability = bot.bio.replace(/^[^：:]*[：:]/, '').trim();
  return '你好，我是' + bot.name + ' ' + bot.emoji + '。' + (ability ? '我可以' + ability + '。' : '想聊什么都行。');
}

// ---------- 发送与收信 ----------

/** 现在能不能发、发给谁。 */
export function canSend(): { ok: true } | { ok: false; reason: string } {
  const s = app.get();
  const conv = activeConv(s);
  if (conv?.peerBotDeleted) return { ok: false, reason: '这个机器人已删除，不会再回应' };
  if (!conv && !s.targetId) return { ok: false, reason: '请先选择一个模型' };
  return { ok: true };
}

export function sendMessage(text: string) {
  const s = app.get();
  const gate = canSend();
  if (!gate.ok) return gate;
  const trimmed = text.trim();
  if (!trimmed && !s.attachment) return { ok: false, reason: '' };

  let convId = s.activeId;
  if (!convId) {
    const peer = s.targetId as string;
    const w = who(peer);
    const conv: Conv = { id: newId('c'), kind: 'dm', title: w?.nickname ?? '', peerId: peer };
    convId = conv.id;
    app.set({ convs: [conv, ...s.convs], activeId: convId });
  }
  const att = s.attachment;
  const image: ImageRef | undefined = att ? { src: att.src, w: att.w, h: att.h, alt: att.name } : undefined;
  const msg: Msg = {
    id: newId(),
    senderId: s.me.id,
    nickname: s.me.nickname,
    text: trimmed,
    image,
    ts: tick(),
    replyTo: s.replyTo?.msgId,
  };
  app.set({
    messages: appendMsg(s.messages, convId, msg),
    replyTo: null,
    attachment: null,
  });
  if (!s.holdReplies) scheduleReply(convId, trimmed);
  return { ok: true };
}

const GENERIC_REPLIES = ['嗯嗯，收到。', '哈哈，好。', '让我想一下，稍等。', '可以呀，那就这么定了。', '刚看到，我现在回你。'];
const ROOM_REPLIES: Record<string, string[]> = {
  hotpot: ['好，那我七点前到。要不要我先去排队？', '忌口的话我能吃辣，微辣就行。', '收到。我带两瓶酸梅汤过去，解辣。', '江边晚上风大，记得多穿一件。'],
  soup: ['那我换个角度问：他敲门的时候，希望门是锁着的吗？', '等等，让我捋一下前面几条。', '所以敲门这件事本身不犯法，对吧？'],
  photo: ['五点半……我先去睡个回笼觉。', '带电池，湿地那边没有充电的地方。'],
  murder: ['我来！角色可以随机分。', '六个人的话刚好，不用凑 NPC 了。'],
  '*': ['好呀，那就这么定了。', '我这边没问题。', '等我十分钟，回头细说。'],
};
const BOT_REPLIES: Record<string, string[]> = {
  b_tang: ['是也不是。再想想：咖啡停下来之后，对方哭，是因为高兴还是因为难过？', '这个问题问到点子上了——是。', '无关。我们不聊咖啡的牌子 😌'],
  b_watcher: ['……嗯。我在听。', '夜还长，你慢慢说。'],
  b_gua: ['呱！我在呢。', '收到，我记下了。', '好呀，然后呢？'],
  '*': ['收到，我记下了。', '好的。'],
};

let rotation: Record<string, number> = {};

/** 假装对方在打字：决定谁来回、回什么，然后交给播放队列。 */
function scheduleReply(convId: string, text: string) {
  const s = app.get();
  const conv = s.convs.find(c => c.id === convId);
  if (!conv) return;
  const others = (conv.kind === 'room' ? conv.memberIds ?? [] : [conv.peerId ?? '']).filter(id => id !== s.me.id);

  // 被 @ 到的人优先
  const mentioned = others.find(id => {
    const w = who(id);
    return !!w && text.includes('@' + w.nickname);
  });
  let replier = mentioned ?? null;
  if (!replier && conv.kind === 'dm') replier = others[0] ?? null;
  if (!replier && conv.kind === 'room') {
    const humans = others.filter(id => !who(id)?.isBot);
    if (!humans.length) return;
    const i = (rotation[convId] = ((rotation[convId] ?? -1) + 1) % humans.length);
    replier = humans[i];
  }
  if (!replier) return;
  const w = who(replier);
  if (w?.isBot) {
    const bot = s.bots.find(b => b.id === replier);
    if (bot?.deleted) return;
    // 群里没被点到的机器人，接不接由它自己决定。那是后端的判断，设计稿里不模拟：没被点到就不出声
    if (conv.kind === 'room' && !mentioned) return;
  }

  const pool = w?.isBot
    ? BOT_REPLIES[replier] ?? BOT_REPLIES['*']
    : (ROOM_REPLIES[convId] ?? ROOM_REPLIES['*']).concat(GENERIC_REPLIES);
  const replyText = pool[(seq + text.length) % pool.length];
  // 引用回复：对方有三分之一概率引用你刚说的这句
  const lastMine = [...(app.get().messages[convId] ?? [])].reverse().find(m => m.senderId === s.me.id);
  const quote = lastMine && text.length > 8 ? lastMine.id : undefined;

  playIncoming(convId, replier, replyText, { replyTo: quote });
}

export function finishTyping(convId: string, msgId: string) {
  app.set(s => ({ messages: patchMsg(s.messages, convId, msgId, m => ({ ...m, typing: false })) }));
}

// ---------- 消息上的小动作 ----------

export function toggleReaction(convId: string, msgId: string, emoji: string) {
  app.set(s => ({
    messages: patchMsg(s.messages, convId, msgId, m => {
      const reactions: Record<string, string[]> = { ...(m.reactions ?? {}) };
      const list = reactions[emoji] ?? [];
      const mine = s.me.nickname;
      const next = list.includes(mine) ? list.filter(n => n !== mine) : [...list, mine];
      if (next.length) reactions[emoji] = next;
      else delete reactions[emoji];
      return { ...m, reactions };
    }),
  }));
}

export function setVote(msgId: string, vote: Vote | null) {
  app.set(s => {
    const votes = { ...s.votes };
    if (vote) votes[msgId] = vote;
    else delete votes[msgId];
    return { votes };
  });
}

export function startReply(convId: string, msgId: string) {
  const s = app.get();
  const m = findMsg(s, convId, msgId);
  if (!m) return;
  app.set({
    replyTo: { msgId, nickname: m.nickname, snippet: m.image && !m.text ? '[图片]' : m.text.replace(/\s+/g, ' ').slice(0, 60) },
  });
}

export function flashMessage(convId: string, msgId: string) {
  openConversation(convId);
  app.set({ flashMsgId: msgId });
  window.setTimeout(() => app.set({ flashMsgId: null }), 2200);
}

// ---------- 编辑与撤回 ----------

export function editMessage(convId: string, msgId: string, text: string) {
  app.set(s => ({ messages: patchMsg(s.messages, convId, msgId, m => ({ ...m, text })) }));
}

/** 撤回：气泡里只剩一句「消息已撤回」，原文放回输入框。 */
export function recallMessage(convId: string, msgId: string) {
  const s = app.get();
  const m = findMsg(s, convId, msgId);
  if (!m || m.recalled) return;
  app.set({
    messages: patchMsg(s.messages, convId, msgId, x => ({ ...x, text: '消息已撤回', image: undefined, replyTo: undefined, reactions: {}, recalled: true })),
    prefill: s.prefill.trim() ? m.text + '\n' + s.prefill : m.text,
  });
}

/** 引用着某条消息直接发出去（海龟汤的裁决按钮就是这么用的）。 */
export function sendQuoteReply(convId: string, msgId: string, text: string) {
  const s = app.get();
  const msg: Msg = { id: newId(), senderId: s.me.id, nickname: s.me.nickname, text, ts: tick(), replyTo: msgId };
  app.set({ messages: appendMsg(s.messages, convId, msg) });
}

// ---------- 会话管理 ----------

export function togglePin(id: string) {
  app.set(s => ({ convs: s.convs.map(c => (c.id === id ? { ...c, pinned: !c.pinned } : c)) }));
}

/** 归档 / 还原后，如果动的正是当前会话，就切到下一个或回欢迎页。 */
function settleAfterRemoval(goneId: string) {
  const s = app.get();
  if (s.activeId !== goneId) return;
  const next = s.convs.find(c => !c.archived && c.id !== goneId);
  if (next) {
    app.set({ view: 'chat', activeId: next.id, replyTo: null, attachment: null, drawerOpen: panelOpenFor(s, next.id), botPanelOpen: false });
  } else {
    app.set({ view: 'chat', activeId: null, replyTo: null, attachment: null, drawerOpen: false, botPanelOpen: false });
  }
}

export function setArchived(id: string, archived: boolean) {
  app.set(s => ({ convs: s.convs.map(c => (c.id === id ? { ...c, archived } : c)) }));
  if (archived) settleAfterRemoval(id);
}

export function deleteConversation(id: string) {
  resetPlayback();
  app.set(s => ({ convs: s.convs.filter(c => c.id !== id), modal: null }));
  settleAfterRemoval(id);
}

export function renameConversation(id: string, title: string) {
  app.set(s => ({ convs: s.convs.map(c => (c.id === id ? { ...c, title } : c)), modal: null }));
}

export function toggleProjectOpen(pid: string) {
  app.set(s => ({ projectOpen: { ...s.projectOpen, [pid]: !(s.projectOpen[pid] ?? true) } }));
}

export function moveConversation(id: string, projectId: string | undefined) {
  app.set(s => ({ convs: s.convs.map(c => (c.id === id ? { ...c, projectId } : c)) }));
}

export function createProject(name: string) {
  const p: Project = { id: newId('p'), name };
  app.set(s => ({ projects: [...s.projects, p], projectOpen: { ...s.projectOpen, [p.id]: true }, modal: null }));
}

// ---------- 群聊 ----------

export function createRoom(input: { title: string; invite: string[]; mode: string }): string {
  const s = app.get();
  const id = newId('room');
  const conv: Conv = {
    id,
    kind: 'room',
    title: input.title.trim() || '新的群聊',
    memberIds: [s.me.id, ...input.invite],
    ownerId: s.me.id,
    mode: input.mode || undefined,
  };
  // 剧本杀组局：创建后自动发一条组局消息
  const opener: Msg | null =
    input.mode === 'murder-mystery'
      ? {
          id: newId(), senderId: s.me.id, nickname: s.me.nickname,
          text: `🎭 发起剧本杀组局：「${conv.title}」，一起讨论剧本、角色与时间。`,
          ts: tick(),
        }
      : null;
  app.set({
    convs: [conv, ...s.convs],
    messages: opener ? appendMsg(s.messages, id, opener) : s.messages,
    modal: null,
  });
  openConversation(id);
  return id;
}

export function addMember(convId: string, userId: string) {
  const s = app.get();
  const conv = s.convs.find(c => c.id === convId);
  if (!conv?.memberIds || conv.memberIds.includes(userId)) return;
  const ids = conv.memberIds;
  const w = who(userId);
  const joinMsg: Msg = {
    id: newId(), senderId: s.me.id, nickname: s.me.nickname,
    text: w?.isBot ? `把机器人 ${w.nickname} 加入了群聊` : `邀请 ${w?.nickname ?? ''} 加入了群聊`,
    ts: tick(),
  };
  app.set({
    convs: s.convs.map(c => (c.id === convId ? { ...c, memberIds: [...ids, userId] } : c)),
    messages: appendMsg(s.messages, convId, joinMsg),
  });
}

export function removeMember(convId: string, userId: string) {
  app.set(s => ({
    convs: s.convs.map(c => (c.id === convId && c.memberIds ? { ...c, memberIds: c.memberIds.filter(id => id !== userId) } : c)),
  }));
}

// ---------- 机器人 ----------

export function saveBot(input: Omit<Bot, 'id' | 'ownerId'>, id?: string): string {
  const s = app.get();
  if (id) {
    // 侧栏和顶栏显示的一直是机器人自己的名字，所以对话标题不用跟着改
    app.set({ bots: s.bots.map(b => (b.id === id ? { ...b, ...input } : b)) });
    return id;
  }
  const bot: Bot = { ...input, id: newId('b'), ownerId: s.me.id };
  const conv: Conv = { id: newId('c'), kind: 'dm', title: bot.name, peerId: bot.id };
  app.set({
    bots: [...s.bots, bot],
    convs: [conv, ...s.convs],
    modal: null,
  });
  openConversation(conv.id);
  if (!s.holdReplies) playIncoming(conv.id, bot.id, greetingFor(bot));
  return bot.id;
}

/** 删除机器人：它不再回应、从各处列表消失；已有的私聊和历史消息保留（只读）。 */
export function deleteBot(botId: string) {
  app.set(s => ({
    bots: s.bots.map(b => (b.id === botId ? { ...b, deleted: true } : b)),
    convs: s.convs.map(c => (c.peerId === botId ? { ...c, peerBotDeleted: true } : c)),
    botPanelOpen: false,
  }));
}

// ---------- 插件 ----------

export function togglePlugin(name: string) {
  app.set(s => ({ plugins: s.plugins.map(p => (p.name === name ? { ...p, enabled: !p.enabled } : p)) }));
}

// ---------- 输入框状态 ----------

export function setAttachment(att: Attachment | null) {
  app.set({ attachment: att });
}

export function setEffort(effort: Effort) {
  app.set({ effort });
}

export function setPrefill(prefill: string) {
  app.set({ prefill });
}
