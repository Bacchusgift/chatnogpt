import { useMemo } from 'react';
import { Avatar, Badge, Button, Collapse, Dropdown, Tag, Tooltip, type MenuProps } from 'antd';
import {
  AppstoreOutlined, CheckOutlined, DeleteOutlined, DownOutlined, EditOutlined, FolderOutlined, InboxOutlined,
  LogoutOutlined, MoreOutlined, PlusOutlined, PushpinFilled, PushpinOutlined, RobotOutlined,
  SearchOutlined, SettingOutlined,
} from '@ant-design/icons';
import { Conversations } from '@ant-design/x';
import { app, createProject, moveConversation, openConversation, openView, setArchived, togglePin, toggleProjectOpen } from '../../store/app';
import { ME, type Conv } from '../../mock/data';
import { ACCENTS } from '../../theme/tokens';

type ConvItem = NonNullable<React.ComponentProps<typeof Conversations>['items']>[number];

function ConvAvatar({ id }: { id: string }) {
  // 侧栏里只在机器人的私聊前显示 emoji 头像，真人会话保持纯净的文字列表
  const bots = app.use(s => s.bots);
  const bot = bots.find(b => b.id === id);
  if (!bot) return null;
  return <Avatar size={18} className="cx-bot-avatar">{bot.emoji}</Avatar>;
}

function convItem(c: Conv): ConvItem {
  const extra = (
    <span className="cx-conv-extra">
      {c.unread ? <Badge dot color="var(--cngp-accent)" offset={[0, 0]} /> : null}
    </span>
  );
  return {
    key: c.id,
    label: (
      <span className="cx-conv-label">
        {c.kind === 'dm' && c.peerId ? <ConvAvatar id={c.peerId} /> : null}
        <span className="cx-conv-name cngp-ellipsis">{c.title}</span>
        {c.peerBotDeleted ? <Tag className="cx-mini-tag is-muted">已删除</Tag> : null}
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
  // 我能用的机器人：自己创建的 + 公开的
  const botCount = bots.filter(b => !b.deleted && (b.isPublic || b.ownerId === ME.id)).length;

  const groups = useMemo(() => {
    const live = convs.filter(c => !c.archived);
    return {
      pinned: live.filter(c => c.pinned),
      rooms: live.filter(c => c.kind === 'room' && !c.pinned),
      loose: live.filter(c => c.kind !== 'room' && !c.pinned && !c.projectId),
      byProject: Object.fromEntries(projects.map(p => [p.id, live.filter(c => c.projectId === p.id)])),
      archived: convs.filter(c => c.archived),
    };
  }, [convs, projects]);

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

      <nav className="cx-side-nav">
        <Button type="text" block className="cx-nav-btn is-primary" icon={<PlusOutlined />} data-shot="nav-new" onClick={() => app.set({ modal: { kind: 'newConv' } })}>
          <span className="cx-nav-label">新建会话</span>
        </Button>
        <Button type="text" block className="cx-nav-btn" icon={<RobotOutlined />} data-shot="nav-bots" onClick={() => openView('bots')}>
          <span className="cx-nav-label">机器人</span>
          <Tag variant="filled" className="cx-mini-tag is-muted">{botCount}</Tag>
        </Button>
        <Button type="text" block className="cx-nav-btn" icon={<SearchOutlined />} data-shot="nav-search" onClick={() => app.set({ modal: { kind: 'search', scope: 'all' } })}>
          <span className="cx-nav-label">搜索</span>
          <kbd className="cx-kbd">⌘P</kbd>
        </Button>
        <Button type="text" block className="cx-nav-btn" icon={<AppstoreOutlined />} data-shot="nav-plugins" onClick={() => openView('plugins')}>
          <span className="cx-nav-label">插件</span>
        </Button>
      </nav>

      <div className="cx-side-scroll cngp-scroll">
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
