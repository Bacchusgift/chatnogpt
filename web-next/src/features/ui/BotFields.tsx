/**
 * 机器人资料的表单字段：新建弹窗和对话右侧的设置面板共用同一套，
 * 所以两处的文案、形象的选择、可见范围的两档、说明永远一致。
 */

import { Input, Segmented, Select } from 'antd';
import { BOT_MODELS, BOT_VISIBILITY, DEFAULT_BOT_MODEL, type Bot } from '../../mock/data';
import { BOT_AVATARS, DEFAULT_BOT_AVATAR } from '../../assets/avatars';
import { BotAvatar } from './BotAvatar';

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/** 表单里编辑的内容。isPublic 为真就是「团队」；model 是站点登记表里的一个 id；avatar 是预设形象里的一个。 */
export interface BotFormValue {
  avatar: string;
  name: string;
  bio: string;
  persona: string;
  model: string;
  isPublic: boolean;
}

export const emptyBotForm = (): BotFormValue => ({
  avatar: DEFAULT_BOT_AVATAR, name: '', bio: '', persona: '', model: DEFAULT_BOT_MODEL, isPublic: false,
});

export const botFormOf = (bot?: Partial<Bot>): BotFormValue => ({
  avatar: bot?.avatar || DEFAULT_BOT_AVATAR,
  name: bot?.name ?? '',
  bio: bot?.bio ?? '',
  persona: bot?.persona ?? '',
  model: bot?.model || DEFAULT_BOT_MODEL,
  isPublic: !!bot?.isPublic,
});

/** 保存前整理一遍：去首尾空白，没选形象就用默认的。 */
export function normalizeBotForm(value: BotFormValue): Omit<Bot, 'id' | 'ownerId'> {
  return {
    avatar: value.avatar || DEFAULT_BOT_AVATAR,
    name: value.name.trim(),
    bio: value.bio.trim(),
    persona: value.persona.trim(),
    model: value.model || DEFAULT_BOT_MODEL,
    isPublic: value.isPublic,
  };
}

/** 隐私说明。创建者和非创建者看到的是同一句。 */
export const BOT_PRIVACY_NOTE = '你和它的对话只属于你自己；创建者看不到别人和它的私聊。';

/**
 * 它在群里的样子。这不是一个开关：机器人是参与者，没有专属的聊天规则。
 * 「没被点到时它自己决定接不接」要等后端做到了再加进来。
 */
export const BOT_GROUP_NOTE = '在群里被 @ 或被引用时，它会回应。';

interface Props {
  value: BotFormValue;
  onChange: (patch: Partial<BotFormValue>) => void;
  nameError?: string;
  /** 打开就把光标放进名字输入框（新建弹窗用） */
  autoFocusName?: boolean;
}

export function BotFormFields({ value, onChange, nameError, autoFocusName }: Props) {
  const set = <K extends keyof BotFormValue>(key: K, val: BotFormValue[K]) => onChange({ [key]: val } as Pick<BotFormValue, K>);
  return (
    <div className="cx-bot-form">
      <div className="cx-field">
        <span className="cx-field-label">选一个形象</span>
        <div className="cx-avatar-pick" role="radiogroup" aria-label="选一个形象" data-shot="avatar-pick">
          {BOT_AVATARS.map((a, i) => (
            <button
              key={a.id}
              type="button"
              role="radio"
              aria-checked={value.avatar === a.id}
              aria-label={'形象 ' + (i + 1)}
              className={cls('cx-avatar-choice', value.avatar === a.id && 'is-active')}
              onClick={() => set('avatar', a.id)}
            >
              <BotAvatar avatar={a.id} />
            </button>
          ))}
        </div>
      </div>

      <div className="cx-field">
        <span className="cx-field-label">名字</span>
        <Input
          maxLength={30}
          autoFocus={autoFocusName}
          value={value.name}
          onChange={e => set('name', e.target.value)}
          placeholder="名字（必填，全站唯一）"
          status={nameError ? 'error' : undefined}
        />
        {nameError ? <div className="cx-field-error">{nameError}</div> : null}
      </div>

      <div className="cx-field">
        <span className="cx-field-label">一句话介绍<em>选填</em></span>
        <Input maxLength={60} showCount value={value.bio} onChange={e => set('bio', e.target.value)} placeholder="显示在名册和模型列表里" />
      </div>

      <div className="cx-field">
        <span className="cx-field-label">人设<em>选填</em></span>
        <Input.TextArea
          rows={3}
          maxLength={2000}
          showCount
          value={value.persona}
          onChange={e => set('persona', e.target.value)}
          placeholder="它是谁、怎么说话……留空用默认性格。只有你能看到"
        />
      </div>

      {/* 只列站点登记的模型的名字。地址和密钥都在服务端，这里没有也不该有填它们的地方 */}
      <div className="cx-field">
        <span className="cx-field-label">模型</span>
        <Select<string>
          className="cx-bot-model"
          value={value.model}
          onChange={v => set('model', v)}
          options={BOT_MODELS.map(m => ({ value: m.id, label: m.name }))}
          popupMatchSelectWidth={false}
          data-shot="bot-model"
        />
        <div className="cx-field-desc">从站点登记好的模型里选一个，默认是本地模型；地址和密钥由站点保管。</div>
      </div>

      <div className="cx-field">
        <span className="cx-field-label">可见范围</span>
        <Segmented<string>
          block
          value={value.isPublic ? 'team' : 'private'}
          onChange={v => set('isPublic', v === 'team')}
          options={[
            { label: BOT_VISIBILITY.private.label, value: 'private' },
            { label: BOT_VISIBILITY.team.label, value: 'team' },
          ]}
        />
        <div className="cx-field-desc">{value.isPublic ? BOT_VISIBILITY.team.desc : BOT_VISIBILITY.private.desc}</div>
      </div>

      <div className="cx-form-note">{BOT_GROUP_NOTE}</div>
      <div className="cx-privacy-note" data-shot="privacy-note">{BOT_PRIVACY_NOTE}</div>
    </div>
  );
}
