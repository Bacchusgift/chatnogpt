/**
 * 通知和未读（MIGRATION.md 4.3）：系统通知、提示音、桌面端的未读状态。
 *
 * 都从「来了一条别人的消息」这一个入口走：notifyIncoming(会话, 消息)。
 * 眼前这段会话里的消息是 WebSocket 送来的，别处的消息是列表轮询发现的，两处都调它。
 *
 * 和旧界面不一样的几处（已经定了的）：
 * - 系统通知的标题固定是站名，正文固定写「你有一条新消息」：不带对方的名字，不带原文，思考强度各档都一样。
 * - 标签页的标题固定是站名，不在前面加「(N)」。
 * - 不用浏览器的应用角标（navigator.setAppBadge / clearAppBadge）：在桌面端里它会把数字放到任务栏图标上。
 *   有没有没看的消息只告诉桌面壳（setUnread，只有「有 / 没有」）。
 * - 系统通知自己不出声，声音由「新消息提示音」这个开关管（两声，880Hz → 660Hz）。
 */

import { prefs } from '../../lib/settings';
import { app } from './state';

export const SITE_NAME = 'ChatNoGPT';
export const NOTIF_BODY = '你有一条新消息';
/** 和 /manifest.json 里同一个图标 */
const ICON = '/icons/icon-192.png';

const tagOf = (convId: string) => `cngp-${convId}`;
const convOfTag = (tag: unknown) => {
  const t = String(tag ?? '');
  return t.startsWith('cngp-') ? t.slice(5) : '';
};

/** 点了通知以后要做的事：切到那段会话。由会话那一层交进来（免得这里反过来依赖它） */
let openHook: ((convId: string) => void) | null = null;
export const bindNotifOpen = (fn: (convId: string) => void) => {
  openHook = fn;
};

/** 已经提醒过的消息：WebSocket 和列表轮询会看到同一条，只提醒一次。只留最近的一批 */
const told = new Set<string>();
const noteTold = (msgId: string) => {
  if (told.has(msgId)) return false;
  if (told.size > 400) told.clear();
  told.add(msgId);
  return true;
};

const hasNotify = () => typeof Notification !== 'undefined';

/** 这条消息已经在眼皮底下：就是眼前这段会话、页面可见、窗口有焦点、手机上侧栏抽屉没盖着。这时不弹通知 */
const inView = (convId: string) => {
  const s = app.get();
  return s.activeId === convId && !document.hidden && document.hasFocus() && !s.mobileSidebar;
};

/**
 * 来了一条别人的消息。每一条都响一下（开关开着时）；不在眼前的话再弹一条系统通知。
 * 同一个会话的通知用同一个 tag：连着来几条也只留一条，不会堆一屏幕。
 */
export function notifyIncoming(convId: string, msgId: string): void {
  if (!convId) return;
  if (msgId && !noteTold(msgId)) return;
  if (app.get().sound) playSound();
  if (inView(convId)) return;
  systemNotify(convId);
}

function systemNotify(convId: string) {
  if (!hasNotify() || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(SITE_NAME, {
      body: NOTIF_BODY,
      tag: tagOf(convId),
      icon: ICON,
      // 常驻：点了才收起，不自己消失
      requireInteraction: true,
      // 声音由下面的提示音管
      silent: true,
    });
    n.onclick = () => {
      n.close();
      openFromNotification(convId);
    };
  } catch {
    /* 创建不了（权限被收回去、浏览器不支持）：不影响聊天 */
  }
}

/** 点了通知：把窗口叫到前面，切到那段会话 */
function openFromNotification(convId: string) {
  try {
    window.focus();
  } catch {
    /* 浏览器不让聚焦就算了 */
  }
  openHook?.(convId);
}

// ---------- 提示音 ----------

let audio: AudioContext | null = null;

/** 新消息提示音：短促的两声（880Hz → 660Hz）。开关在「思考强度」菜单和「个人设置」里 */
function playSound() {
  try {
    const Ctor = window.AudioContext ?? (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    audio = audio ?? new Ctor();
    if (audio.state === 'suspended') void audio.resume().catch(() => undefined);
    const t = audio.currentTime;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, t);
    osc.frequency.setValueAtTime(660, t + 0.12);
    gain.gain.setValueAtTime(0.001, t);
    gain.gain.exponentialRampToValueAtTime(0.22, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.42);
    osc.connect(gain).connect(audio.destination);
    osc.start(t);
    osc.stop(t + 0.45);
  } catch {
    /* 不出声不影响别的 */
  }
}

