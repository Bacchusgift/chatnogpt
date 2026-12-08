import { useMemo } from 'react';
import { Avatar, Badge, Button, Collapse, Dropdown, Tag, Tooltip, type MenuProps } from 'antd';
import {
  AppstoreOutlined, CheckOutlined, DeleteOutlined, DownOutlined, EditOutlined, FolderOutlined, InboxOutlined,
  LogoutOutlined, MoreOutlined, PlusOutlined, PushpinFilled, PushpinOutlined, RobotOutlined,
  SearchOutlined, SettingOutlined,
} from '@ant-design/icons';
import { Conversations } from '@ant-design/x';
import {
  app, createProject, isBotChat, moveConversation, openConversation, openView, setArchived, togglePin, toggleProjectOpen,
} from '../../store/app';
import { isSpeakerChat } from '../../store/real/conversations';
import { who } from '../../store/who';
import { isDesktop } from '../../lib/desktop';
import type { Conv, Msg } from '../../store/types';
import { ACCENTS } from '../../theme/tokens';
import { NOTHING_YET, lastLineOf, lastMessageOf } from '../chat/lastLine';
import { processingOf } from '../chat/processing';
import { BotAvatar } from '../ui/BotAvatar';
import { RoomAvatar } from '../ui/PersonAvatar';
import { BotTag } from '../ui/BotTag';
import { convName } from '../chat/display';

/** 侧栏一行的头像多大。机器人和真人用同一个尺寸，行高才一致。 */
const ROW_AVATAR = 56;


type ConvItem = NonNullable<React.ComponentProps<typeof Conversations>['items']>[number];

/**
 * 侧栏里一行的头像。照「伙伴」参考图的样子：一枚大的圆头像。
 * 机器人是它的插画形象（正在思考或输出时外圈有一圈呼吸的光环）；真人是昵称首字；群聊是成员小头像拼成的圆。
 */
function ConvAvatar({ conv }: { conv: Conv }) {
  const peerId = conv.kind === 'dm' ? conv.peerId : undefined;
  const bot = app.use(s => (peerId ? s.bots.find(b => b.id === peerId) : undefined));
  const live = app.use(s =>
    !!peerId &&
    ((s.thinking?.convId === conv.id && s.thinking.senderId === peerId) ||
      !!s.messages[conv.id]?.some(m => m.senderId === peerId && m.typing) ||
      processingOf(s, conv.id).includes(peerId)),
  );
  if (bot) return <BotAvatar avatar={bot.avatar} size={ROW_AVATAR} live={live} muted={conv.peerBotDeleted} />;
  if (peerId) {
    const w = who(peerId);
    if (w) {
      return (
        <Avatar size={ROW_AVATAR} className="cx-user-avatar" style={{ backgroundColor: w.color }}>
          {w.nickname.slice(0, 1)}
        </Avatar>
      );
    }
  }
  return <RoomAvatar memberIds={conv.memberIds} size={ROW_AVATAR} />;
}

/**
 * 一行会话的名字和摘要：名字（粗、白）、右边相对天数（今天 / 昨天 / 周三 / 3 天前，不写几点几分）；
 * 下一行摘要（灰、一行）、右边未读的小圆点（不显示数字）。
 * 处理中的两种：机器人在生成回答时，摘要的位置是一条流动的微光；真人在输入时写「某某正在输入…」。
 * 处理中的那一行不算未读。
 */
