/**
 * 插件门面：实现旧界面挂在 window 上的 CNGP（契约见 plugins/README.md），五个游戏插件一行不改就能在新界面里跑。
 * v4 新增（见 plugins/README.md「对话方」一节）：CNGP.speakers（对话方的登记与代发）、
 * CNGP.textFont（下一段的正文字体）、插件详情页动作（cngp:plugin-action）、用户发言事件（cngp:sent）。
 *
 * 这里只放「不认 React」的那一半：CNGP 对象本身、事件、操作条的登记表、伪装块、面板登记。
 * 面板和选本窗口的壳子是 React 写的（见 host.tsx），它们到这里来取登记的内容。
 *
 * 基座内部的东西插件一样碰不到：它只拿得到 context() 给的只读快照，发消息只能走 send()，
 * 所以插件的消息和手动发的走同一条路，伪装（密文、圆孔）一样管用。
 */

import { api } from '../api/http';
import { toast } from '../lib/toast';
import { app } from '../store/app';
import { coverTextFor } from '../lib/coverLines';

type Render = (el: HTMLElement, ctx: unknown) => void;

/** 插件登记的面板：标题和往一块 DOM 里画的函数 */
export interface PanelSpec {
  title?: string;
  render: Render;
}

/** 插件登记的操作条按钮（CNGP.actions.register 的 spec，见 plugins/README.md） */
export interface ActionSpec {
  id: string;
  placement?: 'append' | `replace:${string}` | `hide:${string}`;
  icon?: string;
  title?: string;
  className?: string;
  match?: (ctx: unknown) => boolean;
  onClick?: (ctx: unknown) => void;
  /** 是哪个插件的脚本登记的（注入那个脚本的时候记下来的） */
  plugin?: string;
}

/** 当前上下文：我、眼前这段会话（接口给的原始形状）、是不是开着思考伪装 */
export interface PluginContext {
  me: { id: string; username: string; nickname: string };
  conv: Record<string, any> | null;
  coverMode: boolean;
}

export interface ConfirmOptions {
  title?: string;
  body?: string;
  okText?: string;
  danger?: boolean;
  onOk?: () => void;
}

/** 全局 openPicker(title) 给回来的三样（旧版同名函数的形状） */
export interface Picker {
  /** 插件往里画自己的东西。拿到手时还没挂到页面上，调用方随后会把它放进窗口 */
  panel: HTMLElement;
  /** 「取消」按钮。行为由基座给：点了关掉这个窗口 */
  cancel: HTMLElement;
  close: () => void;
}

/** 一个对话方（插件提供的虚拟说话者，比如一本书）。 */
export interface SpeakerInfo {
  id: string;
  name: string;
  /** 属于哪个插件（目录里的插件名） */
  plugin?: string;
  /** 对应插件存储里的对象 id（比如书的 id） */
  ref?: string;
}

export interface SpeakerCreateSpec {
  name: string;
  /** 属于哪个插件；不传时服务端也照收（通用能力），插件应当传自己的名字 */
  plugin?: string;
  /** 插件存储里的对象 id；给了就幂等：同一个对象只配一个对话方 */
  ref?: string;
}

/**
 * 对话方的登记与代发。实现由正式数据那一层交进来（bindSpeakers）：落到服务端的
 * /api/speakers，say 按顺序替对话方把每段发出去（每段一条消息，发到它和当前用户的
 * 私聊里，没有就先建），只有创建者用得了。textFont() 先登记的正文字体随下一次 say 一起交上去。
 */
export interface SpeakersApi {
  create(spec: SpeakerCreateSpec): Promise<SpeakerInfo & { conversationId?: string }>;
  list(): Promise<SpeakerInfo[]>;
  remove(id: string): Promise<void>;
  say(id: string, segments: string[]): Promise<void>;
}

