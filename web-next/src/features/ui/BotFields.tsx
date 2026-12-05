/**
 * 机器人资料的表单字段：新建弹窗和对话右侧的资料面板共用同一套，
 * 所以两处的文案、可见范围的两档、隐私说明永远一致。
 */

import { Input, Segmented } from 'antd';
import { BOT_VISIBILITY, type Bot } from '../../mock/data';

// 十个刚好在对话右侧的窄面板里排成一行
export const BOT_EMOJIS = ['🤖', '🦊', '🐱', '🐼', '🦉', '🐸', '🐳', '🦋', '🌵', '🧙'];

/** 表单里编辑的内容。isPublic 为真就是「团队」。 */
export interface BotFormValue {
  emoji: string;
  name: string;
  bio: string;
  persona: string;
  isPublic: boolean;
  replyAll: boolean;
}

export const emptyBotForm = (): BotFormValue => ({ emoji: '', name: '', bio: '', persona: '', isPublic: false, replyAll: false });

export const botFormOf = (bot?: Partial<Bot>): BotFormValue => ({
  emoji: bot?.emoji ?? '',
  name: bot?.name ?? '',
  bio: bot?.bio ?? '',
  persona: bot?.persona ?? '',
  isPublic: !!bot?.isPublic,
  replyAll: !!bot?.replyAll,
});

/** 保存前整理一遍：去首尾空白，没选图标就用默认的。 */
export function normalizeBotForm(value: BotFormValue): Omit<Bot, 'id' | 'ownerId'> {
  return {
    emoji: value.emoji.trim() || '🤖',
    name: value.name.trim(),
    bio: value.bio.trim(),
    persona: value.persona.trim(),
    isPublic: value.isPublic,
    replyAll: value.replyAll,
  };
}

/** 隐私说明。创建者和非创建者看到的是同一句。 */
export const BOT_PRIVACY_NOTE = '你和它的对话只属于你自己；创建者看不到别人和它的私聊。';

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
        <span className="cx-field-label">名字</span>
        <div className="cx-bot-name-row">
          <Input
            className="cx-bot-emoji-field"
            maxLength={8}
            value={value.emoji}
            onChange={e => set('emoji', e.target.value)}
            placeholder="🤖"
            aria-label="头像"
          />
          <Input
            maxLength={30}
            autoFocus={autoFocusName}
            value={value.name}
            onChange={e => set('name', e.target.value)}
            placeholder="名字（必填，全站唯一）"
            status={nameError ? 'error' : undefined}
          />
        </div>
        {nameError ? <div className="cx-field-error">{nameError}</div> : null}
        <div className="cx-bot-emoji-row">
          {BOT_EMOJIS.map(e => (
            <button
              key={e}
              type="button"
              className={value.emoji === e ? 'cx-bot-emoji is-active' : 'cx-bot-emoji'}
              onClick={() => set('emoji', e)}
              aria-label={'头像 ' + e}
            >
              {e}
            </button>
          ))}
        </div>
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

      <div className="cx-field">
        <span className="cx-field-label">群聊里的回应方式</span>
        <Segmented<string>
          block
          value={value.replyAll ? 'all' : 'mention'}
          onChange={v => set('replyAll', v === 'all')}
          options={[
            { label: '被 @ 或引用时才回', value: 'mention' },
            { label: '每条都回', value: 'all' },
          ]}
        />
        <div className="cx-field-desc">私聊里它每条都回；机器人之间不会互相回应。</div>
      </div>

      <div className="cx-privacy-note" data-shot="privacy-note">{BOT_PRIVACY_NOTE}</div>
    </div>
  );
}
