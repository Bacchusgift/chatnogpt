import { useEffect, useMemo, useState } from 'react';
import { Empty, Input, Modal, Segmented } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import { app, flashMessage } from '../../store/app';
import { useModal } from '../ui/ModalTitle';

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

interface Hit {
  convId: string;
  convTitle: string;
  msgId: string;
  nickname: string;
  before: string;
  match: string;
  after: string;
}

type Scope = 'all' | 'conv';

/** 搜索消息：一个命令面板。scope 决定搜全部会话还是只搜当前会话。 */
export function SearchModal() {
  const open = useModal('search');
  const initialScope = app.use(s => (s.modal?.kind === 'search' ? s.modal.scope : 'all'));
  const activeId = app.use(s => s.activeId);
  const convs = app.use(s => s.convs);
  const messages = app.use(s => s.messages);
  const [scope, setScope] = useState<Scope>('all');
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  useEffect(() => {
    if (!open) return;
    setScope(initialScope);
    setQuery('');
    setActive(0);
  }, [open, initialScope]);

  const needle = query.trim().toLowerCase();
  const hits = useMemo<Hit[]>(() => {
    if (!needle) return [];
    const out: Hit[] = [];
    for (const c of convs) {
      if (scope === 'conv' && c.id !== activeId) continue;
      for (const m of messages[c.id] ?? []) {
        const text = m.text.replace(/\s+/g, ' ');
        const idx = text.toLowerCase().indexOf(needle);
        if (idx < 0) continue;
        const start = Math.max(0, idx - 20);
        const end = Math.min(text.length, idx + needle.length + 26);
        out.push({
          convId: c.id,
          convTitle: c.title,
          msgId: m.id,
          nickname: m.nickname,
          before: (start > 0 ? '…' : '') + text.slice(start, idx),
          match: text.slice(idx, idx + needle.length),
          after: text.slice(idx + needle.length, end) + (end < text.length ? '…' : ''),
        });
        if (out.length >= 60) return out;
      }
    }
    return out;
  }, [needle, scope, convs, messages, activeId]);

  useEffect(() => setActive(0), [needle, scope]);

  const close = () => app.set({ modal: null });
  const openHit = (hit: Hit) => {
    close();
    flashMessage(hit.convId, hit.msgId);
  };

  return (
    <Modal
      open={open}
      onCancel={close}
      footer={null}
      closable={false}
      width={640}
      style={{ top: 104 }}
      destroyOnHidden
      mask={{ blur: true }}
      styles={{ mask: { background: 'rgba(8,8,7,0.55)' }, body: { padding: 0 } }}
      className="cx-modal cx-search-modal"
    >
      <div className="cx-search" data-shot="search">
        <div className="cx-search-bar">
          <Input
            autoFocus
            size="large"
            variant="borderless"
            className="cx-search-input"
            prefix={<SearchOutlined />}
            placeholder={scope === 'conv' ? '搜索当前会话里的消息' : '搜索所有会话里的消息'}
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActive(i => (hits.length ? (i + 1) % hits.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActive(i => (hits.length ? (i - 1 + hits.length) % hits.length : 0));
              } else if (e.key === 'Enter' && hits[active] && !e.nativeEvent.isComposing) {
                e.preventDefault();
                openHit(hits[active]);
              }
            }}
          />
          {activeId ? (
            <Segmented<string>
              size="small"
              value={scope}
              onChange={v => setScope(v as Scope)}
              options={[{ label: '全部', value: 'all' }, { label: '当前会话', value: 'conv' }]}
            />
          ) : null}
        </div>

        <div className="cx-search-results cngp-scroll">
          {!needle ? (
            <div className="cx-search-hint">
              {scope === 'conv' ? '在当前会话里找一句话、一个名字，或者一个数字' : '在所有会话里找一句话、一个名字，或者一个数字'}
            </div>
          ) : hits.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有找到相关消息" />
          ) : (
            hits.map((hit, i) => (
              <button
                key={hit.convId + hit.msgId}
                type="button"
                className={cls('cx-search-hit', active === i && 'is-active')}
                onMouseEnter={() => setActive(i)}
                onClick={() => openHit(hit)}
              >
                <span className="cx-search-hit-conv cngp-ellipsis">
                  {hit.convTitle}
                  <span className="cx-search-hit-who">{hit.nickname}</span>
                </span>
                <span className="cx-search-hit-text cngp-ellipsis">
                  {hit.before}
                  <mark>{hit.match}</mark>
                  {hit.after}
                </span>
              </button>
            ))
          )}
        </div>

        <div className="cx-search-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
          <span><kbd>↵</kbd> 打开</span>
          <span><kbd>esc</kbd> 关闭</span>
          <span className="cx-search-count cngp-tabular">{needle ? `${hits.length} 条结果` : '按 ⌘P 随时打开'}</span>
        </div>
      </div>
    </Modal>
  );
}