export interface CngpApi {
  version: number;
  api: <T = any>(path: string, opts?: { method?: string; body?: unknown }) => Promise<T>;
  toast: (msg: unknown) => void;
  send: (text: string, opts?: { replyTo?: string }) => boolean;
  actions: { register: (spec: ActionSpec) => void; refresh: () => void };
  react: (msgId: string, emoji: string) => Promise<unknown>;
  context: () => PluginContext;
  secureBlock: (text: string, opts?: { tag?: string; key?: string; className?: string }) => HTMLElement;
  on: (name: string, fn: (detail: unknown, e: Event) => void) => void;
  roomMode: (mode: { id: string; label: string }) => void;
  drawer: { setPanel: (spec: PanelSpec | null) => void; close: () => void; isOpen: () => boolean; refresh: () => void };
  confirm: (opts: ConfirmOptions) => void;
  /** 对话方：登记（create / list / remove）与代发（say）。见 plugins/README.md */
  speakers: SpeakersApi;
  /**
   * 接下来有一段文字要用这个网络字体显示（woff2 的 https 地址；null = 清掉）。
   * 只对下一次 speakers.say 生效：字体地址随那几段消息存档，刷新以后那段字还是用同一个字体。
   */
  textFont: (url: string | null) => boolean;
}

declare global {
  interface Window {
    CNGP: CngpApi;
    cngpRoomModes: { id: string; label: string }[];
    openPicker: (title: string) => Picker;
  }
}

/** 眼前这段会话的原始详情（接口给的那份：id、kind、creator_id、members…）。由会话那一层交进来 */
let contextSource: () => Record<string, any> | null = () => null;
/** 替插件发一条消息（走手动发送的同一条路）。由消息那一层交进来 */
let sendHook: ((convId: string, text: string, replyTo: string) => void) | null = null;
/** 样式化的确认窗口。由 React 那一半交进来（要用 antd 的 modal 实例） */
let confirmHook: ((opts: ConfirmOptions) => void) | null = null;
/** 对话方的登记与代发（落到服务端）。由正式数据那一层交进来 */
let speakersHook: SpeakersApi | null = null;

export const bindContextSource = (fn: () => Record<string, any> | null) => {
  contextSource = fn;
};
export const bindPluginSend = (fn: (convId: string, text: string, replyTo: string) => void) => {
  sendHook = fn;
};
export const bindConfirm = (fn: (opts: ConfirmOptions) => void) => {
  confirmHook = fn;
};
export const bindSpeakers = (fn: SpeakersApi) => {
  speakersHook = fn;
};

// ---------- 事件 ----------

/** 派发一个插件事件（cngp:<名字>），结构和触发时机照旧 */
export const emit = (name: string, detail?: unknown) => window.dispatchEvent(new CustomEvent('cngp:' + name, { detail }));

export const context = (): PluginContext => {
  const s = app.get();
  return { me: { id: s.me.id, username: s.me.username, nickname: s.me.nickname }, conv: contextSource(), coverMode: s.effort === 'max' };
};

/** 最近一次打开的会话。插件脚本加载完的时候如果已经开着会话，要替它补发一次「会话打开」 */
let lastOpened: { id: string; conv: Record<string, any> } | null = null;

/** 一段会话打开（详情和消息都读出来了）。记一笔：插件要是还没加载完，回头补发。 */
export function emitConvOpened(id: string, conv: Record<string, any>) {
  lastOpened = { id, conv };
  emit('conv-opened', { id, conv });
}

/**
 * 插件脚本注入完了。已经开着会话的话再发一次「会话打开」。
 * 旧版里插件脚本是异步注入的，第一次打开会话不等它们，脚本加载完之前打开的那一次插件是收不到的，要等下一次切换会话才开始工作。
 */
export function emitPluginsLoaded() {
  emit('plugins-loaded');
  if (!lastOpened || app.get().activeId !== lastOpened.id) return;
  emit('conv-opened', { id: lastOpened.id, conv: contextSource() ?? lastOpened.conv });
}

// ---------- 面板（右侧抽屉） ----------

let panel: { convId: string; spec: PanelSpec } | null = null;

