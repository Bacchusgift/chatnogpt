/**
 * 消息的各个零件：名字标签、打字机、密文与圆孔透视、引用、图片、操作条、表情回应、「思考中」那一行。
 * 布局壳子用 Ant Design X 的 Bubble，这些零件只负责往 Bubble 的各个插槽里放东西。
 */

import { useEffect, useRef, useState } from 'react';
import { App, Button, Image, Input, Popconfirm, Popover, Tag, Tooltip } from 'antd';
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { Actions } from '@ant-design/x';
import {
  AimOutlined, BellOutlined, CloseOutlined, CopyOutlined, DislikeOutlined, EditOutlined, LikeOutlined, MessageOutlined,
  ReloadOutlined, RollbackOutlined, SmileOutlined, ThunderboltOutlined, UndoOutlined,
} from '@ant-design/icons';
import type { Msg } from '../../store/types';
import {
  app, editMessage, recallMessage, sendQuoteReply, setVote, startReply, toggleReaction,
  requestNotif, notifDeniedText,
} from '../../store/app';
import { prefs } from '../../lib/settings';
import { typingRateFor } from '../../lib/typing';
import { imageSize, useImageUrl } from '../../api/images';
import { coverTextFor, ownCoverText } from '../../lib/coverLines';
import { actionContextOf, applyPluginActions, PluginActionSlot } from '../../compat/actions';
import { context } from '../../compat/cngp';

// 密文怎么取（按消息 id 定一段技术文稿）在 lib/coverLines 里：消息流和插件门面（compat/cngp.ts）共用。
// 这两个函数以前定义在这个文件里，别处还有从这里拿的，所以原样再转出去
export { coverTextFor, ownCoverText };

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

// ---------- 打字机 ----------

/** 逐字输出：每次吐 step 个字；句号、感叹号、问号、换行之后多停一下。 */
export function TypingText({ text, onDone, onTick }: { text: string; onDone: () => void; onTick?: () => void }) {
  const glyphs = useRef(Array.from(text)).current;
  const rate = useRef(typingRateFor(text)).current;
  const [count, setCount] = useState(() => Math.min(rate.step, glyphs.length));
  const done = useRef(false);
  const onDoneRef = useRef(onDone);
  const onTickRef = useRef(onTick);
  onDoneRef.current = onDone;
  onTickRef.current = onTick;

  useEffect(() => {
    if (count >= glyphs.length) {
      if (!done.current) {
        done.current = true;
        onDoneRef.current();
      }
      return;
    }
    // 这一步新吐出来的字里有句末（句号、感叹号、问号、换行）就多停一下。一步吐好几个字的时候，句末不一定正好落在最后那个字上
    const chunk = glyphs.slice(Math.max(0, count - rate.step), count).join('');
    const pause = /[。！？\n]/.test(chunk) ? rate.pause : rate.interval;
    const timer = window.setTimeout(() => {
      setCount(c => Math.min(glyphs.length, c + rate.step));
      onTickRef.current?.();
    }, pause);
    return () => window.clearTimeout(timer);
  }, [count, glyphs, rate]);

  return (
    <>
      {glyphs.slice(0, count).join('')}
      <span className="cx-cursor" aria-hidden />
    </>
  );
}

// ---------- 密文 + 圆孔透视 ----------

/** 圆孔半径（桌面 140px，手机 104px，见 app.css 的 --cngp-hole）。 */
const HOLE = 'var(--cngp-hole, 140px)';

/** 触屏按一下之后，圆孔亮多久。 */
const FLASH_MS = 1600;

function torch() {
  return document.querySelector<HTMLElement>('.cx-torch');
}

/**
 * 手电筒：光标位置写进 CSS 变量，原文层和密文层用互补的圆形遮罩——孔里只有原文，孔外只有密文。
 * 原文始终参与排版，所以悬停时内容不会跳动。
 *
 * 鼠标：移上来照亮，移开熄灭。
 * 触屏没有悬停：按一下亮 1.6 秒。手指一抬浏览器就会派发 pointerleave，
 * 所以触屏用另一个类名（is-flash）记着，pointerleave 只收 is-reveal。
 */
