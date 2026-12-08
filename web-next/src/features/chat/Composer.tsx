/**
 * 输入框：Ant Design X 的 Sender 当壳子，只有一行——
 * 左边「+」和三枚纯图标按钮（分组、权限、思考强度），中间输入，右边一枚「模型」图标按钮和一枚圆形发送键。
 *
 * 那几枚按钮不带文字、不带下拉箭头：名字放在悬停提示和无障碍标签里；
 * 选了分组、或者思考强度不是默认的那一档时，图标亮起并在右上角点一个小圆点。
 * 点开的菜单内容不变：模型和机器人（群聊里是群成员）、三个项目、三档权限、思考强度那一小块设置。
 * header 插槽放「正在引用谁」的提示条和待发送图片的预览；@ 联想用 Suggestion。
 * 图片有三个入口，走的是同一条待发送的路：点「+」选、拖进来、在输入框里粘贴（见 onPaste）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Button, Dropdown, Segmented, Slider, Switch, Tooltip, Upload, type ButtonProps, type DropdownProps, type MenuProps } from 'antd';
import {
  ArrowUpOutlined, BulbOutlined, CheckOutlined, CloseOutlined, FolderOutlined, PaperClipOutlined, PlusOutlined,
  RobotOutlined, RollbackOutlined, SafetyCertificateOutlined, SoundOutlined, TeamOutlined, ThunderboltOutlined,
} from '@ant-design/icons';
import { Attachments, Sender, Suggestion } from '@ant-design/x';
import { who } from '../../store/who';
import { usableBots } from '../../store/real/directory';
import { coverTextFor, ownCoverText } from './MessageParts';
import {
  app, createProject, moveConversation, selectTarget, sendMessage, sendTyping, setAttachment, setEffort, type Attachment, type Effort,
} from '../../store/app';
import { BotAvatar } from '../ui/BotAvatar';
import { PersonAvatar } from '../ui/PersonAvatar';
import { BotTag } from '../ui/BotTag';

type SenderRef = React.ComponentRef<typeof Sender>;

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/** 光标前面是不是正好有一个没写完的 @：是就返回 @ 的位置和已经敲出来的部分。 */
function mentionQuery(text: string, caret: number) {
  if (!caret) return null;
  const before = text.slice(0, caret);
  const m = /(^|\s)@([^@\s]*)$/.exec(before);
  if (!m) return null;
  return { at: before.length - m[0].length + m[1].length, query: m[2] };
}

/** 面板里的一行：头像 + 名字 + 一句说明。 */
function MenuRow({ avatar, name, desc }: { avatar: React.ReactNode; name: React.ReactNode; desc?: React.ReactNode }) {
  return (
    <div className="cx-mrow">
      <span className="cx-mrow-av">{avatar}</span>
      <span className="cx-mrow-main">
        <span className="cx-mrow-name">{name}</span>
        {desc ? <span className="cx-mrow-desc">{desc}</span> : null}
      </span>
    </div>
  );
}

/**
 * 输入框边上的一枚纯图标按钮。没有文字、没有箭头；名字放在悬停提示和无障碍标签里。
 * on：这一项选的不是默认值——图标亮起，右上角点一个小圆点。
 * tip：面板打开着的时候收起悬停提示，免得两样东西叠在一起。
 */
function ToolButton({ label, on, tip = true, icon, className, ...rest }: { label: string; on?: boolean; tip?: boolean; icon: React.ReactNode } & Omit<ButtonProps, 'icon'>) {
  return (
    <Tooltip title={label} open={tip ? undefined : false}>
      <Button type="text" shape="circle" className={cls('cx-tool', on && 'is-on', className)} aria-label={label} icon={icon} {...rest} />
    </Tooltip>
  );
}

/**
 * 点开一枚图标按钮的面板。Dropdown 会把触发器要的类名、引用和事件直接写到它包着的那个元素上，
 * 所以中间垫一层 span：那些东西落在 span 上，按钮自己的样子（cx-tool、亮起、小圆点）不会被动到。
 */
