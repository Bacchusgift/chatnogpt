/**
 * 会话：列表（轮询）、打开一段会话、置顶、归档、删除、改标题、归入项目，以及「和某个人开始私聊」。
 * 列表接口每次把每段会话的最后一条消息、置顶、谁在输入都带上，所以侧栏不用把每个会话的消息都读出来。
 */

import { api, errMsg } from '../../api/http';
import { toast } from '../../lib/toast';
import { app, activeConv, listEditsNow, noteListEdit, notePeople, patchConv, putConv, sessionId, settle, viewing, OK, FAIL } from './state';
import { loadModels } from './directory';
import { avatarOf, type ApiConvDetail, type ApiConvSummary } from './format';
import { bindOpenFresh, closeSocket, loadOlder, markRead, openInMessages, pruneStale } from './messages';
import { refreshBots } from './bots';
import { emitConvOpened } from '../../compat/cngp';
import { notifyIncoming } from './notify';
import type { Bot, Conv, Gate, Project } from '../types';

const POLL_MS = 5000;

/** 群的成员名单：列表接口里没有，要取一次会话详情才有。 */
const details = new Map<string, { memberIds: string[]; ownerId: string }>();
/** 刚在本地建出来、列表里还没出现的会话：别因为某一轮列表里没有它就把它当成「没了」 */
const newborn = new Set<string>();

let pollTimer: number | undefined;
let ticks = 0;
let refreshing: Promise<void> | null = null;
let openGen = 0;
/** 登录以后列表已经取到过一次。在那之前来的消息都是以前的消息，不提醒 */
let listedOnce = false;

// ---------- 列表 ----------

function toConv(c: ApiConvSummary): Conv {
  const d = details.get(c.id);
  return {
    id: c.id,
    kind: c.kind === 1 ? 'room' : 'dm',
    title: c.title,
    peerId: c.peer_id || undefined,
    peerNickname: c.peer_nickname || undefined,
    pinned: !!c.pinned_at,
    archived: !!c.archived_at,
    projectId: c.project_id || undefined,
    unread: c.unread_count || 0,
    peerBotDeleted: !!c.peer_bot_deleted,
    peerDeactivated: !!c.peer_deactivated,
    titleCustom: !!c.title_custom,
    memberCount: c.member_count,
    typingIds: c.typing_ids?.length ? [...c.typing_ids] : [],
    memberIds: d?.memberIds ? [...d.memberIds] : undefined,
    ownerId: d?.ownerId,
    // 列表只给了最后一条的摘要：够侧栏显示。对话里用的是另外读出来的完整消息
    lastMsg: c.last_msg_id
      ? {
          id: c.last_msg_id,
          senderId: c.last_sender_id ?? '',
          nickname: '',
          text: c.last_preview ?? '',
          image: c.last_image_id ? { src: '', w: 4, h: 3, alt: '聊天图片', imageId: c.last_image_id } : undefined,
          ts: c.last_ts,
          recalled: c.last_preview === '消息已撤回',
        }
      : undefined,
  };
}

/** 已删除的机器人不在 /api/bots 里了，但和它的对话还在：补一条资料，侧栏和顶栏才有东西可画。 */
function withStubs(convs: Conv[], bots: Bot[]): Bot[] {
  const stubs = convs
    .filter(c => c.peerBotDeleted && c.peerId && !bots.some(b => b.id === c.peerId))
    .map(c => {
      const stub: Bot = {
        id: c.peerId as string, name: c.peerNickname || c.title, avatar: '', bio: '', persona: '',
        isPublic: false, model: '', ownerId: '', deleted: true,
      };
      return stub;
    });
  return stubs.length ? [...bots, ...stubs] : bots;
}