function useFlashlight() {
  const ref = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);

  const light = (x: number, y: number) => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.style.setProperty('--fx', `${x - r.left}px`);
    el.style.setProperty('--fy', `${y - r.top}px`);
    el.classList.add('is-reveal');
    const node = torch();
    if (node) {
      node.style.left = `${x}px`;
      node.style.top = `${y}px`;
      node.classList.add('is-on');
    }
  };
  const putOut = () => {
    ref.current?.classList.remove('is-reveal');
    torch()?.classList.remove('is-on');
  };

  return {
    ref,
    onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => light(e.clientX, e.clientY),
    onPointerLeave: () => {
      if (ref.current?.classList.contains('is-flash')) return;
      putOut();
    },
    onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'mouse') return;
      const el = ref.current;
      light(e.clientX, e.clientY);
      el?.classList.add('is-flash');
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        el?.classList.remove('is-flash');
        putOut();
      }, FLASH_MS);
    },
  };
}

export function CoverStack({ real, fake, block = true }: { real: ReactNode; fake: ReactNode; block?: boolean }) {
  const light = useFlashlight();
  return (
    <div
      ref={light.ref}
      className={cls('cx-stack is-covered', block && 'is-block')}
      style={{ '--hole': HOLE } as CSSProperties}
      onPointerMove={light.onPointerMove}
      onPointerLeave={light.onPointerLeave}
      onPointerDown={light.onPointerDown}
    >
      <div className="cx-real">{real}</div>
      <div className="cx-cover">{fake}</div>
    </div>
  );
}

/** 透视圆孔外的光圈：固定定位跟随鼠标，不占滚动区的布局。 */
export function Torch() {
  return <div className="cx-torch" style={{ '--hole': HOLE } as CSSProperties} aria-hidden />;
}

// ---------- 名字、已思考、引用、图片 ----------

/**
 * 发送者旁边的那枚描边标签：普通机器人写「机器人」；对话方（插件的）写插件给的中性文案（「阅读」）。
 * 文案是现查的（名册 + 插件目录都在状态里），用一个小组件包着，谁要用谁挂。
 */
export function SpeakerTagInline({ senderId }: { senderId: string }) {
  const text = app.use(s => {
    const b = s.bots.find(x => x.id === senderId);
    if (!b || b.kind !== 'speaker') return '机器人';
    return s.plugins.find(p => p.name === b.plugin)?.speakerTag || '插件';
  });
  return <Tag variant="outlined" className="cx-bot-tag">{text}</Tag>;
}

/**
 * 一条消息上面那一行：名字（群里带颜色）、机器人的描边标签、时间（悬停才出现）、「已思考 N 秒」。
 * 同一个人连着说话时名字只出现一次：muted 为真时只剩「已思考 N 秒」。
 */
export function NameRow({
  senderId, nickname, isBot, stamp, thoughtSec, color, muted,
}: {
  /** 谁说的（标签文案按发送者查） */
  senderId?: string;
  nickname: string;
  isBot?: boolean;
  /** 什么时候发的，HH:mm */
  stamp?: string;
  thoughtSec?: number;
  /** 群聊里的名字颜色 */
  color?: string;
  muted?: boolean;
}) {
  if (muted && !thoughtSec) return null;
  return (
    <div className={cls('cx-name', muted && 'is-muted')} data-shot="msg-head">
      {muted ? null : (
        <>
          <span className="cx-name-text" style={color ? { color } : undefined}>{nickname}</span>
          {isBot && senderId ? <SpeakerTagInline senderId={senderId} /> : null}
          {stamp ? <span className="cx-stamp cngp-tabular">{stamp}</span> : null}
        </>
      )}
      {thoughtSec ? (
        <span className="cx-thought" data-shot="thought">
          <ThunderboltOutlined />
          <span>已思考 {thoughtSec} 秒</span>
        </span>
      ) : null}
    </div>
  );
}

/**
 * 引用回复：沿用旧版的伪装规则——平时不留任何痕迹，只在悬停操作条的「回应」按钮时浮出被引用的那句。
 * 点一下跳回原消息。
 */