/** 这段会话登记的面板 */
export const panelSpecOf = (convId: string): PanelSpec | null => (panel && panel.convId === convId ? panel.spec : null);

/** 插件登记了一个面板。和旧版一样：用户在这个会话里收起过的话，不替他重新展开 */
export function setPanel(spec: PanelSpec | null) {
  const s = app.get();
  if (!spec) {
    panel = null;
    if (s.pluginPanel) app.set({ pluginPanel: null });
    return;
  }
  if (!s.activeId) return;
  panel = { convId: s.activeId, spec };
  const current = s.pluginPanel?.convId === s.activeId ? s.pluginPanel : null;
  app.set({
    // version 每登记一次加一：壳子看到它变了就把 render 再调一遍
    pluginPanel: { convId: s.activeId, title: spec.title || '面板', version: (current?.version ?? 0) + 1 },
    ...(s.drawerClosedFor !== s.activeId ? { drawerOpen: true } : {}),
  });
}

/** 收起面板，并且记住是在这个会话里收起的 */
export function closePanel() {
  app.set(s => ({ drawerOpen: false, drawerClosedFor: s.activeId ?? null }));
}

/** 让面板重画一遍（插件的状态变了）。面板收着的时候什么都不做，和旧版一样 */
export function refreshPanel() {
  app.set(s => (s.pluginPanel ? { pluginPanel: { ...s.pluginPanel, version: s.pluginPanel.version + 1 } } : {}));
}

/** 换了一段会话：上一个会话的面板不再算，「在这个会话里收起过」也从头记 */
function resetPanelFor(activeId: string | null) {
  if (panel && panel.convId !== activeId) panel = null;
  app.set(s => ({
    ...(s.pluginPanel && s.pluginPanel.convId !== activeId ? { pluginPanel: null } : {}),
    ...(s.drawerClosedFor && s.drawerClosedFor !== activeId ? { drawerClosedFor: null } : {}),
  }));
}

// ---------- 操作条 ----------

const registry: ActionSpec[] = [];
/** 脚本已经注进页面的插件。它们登记的按钮才画得出来（停用以后刷新页面才完全生效，和旧版一致） */
const loaded = new Set<string>();
/** 正在注入的脚本是哪个插件的：它这期间登记的按钮算它的 */
let injecting: string | null = null;

export function registerAction(spec: ActionSpec) {
  if (!spec || !spec.id) return;
  registry.push({ ...spec, plugin: injecting ?? spec.plugin });
  bumpActions();
}
export const bumpActions = () => app.set(s => ({ actionsVersion: s.actionsVersion + 1 }));
/** 开始注入某个插件的脚本 */
export const noteInjecting = (name: string | null) => {
  injecting = name;
};
export const noteLoaded = (name: string) => {
  loaded.add(name);
};

/** 现在该画的插件按钮：只认注入过的插件登记的 */
export const actionSpecs = (): ActionSpec[] => registry.filter(sp => !sp.plugin || loaded.has(sp.plugin));

// ---------- 对话方的正文字体 ----------

/**
 * textFont() 登记的字体地址：随下一次 speakers.say 一起交上去（存进那几条消息）。
 * 校验和宽严都跟服务端一致：https 的 woff2 文件、不带用户信息。
 */
const FONT_URL_MAX = 512;
let pendingFontURL: string | null = null;

export const validFontURL = (raw: string | null): boolean => {
  if (!raw) return true;
  if (raw.length > FONT_URL_MAX) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password && u.pathname.endsWith('.woff2');
  } catch {
    return false;
  }
};

export const takePendingFontURL = (): string | null => {
  const v = pendingFontURL;
  pendingFontURL = null;
  return v;
};

// ---------- 伪装块 ----------

const secureBlocks = new Set<HTMLElement>();
let lastCover: boolean | null = null;

