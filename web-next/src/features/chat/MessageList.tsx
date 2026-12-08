/**
 * 消息列表：把会话里的消息排成 Bubble.List。
 *
 * 别人的消息 → 左侧平铺的 AI 回复样式（role: ai）
 * 自己的消息 → 右侧气泡（role: user）
 * 「思考中 · Ns」→ 临时挂在最后的一行（role: thinking）
 * 跨天的小字 → role: divider
 * 开启系统通知的引导 → 消息流末尾的一行小字（role: sys），不再压在输入框正上方
 *
 * 正式数据里一开始只有最近的 200 条：翻到顶上再往前翻，就接着取更早的 100 条，
 * 接在前面并把滚动位置补回去（眼前的那条消息不动）。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from 'antd';
import { ArrowDownOutlined } from '@ant-design/icons';
import { Bubble } from '@ant-design/x';
import type { CSSProperties } from 'react';
import type { Msg } from '../../store/types';
import { who } from '../../store/who';
import { dayLabel, fmtClock, needDayDivider } from '../../lib/time';
import { familyFor } from '../../lib/fonts';
import { nameColorMap } from '../../theme/names';
import { app, loadOlderMessages, onTyped, type Thinking } from '../../store/app';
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

/** 翻到离顶上多近就去取更早的消息。 */
const LOAD_OLDER_PX = 160;

/** 别人的一条回复：原文一层，需要时上面再盖一层密文。 */
function AiContent({ msg, covered, onTyped, onTick }: { msg: Msg; covered: boolean; onTyped: () => void; onTick?: () => void }) {
  // 消息自带网络字体（对话方念混淆字体的章节时）：正文用那个字体显示，最高档下圆孔里露出来的原文同样是它。
  // 只写这一个族名：字体没加载出来时浏览器自己回退到继承的字体，不用在列表里写 inherit（那是无效的 CSS）
  const font: CSSProperties | undefined = msg.fontUrl ? { fontFamily: `'${familyFor(msg.fontUrl)}'` } : undefined;
  const real = (
    <>
      {msg.text ? <div className="cx-text" style={font}>{msg.text}</div> : null}
      {msg.image ? <ImageMsg msg={msg} preview={!covered} /> : null}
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
      {msg.text ? <div className="cx-text" style={font}>{msg.typing ? <TypingText text={msg.text} onDone={onTyped} onTick={onTick} /> : msg.text}</div> : null}
      {msg.image && !msg.typing ? <ImageMsg msg={msg} /> : null}
    </>
  );
}

