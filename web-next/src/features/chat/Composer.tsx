/**
 * 输入框：Ant Design X 的 Sender 当壳子。
 * prefix 放工具（附件、项目、权限档位、思考强度），suffix 放模型选择和发送键，
 * header 放「正在引用谁」的提示条和待发送图片的预览，@ 联想用 Suggestion。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Avatar, Button, Dropdown, Slider, Switch, Tag, Tooltip, Upload, type MenuProps } from 'antd';
import {
  CheckOutlined, CloseOutlined, DownOutlined, FolderOutlined, PaperClipOutlined, PlusOutlined,
  RobotOutlined, RollbackOutlined, SafetyCertificateOutlined, SoundOutlined, TeamOutlined, ThunderboltOutlined,
} from '@ant-design/icons';
import { Attachments, Sender, Suggestion } from '@ant-design/x';
import { ACCOUNTS, ME, who } from '../../mock/data';
import {
  app, createProject, moveConversation, selectTarget, sendMessage, setAttachment, setEffort, type Attachment,
} from '../../store/app';

type SenderRef = React.ComponentRef<typeof Sender>;

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');
const ITEM_STYLE: React.CSSProperties = { height: 'auto', paddingTop: 8, paddingBottom: 8, lineHeight: 1.35 };

/** 光标前面是不是正好有一个没写完的 @：是就返回 @ 的位置和已经敲出来的部分。 */
function mentionQuery(text: string, caret: number) {
  if (!caret) return null;
  const before = text.slice(0, caret);
  const m = /(^|\s)@([^@\s]*)$/.exec(before);
  if (!m) return null;
  return { at: before.length - m[0].length + m[1].length, query: m[2] };
}

/** 下拉菜单里的一行：头像 + 名字 + 一句说明。 */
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

export function PersonAvatar({ id, size = 24 }: { id: string; size?: number }) {
  const w = who(id);
  if (!w) return <Avatar size={size} />;
  if (w.isBot) {
    return <Avatar size={size} className="cx-bot-avatar">{w.emoji}</Avatar>;
  }
  return (
    <Avatar size={size} className="cx-user-avatar" style={{ backgroundColor: w.color }}>
      {w.nickname.slice(0, 1)}
    </Avatar>
  );
}

function readImage(file: File): Promise<Attachment> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ uid: 'att-' + Date.now(), name: file.name, size: file.size, src: url, w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => resolve({ uid: 'att-' + Date.now(), name: file.name, size: file.size, src: url, w: 4, h: 3 });
    img.src = url;
  });
}

type PopupName = 'model' | 'effort' | 'access' | 'project';