/**
 * 伪装块：返回一个真实的 DOM 节点，插件把它放进自己的面板（海龟汤的谜底）。
 * 结构和消息流里的密文层是同一套（两层叠在同一格、圆孔互补），所以开着最高档时它是密文、悬停才有圆孔，
 * 关掉就恢复明文。面板不用重画，跟着开关走。
 */
export function secureBlock(text: string, opts: { tag?: string; key?: string; className?: string } = {}): HTMLElement {
  const key = opts.key || 'plug-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  const wrap = document.createElement('div');
  wrap.className = 'cx-stack cx-secure' + (opts.className ? ' ' + opts.className : '');
  wrap.style.setProperty('--hole', 'var(--cngp-hole, 140px)');
  wrap.dataset.msgKey = key;
  wrap.dataset.nickname = opts.tag || '密文';
  const real = document.createElement('div');
  real.className = 'cx-real cx-secure-real';
  real.textContent = String(text ?? '');
  const cover = document.createElement('div');
  cover.className = 'cx-cover cx-secure-cover';
  cover.textContent = secureCoverText(key, String(text ?? ''));
  wrap.append(real, cover);
  // 插件重画面板会换掉旧的节点。攒多了就把已经不在页面上的丢掉
  if (secureBlocks.size > 200) for (const el of secureBlocks) if (!el.isConnected) secureBlocks.delete(el);
  secureBlocks.add(wrap);
  wrap.classList.toggle('is-covered', app.get().effort === 'max');
  attachFlashlight(wrap);
  return wrap;
}

/** 这么短以内的秘密内容（一个词、一句话）密文截成和它一样长；更长的（一段谜面）照旧用整段文稿 */
const SECURE_SHORT_RUNES = 80;

/**
 * 伪装块用的密文。短的秘密内容——谁是卧底里自己的词就一两个词——密文按原文一行一行截成一样长：
 * 不然整段文稿有七八行、词只有一行，块被撑得很高，鼠标停上去圆孔里多半是空的。
 * 还是只由 key 决定：同一个块每次画出来密文都一样。
 */
function secureCoverText(key: string, text: string): string {
  const lengths = text.split('\n').map(line => Array.from(line).length);
  if (lengths.reduce((a, b) => a + b, 0) > SECURE_SHORT_RUNES) return coverTextFor(key);
  const source = Array.from(coverTextFor(key) + coverTextFor(key + '-') + coverTextFor(key + '--'));
  let at = 0;
  return lengths.map(n => {
    const out = source.slice(at, at + n).join('');
    at += n;
    return out;
  }).join('\n');
}

/** 开关变了：所有还挂在页面上的伪装块跟着盖住 / 露出 */
function syncCover() {
  const on = app.get().effort === 'max';
  if (on === lastCover) return;
  lastCover = on;
  for (const el of secureBlocks) {
    if (!on) el.classList.remove('is-reveal', 'is-flash');
    el.classList.toggle('is-covered', on);
  }
}

/** 触屏按一下之后，圆孔亮多久 */
const FLASH_MS = 1600;

/** 手电筒：光标位置写进 CSS 变量，原文层和密文层用互补的圆形遮罩。和消息流里的那一套是同一个做法 */
function attachFlashlight(el: HTMLElement) {
  let timer: number | undefined;
  const light = (x: number, y: number) => {
    const r = el.getBoundingClientRect();
    el.style.setProperty('--fx', `${x - r.left}px`);
    el.style.setProperty('--fy', `${y - r.top}px`);
    el.classList.add('is-reveal');
    const node = document.querySelector<HTMLElement>('.cx-torch');
    if (node) {
      node.style.left = `${x}px`;
      node.style.top = `${y}px`;
      node.classList.add('is-on');
    }
  };
  const putOut = () => {
    el.classList.remove('is-reveal');
    document.querySelector('.cx-torch')?.classList.remove('is-on');
  };
  el.addEventListener('pointermove', e => {
    if (!el.classList.contains('is-covered')) return;
    light(e.clientX, e.clientY);
  });
  el.addEventListener('pointerleave', () => {
    if (el.classList.contains('is-flash')) return;
    putOut();
  });
  el.addEventListener('pointerdown', e => {
    if (!el.classList.contains('is-covered') || e.pointerType === 'mouse') return;
    light(e.clientX, e.clientY);
    el.classList.add('is-flash');
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      el.classList.remove('is-flash');
      putOut();
    }, FLASH_MS);
  });
}