function ConvLabel({ conv }: { conv: Conv }) {
  const me = app.use(s => s.me.id);
  const covered = app.use(s => s.effort === 'max');
  const bot = app.use(s => (conv.kind === 'dm' && conv.peerId ? s.bots.find(b => b.id === conv.peerId) : undefined));
  const name = app.use(s => convName(conv, s.bots));
  const loaded = app.use(s => s.messages[conv.id]);
  const listed = app.use(s => s.convs.find(c => c.id === conv.id)?.lastMsg);
  const unread = app.use(s => !!s.convs.find(c => c.id === conv.id)?.unread);
  const botBusy = app.use(s => processingOf(s, conv.id).some(id => s.people[id]?.isBot));
  const typingId = app.use(s => processingOf(s, conv.id).find(id => !s.people[id]?.isBot) ?? null);
  const last: Msg | undefined = lastMessageOf(loaded, { ...conv, lastMsg: listed });
  const line = last ? lastLineOf(last, conv, me, covered) : { text: NOTHING_YET, time: '' };
  const busy = { bot: botBusy, human: typingId };
  const typingName = typingId ? who(typingId)?.nickname ?? '' : '';
  const showDot = unread && !busy.bot && !busy.human;
  return (
    <span className="cx-conv-label" data-shot={'conv-' + conv.id} data-busy={busy.bot ? 'bot' : busy.human ? 'typing' : undefined}>
      <span className="cx-conv-line">
        <span className="cx-conv-name cngp-ellipsis">{name}</span>
        {bot ? (conv.peerBotDeleted ? <Tag variant="outlined" className="cx-bot-tag is-private">已删除</Tag> : <BotTag bot={bot} />) : null}
        {!bot && conv.peerDeactivated ? <Tag variant="outlined" className="cx-bot-tag is-private">已注销</Tag> : null}
        <span className="cx-conv-time cngp-tabular">{line.time}</span>
      </span>
      <span className="cx-conv-line">
        {busy.bot ? (
          <span className="cx-conv-shimmer" role="status" aria-label="正在生成回答" />
        ) : busy.human ? (
          <span className="cx-conv-excerpt is-typing cngp-ellipsis" role="status">{typingName}正在输入…</span>
        ) : (
          <span className={showDot ? 'cx-conv-excerpt is-unread cngp-ellipsis' : 'cx-conv-excerpt cngp-ellipsis'}>{line.text}</span>
        )}
        {showDot ? <Badge dot color="var(--cngp-accent)" className="cx-conv-dot" /> : null}
      </span>
    </span>
  );
}

/** 机器人和真人的会话是同一种行：大头像 + 名字 + 摘要，行高一致。 */
function convItem(c: Conv): ConvItem {
  return { key: c.id, icon: <ConvAvatar conv={c} />, label: <ConvLabel conv={c} /> };
}

function convMenu(c: Conv): MenuProps {
  const inProject = !!c.projectId;
  return {
    items: [
      { key: 'pin', icon: c.pinned ? <PushpinFilled /> : <PushpinOutlined />, label: c.pinned ? '取消置顶' : '置顶' },
      { key: 'rename', icon: <EditOutlined />, label: '修改标题' },
      c.archived
        ? { key: 'unarchive', icon: <InboxOutlined />, label: '从归档还原' }
        : { key: 'archive', icon: <InboxOutlined />, label: '归档' },
      ...(inProject ? [{ key: 'unproject', icon: <FolderOutlined />, label: '移出项目' }] : []),
      { type: 'divider' },
      {
        key: 'delete',
        icon: <DeleteOutlined />,
        danger: true,
        label: c.kind === 'room' ? '退出群聊…' : '删除会话…',
      },
    ],
    onClick: ({ key, domEvent }) => {
      domEvent.stopPropagation();
      if (key === 'pin') togglePin(c.id);
      if (key === 'rename') app.set({ modal: { kind: 'rename', convId: c.id } });
      if (key === 'archive') setArchived(c.id, true);
      if (key === 'unarchive') setArchived(c.id, false);
      if (key === 'unproject') moveConversation(c.id, undefined);
      if (key === 'delete') app.set({ modal: { kind: 'delete', convId: c.id } });
    },
  };
}

/** 分组标题。旁边不放数量：这个站看起来不该像聊天软件，侧栏里不出现「几段会话」这类数字。 */
function SectionTitle({ title, extra }: { title: string; extra?: React.ReactNode }) {
  return (
    <div className="cx-side-section">
      <span className="cx-side-section-title">{title}</span>
      {extra}
    </div>
  );
}