// ---------- 开启通知的引导 ----------

/** 登录、注册的那一下（用户手势里）顺便问一句要不要通知。已经问过、或者已经给了权限就不问 */
export function askNotifPermission(): void {
  try {
    if (hasNotify() && Notification.permission === 'default') void Notification.requestPermission().catch(() => undefined);
  } catch {
    /* 问不了就算了 */
  }
}

/** 消息流末尾那一行「开启系统通知」要不要出来：浏览器支持通知、还没授权、也没点过「暂不」 */
export function notifBannerWanted(): boolean {
  try {
    return hasNotify() && Notification.permission !== 'granted' && !prefs.notifDismissed();
  } catch {
    return false;
  }
}

/** 想开但被拒了时怎么说：装成应用的（PWA）要去系统设置里开，浏览器里在地址栏左边 */
export function notifDeniedText(): string {
  const nav = navigator as Navigator & { standalone?: boolean };
  const standalone = !!window.matchMedia?.('(display-mode: standalone)').matches || nav.standalone === true;
  if (!standalone) return '通知已被浏览器拒绝：请在地址栏左侧站点设置里允许通知后刷新';
  return /Macintosh|Mac OS X/.test(navigator.userAgent || '')
    ? '通知已被拒绝：请到系统设置的通知里找到这个应用并允许，然后重新打开'
    : '通知已被拒绝：请在系统设置里允许这个应用的通知后重试';
}

export type NotifState = 'granted' | 'default' | 'denied' | 'unsupported';

export function notifState(): NotifState {
  if (!hasNotify()) return 'unsupported';
  return Notification.permission === 'granted' ? 'granted' : Notification.permission === 'denied' ? 'denied' : 'default';
}

/** 用户点的「开启」：问浏览器要权限。给了就是给了；没给的话返回一句怎么说 */
export async function requestNotif(): Promise<{ ok: boolean; text?: string }> {
  if (!hasNotify()) return { ok: false, text: '当前浏览器不支持系统通知' };
  let permission: NotificationPermission = 'denied';
  try {
    permission = await Notification.requestPermission();
  } catch {
    /* 当作没给 */
  }
  return permission === 'granted' ? { ok: true } : { ok: false, text: notifDeniedText() };
}

// ---------- 桌面端（Electron 壳）----------

interface DesktopBridge {
  isDesktop?: boolean;
  setUnread?(hasUnread: boolean): void;
  onNotificationClick?(callback: (info: { title?: string; tag?: string }) => void): () => void;
}

let desktopReady = false;

/**
 * 桌面壳在页面里挂了一个 window.chatnogptDesktop（约定见 desktop/INTEGRATION.md 第 4、5 节）。浏览器里没有这个对象。
 * - 有没有没看的消息：只传「有 / 没有」。列表里的未读变了才传；页面重新加载以后状态是清零的，所以一进来先传一次。
 * - 通知被点击：壳把窗口叫到前面，我们按通知上的 tag 打开对应的会话。
 */
export function initDesktopBridge(): void {
  if (desktopReady) return;
  const bridge = (window as unknown as { chatnogptDesktop?: DesktopBridge }).chatnogptDesktop;
  if (!bridge || bridge.isDesktop !== true) return;
  desktopReady = true;
  let last: boolean | null = null;
  const sync = () => {
    const has = app.get().convs.some(c => (c.unread ?? 0) > 0);
    if (has === last) return;
    last = has;
    try {
      bridge.setUnread?.(has);
    } catch {
      /* 壳那边出了错不影响页面 */
    }
  };
  app.subscribe(sync);
  sync();
  try {
    bridge.onNotificationClick?.(info => {
      const id = convOfTag(info?.tag);
      if (id) openFromNotification(id);
    });
  } catch {
    /* 壳那边出了错不影响页面 */
  }
}