export function QuoteAction({ quoted, onJump, covered }: { quoted: Msg; onJump: () => void; covered?: boolean }) {
  const meId = app.use(s => s.me.id);
  // 思考伪装最高档下，浮出来的这一句也不能是原文
  const plain = quoted.text.replace(/\s+/g, ' ').slice(0, 80);
  const cipher = quoted.senderId === meId ? ownCoverText(quoted.text).slice(0, 80) : coverTextFor(quoted.id);
  const text = quoted.image && !quoted.text ? '[图片]' : quoted.recalled ? '消息已撤回' : covered ? cipher : plain;
  return (
    <Popover
      trigger={['hover']}
      placement="bottomLeft"
      rootClassName="cx-quote-pop"
      content={
        <button type="button" className="cx-quote-pop-inner" onClick={onJump}>
          <span className="cx-quote-pop-bar" />
          <span className="cx-quote-pop-main">
            <span className="cx-quote-pop-who">回应 {quoted.nickname}</span>
            <span className="cx-quote-pop-text">{text}</span>
          </span>
          <AimOutlined className="cx-quote-pop-icon" />
        </button>
      }
    >
      <span className="cx-action-item" role="button" aria-label="查看被引用的消息" data-shot="quote-action">
        <RollbackOutlined />
      </span>
    </Popover>
  );
}

/**
 * 聊天里的图片。设计稿里地址是现成的；正式数据里只有服务端的图片 id，
 * 由图片缓存去换一个带得动登录头的地址（见 api/images.ts），换回来之前先按比例占位。
 * preview：点开看原图。思考伪装最高档下别人的图片不能点开——原图只在圆孔里。
 */
export function ImageMsg({ msg, style, preview = true }: { msg: Msg; style?: CSSProperties; preview?: boolean }) {
  const image = msg.image;
  const remote = useImageUrl(image?.imageId);
  if (!image) return null;
  const src = image.imageId ? remote : image.src;
  const size = image.imageId ? imageSize(image.imageId) : undefined;
  const ratio = `${size?.w ?? image.w} / ${size?.h ?? image.h}`;
  const shape: CSSProperties = { borderRadius: 20, display: 'block', maxWidth: '100%', aspectRatio: ratio, maxHeight: 320, ...style };
  if (!src) return <div className="cx-img-slot" style={shape} role="img" aria-label={image.alt || '图片'} />;
  return (
    <Image
      src={src}
      alt={image.alt}
      width={320}
      style={{ ...shape, objectFit: 'cover' }}
      placeholder={false}
      preview={preview}
    />
  );
}

// ---------- 「思考中 · Ns」 ----------

/** 「思考中」时它正在做什么：每两秒换一句。 */
const THINKING_STEPS = ['正在读上文', '正在组织语言', '正在斟酌用词', '正在核对细节'];

/**
 * 「思考中 · Ns」：一个会呼吸的小圆点（不是三个点），秒数，旁边一行 12px 的小字说它正在做什么。
 * 秒数是定住的（截图用）时，小字按秒数取，所以每次都一样。
 */
export function ThinkingRow({
  nickname, isBot, since, frozenSec, color, muted,
}: {
  nickname: string;
  isBot: boolean;
  since: number;
  frozenSec?: number;
  color?: string;
  /** 紧挨着的上一条也是它说的：名字不再重复 */
  muted?: boolean;
}) {
  const [sec, setSec] = useState(frozenSec ?? 1);
  useEffect(() => {
    if (frozenSec) return;
    const timer = window.setInterval(() => setSec(Math.max(1, Math.round((Date.now() - since) / 1000))), 300);
    return () => window.clearInterval(timer);
  }, [since, frozenSec]);
  const step = THINKING_STEPS[Math.floor((sec - 1) / 2) % THINKING_STEPS.length];
  return (
    <div className="cx-thinking" data-shot="thinking">
      {muted ? null : <NameRow nickname={nickname} isBot={isBot} color={color} />}
      <div className="cx-thinking-body">
        <span className="cx-thinking-dot" aria-hidden />
        <span className="cx-thinking-text">思考中</span>
        <span className="cx-thinking-sec cngp-tabular">· {sec}s</span>
        <span className="cx-thinking-step">{step}</span>
      </div>
    </div>
  );
}

