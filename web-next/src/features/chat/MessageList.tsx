/**
 * 消息列表：把会话里的消息排成 Bubble.List。
 *
 * 别人的消息 → 左侧平铺的 AI 回复样式（role: ai）
 * 自己的消息 → 右侧气泡（role: user）
 * 「思考中 · Ns」→ 临时挂在最后的一行（role: thinking）
 * 跨天的小字 → role: divider
 * 开启系统通知的引导 → 消息流末尾的一行小字（role: sys），不再压在输入框正上方
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from 'antd';
import { ArrowDownOutlined } from '@ant-design/icons';
import { Bubble } from '@ant-design/x';
import { ME, type Msg } from '../../mock/data';
import { dayLabel, fmtClock, needDayDivider } from '../../lib/time';
import { nameColorMap } from '../../theme/names';
import { app, type Thinking } from '../../store/app';
import { onTyped } from '../../store/playback';
import {
  CoverStack, ImageMsg, MessageActions, NameRow, NotifRow, OwnEditBox, Reactions, ThinkingRow,
  TypingText, coverTextFor, ownCoverText,
} from './MessageParts';

type ListProps = React.ComponentProps<typeof Bubble.List>;
type Item = ListProps['items'][number];
type RoleConfig = NonNullable<ListProps['role']>;

const EMPTY: Msg[] = [];
const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/** 同一个人隔多久以内连着说话，名字只出一次。 */
const GROUP_GAP_SEC = 5 * 60;

/** 别人的一条回复：原文一层，需要时上面再盖一层密文。 */
function AiContent({ msg, covered, onTyped, onTick }: { msg: Msg; covered: boolean; onTyped: () => void; onTick?: () => void }) {
  const real = (
    <>
      {msg.text ? <div className="cx-text">{msg.text}</div> : null}
      {msg.image ? <ImageMsg msg={msg} /> : null}
    </>
  );
  if (covered) {
    const cover = coverTextFor(msg.id);
    return (
      <CoverStack
        real={real}
        fake={
          <>
            <div className="cx-text">{msg.typing ? <TypingText text={cover} onDone={onTyped} onTick={onTick} /> : cover}</div>
            {msg.image ? <div className="cx-matte">[image]</div> : null}
          </>
        }
      />
    );
  }
  return (
    <>
      {msg.text ? <div className="cx-text">{msg.typing ? <TypingText text={msg.text} onDone={onTyped} onTick={onTick} /> : msg.text}</div> : null}
      {msg.image && !msg.typing ? <ImageMsg msg={msg} /> : null}
    </>
  );
}

function buildItems(messages: Msg[], thinking: Thinking | null, notif: boolean): Item[] {
  const out: Item[] = [];
  let day: number | undefined;
  for (const m of messages) {
    if (needDayDivider(day, m.ts)) {
      out.push({ key: 'divider-' + m.id, role: 'divider', content: dayLabel(m.ts) });
      day = m.ts;
    }
    out.push({
      key: m.id,
      id: 'msg-' + m.id,
      role: m.senderId === ME.id ? 'user' : 'ai',
      content: m.text,
      extraInfo: { msg: m },
    });
  }
  if (thinking) out.push({ key: '__thinking__', role: 'thinking', content: '', extraInfo: { thinking } });
  if (notif) out.push({ key: '__notif__', role: 'sys', content: '' });
  return out;
}

