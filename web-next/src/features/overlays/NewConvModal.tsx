import { useEffect, useMemo, useState } from 'react';
import { Button, Empty, Input, Modal } from 'antd';
import { ArrowRightOutlined, PlusOutlined, SearchOutlined } from '@ant-design/icons';
import { app, refreshBots, startChatWith } from '../../store/app';
import { loadModels, usableBots } from '../../store/real/directory';
import { ModalTitle, useModal } from '../ui/ModalTitle';
import { PersonAvatar } from '../ui/PersonAvatar';
import { BotTag } from '../ui/BotTag';

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

interface Row {
  id: string;
  name: string;
  sub: string;
  isBot: boolean;
  keywords: string;
}

/** 我能用的机器人：自己创建的 + 团队可见的（已删除的不算）。别人的私人机器人不在名单里。 */
export function useUsableBots() {
  const bots = app.use(s => s.bots);
  const meId = app.use(s => s.me.id);
  return useMemo(() => usableBots(bots, meId), [bots, meId]);
}

/** 新建会话：从模型和机器人里挑一个开始私聊。选真人每次新开一段，选机器人进的是那一段主对话。 */
export function NewConvModal() {
  const open = useModal('newConv');
  const bots = app.use(s => s.bots);
  const models = app.use(s => s.models);
  const myBots = useUsableBots();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  // 每次打开都对一次名单：别人后来才注册的、刚建好的机器人，也要马上能选到
  useEffect(() => {
    if (open) {
      void loadModels().catch(() => undefined);
      void refreshBots();
    }
  }, [open]);

  // 真人：名字就是昵称（也就是登录用的那个模型名）；设计稿里大字是登录名、关键词是昵称
  const modelRows: Row[] = useMemo(
    () => models.map(m => ({ id: m.id, name: m.username ?? m.name, sub: m.desc ?? '', isBot: false, keywords: m.username ? m.name : '' })),
    [models],
  );
  const robotRows: Row[] = useMemo(
    () =>
      myBots.map(b => ({
        id: b.id,
        name: b.name,
        sub: b.bio || b.model,
        isBot: true,
        keywords: '',
      })),
    [myBots],
  );

  const needle = query.trim().toLowerCase();
  const match = (r: Row) => !needle || r.name.toLowerCase().includes(needle) || r.sub.toLowerCase().includes(needle) || r.keywords.toLowerCase().includes(needle);
  const shownModels = modelRows.filter(match);
  const shownBots = robotRows.filter(match);
  const rows = [...shownModels, ...shownBots];

  useEffect(() => setActive(0), [query]);

  const pick = (id: string) => {
    setQuery('');
    void startChatWith(id, { fresh: true });
  };

  const row = (r: Row, index: number) => (
    <button
      key={r.id}
      type="button"
      className={cls('cx-pick-row', active === index && 'is-active')}
      onMouseEnter={() => setActive(index)}
      onClick={() => pick(r.id)}
    >
      <PersonAvatar id={r.id} size={28} />
      <span className="cx-pick-main">
        <span className="cx-pick-name">
          {r.name}
          {r.isBot ? <BotTag bot={bots.find(b => b.id === r.id)} /> : null}
        </span>
        {r.sub ? <span className="cx-pick-sub cngp-ellipsis">{r.sub}</span> : null}
      </span>
      <ArrowRightOutlined className="cx-pick-go" />
    </button>
  );

  return (
    <Modal
      open={open}
      onCancel={() => app.set({ modal: null })}
      title={<ModalTitle title="选择模型，开始新会话" />}
      footer={null}
      width={480}
      centered
      destroyOnHidden
      mask={{ blur: true }}
      className="cx-modal"
      data-shot="new-conv"
    >
      <div
        className="cx-modal-body"
        onKeyDown={e => {
          // ↑↓ 在候选里移动，回车选中
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive(i => (rows.length ? (i + 1) % rows.length : 0));
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive(i => (rows.length ? (i - 1 + rows.length) % rows.length : 0));
          }
          if (e.key === 'Enter' && rows[active] && !e.nativeEvent.isComposing) {
            e.preventDefault();
            pick(rows[active].id);
          }
        }}
      >
        <Input
          allowClear
          autoFocus
          size="large"
          className="cx-search-input"
          prefix={<SearchOutlined />}
          placeholder="搜索模型或机器人"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        <div className="cx-pick cngp-scroll">
          {shownModels.length ? <div className="cx-pick-group">模型</div> : null}
          {shownModels.map((r, i) => row(r, i))}
          {shownBots.length ? <div className="cx-pick-group">机器人</div> : null}
          {shownBots.map((r, i) => row(r, shownModels.length + i))}
          {!rows.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的模型或机器人" /> : null}
        </div>
        <Button type="text" block className="cx-pick-link" icon={<PlusOutlined />} onClick={() => app.set({ modal: { kind: 'createRoom' } })}>
          创建群聊室
        </Button>
      </div>
    </Modal>
  );
}
