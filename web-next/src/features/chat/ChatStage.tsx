/**
 * 中间的对话区：顶栏、消息列表（或欢迎页）、通知引导条、输入框。
 * 右侧可以挂一块非模态面板（桌面停靠、挤压对话区；手机全屏覆盖）：
 * 群聊是插件面板，和机器人的私聊是它的资料与设置。
 */

import { Alert, App as AntApp, Avatar, Button, Dropdown, Tag, Tooltip, type MenuProps } from 'antd';
import {
  BellOutlined, CoffeeOutlined, DeleteOutlined, DownOutlined, EditOutlined, InboxOutlined, LayoutOutlined, MenuOutlined,
  MoreOutlined, PushpinFilled, PushpinOutlined, RobotOutlined, SearchOutlined, TeamOutlined, VideoCameraOutlined,
} from '@ant-design/icons';
import { Prompts, Welcome } from '@ant-design/x';
import { who, type Bot } from '../../mock/data';
import {
  app, hasPanel, isBotChat, setArchived, setPrefill, toggleBotPanel, toggleDrawer, togglePin,
} from '../../store/app';
import { Composer } from './Composer';
import { MessageList } from './MessageList';
import { BotProfilePanel } from '../panels/BotProfilePanel';
import { SoupDrawer } from '../panels/SoupDrawer';
import { BotTag } from '../ui/BotTag';

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

function ChatHeader({ isMobile }: { isMobile: boolean }) {
  const conv = app.use(s => (s.activeId ? s.convs.find(c => c.id === s.activeId) ?? null : null));
  const drawerOpen = app.use(s => s.drawerOpen);
  const botPanelOpen = app.use(s => s.botPanelOpen);
  const meId = app.use(s => s.me.id);
  // 和机器人的私聊：顶栏换成它的大头像和名字，点一下展开右侧的资料与设置
  const bot = app.use(s => (conv?.kind === 'dm' && conv.peerId ? s.bots.find(b => b.id === conv.peerId) : undefined));
  if (!conv) return null;
  const isRoom = conv.kind === 'room';
  const panel = hasPanel(conv);

  // 和机器人的对话谈不上「置顶」「改标题」（侧栏和顶栏显示的一直是它自己的名字），
  // 所以菜单里换成：看资料、把这段对话归档、删掉这段对话
  const menu: MenuProps = {
    items: bot
      ? [
          { key: 'profile', icon: <RobotOutlined />, label: bot.ownerId === meId ? '资料与设置' : '资料' },
          { key: 'archive', icon: <InboxOutlined />, label: '归档这段对话' },
          { type: 'divider' },
          { key: 'delete', icon: <DeleteOutlined />, label: '删除这段对话', danger: true },
        ]
      : [
          { key: 'rename', icon: <EditOutlined />, label: '修改标题' },
          { key: 'pin', icon: conv.pinned ? <PushpinFilled /> : <PushpinOutlined />, label: conv.pinned ? '取消置顶' : '置顶' },
          conv.archived
            ? { key: 'unarchive', icon: <InboxOutlined />, label: '从归档还原' }
            : { key: 'archive', icon: <InboxOutlined />, label: '归档' },
        ],
    onClick: ({ key }) => {
      if (key === 'profile') toggleBotPanel(true);
      if (key === 'rename') app.set({ modal: { kind: 'rename', convId: conv.id } });
      if (key === 'pin') togglePin(conv.id);
      if (key === 'archive') setArchived(conv.id, true);
      if (key === 'unarchive') setArchived(conv.id, false);
      if (key === 'delete') app.set({ modal: { kind: 'delete', convId: conv.id } });
    },
  };

  return (
    <header className="cx-head">
      <div className="cx-head-inner cx-column">
        {isMobile ? (
          <Button type="text" shape="circle" className="cx-head-btn" icon={<MenuOutlined />} aria-label="打开会话列表" data-shot="menu" onClick={() => app.set({ mobileSidebar: true })} />
        ) : null}
        {bot ? (
          <Tooltip title={meId === bot.ownerId ? '资料与设置' : '资料'}>
            <button
              type="button"
              className={cls('cx-bot-head', botPanelOpen && 'is-open')}
              onClick={() => toggleBotPanel()}
              aria-label="查看资料与设置"
              aria-expanded={botPanelOpen}
              data-shot="bot-avatar"
            >
              <Avatar size={36} className="cx-bot-avatar">{bot.emoji}</Avatar>
              <span className="cx-head-name cngp-ellipsis">{bot.name}</span>
              <BotTag bot={bot} />
              {conv.peerBotDeleted ? <Tag variant="filled" className="cx-mini-tag is-muted">已删除</Tag> : null}
              <DownOutlined className="cx-bot-head-caret" />
            </button>
          </Tooltip>
        ) : (
          <div className="cx-head-title">
            <span className="cx-head-name cngp-ellipsis">{conv.title}</span>
            {isRoom ? <span className="cx-head-meta">{conv.memberIds?.length ?? 0} 人</span> : null}
          </div>
        )}
        <div className="cx-head-actions">
          <Tooltip title="搜索当前会话">
            <Button type="text" shape="circle" className="cx-head-btn" icon={<SearchOutlined />} aria-label="搜索当前会话" data-shot="head-search" onClick={() => app.set({ modal: { kind: 'search', scope: 'conv' } })} />
          </Tooltip>
          {isRoom ? (
            <Tooltip title="群成员">
              <Button type="text" shape="circle" className="cx-head-btn" icon={<TeamOutlined />} aria-label="群成员" data-shot="head-members" onClick={() => app.set({ modal: { kind: 'members', convId: conv.id } })} />
            </Tooltip>
          ) : null}
          {panel ? (
            <Tooltip title={drawerOpen ? '收起面板' : '展开面板'}>
              <Button type="text" shape="circle" className={cls('cx-head-btn', drawerOpen && 'is-on')} icon={<LayoutOutlined />} aria-label="插件面板" data-shot="head-panel" onClick={() => toggleDrawer()} />
            </Tooltip>
          ) : null}
          <Dropdown menu={menu} trigger={['click']} placement="bottomRight">
            <Button type="text" shape="circle" className="cx-head-btn" icon={<MoreOutlined />} aria-label="更多操作" data-shot="head-more" />
          </Dropdown>
        </div>
      </div>
    </header>
  );
}