/** 取一次列表并换上。同一时刻只跑一轮。 */
export function refreshConvs(): Promise<void> {
  if (refreshing) return refreshing;
  const my = sessionId();
  refreshing = (async () => {
    try {
      // 取列表的这段时间里本地改过列表（置顶、归档、删除、记已读……）的话，回来的这一份是改动以前的：
      // 不拿它盖掉刚做的改动，马上再取一次（最多三次）。
      // 不这样的话，刚归档的那一行会被晚到的旧列表放回来，一直到下一轮（最多 5 秒）才又收起来
      let d: { conversations: ApiConvSummary[] };
      for (let attempt = 0; ; attempt++) {
        const edits = listEditsNow();
        d = await api<{ conversations: ApiConvSummary[] }>('/api/conversations');
        if (my !== sessionId()) return;
        if (edits === listEditsNow() || attempt >= 3) break;
      }
      const s = app.get();
      const listed = (d.conversations ?? []).map(toConv);
      for (const c of listed) newborn.delete(c.id);
      // 刚在本地建出来的那几段，这一轮列表还没带上：先留着
      const convs = [...listed, ...s.convs.filter(c => newborn.has(c.id) && !listed.some(x => x.id === c.id))];
      notePeople(
        convs
          .filter((c): c is Conv & { peerId: string; peerNickname: string } => c.kind === 'dm' && !!c.peerId && !!c.peerNickname)
          .map(c => ({ id: c.peerId, nickname: c.peerNickname })),
      );
      // 眼前这个会话不在列表里了（被移出群、或者在别处删掉了）：回到没有选中任何会话的状态
      const activeGone =
        !!s.activeId && !newborn.has(s.activeId) && s.convs.some(c => c.id === s.activeId) && !listed.some(c => c.id === s.activeId);
      // 别的会话里来了新消息：提醒一下（响一声、不在眼前的话弹通知）。眼前这段会话里的消息是 WebSocket 送来的，
      // 到的时候已经提醒过了：同一条只提醒一次。
      // 列表里原来就有的会话：最后一条换了就是来了新的。原来没有的会话（别人的第一句话建起来的）：第一次出现也算。
      // 登录后的第一轮列表不算：那是以前的消息
      for (const c of listed) {
        const before = s.convs.find(x => x.id === c.id);
        const last = c.lastMsg;
        if (!last?.id || last.senderId === s.me.id) continue;
        if (before ? before.lastMsg?.id !== last.id : listedOnce) notifyIncoming(c.id, last.id);
      }
      listedOnce = true;
      app.set({ convs, bots: withStubs(convs, s.bots) });
      // 人正看着的会话，列表里却带着未读（打开的时候漏记了，或者在别处也记着）：现在就记成已读，
      // 不然圆点会在人正看着的会话上亮着，一直到下一次切回这个页面
      const watching = app.get().activeId;
      if (watching && viewing(watching) && listed.some(c => c.id === watching && (c.unread ?? 0) > 0)) {
        patchConv(watching, c => ({ ...c, unread: 0 }));
        markRead(watching, true);
      }
      pruneStale(convs);
      void hydrateRooms(listed);
      if (activeGone && s.activeId) settleAfterRemoval(s.activeId);
    } catch {
      // 网络不好：下一轮再试（登录失效已经由请求那一层处理了）
    }
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

/** 群的成员名单：新出现的群、或者人数变了的群，补取一次会话详情。 */
async function hydrateRooms(convs: Conv[]) {
  const todo = convs.filter(c => {
    const d = details.get(c.id);
    return c.kind === 'room' && (!d || d.memberIds.length !== c.memberCount);
  });
  for (const c of todo.slice(0, 6)) {
    if (c.id !== app.get().activeId) await fetchDetail(c.id);
  }
}

/** 每段会话的详情，接口给的原样（id、kind、creator_id、members…）。插件通过 CNGP.context().conv 看的就是这一份 */
const raws = new Map<string, ApiConvDetail>();

export function applyDetail(c: ApiConvDetail) {
  raws.set(c.id, c);
  const memberIds = c.members.map(m => m.id);
  details.set(c.id, { memberIds, ownerId: c.creator_id });
  notePeople(
    c.members.map(m => ({ id: m.id, nickname: m.nickname, isBot: !!m.is_bot, avatar: m.is_bot ? avatarOf(m.avatar_preset, m.avatar_image) : undefined })),
  );
  patchConv(c.id, conv => ({
    ...conv,
    memberIds: [...memberIds],
    ownerId: c.creator_id,
    memberCount: c.member_count,
    peerBotDeleted: conv.peerBotDeleted || !!c.peer_bot_deleted,
    peerDeactivated: conv.peerDeactivated || !!c.peer_deactivated,
  }));
}

/** 取一次会话详情（成员名单）。已经不再是这段会话的成员：把它从列表里去掉。 */
export async function fetchDetail(id: string): Promise<ApiConvDetail | null> {
  try {
    const d = await api<{ conversation: ApiConvDetail }>(`/api/conversations/${encodeURIComponent(id)}`);
    applyDetail(d.conversation);
    return d.conversation;
  } catch (e) {
    const status = (e as { status?: number }).status;
    if (status === 403 || status === 404) {
      details.delete(id);
      app.set(s => ({ convs: s.convs.filter(c => c.id !== id) }));
    }
    return null;
  }
}

/** 开始轮询列表：眼前 5 秒一次，页面在后台时 15 秒一次。一进来先打开最近的一段会话（和旧界面一样）。 */
export async function startPolling(): Promise<void> {
  stopPolling();
  const my = sessionId();
  document.addEventListener('visibilitychange', onVisible);
  await settle(refreshConvs(), loadModels());
  if (my !== sessionId()) return;
  if (app.get().activeId === null) {
    const first = app.get().convs.find(c => !c.archived) ?? app.get().convs[0];
    if (first) void openConversation(first.id);
  }
  if (pollTimer === undefined) {
    pollTimer = window.setInterval(() => {
      ticks++;
      // 页面在后台时降到 15 秒一次
      if (document.hidden && ticks % 3 !== 0) return;
      void refreshConvs();
      // 名单和名册每 30 秒对一次：后来才注册的人、别人新建的机器人也要能选到
      if (ticks % 6 === 0) {
        void loadModels().catch(() => undefined);
        void refreshBots();
      }
    }, POLL_MS);
  }
}

export function stopPolling() {
  window.clearInterval(pollTimer);
  pollTimer = undefined;
  ticks = 0;
  listedOnce = false;
  document.removeEventListener('visibilitychange', onVisible);
  details.clear();
  newborn.clear();
}

/** 切回这个页面：列表马上刷一次，别等下一轮。 */
function onVisible() {
  if (!document.hidden) void refreshConvs();
}

// ---------- 打开会话 ----------

/** 这是不是一段「和机器人的私聊」。 */
export function isBotChat(conv?: Conv | null) {
  return !!conv && conv.kind === 'dm' && !!conv.peerId && app.get().bots.some(b => b.id === conv.peerId);
}

/** 这段私聊的对方是不是对话方（插件提供的虚拟说话者，比如一本书）。 */
export function isSpeakerChat(conv?: Conv | null) {
  const peerId = conv?.kind === 'dm' ? conv.peerId : undefined;
  return !!peerId && app.get().bots.some(b => b.id === peerId && b.kind === 'speaker');
}

/** 某段会话的详情（接口给的原样）；还没取过是 null */
export const convDetailOf = (id: string | null | undefined): ApiConvDetail | null => (id ? raws.get(id) ?? null : null);

/** 这段会话有没有插件登记的面板：有，右侧就能挂抽屉、「…」菜单里多一项展开 / 收起。 */
export function hasPanel(conv?: Conv | null): boolean {
  return !!conv && app.get().pluginPanel?.convId === conv.id;
}

/**
 * 打开一段会话：读它的最近的消息、连上去、记成已读。
 * 正开着的那段再点一次不做任何事，免得消息闪一下。
 */
export async function openConversation(id: string, opts: { botPanel?: boolean } = {}): Promise<void> {
  const s = app.get();
  const conv = s.convs.find(c => c.id === id) ?? null;
  if (s.activeId === id && s.history[id]?.loaded) {
    app.set({ view: 'chat', mobileSidebar: false, modal: null, botPanelOpen: opts.botPanel ? true : s.botPanelOpen });
    return;
  }
  const my = ++openGen;
  app.set({
    view: 'chat',
    activeId: id,
    mobileSidebar: false,
    modal: null,
    replyTo: null,
    attachment: null,
    flashMsgId: null,
    editingId: null,
    drawerOpen: false,
    // 基座自己的「机器人设置」不对对话方打开：它的右侧面板是插件登记的那一块
    botPanelOpen: !!opts.botPanel && isBotChat(conv) && !isSpeakerChat(conv),
    typingIn: [],
    // 私聊：输入框里的模型就是对方
    targetId: conv?.kind === 'dm' ? conv.peerId ?? null : s.targetId,
  });
  // 界面上先清成已读——人在看着它的时候。页面在后台、或者手机上抽屉还盖着的时候不算看过：未读留着，
  // 桌面端的「有没有没看的」也要靠它（notify.ts）。服务端那边等消息读出来、人确实在看着它的时候再记（见下面）
  if (conv?.unread && viewing(id)) patchConv(id, c => ({ ...c, unread: 0 }));
  // 成员名单、对方是不是已删除的机器人，都在会话详情里；和机器人的私聊第一次打开时，也是这一次请求让它先开口
  const [detail, loaded] = await Promise.all([fetchDetail(id), openInMessages(id).catch(() => false)]);
  if (my !== openGen) return;
  if (!detail) {
    // 已经不是这段会话的成员了（被移出群、或者在别处删掉了）
    openGen++;
    closeSocket();
    app.set({ activeId: null, replyTo: null, attachment: null, botPanelOpen: false, typingIn: [] });
    toast.info('这段会话已经不在了');
    return;
  }
  // 刚建出来、列表还没带上的那一段：先放进列表，输入框里的模型也对上它
  if (!app.get().convs.some(c => c.id === id)) {
    newborn.add(id);
    putConv({
      id, kind: detail.kind === 1 ? 'room' : 'dm', title: detail.title, peerId: detail.peer_id || undefined,
      peerNickname: detail.peer_nickname || undefined, peerBotDeleted: !!detail.peer_bot_deleted,
      peerDeactivated: !!detail.peer_deactivated, memberCount: detail.member_count,
    });
  }
  if (detail.peer_id && app.get().activeId === id) app.set({ targetId: detail.peer_id });
  // 告诉服务端「这段读过了」。不看界面上有没有未读：那一笔在打开前就先清成 0 了，照它判断的话服务端一直收不到，
  // 下一轮列表刷新又把未读带回来。列表还没来得及带来的未读（消息刚到不到一轮）也靠这一次记上。
  // 手机上侧栏抽屉还盖着的时候不算看过，这时不记（抽屉关上时见 messages.ts 的 revealActive）
  if (loaded && app.get().activeId === id && viewing(id)) markRead(id, true);
  // 告诉插件「这段会话打开了」（和旧版的 cngp:conv-opened 一样：详情和消息都读出来以后才发）。它据此决定挂不挂面板
  if (app.get().activeId === id) emitConvOpened(id, raws.get(id) ?? detail);
}

bindOpenFresh(async (convId, peerId) => {
  // 欢迎页上发了第一条消息、会话刚刚建出来：等列表带上它，再打开
  newborn.add(convId);
  const w = app.get().people[peerId];
  putConv({ id: convId, kind: 'dm', title: w?.nickname ?? '', peerId, peerNickname: w?.nickname });
  await refreshConvs();
  await openConversation(convId);
});

/** 归档、删除、被移出群之后，如果动的正是眼前这个会话，就换到下一段，或者回到欢迎页。 */
function settleAfterRemoval(goneId: string) {
  const s = app.get();
  if (s.activeId !== goneId) return;
  const next = s.convs.find(c => !c.archived && c.id !== goneId);
  if (next) {
    void openConversation(next.id);
    return;
  }
  openGen++;
  closeSocket();
  app.set({ view: 'chat', activeId: null, replyTo: null, attachment: null, drawerOpen: false, botPanelOpen: false, typingIn: [] });
}

/**
 * 和某个人（或机器人）开始私聊。
 * 平时打开「我和它的那一段」（没有就建一段）——名册、侧栏、模型菜单里点到的都是它。
 * 从「新建会话」里选真人（fresh）照旧每次新开一段；选机器人还是那一段主对话。
 * 出错时不抛，弹一条提示、返回空串。
 */
export async function startChatWith(peerId: string, opts: { botPanel?: boolean; fresh?: boolean } = {}): Promise<string> {
  const my = sessionId();
  const s = app.get();
  const bot = s.bots.find(b => b.id === peerId);
  const existing =
    s.convs.find(c => c.kind === 'dm' && c.peerId === peerId && !c.archived) ?? s.convs.find(c => c.kind === 'dm' && c.peerId === peerId);
  const open = async (id: string) => {
    app.set({ modal: null });
    await openConversation(id, opts);
    return id;
  };
  if (bot?.deleted) {
    if (existing) return open(existing.id);
    toast.warning('这个机器人已删除，不会再回应');
    return '';
  }
  if (existing && (!!bot || !opts.fresh)) return open(existing.id);
  try {
    const path = opts.fresh && !bot ? '/api/conversations/new' : '/api/conversations/with';
    const d = await api<{ conversation: { id: string } }>(path, { body: { peer_id: peerId } });
    if (my !== sessionId()) return '';
    newborn.add(d.conversation.id);
    const w = s.people[peerId];
    putConv({ id: d.conversation.id, kind: 'dm', title: w?.nickname ?? '', peerId, peerNickname: w?.nickname });
    app.set({ modal: null });
    void refreshConvs();
    await openConversation(d.conversation.id, opts);
    return d.conversation.id;
  } catch (e) {
    toast.error(errMsg(e));
    return '';
  }
}

/** 输入框里换模型。在私聊里换 = 换到（或新建）和它的那段对话；欢迎页上只是改掉输入框的目标。 */
export function selectTarget(id: string) {
  const cur = activeConv(app.get());
  if (cur?.kind === 'dm' && cur.peerId !== id) void startChatWith(id);
  else app.set({ targetId: id });
}

/** 搜索命中 / 引用跳转：打开那段会话，滚到那条消息并闪一下。更早的消息还没读出来就先往上翻。 */
export async function flashMessage(convId: string, msgId: string): Promise<void> {
  await openConversation(convId);
  const my = sessionId();
  for (let i = 0; i < 20 && my === sessionId(); i++) {
    if (app.get().messages[convId]?.some(m => m.id === msgId)) break;
    if (!(await loadOlder(convId))) break;
  }
  if (my !== sessionId() || app.get().activeId !== convId) return;
  app.set({ flashMsgId: msgId });
  window.setTimeout(() => {
    if (app.get().flashMsgId === msgId) app.set({ flashMsgId: null });
  }, 2200);
}

// ---------- 会话上的动作 ----------

export async function togglePin(id: string): Promise<Gate> {
  const conv = app.get().convs.find(c => c.id === id);
  if (!conv) return FAIL('');
  const next = !conv.pinned;
  noteListEdit();
  patchConv(id, c => ({ ...c, pinned: next }));
  try {
    await api(`/api/conversations/${encodeURIComponent(id)}/pin`, { method: next ? 'PUT' : 'DELETE' });
    void refreshConvs();
    return OK;
  } catch (e) {
    patchConv(id, c => ({ ...c, pinned: !next }));
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}

export async function setArchived(id: string, archived: boolean): Promise<Gate> {
  noteListEdit();
  patchConv(id, c => ({ ...c, archived }));
  try {
    await api(`/api/conversations/${encodeURIComponent(id)}/archive`, { method: archived ? 'PUT' : 'DELETE' });
    if (archived) settleAfterRemoval(id);
    void refreshConvs();
    return OK;
  } catch (e) {
    patchConv(id, c => ({ ...c, archived: !archived }));
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}

export async function deleteConversation(id: string): Promise<Gate> {
  try {
    await api(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });
    noteListEdit();
    app.set(s => ({
      convs: s.convs.filter(c => c.id !== id),
      modal: null,
      messages: Object.fromEntries(Object.entries(s.messages).filter(([k]) => k !== id)),
    }));
    details.delete(id);
    settleAfterRemoval(id);
    void refreshConvs();
    return OK;
  } catch (e) {
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}

export async function renameConversation(id: string, title: string): Promise<Gate> {
  try {
    await api(`/api/conversations/${encodeURIComponent(id)}`, { method: 'PATCH', body: { title } });
    // 改过标题的私聊从此显示标题，不再显示对方的名字（见 features/chat/display.ts）
    noteListEdit();
    patchConv(id, c => ({ ...c, title, titleCustom: true }));
    app.set({ modal: null });
    // 万一新标题和默认的一模一样（那等于没改），下一轮列表会把它纠正回来
    void refreshConvs();
    return OK;
  } catch (e) {
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}

export async function moveConversation(id: string, projectId: string | undefined): Promise<Gate> {
  try {
    await api(`/api/conversations/${encodeURIComponent(id)}/project`, { method: 'PUT', body: { project_id: projectId ?? '' } });
    noteListEdit();
    patchConv(id, c => ({ ...c, projectId }));
    return OK;
  } catch (e) {
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}

export async function loadProjects(): Promise<void> {
  const d = await api<{ projects: { id: string; name: string }[] }>('/api/projects');
  app.set({ projects: (d.projects ?? []).map((p): Project => ({ id: p.id, name: p.name })) });
}

export async function createProject(name: string): Promise<Gate> {
  try {
    const d = await api<{ project: { id: string; name: string } }>('/api/projects', { body: { name } });
    const p: Project = { id: d.project.id, name: d.project.name };
    app.set(s => ({ projects: [...s.projects, p], projectOpen: { ...s.projectOpen, [p.id]: true }, modal: null }));
    return OK;
  } catch (e) {
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}

export function toggleProjectOpen(pid: string) {
  app.set(s => ({ projectOpen: { ...s.projectOpen, [pid]: !(s.projectOpen[pid] ?? true) } }));
}