// ---------- 装到 window 上 ----------

let installed = false;

/** CNGP 装好了没有。插件脚本要等它装好再注入：脚本一上来就看有没有 CNGP，没有的话它自己就退出了。 */
let markReady: () => void = () => undefined;
export const cngpReady = new Promise<void>(resolve => {
  markReady = resolve;
});

/**
 * 装 CNGP。CNGP 对象只在正式界面装一次；选本窗口的壳子每次都重新接上——
 * 退出登录再登录（不刷新页面），壳子是新挂的一个实例，旧的那个已经不在了，还指着它的话窗口再也弹不出来。
 */
export function installCngp(openPicker: (title: string) => Picker) {
  window.openPicker = openPicker;
  if (installed) return;
  installed = true;
  markReady();
  // 插件贡献的群聊模式。脚本还没注入的时候就得有这个数组
  window.cngpRoomModes = window.cngpRoomModes || [];
  window.CNGP = {
    version: 4,
    api: (path, opts) => api(path, opts),
    toast: msg => toast.info(String(msg ?? '')),
    send: (text, opts = {}) => {
      const conv = app.get().activeId;
      if (!conv) {
        toast.info('请先选择一个会话');
        return false;
      }
      // 走手动发送的同一条路：连着就发 WebSocket，否则走 HTTP。自己的消息照旧直接显示、最高档下照旧换密文
      sendHook?.(conv, String(text ?? ''), opts.replyTo || '');
      return true;
    },
    actions: { register: registerAction, refresh: bumpActions },
    react: (msgID, emoji) =>
      api(`/api/conversations/${encodeURIComponent(app.get().activeId ?? '')}/messages/${encodeURIComponent(msgID)}/react`, { body: { emoji } }).catch((e: unknown) => {
        toast.error(e instanceof Error && e.message ? e.message : '操作失败');
      }),
    context,
    secureBlock,
    on: (name, fn) => {
      window.addEventListener('cngp:' + name, e => fn((e as CustomEvent).detail, e));
    },
    roomMode: mode => {
      window.cngpRoomModes.push(mode);
    },
    drawer: {
      setPanel: spec => setPanel(spec),
      close: () => closePanel(),
      isOpen: () => !!app.get().drawerOpen,
      refresh: () => refreshPanel(),
    },
    confirm: opts => confirmHook?.(opts),
    speakers: {
      create: async spec => {
        if (!speakersHook) throw new Error('对话方功能还没就绪');
        return speakersHook.create(spec);
      },
      list: async () => {
        if (!speakersHook) throw new Error('对话方功能还没就绪');
        return speakersHook.list();
      },
      remove: async id => {
        if (!speakersHook) throw new Error('对话方功能还没就绪');
        await speakersHook.remove(id);
      },
      say: async (id, segments) => {
        if (!speakersHook) throw new Error('对话方功能还没就绪');
        await speakersHook.say(id, segments);
      },
    },
    textFont: url => {
      if (!validFontURL(url)) return false;
      pendingFontURL = url || null;
      return true;
    },
  };
  // 旧版把它挂在 CNGP 上；契约里没写，但有的插件可能会去看
  (window.CNGP as unknown as { actionsRegistry: ActionSpec[] }).actionsRegistry = registry;

  // 换了会话、开关变了：面板和伪装块跟着走
  let lastActive = app.get().activeId;
  app.subscribe(() => {
    const s = app.get();
    if (s.activeId !== lastActive) {
      lastActive = s.activeId;
      resetPanelFor(s.activeId);
    }
    syncCover();
  });
}