// ---------- 操作条与表情回应 ----------

const EMOJIS = ['👍', '👎', '❤️', '😄', '😮', '😢'];
type ActionItem = React.ComponentProps<typeof Actions>['items'][number];

const circleIcon = (inner: ReactNode) => (
  <span role="img" aria-hidden className="cx-svg-icon">
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none">
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.6" />
      {inner}
    </svg>
  </span>
);

/** 悬停消息才出现的那一排小按钮。verdictMode = 海龟汤主持人视角：插件改写了赞 / 踩并追加两个裁决。 */
export function MessageActions({ msg, convId, verdictMode, quoted }: { msg: Msg; convId: string; verdictMode: boolean; quoted?: Msg }) {
  const { message } = App.useApp();
  const votes = app.use(s => s.votes);
  const meId = app.use(s => s.me.id);
  const covered = app.use(s => s.effort === 'max');
  // 插件登记的按钮变了（注册了一个、或者它自己说状态变了）就重画这一排
  app.use(s => s.actionsVersion);
  const mine = msg.senderId === meId;

  const copy = () => {
    navigator.clipboard?.writeText(msg.text).then(
      () => message.success('已复制'),
      () => message.error('复制失败'),
    );
  };
  const reactItems: ActionItem[] = EMOJIS.map(e => ({ key: e, label: e, onItemClick: () => toggleReaction(convId, msg.id, e) }));
  // 引用了别人：操作条里多一个「回应」按钮，悬停才看到被引用的那句
  const quoteItem: ActionItem[] = quoted
    ? [{ key: 'quote', actionRender: <QuoteAction quoted={quoted} covered={covered} onJump={() => app.set({ flashMsgId: quoted.id })} /> }]
    : [];

  let items: ActionItem[];
  if (mine) {
    items = [
      { key: 'copy', icon: <CopyOutlined />, label: '复制', onItemClick: copy },
      { key: 'edit', icon: <EditOutlined />, label: '编辑', onItemClick: () => app.set({ editingId: msg.id }) },
      {
        key: 'recall',
        icon: <UndoOutlined />,
        label: '撤回',
        actionRender: (
          <Popconfirm
            title="撤回这条消息？"
            description="撤回后消息会放回输入框。"
            okText="撤回"
            cancelText="取消"
            placement="topRight"
            onConfirm={async () => {
              const res = await recallMessage(convId, msg.id);
              if (res.ok) message.success('已撤回，内容已放回输入框');
            }}
          >
            <span className="cx-action-item" role="button" aria-label="撤回">
              <UndoOutlined />
            </span>
          </Popconfirm>
        ),
      },
      ...quoteItem,
      { key: 'react', icon: <SmileOutlined />, label: '表情回应', subItems: reactItems },
    ];
  } else {
    items = [
      { key: 'copy', icon: <CopyOutlined />, label: '复制', onItemClick: copy },
      { key: 'refresh', icon: <ReloadOutlined />, label: '重新生成', onItemClick: () => message.info('这个模型没有生成新的回复') },
    ];
    if (verdictMode) {
      const verdict = (label: string, icon: ReactNode) => ({ key: 'v-' + label, icon, label, onItemClick: () => sendQuoteReply(convId, msg.id, label) });
      items.push(
        verdict('是', <LikeOutlined />),
        verdict('不是', <DislikeOutlined />),
        verdict('是也不是', circleIcon(<path d="M12 3.5v17" stroke="currentColor" strokeWidth="1.6" />)),
        verdict('无关', circleIcon(<path d="M5.8 5.8l12.4 12.4" stroke="currentColor" strokeWidth="1.6" />)),
      );
    } else {
      const vote = votes[msg.id] ?? null;
      // 赞和踩收进一个按钮：操作条一共五个图标（复制、重新生成、赞或踩、回复、表情）
      items.push({
        key: 'feedback',
        icon: <span className={vote ? 'is-voted' : undefined}>{vote === 'down' ? <DislikeOutlined /> : <LikeOutlined />}</span>,
        label: '赞或踩',
        subItems: [
          { key: 'up', label: '👍', onItemClick: () => setVote(msg.id, vote === 'up' ? null : 'up') },
          { key: 'down', label: '👎', onItemClick: () => setVote(msg.id, vote === 'down' ? null : 'down') },
        ],
      });
    }
    items.push(
      { key: 'reply', icon: <MessageOutlined />, label: '回复', onItemClick: () => startReply(convId, msg.id) },
      ...quoteItem,
      { key: 'react', icon: <SmileOutlined />, label: '表情回应', subItems: reactItems },
    );
    // 别人的消息：插件通过 CNGP.actions 登记的按钮并进来（海龟汤主持人的「是 / 不是 / 是也不是 / 无关」）
    items = applyPluginActions(items, actionContextOf(context().conv, msg));
  }

  return (
    <>
      <Actions
        items={items}
        variant="borderless"
        rootClassName="cx-actions"
        dropdownProps={{ placement: 'top', trigger: ['click'] }}
      />
      {mine ? null : <PluginActionSlot content={msg.text} />}
    </>
  );
}