function ToolDropdown({
  label, on, icon, shot, open, onOpenChange, disabled, ...dropdown
}: {
  label: string;
  on?: boolean;
  icon: React.ReactNode;
  shot: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
} & Omit<DropdownProps, 'children' | 'open' | 'onOpenChange' | 'trigger' | 'placement'>) {
  return (
    <Dropdown trigger={['click']} placement="topLeft" arrow={false} open={open} onOpenChange={onOpenChange} disabled={disabled} {...dropdown}>
      <span className={cls('cx-tool-anchor', open && 'is-open')}>
        <ToolButton label={label} tip={!open} data-shot={shot} icon={icon} on={on} disabled={disabled} />
      </span>
    </Dropdown>
  );
}

const ACCESS_LEVELS = ['完全访问', '需要时联网', '仅对话'];

/**
 * 几个「空名单」要用同一个对象：Attachments 和 Suggestion 里各有一个「跟着属性变的内部状态」，
 * 它是在布局副作用里 setState 的。每次渲染都递一个新的空数组过去，就会每次渲染都触发一次 setState → 再渲染。
 * 消息一条接一条涌进来的时候，这种嵌套的渲染攒到 50 次 React 就报「Maximum update depth exceeded」，整页挂掉。
 */
const NO_FILES: { uid: string; name: string; size: number; url: string; status: 'done'; cardType: 'image' }[] = [];
type MemberPick = { id: string; who: NonNullable<ReturnType<typeof who>> };
const NO_MEMBERS: MemberPick[] = [];
const NO_MENTIONS: MemberPick[] = [];

function readImage(file: File): Promise<Attachment> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ uid: 'att-' + Date.now(), name: file.name, size: file.size, src: url, w: img.naturalWidth, h: img.naturalHeight, file });
    img.onerror = () => resolve({ uid: 'att-' + Date.now(), name: file.name, size: file.size, src: url, w: 4, h: 3, file });
    img.src = url;
  });
}

/**
 * 剪贴板里的第一张图片：截图、复制的图片、从文件管理器复制的图片文件都算。
 * 没有图片返回 null——那种粘贴（纯文字）不该被我们碰。
 */
function imageFromClipboard(dt: DataTransfer | null): File | null {
  if (!dt) return null;
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) return f;
    }
  }
  return Array.from(dt.files ?? []).find(f => f.type.startsWith('image/')) ?? null;
}

