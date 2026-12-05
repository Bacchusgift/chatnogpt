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
      patch.targetId = 'b_tang';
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
      patch.modal = {
        kind: 'createRoom',
        draft: { title: '周六剧本杀 · 长夜难明', invite: ['u_laobai', 'u_maidong', 'u_qixi', 'b_merlin'], mode: 'murder-mystery' },
      };
      break;
    case 'create-room-search':
      patch.modal = { kind: 'createRoom', draft: { title: '外拍小分队', invite: ['u_azhi'], mode: '' } };
      break;
    case 'members':
      patch.activeId = 'soup';
      patch.drawerOpen = false;
      patch.modal = { kind: 'members', convId: 'soup' };
      break;
    case 'bot-new':
      patch.view = 'bots';
      patch.modal = {
        kind: 'botNew',
        draft: {
          name: '阿团', avatar: 'bot-06',
          bio: '群里的日程管家：帮大家凑时间、记地点',
          persona: '你是阿团，一个热心又有点啰嗦的日程管家。擅长把七嘴八舌的讨论整理成一份清楚的时间表，说话时会用很多感叹号。',
        },
      };
      break;
    // 创建者视角：和汤婆婆的对话 + 右侧的资料与设置面板
    case 'bot-edit':
      patch.activeId = 'bot_tang';
      patch.targetId = 'b_tang';
      patch.botPanelOpen = true;
      patch.notifBanner = false;
      break;
    // 非创建者视角：老白创建的「守夜人」，只能看，看不到人设
    case 'bot-panel-readonly':
      patch.activeId = 'bot_watcher';
      patch.targetId = 'b_watcher';
      patch.botPanelOpen = true;
      patch.notifBanner = false;
      patch.convs = s.convs.map(c => (c.id === 'bot_watcher' ? { ...c, unread: 0 } : c));
      break;
    // 第一次打开别人的团队机器人（七喜创建的「呱呱」）：对话还是空的，先看到它的名片
    case 'bot-welcome': {
      const frog = s.bots.find(b => b.id === 'b_gua');
      const conv = { id: 'c_gua_new', kind: 'dm' as const, title: frog?.name ?? '', peerId: 'b_gua' };
      patch.notifBanner = false;
      patch.convs = [conv, ...s.convs.filter(c => c.peerId !== 'b_gua')];
      patch.activeId = conv.id;
      patch.targetId = 'b_gua';
      break;
    }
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
      patch.activeId = 'soup';
      patch.drawerOpen = false;
      patch.notifBanner = false;
      patch.modal = { kind: 'search', scope: 'conv' };
      break;
    case 'bots':
      patch.view = 'bots';
      break;
    case 'plugins':
      patch.view = 'plugins';
      break;
    case 'settings':
      patch.effort = 'max';
      patch.modal = { kind: 'settings' };
      break;
    case 'accent-violet':
      patch.accent = 'violet';
      break;
    case 'notif':
      patch.activeId = 'laobai';
      patch.targetId = 'u_laobai';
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
    case 'm-welcome':
      patch.activeId = null;
      patch.targetId = 'u_laobai';
      patch.notifBanner = false;
      break;
    case 'm-members':
      patch.notifBanner = false;
      patch.activeId = 'soup';
      patch.modal = { kind: 'members', convId: 'soup' };
      break;
    case 'm-drawer':
      patch.notifBanner = false;
      patch.activeId = 'soup';
      patch.drawerOpen = true;
      break;
    case 'm-bots':
      patch.notifBanner = false;
      patch.view = 'bots';
      break;
    case 'm-bot-panel':
      patch.notifBanner = false;
      patch.activeId = 'bot_tang';
      patch.targetId = 'b_tang';
      patch.botPanelOpen = true;
      break;

    // ---------- 方向 C 特有的三种画面：光晕在三种状态下的样子（桌面和手机共用） ----------
    case 'glow-welcome':
      // 空会话：一团光晕
      patch.activeId = null;
      patch.targetId = 'u_laobai';
      patch.notifBanner = false;
      break;
    case 'glow-thinking':
      // 机器人在思考：光晕亮一些；顶栏和侧栏里它的头像有一圈呼吸的光环
      patch.activeId = 'bot_tang';
      patch.targetId = 'b_tang';
      patch.thinking = { convId: 'bot_tang', senderId: 'b_tang', nickname: '汤婆婆', isBot: true, since: Date.now() - 5000, frozenSec: 5 };
      patch.notifBanner = false;
      break;
    case 'glow-cover':
      // 最高档的密文 + 有人在思考：密文压在光晕上，圆孔里是原文
      patch.effort = 'max';
      patch.messages = { ...s.messages, hotpot: s.messages.hotpot.filter(m => m.id !== 'h11') };
      patch.thinking = { convId: 'hotpot', senderId: 'u_daxiong', nickname: '大熊', isBot: false, since: Date.now() - 4000, frozenSec: 4 };
      patch.notifBanner = false;
      break;

    default:
      break;
  }
  app.set(patch);
}