function buildItems(messages: Msg[], meId: string, thinking: Thinking | null, notif: boolean, loadingOlder: boolean): Item[] {
  const out: Item[] = [];
  if (loadingOlder && messages.length) out.push({ key: '__older__', role: 'divider', content: '正在加载更早的消息…' });
  let day: number | undefined;
  for (const m of messages) {
    if (needDayDivider(day, m.ts)) {
      out.push({ key: 'divider-' + m.id, role: 'divider', content: dayLabel(m.ts) });
      day = m.ts;
    }
    out.push({
      key: m.id,
      id: 'msg-' + m.id,
      role: m.senderId === meId ? 'user' : 'ai',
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
  const history = app.use(s => s.history[convId]);
  const meId = app.use(s => s.me.id);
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
  /** 取更早的消息之前记下的滚动位置：接上以后用它把眼前的那条消息按在原处 */
  const anchor = useRef<{ firstId: string; height: number; top: number } | null>(null);

  /**
   * 滚到底。列表刚挂载的那一帧滚动容器还没就绪，所以推到下一帧再做。
   * 直接用滚动容器自己的 scrollTo，不经过 Bubble.List 给的那个：它里头有一段给 Safari 用的兼容逻辑，
   * 「调用过它以后的 50 毫秒里内容变了，就再滚一次到底」。翻历史时更早的消息接上来、列表重画得久一点，
   * 那 50 毫秒的定时器被挡在后面，内容一变它就把眼前拉到了底下。
   */
  const scrollBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    requestAnimationFrame(() => {
      // 这一帧还没到就有人往上翻了（列表刚出来那一瞬间）：那就不跟了
      const el = listRef.current?.scrollBoxNativeElement;
      if (!stick.current || !el) return;
      el.scrollTo({ top: el.scrollHeight, behavior });
    });
  }, []);

  /** 贴着底部时才跟着往下走；用户往上翻了就不打扰。 */
  const follow = useCallback(() => {
    if (stick.current) scrollBottom();
  }, [scrollBottom]);

  const liveThinking = thinking?.convId === convId ? thinking : null;
  // 开着系统通知的引导时，只有贴着底部才跟着走，免得它刚出现就把内容顶上去
  const items = useMemo(
    () => buildItems(messages, meId, liveThinking, notifBanner, !!history?.loading && !history.done),
    [messages, meId, liveThinking, notifBanner, history],
  );

  useEffect(() => {
    follow();
  }, [items, follow]);

  // 更早的消息接在了前面：往下挪一段，正好抵消多出来的高度
  useLayoutEffect(() => {
    const a = anchor.current;
    if (!a || messages[0]?.id === a.firstId) return;
    anchor.current = null;
    const el = listRef.current?.scrollBoxNativeElement;
    if (!el) return;
    el.scrollTop = a.top + (el.scrollHeight - a.height);
  }, [messages]);

  // 刚打开会话：直接到底
  useEffect(() => {
    stick.current = true;
    setAtBottom(true);
    anchor.current = null;
    scrollBottom();
  }, [convId, scrollBottom]);

  // 搜索命中 / 引用跳转：滚过去并闪一下
  useEffect(() => {
    if (!flashMsgId) return;
    stick.current = false;
    // 这一处照旧走 Bubble.List 的 scrollTo（按消息找到那个元素再滚过去）：滚到的不是最后一条，它那段兼容逻辑不会再滚到底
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
  const lastAiId = [...messages].reverse().find(m => m.senderId !== meId)?.id;
  const lastId = messages[messages.length - 1]?.id;
  const lastSender = messages[messages.length - 1]?.senderId;

  const roles = useMemo<RoleConfig>(() => {
    const typed = (id: string) => onTyped(convId, id);
    const head = (m: Msg) => (
      <NameRow
        senderId={m.senderId}
        nickname={m.senderDeactivated ? '已注销的模型' : m.nickname}
        isBot={m.isBot ?? who(m.senderId)?.isBot}
        stamp={fmtClock(m.ts)}
        thoughtSec={m.thoughtSec}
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
            // is-typing：这一条正在逐字输出（打字机还没打完）
            // cx-from-<发送者 id>：这条是谁说的。连着两条同一个的人，后一条不再写名字，所以名字那一行不能当成「谁说的」用（验收脚本按这个类数）
            root: cls('cx-msg', 'cx-msg-ai', `cx-from-${m.senderId}`, m.typing && 'is-typing', m.id === lastAiId && !liveThinking && 'is-last', m.id === lastId && 'is-last-any'),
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

  /** 翻到顶上了：去取更早的。取之前记下滚动位置。 */
  const maybeLoadOlder = () => {
    if (!history?.loaded || history.done || history.loading) return;
    const el = listRef.current?.scrollBoxNativeElement;
    if (!el || el.scrollTop > LOAD_OLDER_PX) return;
    anchor.current = { firstId: messages[0]?.id ?? '', height: el.scrollHeight, top: el.scrollTop };
    void loadOlderMessages(convId);
  };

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
          maybeLoadOlder();
        }}
      />
      {!atBottom ? (
        <Button type="default" shape="circle" size="small" className="cx-to-bottom" aria-label="回到底部" icon={<ArrowDownOutlined />} onClick={() => { stick.current = true; scrollBottom('smooth'); }} />
      ) : null}
    </div>
  );
}
