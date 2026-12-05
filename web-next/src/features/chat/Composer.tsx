/**
 * 输入框：Ant Design X 的 Sender 当壳子，只有一行——
 * 左「+」，中间输入，右边一枚「模型」胶囊和一枚圆形发送键。
 * 模型、机器人、群成员、思考强度、权限、项目都收在那枚胶囊点开的同一个面板里。
 * header 插槽放「正在引用谁」的提示条和待发送图片的预览；@ 联想用 Suggestion。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Button, Dropdown, Segmented, Slider, Switch, Tooltip, Upload, type MenuProps } from 'antd';
import {
  ArrowUpOutlined, CheckOutlined, CloseOutlined, FolderOutlined, PaperClipOutlined, PlusOutlined,
  RobotOutlined, RollbackOutlined, SafetyCertificateOutlined, SoundOutlined, TeamOutlined, ThunderboltOutlined,
} from '@ant-design/icons';
import { Attachments, Sender, Suggestion } from '@ant-design/x';
import { ACCOUNTS, ME, who } from '../../mock/data';
import {
  app, createProject, moveConversation, selectTarget, sendMessage, setAttachment, setEffort, type Attachment, type Effort,
} from '../../store/app';
import { BotAvatar } from '../ui/BotAvatar';
import { PersonAvatar } from '../ui/PersonAvatar';
import { BotTag } from '../ui/BotTag';

type SenderRef = React.ComponentRef<typeof Sender>;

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

function readImage(file: File): Promise<Attachment> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ uid: 'att-' + Date.now(), name: file.name, size: file.size, src: url, w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => resolve({ uid: 'att-' + Date.now(), name: file.name, size: file.size, src: url, w: 4, h: 3 });
    img.src = url;
  });
}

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
  const [popup, setPopup] = useState(false);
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

  // ---------- 胶囊点开的那个面板 ----------
  const close = () => setPopup(false);
  const usableBots = bots.filter(b => !b.deleted && (b.isPublic || b.ownerId === ME.id));
  const menuStyle: React.CSSProperties = { background: 'transparent', boxShadow: 'none', minWidth: 280 };

  // 群聊里第一项是群成员；别处是「模型」和「机器人」两组
  const picks: MenuProps['items'] = isRoom
    ? [{
        key: '__members',
        style: { height: 'auto', paddingTop: 8, paddingBottom: 8, lineHeight: 1.35 },
        label: <MenuRow avatar={<TeamOutlined className="cx-mrow-icon" />} name={`群成员 · ${conv.memberIds?.length ?? 0} 人`} desc="添加或移除成员，机器人也算" />,
      }]
    : [
        {
          type: 'group',
          label: '模型',
          children: ACCOUNTS.filter(a => a.id !== ME.id).map(a => ({
            key: a.id,
            style: { height: 'auto', paddingTop: 6, paddingBottom: 6, lineHeight: 1.35 },
            extra: targetId === a.id ? <CheckOutlined className="cx-menu-check" /> : null,
            label: <MenuRow avatar={<PersonAvatar id={a.id} />} name={a.username} desc={a.desc} />,
          })),
        },
        {
          type: 'group',
          label: '机器人',
          children: usableBots.map(b => ({
            key: b.id,
            style: { height: 'auto', paddingTop: 6, paddingBottom: 6, lineHeight: 1.35 },
            extra: targetId === b.id ? <CheckOutlined className="cx-menu-check" /> : null,
            label: (
              <MenuRow
                avatar={<PersonAvatar id={b.id} />}
                name={<>{b.name}<BotTag bot={b} withTip={false} /></>}
                desc={b.bio}
              />
            ),
          })),
        },
      ];

  const menu: MenuProps = {
    selectable: !isRoom,
    selectedKeys: targetId && !isRoom ? [targetId] : [],
    style: menuStyle,
    onClick: ({ key }) => {
      close();
      if (key === '__members') {
        if (conv) app.set({ modal: { kind: 'members', convId: conv.id } });
        return;
      }
      if (key.startsWith('access:')) {
        app.set({ access: key.slice(7) });
        return;
      }
      if (key.startsWith('project:')) {
        const id = key.slice(8);
        if (id === '__new') {
          createProject('新项目 ' + (projects.length + 1));
          return;
        }
        if (!conv || conv.kind === 'room') {
          message.info('这个会话不能归入项目');
          return;
        }
        moveConversation(conv.id, id === '__none' ? undefined : id);
        message.success(id === '__none' ? '已移出项目' : '已归入「' + projects.find(p => p.id === id)?.name + '」');
        return;
      }
      selectTarget(key);
    },
    items: [
      ...picks,
      { type: 'divider' },
      {
        key: 'access',
        icon: <SafetyCertificateOutlined />,
        label: '权限',
        extra: <span className="cx-mrow-extra">{access}</span>,
        children: ['完全访问', '需要时联网', '仅对话'].map(k => ({ key: 'access:' + k, label: k })),
      },
      {
        key: 'project',
        icon: <FolderOutlined />,
        label: '项目',
        children: [
          ...projects.map(p => ({ key: 'project:' + p.id, label: p.name })),
          ...(conv?.projectId ? [{ key: 'project:__none', label: '移出项目' }] : []),
          { key: 'project:__new', label: '新建项目' },
        ],
      },
    ],
  };

  const placeholder = readonly ? '机器人已删除，这段对话只读' : !conv && target ? `给 ${target.nickname} 发送消息` : '询问任何问题';
  const attItems = attachment
    ? [{ uid: attachment.uid, name: attachment.name, size: attachment.size, url: attachment.src, status: 'done' as const, cardType: 'image' as const }]
    : [];
  const canSubmit = !readonly && (!!value.trim() || !!attachment);
  const pillLabel = isRoom ? `群聊 · ${conv.memberIds?.length ?? 0} 人` : target ? target.nickname : '选择模型';

  // 「模型」胶囊和它点开的面板。面板下半截是思考强度、透视光圈可见度、提示音
  const pill = (
    <Dropdown
      open={popup}
      onOpenChange={setPopup}
      trigger={['click']}
      placement="topLeft"
      arrow={false}
      menu={menu}
      disabled={readonly}
      popupRender={node => (
        <div className="cx-pop cx-pop-settings" data-shot="popup-settings">
          {node}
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
      )}
    >
      <button
        type="button"
        className={effort === 'max' ? 'cx-pill is-on' : 'cx-pill'}
        data-shot="model-trigger"
        aria-label="模型与对话设置"
        aria-expanded={popup}
      >
        {isRoom ? (
          <TeamOutlined className="cx-pill-icon" />
        ) : target?.isBot ? (
          <BotAvatar avatar={target.avatar ?? ''} size={20} />
        ) : (
          <RobotOutlined className="cx-pill-icon" />
        )}
        <span className="cngp-ellipsis">{pillLabel}</span>
        {effort === 'max' ? <ThunderboltOutlined className="cx-pill-flag" /> : null}
        <i className="cx-caret" aria-hidden />
      </button>
    </Dropdown>
  );

  return (
    <div className={compact ? 'cx-composer is-compact' : 'cx-composer'}>
      <Suggestion
        open={mentionOpen}
        items={mentionList.map(m => ({
          value: m.id,
          label: (
            <span className="cx-mention-item">
              <PersonAvatar id={m.id} size={20} />
              <span className="cx-mention-name">{m.who.nickname}</span>
              {m.who.isBot ? <BotTag bot={{ isPublic: !!m.who.isTeam }} withTip={false} /> : null}
            </span>
          ),
        }))}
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
              setValue(next);
              const el = event?.target as HTMLTextAreaElement | null;
              if (el) setCaret(el.selectionEnd ?? next.length);
            }}
            onKeyUp={event => setCaret(event.currentTarget.selectionEnd ?? caret)}
            onKeyDown={event => {
              if (event.key === 'Escape' && mention) dismissedAt.current = mention.at;
              onKeyDown(event);
            }}
            onSubmit={submit}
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
            prefix={
              // 附件按钮：Attachments 的占位模式本身就是「点我选图 / 拖图进来」的入口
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
                      <Button type="text" shape="circle" icon={<PlusOutlined />} className="cx-plus" data-shot="attach" disabled={readonly} />
                    </Tooltip>
                  )
                }
              />
            }
            suffix={
              <>
                {pill}
                <Button
                  type="primary"
                  shape="circle"
                  className="cx-send"
                  aria-label="发送"
                  data-shot="send"
                  icon={<ArrowUpOutlined />}
                  disabled={!canSubmit}
                  onClick={() => submit(value)}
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
