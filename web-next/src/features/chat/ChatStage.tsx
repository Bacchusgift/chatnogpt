/**
 * 中间的对话区：顶栏、消息列表（或欢迎页）、输入框。
 * 底色上有一团光晕，按状态变化：空会话一团、对话进行中收暗、思考中亮一些。
 * 顶栏和输入框浮在内容上面，是半透明的玻璃；右侧可以挂一块非模态面板：
 * 群聊是插件面板，和机器人的私聊是它的资料与设置。
 */

import { lazy, Suspense, useEffect, useMemo, useRef } from 'react';
import { Button, Dropdown, Tag, Tooltip, type MenuProps } from 'antd';
import {
  BellOutlined, DeleteOutlined, EditOutlined, InboxOutlined, LayoutOutlined, MenuOutlined, MoreOutlined,
  PushpinFilled, PushpinOutlined, RobotOutlined, SearchOutlined, TeamOutlined, VideoCameraOutlined,
} from '@ant-design/icons';
import { Welcome } from '@ant-design/x';
import { greetingWord } from '../../lib/time';
import { who } from '../../store/who';
import type { Bot, Conv } from '../../store/types';
import { busyIn } from './processing';
import { convName } from './display';
import { emit } from '../../compat/cngp';
import { convDetailOf } from '../../store/real/conversations';
import {
  app, hasPanel, isBotChat, setArchived, setPrefill, toggleBotPanel, toggleDrawer, togglePin, MODE,
} from '../../store/app';
import { Composer } from './Composer';
import { MessageList } from './MessageList';
import { NotifRow } from './MessageParts';
import { BotProfilePanel } from '../panels/BotProfilePanel';
import { BotAvatar } from '../ui/BotAvatar';
import { BotTag } from '../ui/BotTag';
import { PersonAvatar } from '../ui/PersonAvatar';
import { PluginDrawer } from '../../compat/host';

// 插件面板（设计稿里以海龟汤为例）连同它的假数据单独打成一个包：只有遇到带面板的会话才下载
const SoupDrawer = lazy(() => import('../panels/SoupDrawer').then(m => ({ default: m.SoupDrawer })));

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');
type MenuItem = NonNullable<MenuProps['items']>[number];

/**
 * 顶栏：会话名、「…」，群聊还有一枚常驻的插件面板按钮（挂着面板时展开 / 收起抽屉，没挂时从这里启用插件）。
 * 搜索、群成员、置顶这些都在「…」里。
 * 不写群里有几个人：这个站看起来不该像聊天软件，人数、消息数这类数字一概不出现。
 * 和机器人的对话：左边换成它的小头像和名字，点一下展开右侧的资料与设置。
 */
