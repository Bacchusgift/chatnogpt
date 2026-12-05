import { useEffect, useMemo, useState } from 'react';
import { Button, Empty, Input, Modal } from 'antd';
import { ArrowRightOutlined, PlusOutlined, SearchOutlined } from '@ant-design/icons';
import { ACCOUNTS, ME, type Bot } from '../../mock/data';
import { app, startChatWith } from '../../store/app';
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

/** 自己创建的 + 公开的机器人（已删除的不算）。 */
export function usableBots(bots: Bot[]) {
  return bots.filter(b => !b.deleted && (b.isPublic || b.ownerId === ME.id));
}

/** 新建会话：从模型和机器人里挑一个开始私聊。 */
export function NewConvModal() {
  const open = useModal('newConv');
  const bots = app.use(s => s.bots);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  const models: Row[] = useMemo(
    () => ACCOUNTS.filter(a => a.id !== ME.id).map(a => ({ id: a.id, name: a.username, sub: a.desc, isBot: false, keywords: a.nickname })),
    [],
  );
  const robotRows: Row[] = useMemo(
    () =>
      usableBots(bots).map(b => ({
        id: b.id,
        name: b.name,
        sub: b.bio || (b.replyAll ? '群聊里每条都回' : '被 @ 或引用时才回'),
        isBot: true,
        keywords: '',
      })),
    [bots],
  );

  const needle = query.trim().toLowerCase();
  const match = (r: Row) => !needle || r.name.toLowerCase().includes(needle) || r.sub.toLowerCase().includes(needle) || r.keywords.toLowerCase().includes(needle);
  const shownModels = models.filter(match);
  const shownBots = robotRows.filter(match);
  const rows = [...shownModels, ...shownBots];

  useEffect(() => setActive(0), [query]);

  const pick = (id: string) => {
    setQuery('');
    startChatWith(id);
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
        <span className="cx-pick-sub cngp-ellipsis">{r.sub}</span>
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
