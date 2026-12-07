import { useEffect, useMemo, useState } from 'react';
import { Empty, Input, Modal, Segmented } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import { api, errMsg } from '../../api/http';
import { app, flashMessage, MODE } from '../../store/app';
import type { Conv } from '../../store/types';
import { convName } from '../chat/display';
import { relativeTime } from '../../lib/time';
import { useModal } from '../ui/ModalTitle';

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

interface Hit {
  convId: string;
  convTitle: string;
  msgId: string;
  nickname: string;
  /** 开头那一行里跟在会话名后面的人：群聊里是谁说的（自己说的写「我」）；私聊里对方说的不写，自己说的写「我」 */
  who: string;
  before: string;
  match: string;
  after: string;
  /** unix 秒 */
  ts: number;
}

/**
 * 一条结果的开头写「在哪、谁说的」。群聊写「群名 · 谁说的」；私聊的名字就是对方，所以对方说的不再写名字
 * （不然成了「某某 · 某某」），自己说的写「对方的名字 · 我」。
 */
function hitWho(conv: Conv | undefined, nickname: string, mine: boolean): string {
  if (mine) return '我';
  return conv?.kind === 'room' ? nickname : '';
}

type Scope = 'all' | 'conv';

/** 把一条消息截出命中前后的那一段。 */
function cut(text: string, needle: string): Omit<Hit, 'convId' | 'convTitle' | 'msgId' | 'nickname' | 'who' | 'ts'> {
  const idx = text.toLowerCase().indexOf(needle.toLowerCase());
  const at = idx < 0 ? 0 : idx;
  const start = Math.max(0, at - 20);
  const end = Math.min(text.length, at + needle.length + 26);
  return {
    before: (start > 0 ? '…' : '') + text.slice(start, at),
    match: text.slice(at, at + needle.length),
    after: text.slice(at + needle.length, end) + (end < text.length ? '…' : ''),
  };
}

/**
 * 正式数据里消息在服务端：让服务端搜（只搜当前会话，或者搜全部会话——后者要连着数据库）。
 * 设计稿里消息都在浏览器里，直接在本地筛。
 */
async function searchServer(scope: Scope, convId: string | null, needle: string): Promise<Hit[]> {
  const base = scope === 'conv' && convId ? `/api/conversations/${encodeURIComponent(convId)}/search` : '/api/search';
  const d = await api<{ hits: { conv_id: string; title: string; message: { id: string; sender_id?: string; nickname: string; content: string; ts?: number } }[] }>(
    base + '?q=' + encodeURIComponent(needle),
  );
  const s = app.get();
  const meId = s.me.id;
  return (d.hits ?? []).map(h => {
    const conv = s.convs.find(c => c.id === h.conv_id);
    return {
      convId: h.conv_id,
      convTitle: convName(conv, s.bots) || h.title,
      msgId: h.message.id,
      nickname: h.message.nickname,
      who: hitWho(conv, h.message.nickname, !!h.message.sender_id && h.message.sender_id === meId),
      ts: h.message.ts ?? 0,
      ...cut((h.message.content ?? '').replace(/\s+/g, ' '), needle),
    };
  });
}

/** 搜索消息：一个命令面板。scope 决定搜全部会话还是只搜当前会话。 */
export function SearchModal() {
  const open = useModal('search');
  const initialScope = app.use(s => (s.modal?.kind === 'search' ? s.modal.scope : 'all'));
  const activeId = app.use(s => s.activeId);
  const convs = app.use(s => s.convs);
  const messages = app.use(s => s.messages);
  // 思考伪装开着：结果里不显示命中的那一句，只写在哪儿、谁说的、多久以前（打开以后用圆孔看）
  const covered = app.use(s => s.effort === 'max');
  const [scope, setScope] = useState<Scope>('all');
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [remote, setRemote] = useState<Hit[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setScope(initialScope);
    setQuery('');
    setActive(0);
    setRemote([]);
    setError('');
  }, [open, initialScope]);

  const needle = query.trim().toLowerCase();
  const local = useMemo<Hit[]>(() => {
    if (!needle) return [];
    const out: Hit[] = [];
    for (const c of convs) {
      if (scope === 'conv' && c.id !== activeId) continue;
      for (const m of messages[c.id] ?? []) {
        if (!m.text.toLowerCase().includes(needle)) continue;
        out.push({
          convId: c.id,
          convTitle: convName(c, app.get().bots),
          msgId: m.id,
          nickname: m.nickname,
          who: hitWho(c, m.nickname, m.senderId === app.get().me.id),
          ts: m.ts,
          ...cut(m.text.replace(/\s+/g, ' '), needle),
        });
        if (out.length >= 60) return out;
      }
    }
    return out;
  }, [needle, scope, convs, messages, activeId]);

  // 正式数据：停手以后再问服务端，免得每敲一个字都发一次请求
  useEffect(() => {
    if (MODE !== 'real') return;
    if (!needle) {
      setRemote([]);
      setError('');
      return;
    }
    let dead = false;
    setSearching(true);
    const timer = window.setTimeout(async () => {
      try {
        const list = await searchServer(scope, activeId, needle);
        if (!dead) {
          setRemote(list);
          setError('');
        }
      } catch (e) {
        if (!dead) {
          setRemote([]);
          setError(errMsg(e));
        }
      } finally {
        if (!dead) setSearching(false);
      }
    }, 180);
    return () => {
      dead = true;
      window.clearTimeout(timer);
    };
  }, [needle, scope, activeId]);

  const hits = MODE === 'demo' ? local : remote;

  useEffect(() => setActive(0), [needle, scope]);

  const close = () => app.set({ modal: null });
  const openHit = (hit: Hit) => {
    close();
    void flashMessage(hit.convId, hit.msgId);
  };

  // 搜全部会话要连着数据库；没连的服务端会直接拒绝，说人话
  const hintText = error
    ? scope === 'conv'
      ? '搜索失败：' + error
      : /数据库/.test(error)
        ? '搜索全部会话需要连接数据库后使用'
        : '搜索失败：' + error
    : '';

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
          ) : hintText ? (
            <div className="cx-search-hint">{hintText}</div>
          ) : searching ? (
            <div className="cx-search-hint">搜索中…</div>
          ) : hits.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有找到相关消息" />
          ) : (
            <>
              {covered ? <div className="cx-search-note">伪装开着：这里不显示内容，打开后把鼠标移到消息上看</div> : null}
              {hits.map((hit, i) => (
                <button
                  key={hit.convId + hit.msgId}
                  type="button"
                  className={cls('cx-search-hit', active === i && 'is-active', covered && 'is-covered')}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => openHit(hit)}
                >
                  <span className="cx-search-hit-conv cngp-ellipsis">
                    {hit.convTitle}
                    {hit.who ? <span className="cx-search-hit-who">{hit.who}</span> : null}
                  </span>
                  {covered ? (
                    // 最高档：不显示命中的那一句，只写多久以前
                    <span className="cx-search-hit-text is-time" data-shot="search-hit-when">
                      {relativeTime(hit.ts)}
                      <span className="cx-search-hit-go">打开</span>
                    </span>
                  ) : (
                    <span className="cx-search-hit-text cngp-ellipsis">
                      {hit.before}
                      <mark>{hit.match}</mark>
                      {hit.after}
                    </span>
                  )}
                </button>
              ))}
            </>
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