export function MessageList({ convId }: { convId: string }) {
  const messages = app.use(s => s.messages[convId]) ?? EMPTY;
  const thinking = app.use(s => s.thinking);
  const effort = app.use(s => s.effort);
  const notifBanner = app.use(s => s.notifBanner);
  const flashMsgId = app.use(s => s.flashMsgId);
  const editingId = app.use(s => s.editingId);
  const conv = app.use(s => s.convs.find(c => c.id === convId));
  const verdictMode = conv?.mode === 'turtle-soup';
  const isRoom = conv?.kind === 'room';

  const listRef = useRef<React.ComponentRef<typeof Bubble.List>>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  /** 滚到底。列表刚挂载的那一帧滚动容器还没就绪，所以推到下一帧再做。 */
  const scrollBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    requestAnimationFrame(() => {
      if (!listRef.current?.scrollBoxNativeElement) return;
      listRef.current.scrollTo({ top: 'bottom', behavior });
    });
  }, []);

  /** 贴着底部时才跟着往下走；用户往上翻了就不打扰。 */
  const follow = useCallback(() => {
    if (stick.current) scrollBottom();
  }, [scrollBottom]);

  const liveThinking = thinking?.convId === convId ? thinking : null;
  // 开着系统通知的引导时，只有贴着底部才跟着走，免得它刚出现就把内容顶上去
  const items = useMemo(() => buildItems(messages, liveThinking, notifBanner), [messages, liveThinking, notifBanner]);

  useEffect(() => {
    follow();
  }, [items, follow]);

  // 刚打开会话：直接到底
  useEffect(() => {
    stick.current = true;
    setAtBottom(true);
    scrollBottom();
  }, [convId, scrollBottom]);

  // 搜索命中 / 引用跳转：滚过去并闪一下
  useEffect(() => {
    if (!flashMsgId) return;
    stick.current = false;
    requestAnimationFrame(() => listRef.current?.scrollTo({ key: flashMsgId, block: 'center', behavior: 'smooth' }));
  }, [flashMsgId]);

  // 群聊里每个成员一个名字颜色，按第一次说话的先后分
  const colors = useMemo(() => nameColorMap(messages.map(m => m.senderId)), [messages]);
  /** 上一条消息是谁发的：同一个人连着说话时，名字只出一次。 */
  const prevOf = useMemo(() => {
    const map = new Map<string, Msg | undefined>();
    let prev: Msg | undefined;
    for (const m of messages) {
      map.set(m.id, prev);
      prev = m;
    }
    return map;
  }, [messages]);
  /** 这条消息前面紧挨着的是不是同一个人的：是的话名字不再重复。 */
  const isGrouped = (m: Msg) => {
    const prev = prevOf.get(m.id);
    return !!prev && prev.senderId === m.senderId && m.ts - prev.ts < GROUP_GAP_SEC;
  };

  const covered = effort === 'max';
  const lastAiId = [...messages].reverse().find(m => m.senderId !== ME.id)?.id;
  const lastId = messages[messages.length - 1]?.id;
  const lastSender = messages[messages.length - 1]?.senderId;

  const roles = useMemo<RoleConfig>(() => {
    const typed = (id: string) => onTyped(convId, id);
    const head = (m: Msg) => (
      <NameRow
        nickname={m.nickname}
        isBot={m.isBot}
        stamp={fmtClock(m.ts)}
        thoughtSec={m.typing ? undefined : m.thoughtSec}
        color={isRoom ? colors[m.senderId] : undefined}
        muted={isGrouped(m)}
      />
    );
    return {
      ai: (item) => {
        const m: Msg = item.extraInfo?.msg;
        const quoted = m.replyTo ? messages.find(x => x.id === m.replyTo) : undefined;
        return {
          placement: 'start',
          variant: 'borderless',
          tabIndex: 0,
          classNames: {
            root: cls('cx-msg', 'cx-msg-ai', m.id === lastAiId && !liveThinking && 'is-last', m.id === lastId && 'is-last-any'),
            header: 'cx-msg-header',
            body: 'cx-msg-body',
            content: 'cx-msg-content',
            footer: 'cx-msg-footer',
          },
          header: head(m),
          content: covered ? coverTextFor(m.id) : m.text,
          contentRender: () => <AiContent msg={m} covered={covered} onTyped={() => typed(m.id)} onTick={follow} />,
          footer: m.typing ? null : (
            <div className="cx-foot">
              <div className="cx-foot-actions">
                <MessageActions msg={m} convId={convId} verdictMode={verdictMode} quoted={quoted} />
                {covered ? null : <Reactions msg={m} convId={convId} />}
              </div>
            </div>
          ),
        };
      },
      user: (item) => {
        const m: Msg = item.extraInfo?.msg;
        const quoted = m.replyTo ? messages.find(x => x.id === m.replyTo) : undefined;
        const recalled = !!m.recalled;
        const imageOnly = !!m.image && !m.text;
        return {
          placement: 'end',
          variant: 'filled',
          shape: 'default',
          editable: false,
          tabIndex: 0,
          classNames: {
            root: cls('cx-msg', 'cx-msg-own', recalled && 'is-recalled', m.id === lastId && 'is-last-any'),
            header: 'cx-msg-header',
            body: 'cx-msg-own-body',
            footer: 'cx-msg-footer',
          },
          styles: { content: imageOnly && !covered ? { padding: 4 } : undefined },
          content: m.text,
          contentRender: () => {
            if (recalled) return <span className="cx-text is-recalled">消息已撤回</span>;
            if (editingId === m.id) return <OwnEditBox msg={m} convId={convId} />;
            if (covered) {
              return (
                <CoverStack
                  block={false}
                  real={
                    <span className="cx-text">
                      {m.text}
                      {m.image ? <ImageMsg msg={m} style={{ marginTop: m.text ? 8 : 0 }} /> : null}
                    </span>
                  }
                  fake={<span className="cx-text">{m.image && !m.text ? '' : ownCoverText(m.text)}{m.image ? <span className="cx-text"> [image]</span> : null}</span>}
                />
              );
            }
            return (
              <span className="cx-text">
                {m.text}
                {m.image ? <ImageMsg msg={m} style={{ marginTop: m.text ? 8 : 0 }} /> : null}
              </span>
            );
          },
          footer: recalled ? null : (
            <div className="cx-foot is-end">
              <span className="cx-stamp cngp-tabular">{fmtClock(m.ts)}</span>
              <div className="cx-foot-actions">
                <MessageActions msg={m} convId={convId} verdictMode={false} quoted={quoted} />
                {covered ? null : <Reactions msg={m} convId={convId} />}
              </div>
            </div>
          ),
        };
      },
      thinking: (item) => {
        const t: Thinking = item.extraInfo?.thinking;
        return {
          placement: 'start',
          variant: 'borderless',
          rootClassName: 'cx-msg cx-msg-thinking',
          contentRender: () => (
            <ThinkingRow
              nickname={t.nickname}
              isBot={t.isBot}
              since={t.since}
              frozenSec={t.frozenSec}
              color={isRoom ? colors[t.senderId] : undefined}
              muted={lastSender === t.senderId}
            />
          ),
        };
      },
      sys: () => ({
        placement: 'start',
        variant: 'borderless',
        rootClassName: 'cx-msg cx-msg-sys',
        contentRender: () => <NotifRow />,
      }),
      divider: (item) => ({
        content: item.content,
        dividerProps: { plain: true, size: 'small', className: 'cx-divider' },
      }),
    };
  }, [colors, convId, covered, editingId, follow, isRoom, lastAiId, lastId, lastSender, liveThinking, messages, verdictMode]);

  return (
    <div className="cx-list-wrap">
      <Bubble.List
        ref={listRef}
        className="cx-list cngp-scroll"
        autoScroll={false}
        items={items}
        role={roles}
        onScroll={e => {
          const el = e.currentTarget;
          const near = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
          stick.current = near;
          setAtBottom(near);
        }}
      />
      {!atBottom ? (
        <Button type="default" shape="circle" size="small" className="cx-to-bottom" aria-label="回到底部" icon={<ArrowDownOutlined />} onClick={() => { stick.current = true; scrollBottom('smooth'); }} />
      ) : null}
    </div>
  );
}
