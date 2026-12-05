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
import type { Conv } from '../../mock/data';
import { ACCENTS } from '../../theme/tokens';
import { BotTag } from '../ui/BotTag';

type ConvItem = NonNullable<React.ComponentProps<typeof Conversations>['items']>[number];

/**
 * 侧栏里一段和机器人的对话：头像 + 名字 + 可见范围标签 + 未读点。
 * 它正在思考或正在输出时，头像外面有一圈呼吸的光环。
 */
function BotConvLabel({ convId, peerId, title, unread, deleted }: { convId: string; peerId: string; title: string; unread?: number; deleted?: boolean }) {
  const bot = app.use(s => s.bots.find(b => b.id === peerId));
  const live = app.use(s =>
    (s.thinking?.convId === convId && s.thinking.senderId === peerId) ||
    !!s.messages[convId]?.some(m => m.senderId === peerId && m.typing),
  );
  return (
    <span className={live ? 'cx-conv-label is-live' : 'cx-conv-label'}>
      <Avatar size={20} className="cx-bot-avatar">{bot?.emoji ?? '·'}</Avatar>
      <span className="cx-conv-name cngp-ellipsis">{bot?.name ?? title}</span>
      {deleted ? <Tag variant="outlined" className="cx-bot-tag is-private">已删除</Tag> : <BotTag bot={bot} />}
      {unread ? (
        <span className="cx-conv-extra">
          <Badge dot color="var(--cngp-accent)" />
        </span>
      ) : null}
    </span>
  );
}

function convItem(c: Conv): ConvItem {
  if (isBotChat(c) && c.peerId) {
    return { key: c.id, label: <BotConvLabel convId={c.id} peerId={c.peerId} title={c.title} unread={c.unread} deleted={c.peerBotDeleted} /> };
  }
  const extra = (
    <span className="cx-conv-extra">
      {c.unread ? <Badge dot color="var(--cngp-accent)" offset={[0, 0]} /> : null}
    </span>
  );
  return {
    key: c.id,
    label: (
      <span className="cx-conv-label">
        <span className="cx-conv-name cngp-ellipsis">{c.title}</span>
        {extra}
      </span>
    ),
  };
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

function SectionTitle({ title, count, extra }: { title: string; count?: number; extra?: React.ReactNode }) {
  return (
    <div className="cx-side-section">
      <span className="cx-side-section-title">
        {title}
        {typeof count === 'number' ? <span className="cx-side-section-count cngp-tabular">{count}</span> : null}
      </span>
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
  // 和机器人的对话里有没读的：底部「机器人」图标上点一个小圆点
  const botUnread = app.use(s => s.convs.some(c => !c.archived && c.unread && isBotChat(c)));

  // 和机器人的对话单独成一组，排在最上面；其余分组里不再出现它们
  const groups = useMemo(() => {
    const live = convs.filter(c => !c.archived);
    return {
      botChats: live.filter(c => isBotChat(c)),
      pinned: live.filter(c => c.pinned && !isBotChat(c)),
      rooms: live.filter(c => c.kind === 'room' && !c.pinned),
      loose: live.filter(c => c.kind !== 'room' && !c.pinned && !c.projectId && !isBotChat(c)),
      byProject: Object.fromEntries(projects.map(p => [p.id, live.filter(c => c.projectId === p.id)])),
      archived: convs.filter(c => c.archived),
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
      <div className="cx-side-brand">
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
          count={groups.rooms.length || undefined}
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
        {groups.loose.length ? <Conversations items={groups.loose.map(convItem)} {...listProps} /> : null}

        <div className="cx-side-archive">
          <Button type="text" size="small" className="cx-archive-toggle" onClick={() => app.set({ showArchived: !showArchived })}>
            <InboxOutlined /> {showArchived ? '收起归档' : `归档 ${groups.archived.length || ''}`}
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
          <Tooltip title="机器人" placement="top">
            <Button type="text" shape="circle" className="cx-side-tool" aria-label="机器人" data-shot="nav-bots" icon={<RobotOutlined />} onClick={() => openView('bots')}>
              {botUnread ? <Badge dot color="var(--cngp-accent)" className="cx-side-tool-dot" /> : null}
            </Button>
          </Tooltip>
          <Tooltip title="插件" placement="top">
            <Button type="text" shape="circle" className="cx-side-tool" aria-label="插件" data-shot="nav-plugins" icon={<AppstoreOutlined />} onClick={() => openView('plugins')} />
          </Tooltip>
        </div>
        <Dropdown menu={accountMenu} trigger={['click']} placement="topRight">
          <button type="button" className="cx-account" data-shot="account">
            <Avatar size={28} className="cx-user-avatar" style={{ backgroundColor: me.color }}>{me.nickname.slice(0, 1)}</Avatar>
            <span className="cx-account-text">
              <span className="cx-account-name">{me.nickname}</span>
              <span className="cx-account-model cngp-ellipsis">{me.username}</span>
            </span>
            <MoreOutlined className="cx-account-more" />
          </button>
        </Dropdown>
      </div>
    </div>
  );
}
