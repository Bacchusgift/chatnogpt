import { useEffect, useMemo, useState } from 'react';
import { App as AntApp, AutoComplete, Avatar, Button, Drawer, Popconfirm, Tag, Tooltip, Typography } from 'antd';
import { CloseOutlined } from '@ant-design/icons';
import { who } from '../../store/who';
import { addMember, app, MODE, removeMember, searchUsers } from '../../store/app';
import { candidatesOf } from '../../store/real/directory';
import type { Conv } from '../../store/types';
import { BotAvatar } from '../ui/BotAvatar';
import { PersonAvatar } from '../ui/PersonAvatar';
import { BotTag } from '../ui/BotTag';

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
          {info?.isBot ? (bot ? bot.bio || bot.model : '机器人') : info?.username || '模型'}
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
  const people = app.use(s => s.people);
  const models = app.use(s => s.models);
  const meId = app.use(s => s.me.id);
  const { message } = AntApp.useApp();
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Candidate[]>([]);

  const memberIds = conv?.memberIds;
  // 能邀请的：真人在前（按名字排），能用的机器人在后
  const candidates: Candidate[] = useMemo(
    () => candidatesOf(people, models, bots, meId).filter(c => c.id !== meId && !memberIds?.includes(c.id)).map(c => ({ id: c.id, name: c.name, sub: c.sub })),
    [people, models, bots, meId, memberIds],
  );

  // 按名字找：正式数据让服务端找（/api/users?q=），设计稿在候选里筛。停手以后再找，省得每敲一个字都发一次请求
  useEffect(() => {
    const needle = query.trim();
    if (!needle) {
      setHits([]);
      return;
    }
    let dead = false;
    const run = async () => {
      let pool = candidates;
      if (MODE === 'real') {
        try {
          const ids = await searchUsers(needle);
          pool = candidatesOf(app.get().people, app.get().models, app.get().bots, meId)
            .filter(c => ids.includes(c.id) && c.id !== meId && !memberIds?.includes(c.id))
            .map(c => ({ id: c.id, name: c.name, sub: c.sub }));
        } catch {
          pool = [];
        }
      } else {
        const n = needle.toLowerCase();
        pool = candidates.filter(c => c.name.toLowerCase().includes(n) || c.sub.toLowerCase().includes(n));
      }
      if (!dead) setHits(pool.slice(0, 6));
    };
    const timer = window.setTimeout(run, 180);
    return () => {
      dead = true;
      window.clearTimeout(timer);
    };
  }, [query, candidates, meId, memberIds]);

  const owner = !!conv && conv.ownerId === meId;

  return (
    <Drawer
      open={open && !!conv}
      onClose={() => app.set({ modal: null })}
      closable={false}
      afterOpenChange={o => { if (!o) setQuery(''); }}
      size={400}
      title={
        <span className="cx-drawer-title">群成员</span>
      }
      extra={
        // 关闭按钮放在标题栏最右边（和插件面板的壳子一致）
        <Tooltip title="关闭">
          <Button type="text" size="small" shape="circle" icon={<CloseOutlined />} aria-label="关闭群成员面板" onClick={() => app.set({ modal: null })} />
        </Tooltip>
      }
      classNames={{ header: 'cx-drawer-head', body: 'cx-drawer-body' }}
    >
      {conv ? (
        <div className="cx-members" data-shot="members">
          {(memberIds ?? []).map(id => (
            <MemberRow
              key={id}
              conv={conv}
              memberId={id}
              onRemove={target => {
                void removeMember(conv.id, target).then(res => {
                  if (res.ok) message.success('已移出群聊');
                });
              }}
            />
          ))}

          {owner ? (
            <div className="cx-member-add">
              <div className="cx-label">添加成员</div>
              <AutoComplete
                className="cx-member-search"
                // 联想框默认不把第一个候选标成当前项，回车选不中；标上以后敲完名字直接回车就能加
                defaultActiveFirstOption
                value={query}
                onChange={v => setQuery(String(v))}
                options={hits.map(c => ({
                  value: c.id,
                  label: (
                    <span className="cx-opt">
                      <PersonAvatar id={c.id} size={22} />
                      <span className="cx-opt-main">
                        <span className="cx-opt-name">{c.name}</span>
                        {c.sub ? <span className="cx-opt-sub cngp-ellipsis">{c.sub}</span> : null}
                      </span>
                    </span>
                  ),
                }))}
                filterOption={false}
                open={hits.length > 0}
                onSelect={value => {
                  void addMember(conv.id, String(value)).then(res => {
                    if (res.ok) {
                      setQuery('');
                      message.success('已添加');
                    }
                  });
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