export function Reactions({ msg, convId }: { msg: Msg; convId: string }) {
  const me = app.use(s => s.me.nickname);
  const entries = Object.entries(msg.reactions ?? {});
  if (!entries.length) return null;
  return (
    <div className="cx-reactions">
      {entries.map(([emoji, names]) => {
        const mine = names.includes(me);
        return (
          <Tooltip key={emoji} title={names.join('、')}>
            <button type="button" className={cls('cx-react-chip', mine && 'is-mine')} onClick={() => toggleReaction(convId, msg.id, emoji)}>
              <span>{emoji}</span>
              <span className="cngp-tabular">{names.length}</span>
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

/** 自己的消息：可以原地点开改。 */
export function OwnEditBox({ msg, convId }: { msg: Msg; convId: string }) {
  const [value, setValue] = useState(msg.text);
  const close = () => app.set({ editingId: null });
  return (
    <div className="cx-edit" onClick={e => e.stopPropagation()}>
      <Input.TextArea autoSize={{ minRows: 2, maxRows: 8 }} value={value} maxLength={6000} onChange={e => setValue(e.target.value)} autoFocus />
      <div className="cx-edit-bar">
        <span className="cx-edit-hint">编辑后会更新这条消息</span>
        <Button size="small" onClick={close}>取消</Button>
        <Button
          size="small"
          type="primary"
          disabled={!value.trim()}
          onClick={async () => {
            const res = await editMessage(convId, msg.id, value.trim());
            if (res.ok) close();
          }}
        >
          保存
        </Button>
      </div>
    </div>
  );
}

// ---------- 开启系统通知的引导 ----------

/**
 * 第一次进来时（还没开系统通知、也没点过「暂不」），在消息流末尾（或欢迎页的开场白下面）放一行小字。
 * 不再做成一条横幅压在输入框正上方——那是视线落点。
 */
export function NotifRow() {
  const { message } = App.useApp();
  const enable = async () => {
    const res = await requestNotif();
    if (res.ok) {
      app.set({ notifBanner: false });
      message.success('系统通知已开启');
    } else {
      // 装成应用的要去系统设置里开；浏览器里在地址栏左边
      message.warning(res.text ?? notifDeniedText());
    }
  };
  return (
    <div className="cx-sysrow" data-shot="notif-row">
      <BellOutlined />
      <span>开启系统通知，新消息第一时间提醒你</span>
      <Button type="link" size="small" onClick={() => void enable()} data-shot="notif-enable">开启</Button>
      <Button
        type="text"
        size="small"
        shape="circle"
        icon={<CloseOutlined />}
        aria-label="暂不开启"
        data-shot="notif-later"
        onClick={() => {
          // 点过「暂不」以后不再出来（存在本机，和旧界面同一个键）
          prefs.setNotifDismissed(true);
          app.set({ notifBanner: false });
        }}
      />
    </div>
  );
}