const PROMPTS = [
  { key: 'plan', icon: <CoffeeOutlined />, label: '周六有什么安排？', description: '顺便帮我列一份火锅采购清单' },
  { key: 'write', icon: <EditOutlined />, label: '写一段聚会通知', description: '约周六晚上七点，江边老码头' },
  { key: 'movie', icon: <VideoCameraOutlined />, label: '推荐一部最近的电影', description: '吃完火锅可以一起聊的那种' },
  { key: 'bell', icon: <BellOutlined />, label: '提醒我五点半出门', description: '坐地铁过去大概四十分钟' },
];

/** 空会话的欢迎页：一句问候 + 几个点一下就能填进输入框的开场白。 */
function WelcomePage() {
  const conv = app.use(s => (s.activeId ? s.convs.find(c => c.id === s.activeId) ?? null : null));
  const targetId = app.use(s => s.targetId);
  const target = targetId ? who(targetId) : null;
  const description = conv
    ? '有什么可以帮忙的吗？'
    : target
      ? `给 ${target.isBot ? target.nickname : target.username} 发送第一条消息，会话会自动创建。`
      : '在下方选择一个模型，发送第一条消息。';

  return (
    <div className="cx-welcome" data-shot="welcome">
      <Welcome
        className="cx-welcome-main"
        variant="borderless"
        icon={
          <span className="cx-welcome-logo" aria-hidden>
            <svg viewBox="0 0 24 24" width="30" height="30" fill="none">
              <path d="M12 3.2 20 7.6v8.8L12 20.8 4 16.4V7.6L12 3.2Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
              <path d="M12 8.2 15.8 10.3v4.2L12 16.6l-3.8-2.1v-4.2L12 8.2Z" fill="currentColor" opacity=".55" />
            </svg>
          </span>
        }
        title={conv?.title || '有什么可以帮忙的吗？'}
        description={description}
      />
      <Prompts className="cx-prompts" items={PROMPTS} wrap onItemClick={({ data }) => setPrefill(String(data.label))} />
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
        icon={<Avatar size={72} className="cx-bot-avatar">{bot.emoji}</Avatar>}
        title={<span className="cx-welcome-name">{bot.name}<BotTag bot={bot} /></span>}
        description={bot.bio || '还没有介绍。'}
      />
      <p className="cx-welcome-hint">
        {owner ? `${owner} 创建的机器人。` : ''}发一条消息，它就会回应；你和它的对话别人看不到。
      </p>
    </div>
  );
}

/** 通知授权引导：没授权时出现在输入框上方。 */
function NotificationBanner() {
  const { message } = AntApp.useApp();
  const enable = async () => {
    if (!('Notification' in window)) {
      message.warning('当前浏览器不支持系统通知');
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission === 'granted') {
      app.set({ notifBanner: false });
      message.success('系统通知已开启');
    } else {
      message.warning('通知已被浏览器拒绝：请在地址栏左侧站点设置里允许通知后刷新');
    }
  };
  return (
    <Alert
      className="cx-notif"
      type="info"
      showIcon
      icon={<BellOutlined />}
      title="开启系统通知，第一时间收到新消息"
      action={
        <>
          <Button size="small" onClick={enable} data-shot="notif-enable">开启系统通知</Button>
          <Button size="small" type="text" onClick={() => app.set({ notifBanner: false })}>暂不</Button>
        </>
      }
    />
  );
}

export function ChatStage({ isMobile }: { isMobile: boolean }) {
  const conv = app.use(s => (s.activeId ? s.convs.find(c => c.id === s.activeId) ?? null : null));
  const messages = app.use(s => (s.activeId ? s.messages[s.activeId] : undefined));
  const notifBanner = app.use(s => s.notifBanner);
  const drawerOpen = app.use(s => s.drawerOpen);
  const botPanelOpen = app.use(s => s.botPanelOpen);

  const botChat = isBotChat(conv);
  const bot = app.use(s => (conv?.kind === 'dm' && conv.peerId ? s.bots.find(b => b.id === conv.peerId) : undefined));
  const docked = !isMobile && !!conv && ((hasPanel(conv) && drawerOpen) || (botChat && botPanelOpen));

  return (
    <div className={cls('cx-work', docked && 'has-drawer')}>
      <div className="cx-chat">
        {conv ? <ChatHeader isMobile={isMobile} /> : <div className="cx-head" />}
        {conv && messages?.length ? (
          <MessageList key={conv.id} convId={conv.id} />
        ) : botChat && bot ? (
          <BotWelcome bot={bot} />
        ) : (
          <WelcomePage />
        )}
        <div className="cx-composer-zone">
          {notifBanner ? (
            <div className="cx-notif-wrap">
              <NotificationBanner />
            </div>
          ) : null}
          <Composer compact={isMobile} />
        </div>
      </div>
      {conv && hasPanel(conv) ? <SoupDrawer isMobile={isMobile} /> : null}
      {botChat ? <BotProfilePanel isMobile={isMobile} /> : null}
    </div>
  );
}
