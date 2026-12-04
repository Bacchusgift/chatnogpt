/**
 * 设计稿的「场景」：用 ?s=xxx 直接摆好某个界面状态，方便逐个查看和截图。
 * 真实迁移时没有这一层。
 */

import { app, type AppState } from '../store/app';

const hotpot = (messages: AppState['messages'], change: (m: AppState['messages'][string][number]) => AppState['messages'][string][number]) => ({
  ...messages,
  hotpot: messages.hotpot.map(change),
});

export function applyScenario(id: string | null) {
  if (!id) return;
  const s = app.get();
  const patch: Partial<AppState> = {};

  switch (id) {
    // ---------- 对话区 ----------
    case 'typing': {
      // 最后一条正在逐字输出（节奏定住，停在半句）
      patch.messages = hotpot(s.messages, m => (m.id === 'h11' ? { ...m, typing: true } : m));
      patch.typingRate = { step: 9, interval: 600_000 };
      break;
    }
    case 'thinking': {
      // 「思考中 · Ns」：秒数定在 4s
      patch.messages = { ...s.messages, hotpot: s.messages.hotpot.filter(m => m.id !== 'h11') };
      patch.thinking = { convId: 'hotpot', senderId: 'u_daxiong', nickname: '大熊', isBot: false, since: Date.now() - 4000, frozenSec: 4 };
      break;
    }
    case 'thinking-bot': {
      patch.activeId = 'bot_tang';
      patch.thinking = { convId: 'bot_tang', senderId: 'b_tang', nickname: '汤婆婆', isBot: true, since: Date.now() - 5000, frozenSec: 5 };
      break;
    }
    case 'cover':
      // 思考伪装：最高
      patch.effort = 'max';
      break;
    case 'bot':
      patch.activeId = 'bot_tang';
      patch.targetId = 'b_tang';
      break;
    case 'soup':
      patch.activeId = 'soup';
      patch.drawerOpen = false;
      break;
    case 'drawer':
      patch.activeId = 'soup';
      patch.drawerOpen = true;
      break;
    case 'welcome':
      patch.activeId = null;
      patch.targetId = 'u_laobai';
      break;
    case 'mention':
      patch.prefill = '@';
      break;
    case 'reply':
      patch.activeId = 'bot_tang';
      patch.replyTo = { msgId: 't5', nickname: '汤婆婆', snippet: '是。而且认识得比你想的要久。' };
      break;
    case 'attach':
      patch.attachment = { uid: 'att-demo', name: 'IMG_2043.webp', size: 412 * 1024, src: '/samples/menu.svg', w: 720, h: 540 };
      break;

    // ---------- 弹层 ----------
    case 'new-conv':
      patch.modal = { kind: 'newConv' };
      break;
    case 'create-room':
      patch.modal = { kind: 'createRoom' };
      break;
    case 'members':
      patch.modal = { kind: 'members', convId: 'hotpot' };
      break;
    case 'bot-new':
      patch.view = 'bots';
      patch.modal = { kind: 'botNew' };
      break;
    case 'bot-edit':
      patch.view = 'bots';
      patch.modal = { kind: 'botEdit', botId: 'b_tang' };
      break;
    case 'rename':
      patch.modal = { kind: 'rename', convId: 'hotpot' };
      break;
    case 'delete':
      patch.modal = { kind: 'delete', convId: 'laobai' };
      break;
    case 'search':
      patch.modal = { kind: 'search', scope: 'all' };
      break;
    case 'search-conv':
      patch.modal = { kind: 'search', scope: 'conv' };
      break;
    case 'bots':
      patch.view = 'bots';
      break;
    case 'plugins':
      patch.view = 'plugins';
      break;
    case 'notif':
      patch.activeId = 'laobai';
      break;

    // ---------- 移动端 ----------
    case 'm-sidebar':
      patch.mobileSidebar = true;
      break;
    case 'm-chat':
      patch.notifBanner = false;
      break;
    case 'm-typing':
      patch.notifBanner = false;
      patch.messages = hotpot(s.messages, m => (m.id === 'h11' ? { ...m, typing: true } : m));
      patch.typingRate = { step: 6, interval: 600_000 };
      break;
    case 'm-mention':
      patch.activeId = 'hotpot';
      patch.notifBanner = false;
      patch.prefill = '@';
      break;
    case 'm-new-conv':
      patch.notifBanner = false;
      patch.modal = { kind: 'newConv' };
      break;
    case 'm-drawer':
      patch.notifBanner = false;
      patch.activeId = 'soup';
      patch.drawerOpen = true;
      break;

    default:
      break;
  }
  app.set(patch);
}