function ChatHeader({ isMobile }: { isMobile: boolean }) {
  const conv = app.use(s => (s.activeId ? s.convs.find(c => c.id === s.activeId) ?? null : null));
  const botPanelOpen = app.use(s => s.botPanelOpen);
  const meId = app.use(s => s.me.id);
  const drawerOpen = app.use(s => s.drawerOpen);
  const plugins = app.use(s => s.plugins);
  const bot = app.use(s => (conv?.kind === 'dm' && conv.peerId ? s.bots.find(b => b.id === conv.peerId) : undefined));
  const title = app.use(s => convName(conv, s.bots));
  // 它正在思考、正在输出、或者正在生成回答：头像外面有一圈呼吸的光环
  const peerId = conv?.kind === 'dm' ? conv.peerId : undefined;
  const live = app.use(s =>
    !!peerId && !!conv &&
    ((s.thinking?.convId === conv.id && s.thinking.senderId === peerId) || !!s.messages[conv.id]?.some(m => m.senderId === peerId && m.typing) || busyIn(s, conv.id, peerId)),
  );
  // 启用着的插件贡献的群聊模式（建群时选的就是这些）。
  // 目录是跟着加载来的，先拿它；插件脚本注册进 window.cngpRoomModes 的多出来的几种也一并列入
  const modes = useMemo(() => {
    const catalog = plugins.filter(p => p.enabled).flatMap(p => p.modes ?? []);
    const registered = (typeof window !== 'undefined' && window.cngpRoomModes) || [];
    return [...catalog, ...registered.filter(m => !catalog.some(c => c.id === m.id))];
  }, [plugins]);
  if (!conv) return null;
  const isRoom = conv.kind === 'room';
  const panel = hasPanel(conv);
  // 对话方（插件的）：基座自己的「机器人设置」对它不显示；右边那一块是插件登记的面板
  const isSpeaker = bot?.kind === 'speaker';

  const item = (key: string, icon: React.ReactNode, label: string, extra: { danger?: boolean } = {}): MenuItem => ({ key, icon, label, ...extra });
  const talk: MenuProps['items'] = bot
    ? [
        ...(isSpeaker ? [] : [item('profile', <RobotOutlined />, meId === bot.ownerId ? '机器人设置' : '机器人资料')]),
        item('archive', <InboxOutlined />, '归档这段对话'),
        { type: 'divider' },
        item('delete', <DeleteOutlined />, '删除这段对话', { danger: true }),
      ]
    : [
        item('search', <SearchOutlined />, '搜索当前会话'),
        ...(isRoom ? [item('members', <TeamOutlined />, '群成员')] : []),
        { type: 'divider' },
        item('rename', <EditOutlined />, '修改标题'),
        item('pin', conv.pinned ? <PushpinFilled /> : <PushpinOutlined />, conv.pinned ? '取消置顶' : '置顶'),
        conv.archived ? item('unarchive', <InboxOutlined />, '从归档还原') : item('archive', <InboxOutlined />, '归档'),
        { type: 'divider' },
        item('delete', <DeleteOutlined />, isRoom ? '退出群聊…' : '删除会话…', { danger: true }),
      ];
  const menu: MenuProps = {
    items: [
      ...talk,
      ...(panel
        ? ([{ type: 'divider' }, item('panel', <LayoutOutlined />, app.get().drawerOpen ? '收起插件面板' : '展开插件面板')] as MenuItem[])
        : []),
    ],
    onClick: ({ key }) => {
      if (key === 'profile') toggleBotPanel(true);
      if (key === 'search') app.set({ modal: { kind: 'search', scope: 'conv' } });
      if (key === 'members') app.set({ modal: { kind: 'members', convId: conv.id } });
      if (key === 'panel') toggleDrawer();
      if (key === 'rename') app.set({ modal: { kind: 'rename', convId: conv.id } });
      if (key === 'pin') togglePin(conv.id);
      if (key === 'archive') setArchived(conv.id, true);
      if (key === 'unarchive') setArchived(conv.id, false);
      if (key === 'delete') app.set({ modal: { kind: 'delete', convId: conv.id } });
    },
  };

  /**
   * 顶栏常驻的插件面板按钮。这个群已经挂着面板：点它展开 / 收起抽屉；还没挂：弹一个模式列表，
   * 选一个就对眼前这个已有的群发一次「这个群是为插件建的」（cngp:room-created，和建群时完全一样），
   * 插件自己登记房间、挂面板——已有的群也从这里发起插件游戏，不用新建群。
   * 私聊不显示（除非它挂着面板）；一个启用的插件都没有时也不显示。
   */
  const pluginBtn = (
    <Tooltip title="插件面板">
      <Button
        type="text"
        shape="circle"
        className={cls('cx-head-btn', panel && drawerOpen && 'is-on')}
        icon={<LayoutOutlined />}
        aria-label="插件面板"
        aria-pressed={panel ? drawerOpen : undefined}
        data-shot="head-plugin"
        onClick={panel ? () => toggleDrawer() : undefined}
      />
    </Tooltip>
  );
  const enableMenu: MenuProps = {
    items: [{ type: 'group', label: '在这个群里启用', children: modes.map(m => ({ key: m.id, label: m.label })) }],
    onClick: ({ key }) =>
      // conv 是接口给的详情原样（带 creator_id，插件靠它认出谁是群主），照建群时的形状
      emit('room-created', { conv: convDetailOf(conv.id) ?? { id: conv.id }, mode: key }),
  };

  return (
    <header className={cls('cx-head', !isMobile && panel && 'is-panel-pinned')} data-app-drag>
      <div className="cx-head-inner cx-column">
        {isMobile ? (
          <Button type="text" shape="circle" className="cx-head-btn" icon={<MenuOutlined />} aria-label="打开会话列表" data-shot="menu" onClick={() => app.set({ mobileSidebar: true })} />
        ) : null}
        {bot ? (
          <button
            type="button"
            className={cls('cx-bot-head', !isSpeaker && botPanelOpen && 'is-open')}
            onClick={() => (isSpeaker ? toggleDrawer() : toggleBotPanel())}
            aria-label={isSpeaker ? '展开插件面板' : '查看机器人资料与设置'}
            aria-expanded={isSpeaker ? drawerOpen : botPanelOpen}
            data-shot="bot-avatar"
          >
            <BotAvatar avatar={bot.avatar} size={40} live={live} />
            <span className="cx-head-name cngp-ellipsis">{bot.name}</span>
            {conv.peerBotDeleted ? <Tag variant="outlined" className="cx-bot-tag is-private">已删除</Tag> : <BotTag bot={bot} withTip={false} />}
            <i className="cx-caret" aria-hidden />
          </button>
        ) : (
          <div className="cx-head-title" data-shot="head-title">
            <span className="cx-head-name cngp-ellipsis">{title}</span>
            {conv.peerDeactivated ? <Tag variant="outlined" className="cx-bot-tag is-private">已注销</Tag> : null}
          </div>
        )}
        <div className="cx-head-actions">
          {(panel || (isRoom && modes.length > 0)) &&
            (panel ? (
              pluginBtn
            ) : (
              <Dropdown menu={enableMenu} trigger={['click']} placement="bottomRight" classNames={{ root: 'cx-pop' }}>
                {pluginBtn}
              </Dropdown>
            ))}
          <Dropdown menu={menu} trigger={['click']} placement="bottomRight">
            <Button type="text" shape="circle" className="cx-head-btn" icon={<MoreOutlined />} aria-label="更多操作" data-shot="head-more" />
          </Dropdown>
        </div>
      </div>
    </header>
  );
}

