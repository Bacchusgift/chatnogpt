/**
 * 机器人对话右侧的「资料与设置」面板（非模态，聊天区还在）。
 * 创建者在里面直接改资料；不是创建者的人只能看，而且看不到人设。
 */

import { useEffect, useState } from 'react';
import { App as AntApp, Button, Drawer, Popconfirm, Tooltip } from 'antd';
import { CloseOutlined, DeleteOutlined } from '@ant-design/icons';
import { who } from '../../store/who';
import { BOT_VISIBILITY } from '../../store/types';
import { app, deleteBot, saveBot, toggleBotPanel } from '../../store/app';
import { botAvatarTint } from '../../assets/avatars';
import {
  BotFormFields, BOT_GROUP_NOTE, BOT_PRIVACY_NOTE, botFormOf, botModelError, emptyBotForm, normalizeBotForm, type BotFormValue,
} from '../ui/BotFields';
import { BotAvatar } from '../ui/BotAvatar';
import { BotTag } from '../ui/BotTag';

const sameForm = (a: BotFormValue, b: BotFormValue) =>
  a.avatar === b.avatar && a.name === b.name && a.bio === b.bio && a.persona === b.persona && a.model === b.model &&
  a.modelPick === b.modelPick && a.isPublic === b.isPublic;

export function BotProfilePanel({ isMobile }: { isMobile: boolean }) {
  const open = app.use(s => s.botPanelOpen);
  const conv = app.use(s => (s.activeId ? s.convs.find(c => c.id === s.activeId) ?? null : null));
  const bot = app.use(s => (conv?.kind === 'dm' && conv.peerId ? s.bots.find(b => b.id === conv.peerId) : undefined));
  const me = app.use(s => s.me);
  const { message } = AntApp.useApp();
  // 基座自己的「机器人设置」只管普通机器人。对话方（插件的）右边那一块是插件登记的面板
  // （CNGP.drawer.setPanel），这里对它不显示。
  const isSpeaker = bot?.kind === 'speaker';

  const mine = !!bot && bot.ownerId === me.id;
  const editable = mine && !bot?.deleted;
  const botId = bot?.id;
  const botForm = bot ? botFormOf(bot) : emptyBotForm();

  const [value, setValue] = useState<BotFormValue>(botForm);
  const [nameError, setNameError] = useState('');
  const [modelError, setModelError] = useState('');
  const [repickAt, setRepickAt] = useState(0);
  const [busy, setBusy] = useState(false);
  const hasDefaultModel = app.use(s => s.hasDefaultModel);

  // 每次打开（或换了一个机器人）都从它当前的资料读起；保存后不重置，免得把正在编辑的内容冲掉。
  // 所以只盯着「是否打开」和「是哪个机器人」，不盯着机器人对象本身。
  useEffect(() => {
    if (!open) return;
    setValue(botFormOf(bot));
    setNameError('');
    setModelError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, botId]);

  const dirty = editable && !sameForm(value, botForm);

  const close = () => toggleBotPanel(false);

  const save = async () => {
    if (busy) return;
    const form = normalizeBotForm(value);
    if (!form.name) {
      setNameError('请先给机器人起个名字');
      return;
    }
    const badModel = botModelError(form);
    if (badModel) {
      setModelError(badModel);
      return;
    }
    if (!botId) return;
    setBusy(true);
    try {
      await saveBot(form, botId);
      message.success('已保存');
    } catch (e) {
      setNameError(e instanceof Error ? e.message : '没有保存成功，请稍后再试');
    } finally {
      setBusy(false);
    }
  };

  const owner = bot ? who(bot.ownerId)?.nickname ?? '其他人' : '';
  // 它自带的那个模型已经不在供应商的名单里了（被移出、供应商没了）：创建者在这里看到一句提示和「重新选择」
  const modelMissing = editable && bot.modelOk === false;

  return (
    <Drawer
      open={open && !!bot && !isSpeaker}
      getContainer={false}
      mask={isMobile ? { blur: true } : false}
      push={false}
      placement="right"
      size={isMobile ? '100%' : 360}
      onClose={close}
      closable={false}
      rootClassName="cx-bot-panel"
      classNames={{ header: 'cx-drawer-head', body: 'cx-drawer-body' }}
      title={<span className="cx-drawer-title">{editable ? '机器人设置' : '机器人资料'}</span>}
      extra={
        // 关闭按钮放在标题栏最右边（和插件面板的壳子一致）
        <Tooltip title="关闭">
          <Button type="text" size="small" shape="circle" icon={<CloseOutlined />} aria-label="关闭机器人面板" onClick={close} />
        </Tooltip>
      }
      footer={
        editable ? (
          <div className="cx-bot-panel-foot">
            <Popconfirm
              title="删除这个机器人？"
              description="它不再回应任何消息。聊天记录保留，名字可以重新使用。"
              okText="删除"
              okButtonProps={{ danger: true }}
              cancelText="取消"
              placement="topRight"
              onConfirm={async () => {
                if (!botId) return;
                const res = await deleteBot(botId);
                if (res.ok) message.success('机器人已删除');
              }}
            >
              <Button type="text" danger icon={<DeleteOutlined />}>删除机器人</Button>
            </Popconfirm>
            <span className="cx-bot-panel-spacer" />
            <Button type="primary" loading={busy} disabled={!dirty} onClick={() => void save()} data-shot="bot-save">保存</Button>
          </div>
        ) : null
      }
    >
      {bot ? (
        <div className="cx-bot-profile" data-shot="bot-profile">
          <div className="cx-bot-profile-head" style={{ '--tint': botAvatarTint(bot.avatar) } as React.CSSProperties}>
            <BotAvatar avatar={bot.avatar} size={96} />
            <div className="cx-bot-profile-name">
              {bot.name}
              <BotTag bot={bot} withTip={false} />
            </div>
            {!editable ? <div className="cx-bot-profile-bio">{bot.bio || '还没有介绍。'}</div> : null}
            <div className="cx-bot-profile-owner">
              创建者 {owner}{mine ? '（你）' : ''}
            </div>
          </div>

          {bot.deleted ? (
            <div className="cx-privacy-note">这个机器人已被创建者删除，不会再回应。这段对话只读。</div>
          ) : editable ? (
            <>
              {modelMissing ? (
                <div className="cx-bot-model-warning" data-shot="bot-model-warning">
                  <span className="cx-bot-model-warning-text">
                    这个机器人选的模型已经不在供应商的名单里了。
                    {hasDefaultModel ? '它现在用的是站点默认模型。' : '站点现在也没有默认模型，它不会回复。'}
                  </span>
                  <Button size="small" data-shot="bot-model-repick" onClick={() => setRepickAt(Date.now())}>重新选择</Button>
                </div>
              ) : null}
              <BotFormFields
                value={value}
                onChange={patch => {
                  setValue(v => ({ ...v, ...patch }));
                  if (patch.name !== undefined) setNameError('');
                  if (patch.modelPick !== undefined) setModelError('');
                }}
                nameError={nameError}
                modelError={modelError}
                repickModelAt={repickAt}
              />
            </>
          ) : (
            <div className="cx-bot-facts">
              <div className="cx-bot-fact">
                <span className="cx-bot-fact-label">可见范围</span>
                <span className="cx-bot-fact-value">
                  <b>{bot.isPublic ? BOT_VISIBILITY.team.label : BOT_VISIBILITY.private.label}</b>
                  {bot.isPublic ? '这个站点的成员都能看到它、和它私聊、把它拉进群聊。' : '只有创建者看得到、用得到。'}
                </span>
              </div>
              <div className="cx-bot-fact">
                <span className="cx-bot-fact-label">模型</span>
                <span className="cx-bot-fact-value">{bot.model}</span>
              </div>
              <div className="cx-bot-fact">
                <span className="cx-bot-fact-label">群聊</span>
                <span className="cx-bot-fact-value is-muted">{BOT_GROUP_NOTE}</span>
              </div>
              <div className="cx-bot-fact">
                <span className="cx-bot-fact-label">人设</span>
                <span className="cx-bot-fact-value is-muted">只有创建者看得到</span>
              </div>
              <div className="cx-privacy-note" data-shot="privacy-note">{BOT_PRIVACY_NOTE}</div>
            </div>
          )}
        </div>
      ) : null}
    </Drawer>
  );
}
