import { useMemo, useState } from 'react';
import { App as AntApp, AutoComplete, Avatar, Button, Drawer, Popconfirm, Tag, Typography } from 'antd';
import { ACCOUNTS, botModelName, ME, who, type Conv } from '../../mock/data';
import { BotAvatar } from '../ui/BotAvatar';
import { PersonAvatar } from '../ui/PersonAvatar';
import { BotTag } from '../ui/BotTag';
import { addMember, app, removeMember } from '../../store/app';
import { usableBots } from './NewConvModal';

interface Candidate {
  id: string;
  name: string;
  sub: string;
}

function MemberRow({ conv, memberId, onRemove }: { conv: Conv; memberId: string; onRemove: (id: string) => void }) {
  const me = app.use(s => s.me);
  const bot = app.use(s => s.bots).find(b => b.id === memberId);
  const info = who(memberId);
  const isMe = memberId === me.id;
  const isOwner = conv.ownerId === memberId;
  const iAmOwner = conv.ownerId === me.id;

  return (
    <div className="cx-member">
      {info?.isBot ? (
        <BotAvatar avatar={bot?.avatar ?? ''} size={36} muted={bot?.deleted} />
      ) : (
        <Avatar size={36} className="cx-user-avatar" style={{ backgroundColor: info?.color }}>
          {info?.nickname.slice(0, 1)}
        </Avatar>
      )}
      <span className="cx-member-main">
        <span className="cx-member-name">
          {info?.nickname}
          {isMe ? <span className="cx-member-mark">我</span> : null}
          {isOwner ? <span className="cx-member-mark">群主</span> : null}
          {info?.isBot ? (
            bot?.deleted ? (
              <Tag variant="filled" className="cx-mini-tag is-muted">已删除</Tag>
            ) : (
              <BotTag bot={bot} />
            )
          ) : null}
        </span>
        <span className="cx-member-sub cngp-ellipsis">
          {info?.isBot ? (bot ? bot.bio || botModelName(bot) : '机器人') : info?.username}
        </span>
      </span>
      {iAmOwner && !isMe ? (
        <Popconfirm
          title="移除群成员"
          description="移出后将不再收到这个群的消息，需要重新被邀请才能进入。"
          okText="移除"
          okButtonProps={{ danger: true }}
          cancelText="取消"
          onConfirm={() => onRemove(memberId)}
        >
          <Button size="small" className="cx-member-remove">移除</Button>
        </Popconfirm>
      ) : null}
    </div>
  );
}

/** 群成员管理：右侧抽屉。群主可以移除成员、搜索并添加成员（机器人也在候选里）。 */
export function MembersDrawer() {
  const open = app.use(s => s.modal?.kind === 'members');
  const convId = app.use(s => (s.modal?.kind === 'members' ? s.modal.convId : ''));
  const conv = app.use(s => s.convs.find(c => c.id === convId));
  const bots = app.use(s => s.bots);
  const { message } = AntApp.useApp();
  const [query, setQuery] = useState('');

  const memberIds = conv?.memberIds ?? [];
  const candidates: Candidate[] = useMemo(
    () => [
      ...ACCOUNTS.filter(a => a.id !== ME.id && !memberIds.includes(a.id)).map(a => ({ id: a.id, name: a.nickname, sub: a.username })),
      ...usableBots(bots).filter(b => !memberIds.includes(b.id)).map(b => ({ id: b.id, name: b.name, sub: b.bio })),
    ],
    // memberIds 来自 conv，conv 变了它才会变
    [bots, conv],
  );
  const needle = query.trim().toLowerCase();
  const hits = needle
    ? candidates.filter(c => c.name.toLowerCase().includes(needle) || c.sub.toLowerCase().includes(needle)).slice(0, 6)
    : [];
  const owner = !!conv && conv.ownerId === ME.id;

  return (
    <Drawer
      open={open && !!conv}
      onClose={() => app.set({ modal: null })}
      afterOpenChange={o => { if (!o) setQuery(''); }}
      size={400}
      title={
        <span className="cx-drawer-title">
          群成员
          <Typography.Text type="secondary" className="cx-drawer-count">{memberIds.length} 人</Typography.Text>
        </span>
      }
      classNames={{ header: 'cx-drawer-head', body: 'cx-drawer-body' }}
    >
      {conv ? (
        <div className="cx-members" data-shot="members">
          {memberIds.map(id => (
            <MemberRow
              key={id}
              conv={conv}
              memberId={id}
              onRemove={target => {
                removeMember(conv.id, target);
                message.success('已移出群聊');
              }}
            />
          ))}

          {owner ? (
            <div className="cx-member-add">
              <div className="cx-label">添加成员</div>
              <AutoComplete
                className="cx-member-search"
                value={query}
                onChange={v => setQuery(String(v))}
                options={hits.map(c => ({
                  value: c.id,
                  label: (
                    <span className="cx-opt">
                      <PersonAvatar id={c.id} size={22} />
                      <span className="cx-opt-main">
                        <span className="cx-opt-name">{c.name}</span>
                        <span className="cx-opt-sub cngp-ellipsis">{c.sub}</span>
                      </span>
                    </span>
                  ),
                }))}
                filterOption={false}
                open={hits.length > 0}
                onSelect={value => {
                  addMember(conv.id, String(value));
                  setQuery('');
                  message.success('已添加');
                }}
                placeholder="输入成员名称，机器人也可以"
              />
              {!candidates.length ? (
                <Typography.Text type="secondary" className="cx-member-empty">能邀请的人都在群里了</Typography.Text>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </Drawer>
  );
}