const PROMPTS = [
  { key: 'plan', icon: <BellOutlined />, label: '周六有什么安排？', desc: '顺便帮我列一份火锅采购清单' },
  { key: 'write', icon: <EditOutlined />, label: '写一段聚会通知', desc: '约周六晚上七点，江边老码头' },
  { key: 'movie', icon: <VideoCameraOutlined />, label: '推荐一部最近的电影', desc: '吃完火锅可以一起聊的那种' },
];

/**
 * 空会话的欢迎页：一句按时段变化的问候 + 几行点一下就能填进输入框的开场白。
 * 空的群聊另有一份说法：不写「给某某发第一条消息」，换成群里有谁、机器人在群里什么时候会回应。
 */
function WelcomePage({ conv }: { conv: Conv | null | undefined }) {
  const targetId = app.use(s => s.targetId);
  const notifBanner = app.use(s => s.notifBanner);
  const me = app.use(s => s.me);
  const target = targetId ? who(targetId) : null;
  const room = conv?.kind === 'room';
  // 群成员名单是打开会话时另外取的：还没取到就先不放头像
  const others = room ? (conv.memberIds ?? []).filter(id => id !== me.id) : [];

  return (
    <div className={cls('cx-welcome', room && 'is-room')} data-shot="welcome">
      <Welcome
        className="cx-welcome-main"
        variant="borderless"
        title={`${greetingWord()}，${me.nickname}。`}
        description={
          room
            ? '群里还没有消息。在下面发第一条，大家都看得到；群里的机器人只在被 @ 或被引用时回应。'
            : target
              ? `给 ${target.nickname} 发第一条消息，会话会自动创建。`
              : '在下方选择一个模型，发送第一条消息。'
        }
      />
      {room && others.length ? (
        <div className="cx-welcome-members" data-shot="welcome-members">
          {others.slice(0, 8).map(id => (
            <PersonAvatar key={id} id={id} size={40} />
          ))}
        </div>
      ) : null}
      <div className="cx-prompt-list" data-shot="prompts">
        {PROMPTS.map(p => (
          <button key={p.key} type="button" className="cx-prompt" onClick={() => setPrefill(p.label)}>
            <span className="cx-prompt-icon">{p.icon}</span>
            <span className="cx-prompt-label">{p.label}</span>
            <span className="cx-prompt-desc cngp-ellipsis">{p.desc}</span>
          </button>
        ))}
      </div>
      {notifBanner ? <NotifRow /> : null}
    </div>
  );
}

/**
 * 和机器人的那段对话还是空的：先给一张它的名片，等你先开口。
 * 第一次打开别人的团队机器人时就是这样——只有创建者打开自己的机器人，它才会主动打招呼。
 */