export function Composer({ compact }: { compact: boolean }) {
  const { message } = App.useApp();
  const senderRef = useRef<SenderRef>(null);
  const activeId = app.use(s => s.activeId);
  const conv = app.use(s => (s.activeId ? s.convs.find(c => c.id === s.activeId) ?? null : null));
  const targetId = app.use(s => s.targetId);
  const replyTo = app.use(s => s.replyTo);
  const attachment = app.use(s => s.attachment);
  const effort = app.use(s => s.effort);
  const access = app.use(s => s.access);
  const sound = app.use(s => s.sound);
  const revealOpacity = app.use(s => s.revealOpacity);
  const bots = app.use(s => s.bots);
  const models = app.use(s => s.models);
  const projects = app.use(s => s.projects);
  const prefill = app.use(s => s.prefill);
  const meId = app.use(s => s.me.id);
  const sendingRef = useRef(false);
  const valueRef = useRef(prefill);
  const shownFor = useRef<string | null>(activeId);

  const [value, setValue] = useState(prefill);
  const setCaretValue = (next: string) => {
    valueRef.current = next;
    setValue(next);
  };
  const [caret, setCaret] = useState(prefill.length);
  const [modelOpen, setModelOpen] = useState(false);
  /** 正开着面板的那一枚图标按钮（project / access / effort） */
  const [toolOpen, setToolOpen] = useState<string | null>(null);
  const dismissedAt = useRef(-1);

  // 撤回放回、截图预填：外面的文字同步进输入框
  useEffect(() => {
    if (prefill) {
      setCaretValue(prefill);
      setCaret(prefill.length);
      app.set({ prefill: '' });
    }
  }, [prefill]);

  // 换了一段会话：上一段里没发出去的字给它留着，换成这一段的
  useEffect(() => {
    if (shownFor.current === activeId) return;
    const s = app.get();
    const prev = shownFor.current;
    shownFor.current = activeId;
    if (prev && valueRef.current.trim() && !(s.drafts[prev] === valueRef.current)) app.set({ drafts: { ...s.drafts, [prev]: valueRef.current } });
    const saved = activeId ? s.drafts[activeId] : '';
    setCaretValue(saved ?? '');
    setCaret((saved ?? '').length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  useEffect(() => {
    document.documentElement.style.setProperty('--reveal-alpha', String(revealOpacity / 100));
  }, [revealOpacity]);

  // ---------- 回车发送 ----------
  /**
   * 组字标记：true 表示输入法正在组字。要在原生输入元素上自己听 compositionstart / compositionend 记下它，
   * 不能只看回车事件上的 isComposing——Safari 确认候选字的那次回车 keydown 先到、compositionend 后到，
   * 而且那次事件的 isComposing 是假的（Chrome 是真的）。标记只在挂载时接一次：Sender 的 ref 上有原生输入元素。
   */
  const composingRef = useRef(false);
  useEffect(() => {
    const ta = senderRef.current?.inputElement as HTMLTextAreaElement | null;
    if (!ta) return undefined;
    const start = () => {
      composingRef.current = true;
    };
    const end = () => {
      composingRef.current = false;
    };
    ta.addEventListener('compositionstart', start);
    ta.addEventListener('compositionend', end);
    return () => {
      ta.removeEventListener('compositionstart', start);
      ta.removeEventListener('compositionend', end);
    };
  }, []);

  const readonly = !!conv?.peerBotDeleted || !!conv?.peerDeactivated;
  const isRoom = conv?.kind === 'room';
  const target = targetId ? who(targetId) : null;
  const covered = effort === 'max';
  const myBots = useMemo(() => usableBots(bots, meId), [bots, meId]);

  // ---------- @ 联想（只在有机器人的会话里提示：那里才用得上 @） ----------
  const memberKey = (conv?.memberIds ?? []).join(',');
  const members = useMemo<MemberPick[]>(() => {
    if (!isRoom) return NO_MEMBERS;
    const out = (conv?.memberIds ?? [])
      .filter(id => id !== meId)
      .map(id => ({ id, who: who(id) }))
      .filter((m): m is MemberPick => !!m.who);
    return out.length ? out : NO_MEMBERS;
    // memberIds 只按内容比（拼成一串）：会话列表每 5 秒刷新都是新的会话对象，按对象比，
    // 候选名单就每 5 秒重建一次，Suggestion 见到「新的名单」会把高亮拨回第一行——正拿箭头挑人的时候就跳行了
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberKey, isRoom, meId]);
  const hasBots = useMemo(() => members.some(m => m.who.isBot), [members]);
  const mention = useMemo(() => (hasBots ? mentionQuery(value, caret) : null), [hasBots, value, caret]);
  const mentionList = useMemo<MemberPick[]>(() => {
    if (!mention) return NO_MENTIONS;
    const needle = mention.query.toLowerCase();
    const hits = members.filter(m => m.who.nickname.toLowerCase().includes(needle)).slice(0, 8);
    return hits.length ? hits : NO_MENTIONS;
  }, [mention, members]);
  const mentionOpen = !!mention && mentionList.length > 0 && dismissedAt.current !== mention.at;
  // 给 Suggestion 的候选：内容不变就还是同一个数组（理由见 NO_FILES 上面那段）
  const suggestionItems = useMemo(
    () =>
      mentionList.map(m => ({
        value: m.id,
        label: (
          <span className="cx-mention-item">
            <PersonAvatar id={m.id} size={20} />
            <span className="cx-mention-name">{m.who.nickname}</span>
            {m.who.isBot ? <BotTag bot={{ isPublic: !!m.who.isTeam }} withTip={false} /> : null}
          </span>
        ),
      })),
    [mentionList],
  );

  const pickMention = (id: string) => {
    const w = who(id);
    if (!w || !mention) return;
    const before = value.slice(0, mention.at);
    const after = value.slice(caret);
    const inserted = '@' + w.nickname + ' ';
    const next = before + inserted + after;
    const pos = (before + inserted).length;
    setCaretValue(next);
    setCaret(pos);
    requestAnimationFrame(() => {
      const ta = senderRef.current?.inputElement as HTMLTextAreaElement | null;
      ta?.focus();
      ta?.setSelectionRange(pos, pos);
    });
  };

  /** 发出去：等它真的交出去了才清空输入框。没发出去（网络、服务端拒绝）原文留在原地。 */
  const submit = async (text: string) => {
    if (sendingRef.current) return;
    if (readonly) return;
    sendingRef.current = true;
    try {
      const res = await sendMessage(text);
      if (!res.ok) {
        if (res.reason) message.info(res.reason);
        return;
      }
      // 发出去的是去掉首尾空白的文本；只有输入框没被继续改过才清空
      if (valueRef.current === text) setCaretValue('');
      if (activeId) app.set(s => ({ drafts: { ...s.drafts, [activeId]: '' } }));
    } finally {
      sendingRef.current = false;
    }
  };

  // ---------- 粘贴 ----------
  /**
   * 旧界面在输入框上监听 paste：剪贴板里有图就走和选图一样的路，进「待发送」预览。
   * 新界面迁移时漏了这一段（这次补上）。组件库自己那条 paste 路（onPasteFile）只在
   * 「剪贴板里没有文字、有文件」时才接手，覆盖不了「图 + 说明文字」的粘贴，也没接到图片上，
   * 所以这里挂 Sender 的 onPaste 自己处理；不传 onPasteFile，库自己的逻辑对这个事件就是空转。
   *
   * - 只有图片（截图、复制的图、文件管理器里复制的图片文件）：进待发送预览；已经有一张时新的替换它，
   *   和重新选图一样。后面的压缩、上传、随下一条消息发出，都和「+」选图走同一条路。
   * - 图片和文字同时有（网页上复制的「图 + 说明」）：图片进预览，文字照常粘进输入框。
   * - 从文件管理器复制的图片文件：剪贴板里的「文字」只是文件名或路径，不当成要输入的内容。
   * - 只有文字：preventDefault 都不调，和从前完全一样。
   */
  const insertAtCaret = (text: string) => {
    const ta = senderRef.current?.inputElement as HTMLTextAreaElement | null;
    const cur = valueRef.current;
    let start = cur.length;
    let end = cur.length;
    if (ta) {
      start = ta.selectionStart ?? cur.length;
      end = ta.selectionEnd ?? start;
    }
    const pos = start + text.length;
    setCaretValue(cur.slice(0, start) + text + cur.slice(end));
    setCaret(pos);
    requestAnimationFrame(() => {
      ta?.focus();
      ta?.setSelectionRange(pos, pos);
    });
  };
  const onPaste = (e: React.ClipboardEvent) => {
    if (readonly) return;
    const img = imageFromClipboard(e.clipboardData ?? null);
    if (!img) return;
    e.preventDefault();
    void readImage(img).then(setAttachment);
    const text = e.clipboardData?.getData('text/plain') ?? '';
    const tail = text.split(/[\\/]/).pop()?.trim() ?? '';
    if (text.trim() && tail !== img.name.trim()) insertAtCaret(text);
  };

  // ---------- 点开的几个面板 ----------
  const closeModel = () => setModelOpen(false);
  const menuStyle: React.CSSProperties = { background: 'transparent', boxShadow: 'none', minWidth: 280 };
  const rowStyle = { height: 'auto', paddingTop: 6, paddingBottom: 6, lineHeight: 1.35 };

  // 群聊里第一项是群成员；别处是「模型」和「机器人」两组
  const picks: MenuProps['items'] = isRoom
    ? [{
        key: '__members',
        style: { height: 'auto', paddingTop: 8, paddingBottom: 8, lineHeight: 1.35 },
        label: <MenuRow avatar={<TeamOutlined className="cx-mrow-icon" />} name="群成员" desc="添加或移除成员，机器人也算" />,
      }]
    : [
        {
          type: 'group',
          label: '模型',
          children: models.map(a => ({
            key: a.id,
            style: rowStyle,
            extra: targetId === a.id ? <CheckOutlined className="cx-menu-check" /> : null,
            label: <MenuRow avatar={<PersonAvatar id={a.id} />} name={a.username ?? a.name} desc={a.desc} />,
          })),
        },
        ...(myBots.length
          ? [{
              type: 'group' as const,
              label: '机器人',
              children: myBots.map(b => ({
                key: b.id,
                style: rowStyle,
                extra: targetId === b.id ? <CheckOutlined className="cx-menu-check" /> : null,
                label: (
                  <MenuRow
                    avatar={<PersonAvatar id={b.id} />}
                    name={<>{b.name}<BotTag bot={b} withTip={false} /></>}
                    desc={b.bio}
                  />
                ),
              })),
            }]
          : []),
      ];

  const modelMenu: MenuProps = {
    selectable: !isRoom,
    selectedKeys: targetId && !isRoom ? [targetId] : [],
    style: menuStyle,
    onClick: ({ key }) => {
      closeModel();
      if (key === '__members') {
        if (conv) app.set({ modal: { kind: 'members', convId: conv.id } });
        return;
      }
      selectTarget(key);
    },
    items: picks,
  };

  // 分组：把这个私聊归进哪个项目
  const canProject = !!conv && conv.kind !== 'room';
  const projectMenu: MenuProps = {
    items: [
      ...projects.map(p => ({
        key: p.id,
        icon: conv?.projectId === p.id ? <CheckOutlined /> : <span className="cx-menu-blank" />,
        label: p.name,
      })),
      ...(projects.length && conv?.projectId ? [{ type: 'divider' as const }] : []),
      ...(conv?.projectId ? [{ key: '__none', icon: <span className="cx-menu-blank" />, label: '移出项目' }] : []),
      ...(projects.length || conv?.projectId ? [{ type: 'divider' as const }] : []),
      { key: '__new', icon: <PlusOutlined />, label: '新建项目' },
    ],
    onClick: ({ key }) => {
      if (key === '__new') {
        void createProject('新项目 ' + (projects.length + 1));
        return;
      }
      if (!canProject) {
        message.info('这个会话不能归入项目');
        return;
      }
      const id = key === '__none' ? undefined : key;
      void moveConversation(conv.id, id).then(res => {
        if (!res.ok) return;
        message.success(id ? '已归入「' + projects.find(p => p.id === id)?.name + '」' : '已移出项目');
      });
    },
  };

  const accessMenu: MenuProps = {
    selectable: true,
    selectedKeys: [access],
    items: ACCESS_LEVELS.map(k => ({ key: k, label: k })),
    onClick: ({ key }) => app.set({ access: key }),
  };

  // 思考强度那一小块：两档开关、一句说明、透视光圈的可见度、新消息提示音
  const effortPopup = (
    <div className="cx-pop cx-pop-plain cx-pop-settings" data-shot="popup-settings">
      <div className="cx-pop-foot">
        <div className="cx-pop-foot-row">
          <span><ThunderboltOutlined /> 思考强度</span>
          <Segmented
            size="small"
            value={effort}
            options={[
              { label: '关闭', value: 'off' },
              { label: '最高', value: 'max' },
            ]}
            onChange={v => {
              const next = v as Effort;
              setEffort(next);
              if (next === 'max') message.info('思考伪装已开启：鼠标移到消息上，用圆孔看原文');
              else message.info('已显示真实对话');
            }}
          />
        </div>
        <div className="cx-pop-foot-note">
          {effort === 'max' ? '对话显示为技术文稿，只有圆孔里是原文' : '显示真实对话'}
        </div>
        <div className="cx-pop-foot-slider">
          <span>透视光圈可见度</span>
          <Slider min={0} max={100} step={5} value={revealOpacity} onChange={v => app.set({ revealOpacity: v })} tooltip={{ open: false }} />
          <span className="cngp-tabular">{revealOpacity}%</span>
        </div>
        <div className="cx-pop-foot-row">
          <span><SoundOutlined /> 新消息提示音</span>
          <Switch size="small" checked={sound} onChange={v => app.set({ sound: v })} />
        </div>
      </div>
    </div>
  );

  const placeholder = readonly
    ? conv?.peerDeactivated
      ? '对方已注销，这段对话只读'
      : '机器人已删除，这段对话只读'
    : !conv && target
      ? `给 ${target.nickname} 发送消息`
      : '询问任何问题';
  // 待发送图片的预览（给 Attachments 的名单：没有图片时一直是同一个空数组，理由见 NO_FILES）
  const attItems = useMemo(
    () =>
      attachment
        ? [{ uid: attachment.uid, name: attachment.name, size: attachment.size, url: attachment.src, status: 'done' as const, cardType: 'image' as const }]
        : NO_FILES,
    [attachment],
  );
  const canSubmit = !readonly && (!!value.trim() || !!attachment);
  const pillLabel = isRoom ? '群聊' : target ? target.nickname : '选择模型';

  // 思考伪装最高档下，「正在回复谁」的那一条里也不能是原文
  const replySnippet = replyTo ? (covered ? (replyTo.own ? ownCoverText(replyTo.snippet) : coverTextFor(replyTo.msgId)) : replyTo.snippet) : '';

  // 「模型」按钮和它点开的面板
  const modelButton = (
    <Dropdown
      open={modelOpen}
      onOpenChange={setModelOpen}
      trigger={['click']}
      placement="topLeft"
      arrow={false}
      menu={modelMenu}
      disabled={readonly}
      popupRender={node => (
        <div className="cx-pop" data-shot="popup-model">
          {node}
        </div>
      )}
    >
      <button type="button" className="cx-pill" data-shot="model-trigger" aria-label={pillLabel} aria-expanded={modelOpen} disabled={readonly}>
        {isRoom ? (
          <TeamOutlined className="cx-pill-icon" />
        ) : target?.isBot ? (
          <BotAvatar avatar={target.avatar ?? ''} size={20} />
        ) : targetId ? (
          <PersonAvatar id={targetId} size={20} />
        ) : (
          <RobotOutlined className="cx-pill-icon" />
        )}
      </button>
    </Dropdown>
  );

  return (
    <div className={compact ? 'cx-composer is-compact' : 'cx-composer'}>
      <Suggestion
        open={mentionOpen}
        items={suggestionItems}
        onSelect={value => pickMention(String(value))}
        classNames={{ popup: 'cx-mention-popup' }}
      >
        {({ onKeyDown }) => (
          <Sender
            ref={senderRef}
            value={value}
            readOnly={readonly}
            placeholder={placeholder}
            className="cx-sender"
            autoSize={{ minRows: 1, maxRows: 8 }}
            data-shot="sender"
            onChange={(next, event) => {
              setCaretValue(next);
              const el = event?.target as HTMLTextAreaElement | null;
              if (el) setCaret(el.selectionEnd ?? next.length);
              sendTyping(next);
            }}
            onKeyUp={event => setCaret(event.currentTarget.selectionEnd ?? caret)}
            onKeyDown={event => {
              if (event.key === 'Escape' && mention) dismissedAt.current = mention.at;
              // 联想面板开着时，上下键在候选里挪高亮（这件仍交给 Suggestion）。
              // 它的类型写的是 void，运行时对「面板开着的回车」会 preventDefault 并返回 false；
              // 这里看 defaultPrevented 就行：面板开着时只有被它拿走的键会被 preventDefault
              onKeyDown(event);
              const pickedBySuggestion = event.key === 'Enter' && event.defaultPrevented;
              // 不带修饰键的按键不再往外传：Suggestion 外面套着一层 Cascader，它会把空格键当成「展开」拦下来，字就打不进去了。
              // 带修饰键的（Ctrl+P 搜会话这类全局快捷键）照常往外传
              if (!event.ctrlKey && !event.metaKey && !event.altKey) event.stopPropagation();

              // 候选面板开着的回车是选人：选面板里高亮的那一行（就是箭头挪出来的那个高亮；类名读不到时退回第一个候选）。
              // 组字中的回车是选字，不是选人（理由见 composingRef）；带修饰键的（Shift/Ctrl/Alt/⌘+回车）不选也不发，这枚键还是归面板。
              // Suggestion 已经挡住了换行，选完这里也不发、也不让 Sender 再走它自己那条路
              if (pickedBySuggestion) {
                if (!composingRef.current && !event.nativeEvent.isComposing && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
                  const activeId = document.querySelector('.cx-mention-popup li[class*="menu-item-active"]')?.getAttribute('data-path-key') ?? null;
                  const picked = (activeId && mentionList.find(m => m.id === activeId)) || mentionList[0];
                  if (picked) pickMention(picked.id);
                }
                return false;
              }

              // 回车发送：Sender 自己那条回车路是死的（它内部的 submitDisabled 只有自带的发送按钮才会更新，
              // 这里用的是自己的按钮，所以那开关从挂载起一直是 true），发消息就在这里发，和发送按钮用同一个 submit。
              // Shift+回车落到下面，不拦，让输入框照常换行；Ctrl / Alt / ⌘+回车也不拦（保持现状，不发送）。
              if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
                // 组字中的回车是选字，不是发送（理由见 composingRef）；返回 false 让 Sender 内部那条路也别再动
                if (composingRef.current || event.nativeEvent.isComposing) return false;
                event.preventDefault();
                void submit(valueRef.current);
                return false;
              }
            }}
            onSubmit={submit}
            onPaste={onPaste}
            header={
              attachment || replyTo ? (
                <div className="cx-sender-head">
                  {attachment ? (
                    <Attachments
                      items={attItems}
                      onRemove={() => setAttachment(null)}
                      getDropContainer={null}
                      maxCount={1}
                      overflow="wrap"
                      placeholder={false as unknown as undefined}
                      styles={{ placeholder: { display: 'none' } }}
                      className="cx-att"
                    />
                  ) : null}
                  {replyTo ? (
                    <div className="cx-reply-bar" data-shot="reply-bar">
                      <RollbackOutlined className="cx-reply-icon" />
                      <span className="cx-reply-text cngp-ellipsis">
                        回复 <b>{replyTo.nickname}</b>：{replySnippet}
                      </span>
                      <Button type="text" size="small" shape="circle" icon={<CloseOutlined />} aria-label="取消回复" onClick={() => app.set({ replyTo: null })} />
                    </div>
                  ) : null}
                </div>
              ) : null
            }
            prefix={
              // 附件按钮：Attachments 的占位模式本身就是「点我选图 / 拖图进来」的入口；后面跟着三枚图标按钮
              <>
                <Attachments
                  accept="image/*"
                  items={NO_FILES}
                  getDropContainer={() => senderRef.current?.nativeElement ?? null}
                  beforeUpload={file => {
                    // 只读（对方注销）优先：拖进来的图和选的文件都不生效
                    if (readonly) return Upload.LIST_IGNORE;
                    readImage(file).then(setAttachment);
                    return Upload.LIST_IGNORE;
                  }}
                  placeholder={type =>
                    type === 'drop' ? (
                      <div className="cx-drop-hint"><PaperClipOutlined /> 松开即可添加图片</div>
                    ) : (
                      <Tooltip title="添加图片">
                        <Button type="text" shape="circle" icon={<PlusOutlined />} className="cx-plus" data-shot="attach" disabled={readonly} />
                      </Tooltip>
                    )
                  }
                />
                <ToolDropdown
                  label="选择分组"
                  shot="tool-project"
                  icon={<FolderOutlined />}
                  on={!!conv?.projectId}
                  disabled={readonly || !canProject}
                  open={toolOpen === 'project'}
                  onOpenChange={o => setToolOpen(o ? 'project' : null)}
                  menu={projectMenu}
                />
                <ToolDropdown
                  label="权限"
                  shot="tool-access"
                  icon={<SafetyCertificateOutlined />}
                  on={access !== ACCESS_LEVELS[0]}
                  disabled={readonly}
                  open={toolOpen === 'access'}
                  onOpenChange={o => setToolOpen(o ? 'access' : null)}
                  menu={accessMenu}
                />
                <ToolDropdown
                  label="思考强度"
                  shot="tool-effort"
                  icon={<BulbOutlined />}
                  on={effort === 'max'}
                  disabled={readonly}
                  open={toolOpen === 'effort'}
                  onOpenChange={o => setToolOpen(o ? 'effort' : null)}
                  popupRender={() => effortPopup}
                />
              </>
            }
            suffix={
              <>
                {modelButton}
                <Button
                  type="primary"
                  shape="circle"
                  className="cx-send"
                  aria-label="发送"
                  data-shot="send"
                  icon={<ArrowUpOutlined />}
                  disabled={!canSubmit}
                  onClick={() => void submit(value)}
                />
              </>
            }
          />
        )}
      </Suggestion>
      <p className="cx-disclaimer">ChatNoGPT 也可能会犯错，请核查重要信息。</p>
    </div>
  );
}