export function Composer({ compact }: { compact: boolean }) {
  const { message } = App.useApp();
  const senderRef = useRef<SenderRef>(null);
  const conv = app.use(s => (s.activeId ? s.convs.find(c => c.id === s.activeId) ?? null : null));
  const targetId = app.use(s => s.targetId);
  const replyTo = app.use(s => s.replyTo);
  const attachment = app.use(s => s.attachment);
  const effort = app.use(s => s.effort);
  const access = app.use(s => s.access);
  const sound = app.use(s => s.sound);
  const revealOpacity = app.use(s => s.revealOpacity);
  const bots = app.use(s => s.bots);
  const projects = app.use(s => s.projects);
  const prefill = app.use(s => s.prefill);

  const [value, setValue] = useState(prefill);
  const [caret, setCaret] = useState(prefill.length);
  const [popup, setPopup] = useState<PopupName | null>(null);
  const dismissedAt = useRef(-1);

  // 撤回放回、截图预填：外面的文字同步进输入框
  useEffect(() => {
    if (prefill) {
      setValue(prefill);
      setCaret(prefill.length);
      app.set({ prefill: '' });
    }
  }, [prefill]);

  useEffect(() => {
    document.documentElement.style.setProperty('--reveal-alpha', String(revealOpacity / 100));
  }, [revealOpacity]);

  const readonly = !!conv?.peerBotDeleted;
  const isRoom = conv?.kind === 'room';
  const target = targetId ? who(targetId) : null;

  // ---------- @ 联想（只在有机器人的会话里提示：那里才用得上 @） ----------
  const members = useMemo(() => {
    if (!isRoom) return [];
    return (conv?.memberIds ?? [])
      .filter(id => id !== ME.id)
      .map(id => ({ id, who: who(id) }))
      .filter((m): m is { id: string; who: NonNullable<typeof m.who> } => !!m.who);
  }, [conv, isRoom]);
  const mention = members.some(m => m.who.isBot) ? mentionQuery(value, caret) : null;
  const mentionList = mention ? members.filter(m => m.who.nickname.toLowerCase().includes(mention.query.toLowerCase())).slice(0, 8) : [];
  const mentionOpen = !!mention && mentionList.length > 0 && dismissedAt.current !== mention.at;

  const pickMention = (id: string) => {
    const w = who(id);
    if (!w || !mention) return;
    const before = value.slice(0, mention.at);
    const after = value.slice(caret);
    const inserted = '@' + w.nickname + ' ';
    const next = before + inserted + after;
    const pos = (before + inserted).length;
    setValue(next);
    setCaret(pos);
    requestAnimationFrame(() => {
      const ta = senderRef.current?.inputElement as HTMLTextAreaElement | null;
      ta?.focus();
      ta?.setSelectionRange(pos, pos);
    });
  };

  const submit = (text: string) => {
    const res = sendMessage(text);
    if (!res.ok) {
      if (res.reason) message.info(res.reason);
      return;
    }
    // 发出去的是去掉首尾空白的文本；只有输入框没被继续改过才清空
    if (value === text) setValue('');
  };

  // ---------- 下拉菜单 ----------
  const close = () => setPopup(null);
  const usableBots = bots.filter(b => !b.deleted && (b.isPublic || b.ownerId === ME.id));
  const menuStyle: React.CSSProperties = { background: 'transparent', boxShadow: 'none', minWidth: 280, paddingBlock: 4 };

  const modelMenu: MenuProps = {
    selectable: true,
    selectedKeys: targetId ? [targetId] : [],
    style: menuStyle,
    onClick: ({ key }) => {
      close();
      selectTarget(key);
    },
    items: [
      {
        type: 'group',
        label: '模型',
        children: ACCOUNTS.filter(a => a.id !== ME.id).map(a => ({
          key: a.id,
          style: ITEM_STYLE,
          extra: targetId === a.id ? <CheckOutlined className="cx-menu-check" /> : null,
          label: <MenuRow avatar={<PersonAvatar id={a.id} />} name={a.username} desc={a.desc} />,
        })),
      },
      {
        type: 'group',
        label: '机器人',
        children: usableBots.map(b => ({
          key: b.id,
          style: ITEM_STYLE,
          extra: targetId === b.id ? <CheckOutlined className="cx-menu-check" /> : null,
          label: (
            <MenuRow
              avatar={<PersonAvatar id={b.id} />}
              name={<>{b.name}<Tag variant="filled" className="cx-bot-tag">机器人</Tag></>}
              desc={b.bio || (b.replyAll ? '群聊里每条都回' : '被 @ 或引用时才回')}
            />
          ),
        })),
      },
    ],
  };

  const effortMenu: MenuProps = {
    selectable: true,
    selectedKeys: [effort],
    style: menuStyle,
    onClick: ({ key }) => {
      close();
      const next = key === 'max' ? 'max' : 'off';
      setEffort(next);
      if (next === 'max') message.info('思考伪装已开启：悬停消息可查看原文');
      else message.info('已显示真实对话');
    },
    items: [
      { key: 'off', style: ITEM_STYLE, label: <MenuRow avatar={<ThunderboltOutlined className="cx-mrow-icon" />} name="思考强度：关闭" desc="显示真实对话" /> },
      { key: 'max', style: ITEM_STYLE, label: <MenuRow avatar={<SafetyCertificateOutlined className="cx-mrow-icon" />} name="思考强度：最高" desc="对话显示为技术分析，悬停查看原文" /> },
    ],
  };

  const accessMenu: MenuProps = {
    selectable: true,
    selectedKeys: [access],
    style: { ...menuStyle, minWidth: 168 },
    onClick: ({ key }) => {
      app.set({ access: key });
      close();
    },
    items: ['完全访问', '需要时联网', '仅对话'].map(k => ({ key: k, label: k })),
  };

  const projectMenu: MenuProps = {
    style: { ...menuStyle, minWidth: 208 },
    onClick: ({ key }) => {
      close();
      if (key === '__new') {
        createProject('新项目 ' + (projects.length + 1));
        return;
      }
      if (!conv || conv.kind === 'room') {
        message.info('请选择普通单人会话后再归入项目');
        return;
      }
      moveConversation(conv.id, key === '__none' ? undefined : key);
      message.success(key === '__none' ? '已移出项目' : '已归入「' + projects.find(p => p.id === key)?.name + '」');
    },
    items: [
      ...projects.map(p => ({ key: p.id, icon: <FolderOutlined />, label: p.name })),
      ...(conv?.projectId ? [{ key: '__none', icon: <FolderOutlined />, label: '移出项目' }] : []),
      { type: 'divider' },
      { key: '__new', icon: <PlusOutlined />, label: '新建项目' },
    ],
  };

  const wrap = (name: PopupName, node: React.ReactNode, menu: MenuProps) => (
    <Dropdown
      open={popup === name}
      onOpenChange={o => setPopup(o ? name : null)}
      trigger={['click']}
      placement="topLeft"
      arrow={false}
      menu={menu}
      popupRender={node => (
        <div className="cx-pop" data-shot={'popup-' + name}>
          {node}
          {name === 'effort' ? (
            <div className="cx-pop-foot">
              <div className="cx-pop-foot-row">
                <span>透视范围可见度</span>
                <span className="cngp-tabular">{revealOpacity}%</span>
              </div>
              <Slider min={0} max={100} step={5} value={revealOpacity} onChange={v => app.set({ revealOpacity: v })} tooltip={{ open: false }} />
              <div className="cx-pop-foot-row">
                <span><SoundOutlined /> 新消息提示音</span>
                <Switch size="small" checked={sound} onChange={v => app.set({ sound: v })} />
              </div>
            </div>
          ) : null}
        </div>
      )}
    >
      {node}
    </Dropdown>
  );

  const effortLabel = effort === 'max' ? '最高' : '关闭';
  const placeholder = readonly ? '机器人已删除，这段对话只读' : !conv && target ? `给 ${target.nickname} 发送消息` : '询问任何问题';
  const attItems = attachment
    ? [{ uid: attachment.uid, name: attachment.name, size: attachment.size, url: attachment.src, status: 'done' as const, cardType: 'image' as const }]
    : [];

  const renderSender = (suggestionKeys: (e: React.KeyboardEvent) => void) => (
    <Sender
      ref={senderRef}
      value={value}
      readOnly={readonly}
      placeholder={placeholder}
      className="cx-sender"
      autoSize={{ minRows: 1, maxRows: 8 }}
      data-shot="sender"
      onChange={(next, event) => {
        setValue(next);
        const el = event?.target as HTMLTextAreaElement | null;
        if (el) setCaret(el.selectionEnd ?? next.length);
      }}
      onKeyUp={event => setCaret(event.currentTarget.selectionEnd ?? caret)}
      onKeyDown={event => {
        if (event.key === 'Escape' && mention) dismissedAt.current = mention.at;
        suggestionKeys(event);
      }}
      onSubmit={submit}
      suffix={false}
      onPasteFile={files => {
        const file = files[0];
        if (file) readImage(file).then(setAttachment);
      }}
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
                  回复 <b>{replyTo.nickname}</b>：{replyTo.snippet}
                </span>
                <Button type="text" size="small" shape="circle" icon={<CloseOutlined />} aria-label="取消回复" onClick={() => app.set({ replyTo: null })} />
              </div>
            ) : null}
          </div>
        ) : null
      }
      footer={(_ori, { components }) => (
        <div className="cx-bar">
          <div className="cx-bar-left">
            {/* 附件按钮：Attachments 的占位模式本身就是「点我选图 / 拖图进来」的入口 */}
            <Attachments
              accept="image/*"
              items={[]}
              getDropContainer={() => senderRef.current?.nativeElement ?? null}
              beforeUpload={file => {
                readImage(file).then(setAttachment);
                return Upload.LIST_IGNORE;
              }}
              placeholder={type =>
                type === 'drop' ? (
                  <div className="cx-drop-hint"><PaperClipOutlined /> 松开即可添加图片</div>
                ) : (
                  <Tooltip title="添加图片">
                    <Button type="text" shape="circle" icon={<PlusOutlined />} className="cx-tool" data-shot="attach" disabled={readonly} />
                  </Tooltip>
                )
              }
            />
            {compact ? null : wrap(
              'project',
              <Button type="text" className="cx-tool" icon={<FolderOutlined />} data-shot="project-trigger">
                <span className="cx-tool-text">项目</span>
                <DownOutlined className="cx-caret" />
              </Button>,
              projectMenu,
            )}
            {compact ? null : wrap(
              'access',
              <Button type="text" className="cx-tool" icon={<SafetyCertificateOutlined />} data-shot="access-trigger">
                <span className="cx-tool-text">{access}</span>
                <DownOutlined className="cx-caret" />
              </Button>,
              accessMenu,
            )}
            {wrap(
              'effort',
              <Button type="text" className={cls('cx-tool', effort === 'max' && 'is-on')} icon={<ThunderboltOutlined />} data-shot="effort-trigger">
                <span className="cx-tool-text">{compact ? effortLabel : `思考强度：${effortLabel}`}</span>
                <DownOutlined className="cx-caret" />
              </Button>,
              effortMenu,
            )}
          </div>
          <div className="cx-bar-right">
            {isRoom ? (
              <Button type="text" className="cx-model-trigger" data-shot="model-trigger" icon={<TeamOutlined />} onClick={() => app.set({ modal: { kind: 'members', convId: conv!.id } })}>
                <span className="cngp-ellipsis">群聊 · {conv?.memberIds?.length ?? 0} 人</span>
              </Button>
            ) : wrap(
              'model',
              <Button
                type="text"
                className="cx-model-trigger"
                data-shot="model-trigger"
                icon={target?.isBot ? <span className="cx-model-emoji">{target.emoji}</span> : <RobotOutlined className="cx-model-icon" />}
              >
                <span className="cngp-ellipsis">{target ? (target.isBot ? target.nickname : target.username) : '选择模型'}</span>
                <DownOutlined className="cx-caret" />
              </Button>,
              modelMenu,
            )}
            <components.SendButton />
          </div>
        </div>
      )}
    />
  );

  return (
    <div className={cls('cx-composer', compact && 'is-compact')}>
      <Suggestion
        open={mentionOpen}
        items={mentionList.map(m => ({
          value: m.id,
          label: (
            <span className="cx-mention-item">
              <PersonAvatar id={m.id} size={20} />
              <span className="cx-mention-name">{m.who.nickname}</span>
              {m.who.isBot ? <Tag variant="filled" className="cx-bot-tag">机器人</Tag> : null}
            </span>
          ),
        }))}
        onSelect={value => pickMention(String(value))}
        classNames={{ popup: 'cx-mention-popup' }}
      >
        {({ onKeyDown }) => renderSender(onKeyDown)}
      </Suggestion>
      <p className="cx-disclaimer">ChatNoGPT 也可能会犯错，请核查重要信息。</p>
    </div>
  );
}