function BotWelcome({ bot }: { bot: Bot }) {
  const owner = who(bot.ownerId)?.nickname;
  return (
    <div className="cx-welcome is-bot" data-shot="welcome">
      <Welcome
        className="cx-welcome-main"
        variant="borderless"
        icon={<BotAvatar avatar={bot.avatar} size={96} />}
        title={<span className="cx-welcome-name">{bot.name}<BotTag bot={bot} withTip={false} /></span>}
        description={bot.bio || '还没有介绍。'}
      />
      <p className="cx-welcome-hint">
        {owner ? `${owner} 创建的机器人。` : ''}发一条消息，它就会回应；你和它的对话别人看不到。
      </p>
    </div>
  );
}

export function ChatStage({ isMobile }: { isMobile: boolean }) {
  const conv = app.use(s => (s.activeId ? s.convs.find(c => c.id === s.activeId) ?? null : null));
  const messages = app.use(s => (s.activeId ? s.messages[s.activeId] : undefined));
  const thinking = app.use(s => s.thinking);
  const effort = app.use(s => s.effort);
  const drawerOpen = app.use(s => s.drawerOpen);
  const botPanelOpen = app.use(s => s.botPanelOpen);
  // 这段会话的消息读出来了吗。没读出来之前消息列表是空的，但那不是「还没有消息」：先什么都不放，免得欢迎页闪一下
  const loaded = app.use(s => (s.activeId ? s.history[s.activeId]?.loaded ?? true : true));
  const zoneRef = useRef<HTMLDivElement>(null);

  // 输入框浮在内容上面，所以它多高，消息列表底部就要留多少。它会长高（多行），所以盯着它的尺寸。
  useEffect(() => {
    const zone = zoneRef.current;
    const chat = zone?.parentElement;
    if (!zone || !chat) return;
    const sync = () => chat.style.setProperty('--cx-composer-h', zone.offsetHeight + 'px');
    const ro = new ResizeObserver(sync);
    ro.observe(zone);
    sync();
    return () => ro.disconnect();
  }, []);

  const botChat = isBotChat(conv);
  const bot = app.use(s => (conv?.kind === 'dm' && conv.peerId ? s.bots.find(b => b.id === conv.peerId) : undefined));
  const docked = !isMobile && !!conv && ((hasPanel(conv) && drawerOpen) || (botChat && botPanelOpen));
  const hasMessages = !!messages?.length;

  // 光晕的三种状态。空会话一团；有人思考时亮一些；其余时候收暗，不给阅读添乱
  const thinkingHere = thinking?.convId === conv?.id;
  const halo = thinkingHere ? (effort === 'max' ? 'thinking-cover' : 'thinking') : !hasMessages ? 'idle' : 'chat';

  return (
    <div className={cls('cx-work', docked && 'has-drawer', docked && botPanelOpen && botChat && 'is-bot-panel')} data-halo={halo} data-effort={effort}>
      <div className="cx-chat">
        <div className="cx-halo" aria-hidden />
        {conv ? (
          <ChatHeader isMobile={isMobile} />
        ) : isMobile ? (
          // 手机上还没有选中任何会话（刚注册、或者会话都删了）：侧栏是抽屉，得留一个打开它的按钮
          <header className="cx-head" data-app-drag>
            <div className="cx-head-inner cx-column">
              <Button type="text" shape="circle" className="cx-head-btn" icon={<MenuOutlined />} aria-label="打开会话列表" data-shot="menu" onClick={() => app.set({ mobileSidebar: true })} />
            </div>
          </header>
        ) : (
          <div className="cx-head" />
        )}
        <div className="cx-stage-body">
          {/* 还一条消息都没有、但它已经在想了（开场白、或者刚开口的第一句）：也换成消息列表，「思考中」那一行才有地方摆 */}
          {conv && !loaded ? null : conv && (hasMessages || thinkingHere) ? (
            <MessageList key={conv.id} convId={conv.id} />
          ) : botChat && bot ? (
            <BotWelcome bot={bot} />
          ) : (
            <WelcomePage conv={conv} />
          )}
        </div>
        <div className="cx-composer-zone" ref={zoneRef}>
          <Composer compact={isMobile} />
        </div>
      </div>
      {conv && hasPanel(conv) ? (
        // 正式界面：壳子由基座出，里面是插件自己画的那一块（compat/host.tsx）。设计稿里是拿海龟汤画的理想形态
        MODE === 'demo' ? (
          <Suspense fallback={null}>
            <SoupDrawer isMobile={isMobile} />
          </Suspense>
        ) : (
          <PluginDrawer isMobile={isMobile} />
        )
      ) : null}
      {botChat ? <BotProfilePanel isMobile={isMobile} /> : null}
    </div>
  );
}
