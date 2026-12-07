/**
 * 正式实现的状态和一些到处要用的小工具。
 * 具体的动作按事情分开写：session（登录）、conversations（会话列表）、messages（消息）、
 * bots（机器人）、rooms（群聊和成员）。
 */

import { createStore } from '../../lib/store';
import { prefs } from '../../lib/settings';
import { bindDirectory } from '../who';
import type { AppState, Conv, Gate, Msg, Person } from '../types';

const freshState = (): AppState => ({
  me: { id: '', username: '', nickname: '', color: '#8fae72', desc: '' },
  accent: prefs.accent(),
  effort: prefs.effort(),
  access: '完全访问',
  sound: prefs.sound(),
  view: 'chat',
  activeId: null,
  mobileSidebar: false,
  convs: [],
  messages: {},
  bots: [],
  models: [],
  plugins: [],
  projects: [],
  thinking: null,
  targetId: null,
  replyTo: null,
  attachment: null,
  modal: null,
  drawerClosedFor: null,
  // 系统通知的引导是「通知」那一步的事，这一轮不弹
  notifBanner: false,
  flashMsgId: null,
  projectOpen: {},
  showArchived: false,
  votes: {},
  prefill: '',
  typingRate: null,
  holdReplies: true,
  editingId: null,
  revealOpacity: prefs.revealOpacity(),
  drawerOpen: false,
  botPanelOpen: false,
  // 插件面板（右侧抽屉）和操作条上插件登记的按钮，见 compat/cngp.ts
  pluginPanel: null,
  actionsVersion: 0,
  authed: false,
  people: {},
  history: {},
  typingIn: [],
  drafts: {},
  botsEnabled: false,
  isAdmin: false,
  hasDefaultModel: false,
  providers: [],
  providerDefault: null,
  builtinModel: null,
});

export const app = createStore<AppState>(freshState());
export { freshState };

export const OK: Gate = { ok: true };
export const FAIL = (reason: string): Gate => ({ ok: false, reason });

/**
 * 登录态的代号。每登录或退出一次就加一：之前发出去的请求回来以后发现对不上，
 * 就知道那已经是上一个登录态的事了，不再去动界面。
 */
let session = 0;
export const sessionId = () => session;
export const newSession = () => ++session;

export const me = () => app.get().me;

/** 头像底色：按 id 定，同一个人在谁的界面上都是这个颜色。 */
const AVATAR_COLORS = ['#cf8468', '#7890b4', '#a58bc0', '#c7a35c', '#63ab9b', '#9097a1', '#8fae72', '#b98aa0'];
export function colorFor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

/** 去掉值是 undefined 的字段，展开的时候才不会把已有的值冲掉。 */
const defined = <T extends object>(obj: T) =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;

/**
 * 往名单里记几个人（或机器人）。同一个人第二次记：只补这次给了的字段，其余留着。
 * 真人的头像底色按 id 算；机器人没有底色（它有插画头像）。
 */
export function notePeople(list: Array<Partial<Person> & { id: string }>) {
  const { people } = app.get();
  const next = { ...people };
  let changed = false;
  for (const p of list) {
    if (!p.id || !p.nickname) continue;
    const old = people[p.id];
    const merged: Person = { ...(old ?? { nickname: p.nickname, isBot: false }), ...defined(p) };
    if (merged.isBot) delete merged.color;
    else merged.color = colorFor(p.id);
    if (!old || JSON.stringify(old) !== JSON.stringify(merged)) {
      next[p.id] = merged;
      changed = true;
    }
  }
  if (changed) app.set({ people: next });
}

// 界面零件问「这个人是谁」：从名单里查
bindDirectory(id => app.get().people[id] ?? null);

export const activeConv = (s: AppState) => (s.activeId ? s.convs.find(c => c.id === s.activeId) ?? null : null);

export function patchConv(id: string, fn: (c: Conv) => Conv) {
  app.set(s => {
    let found = false;
    const convs = s.convs.map(c => {
      if (c.id !== id) return c;
      found = true;
      return fn(c);
    });
    return found ? { convs } : {};
  });
}

/**
 * 本地改过会话列表就加一：置顶、归档、删除、改标题、归进项目、记已读、刚建出来的会话。
 * 取列表的请求发出去以后这个数变了，回来的那一份就是改动以前的——会话那一层不拿它盖掉刚做的改动
 * （见 conversations.ts 的 refreshConvs）。不然刚置顶 / 刚归档的那一行会被晚到的旧列表盖回去，一直到下一轮（最多 5 秒）。
 */
let listEdits = 0;
export const noteListEdit = () => {
  listEdits++;
};
export const listEditsNow = () => listEdits;

/** 把一段会话放进列表（已经在里面就不动）。 */
export function putConv(conv: Conv) {
  noteListEdit();
  app.set(s => (s.convs.some(c => c.id === conv.id) ? {} : { convs: [conv, ...s.convs] }));
}

export const listAppend = (all: AppState['messages'], convId: string, m: Msg): AppState['messages'] => ({
  ...all,
  [convId]: [...(all[convId] ?? []), m],
});

export const listPatch = (all: AppState['messages'], convId: string, msgId: string, fn: (m: Msg) => Msg): AppState['messages'] => {
  const list = all[convId];
  if (!list?.some(m => m.id === msgId)) return all;
  return { ...all, [convId]: list.map(m => (m.id === msgId ? fn(m) : m)) };
};

export const findMsg = (s: AppState, convId: string, msgId: string) => (s.messages[convId] ?? []).find(m => m.id === msgId);

/**
 * 这个会话现在是不是就在眼前、而且页面可见（这时来的消息算「读了」）。
 * 手机上侧栏抽屉盖着的时候不算在眼前：抽屉底下那段会话虽然还选中着，但人看的是抽屉。
 */
export const viewing = (convId: string) => {
  const s = app.get();
  return s.activeId === convId && !document.hidden && !s.mobileSidebar;
};

export const uniq = (xs: string[]) => [...new Set(xs)];

/** 等几个 Promise 都落定才返回，其中一个出错不影响别的。不是 Promise 的（比如 undefined）直接跳过。 */
export const settle = async (...tasks: unknown[]) => {
  await Promise.all(tasks.filter((t): t is Promise<unknown> => t instanceof Promise).map(t => t.catch(() => undefined)));
};