export function SidebarBody({ inDrawer = false }: { inDrawer?: boolean }) {
  const convs = app.use(s => s.convs);
  const activeId = app.use(s => s.activeId);
  const projects = app.use(s => s.projects);
  const projectOpen = app.use(s => s.projectOpen);
  const showArchived = app.use(s => s.showArchived);
  const accent = app.use(s => s.accent);
  const me = app.use(s => s.me);
  const bots = app.use(s => s.bots);
  // 这个站点没有能用的模型：侧栏里不放「机器人」这个入口。管理员例外——他要从那一页看到「还没有配置模型」和「去配置」；
  // 别人看到的说法是中性的，所以干脆不给入口，机器人入口的样子和以前一样
  const botsEnabled = app.use(s => s.botsEnabled || s.isAdmin);
  // 和机器人的对话里有没读的：底部「机器人」图标上点一个小圆点
  const botUnread = app.use(s => s.convs.some(c => !c.archived && c.unread && isBotChat(c)));

  // 和机器人的对话单独成一组，排在最上面；其余分组里不再出现它们。
  // 每一组里面按最后一条消息的时间排（和服务端同一个规矩：新的在前；一样新的保持服务端给的先后）。
  // 顺序只照服务端给的话，页面 5 秒才取一次列表：新会话刚发了第一句，那一行要等下一轮才从底下跳到最上面，
  // 跳的那一下还会把它右边的菜单带走。现在自己消息的回声一到（那一行就有了「上一条」），它马上排上去。
  // 桌面端装不了浏览器扩展：对话方（插件的）的会话一起藏起来，服务器上的数据不动。
  const groups = useMemo(() => {
    const hideSpeakers = isDesktop();
    const live = convs.filter(c => !c.archived && !(hideSpeakers && isSpeakerChat(c)));
    const byRecency = (list: Conv[]) => [...list].sort((a, b) => (b.lastMsg?.ts ?? 0) - (a.lastMsg?.ts ?? 0));
    return {
      botChats: byRecency(live.filter(c => isBotChat(c))),
      pinned: byRecency(live.filter(c => c.pinned && !isBotChat(c))),
      rooms: byRecency(live.filter(c => c.kind === 'room' && !c.pinned)),
      loose: byRecency(live.filter(c => c.kind !== 'room' && !c.pinned && !c.projectId && !isBotChat(c))),
      // 置顶了的不再在它的项目里重复出现（一段会话在列表里只出现一次）
      byProject: Object.fromEntries(projects.map(p => [p.id, byRecency(live.filter(c => c.projectId === p.id && !c.pinned))])),
      archived: convs.filter(c => c.archived && !(hideSpeakers && isSpeakerChat(c))),
    };
  }, [convs, projects, bots]);

  const menu = (info: { key: React.Key }) => convMenu(convs.find(c => c.id === info.key) as Conv);
  const listProps = {
    activeKey: activeId ?? undefined,
    onActiveChange: (key: React.Key) => openConversation(String(key)),
    menu,
  } as const;

  const accountMenu: MenuProps = {
    items: [
      { key: 'settings', icon: <SettingOutlined />, label: '个人设置' },
      {
        key: 'accent',
        icon: <AppstoreOutlined />,
        label: '强调色',
        children: (Object.keys(ACCENTS) as (keyof typeof ACCENTS)[]).map(id => ({
          key: id,
          icon: accent === id ? <CheckOutlined /> : <span className="cx-accent-dot" style={{ background: ACCENTS[id].color }} />,
          label: ACCENTS[id].label,
        })),
      },
      { type: 'divider' },
      { key: 'logout', icon: <LogoutOutlined />, label: '退出登录' },
    ],
    onClick: ({ key }) => {
      if (key === 'settings') app.set({ modal: { kind: 'settings' } });
      if (key in ACCENTS) app.set({ accent: key as keyof typeof ACCENTS });
      if (key === 'logout') app.set({ modal: { kind: 'logout' } });
    },
  };

  return (
    <div className={inDrawer ? 'cx-sidebar is-drawer' : 'cx-sidebar'} data-shot="sidebar">
      <div className="cx-side-brand" data-app-drag>
        <span className="cx-logo" aria-hidden>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none">
            <path d="M12 3.2 20 7.6v8.8L12 20.8 4 16.4V7.6L12 3.2Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
            <path d="M12 8.2 15.8 10.3v4.2L12 16.6l-3.8-2.1v-4.2L12 8.2Z" fill="currentColor" opacity=".55" />
          </svg>
        </span>
        <span className="cx-side-brand-name">ChatNoGPT</span>
      </div>

      {/* 顶部只有一个主入口。搜索、机器人、插件收到底部那一排图标里（见侧栏末尾） */}
      <nav className="cx-side-nav">
        <Button type="text" block className="cx-nav-btn is-primary" icon={<PlusOutlined />} data-shot="nav-new" onClick={() => app.set({ modal: { kind: 'newConv' } })}>
          <span className="cx-nav-label">新建会话</span>
        </Button>
      </nav>

      <div className="cx-side-scroll cngp-scroll">
        {groups.botChats.length ? (
          <>
            <SectionTitle title="机器人" />
            <Conversations items={groups.botChats.map(convItem)} {...listProps} />
          </>
        ) : null}
        {groups.pinned.length ? (
          <>
            <SectionTitle title="置顶" />
            <Conversations items={groups.pinned.map(convItem)} {...listProps} />
          </>
        ) : null}

        <SectionTitle
          title="群聊"
          extra={
            <Tooltip title="创建群聊室">
              <Button type="text" size="small" shape="circle" icon={<PlusOutlined />} className="cx-side-add" data-shot="nav-new-room" onClick={() => app.set({ modal: { kind: 'createRoom' } })} />
            </Tooltip>
          }
        />
        <Conversations items={groups.rooms.map(convItem)} {...listProps} />

        <SectionTitle
          title="项目"
          extra={
            <Tooltip title="新建项目">
              <Button type="text" size="small" shape="circle" icon={<PlusOutlined />} className="cx-side-add" onClick={() => createProject('新项目 ' + (projects.length + 1))} />
            </Tooltip>
          }
        />
        {projects.map(p => (
          <Collapse
            key={p.id}
            ghost
            size="small"
            activeKey={projectOpen[p.id] === false ? [] : [p.id]}
            onChange={() => toggleProjectOpen(p.id)}
            expandIcon={({ isActive }) => <DownOutlined rotate={isActive ? 0 : -90} />}
            className="cx-proj"
            items={[{
              key: p.id,
              className: 'cx-proj-item',
              classNames: { header: 'cx-proj-head', body: 'cx-proj-body' },
              label: <span className="cx-proj-name cngp-ellipsis"><FolderOutlined /> {p.name}</span>,
              children: <Conversations items={(groups.byProject[p.id] ?? []).map(convItem)} {...listProps} />,
            }]}
          />
        ))}
        {/* 不在任何分组里的私聊。前面已经有别的组时给它一个组名，不然它看上去像是「项目」下面的 */}
        {groups.loose.length ? (
          <>
            {groups.botChats.length || groups.pinned.length || groups.rooms.length || projects.length ? <SectionTitle title="私聊" /> : null}
            <Conversations items={groups.loose.map(convItem)} {...listProps} />
          </>
        ) : null}

        <div className="cx-side-archive">
          <Button type="text" size="small" className="cx-archive-toggle" onClick={() => app.set({ showArchived: !showArchived })}>
            <InboxOutlined /> {showArchived ? '收起归档' : '归档'}
            <DownOutlined rotate={showArchived ? 180 : 0} />
          </Button>
          {showArchived ? <Conversations items={groups.archived.map(convItem)} {...listProps} /> : null}
        </div>
      </div>

      <div className="cx-side-foot">
        <div className="cx-side-tools" data-shot="side-tools">
          <Tooltip title="搜索" placement="top">
            <Button type="text" shape="circle" className="cx-side-tool" aria-label="搜索" data-shot="nav-search" icon={<SearchOutlined />} onClick={() => app.set({ modal: { kind: 'search', scope: 'all' } })} />
          </Tooltip>
          {botsEnabled ? (
            <Tooltip title="机器人" placement="top">
              <Button type="text" shape="circle" className="cx-side-tool" aria-label="机器人" data-shot="nav-bots" icon={<RobotOutlined />} onClick={() => openView('bots')}>
                {botUnread ? <Badge dot color="var(--cngp-accent)" className="cx-side-tool-dot" /> : null}
              </Button>
            </Tooltip>
          ) : null}
          <Tooltip title="插件" placement="top">
            <Button type="text" shape="circle" className="cx-side-tool" aria-label="插件" data-shot="nav-plugins" icon={<AppstoreOutlined />} onClick={() => openView('plugins')} />
          </Tooltip>
        </div>
        <Dropdown menu={accountMenu} trigger={['click']} placement="topRight">
          <button type="button" className="cx-account" data-shot="account">
            <Avatar size={28} className="cx-user-avatar" style={{ backgroundColor: me.color }}>{me.nickname.slice(0, 1)}</Avatar>
            {/* 名字下面不写登录名：那是一串自动生成的字母数字，看着像聊天软件的账号 */}
            <span className="cx-account-text">
              <span className="cx-account-name">{me.nickname}</span>
            </span>
            <MoreOutlined className="cx-account-more" />
          </button>
        </Dropdown>
      </div>
    </div>
  );
}
