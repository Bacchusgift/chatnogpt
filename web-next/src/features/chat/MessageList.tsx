/**
 * 消息列表：把会话里的消息排成 Bubble.List。
 *
 * 别人的消息 → 左侧平铺的 AI 回复样式（role: ai）
 * 自己的消息 → 右侧气泡（role: user）
 * 「思考中 · Ns」→ 临时挂在最后的一行（role: thinking）
 * 时间分割线 → role: divider
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from 'antd';
import { ArrowDownOutlined } from '@ant-design/icons';
import { Bubble } from '@ant-design/x';
import { ME, type Msg } from '../../mock/data';
import { dividerLabel, fullStamp, needDivider } from '../../lib/time';
import { app, type Thinking } from '../../store/app';
import { onTyped } from '../../store/playback';
import {
  CoverStack, ImageMsg, MessageActions, NameRow, OwnEditBox, Reactions, ThoughtLine, ThinkingRow,
  TypingText, coverTextFor, ownCoverText,
} from './MessageParts';

type ListProps = React.ComponentProps<typeof Bubble.List>;
type Item = ListProps['items'][number];
type RoleConfig = NonNullable<ListProps['role']>;

const EMPTY: Msg[] = [];
const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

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

function buildItems(messages: Msg[], thinking: Thinking | null): Item[] {
  const out: Item[] = [];
  let anchor: number | undefined;
  for (const m of messages) {
    if (needDivider(anchor, m.ts)) {
      out.push({ key: 'divider-' + m.id, role: 'divider', content: dividerLabel(m.ts) });
      anchor = m.ts;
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
  return out;
}

export function MessageList({ convId }: { convId: string }) {
  const messages = app.use(s => s.messages[convId]) ?? EMPTY;
  const thinking = app.use(s => s.thinking);
  const effort = app.use(s => s.effort);
  const flashMsgId = app.use(s => s.flashMsgId);
  const editingId = app.use(s => s.editingId);
  const verdictMode = app.use(s => s.convs.find(c => c.id === convId)?.mode === 'turtle-soup');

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
  const items = useMemo(() => buildItems(messages, liveThinking), [messages, liveThinking]);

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

  const covered = effort === 'max';
  const lastAiId = [...messages].reverse().find(m => m.senderId !== ME.id)?.id;
  const lastId = messages[messages.length - 1]?.id;

  const roles = useMemo<RoleConfig>(() => {
    const typed = (id: string) => onTyped(convId, id);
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
          content: covered ? coverTextFor(m.id) : m.text,
          contentRender: () => <AiContent msg={m} covered={covered} onTyped={() => typed(m.id)} onTick={follow} />,
          header: (
            <>
              <NameRow nickname={m.nickname} isBot={m.isBot} stamp={fullStamp(m.ts)} />
              {m.thoughtSec ? <ThoughtLine sec={m.thoughtSec} /> : null}
            </>
          ),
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
          contentRender: () => <ThinkingRow nickname={t.nickname} isBot={t.isBot} since={t.since} frozenSec={t.frozenSec} />,
        };
      },
      divider: (item) => ({
        content: item.content,
        dividerProps: { plain: true, size: 'small', className: 'cx-divider' },
      }),
    };
  }, [convId, covered, editingId, follow, lastAiId, lastId, liveThinking, messages, verdictMode]);

  return (
    <div className="cx-list-wrap cngp-scroll-target">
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
