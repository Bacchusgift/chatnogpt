/**
 * 机器人资料的表单字段：新建弹窗和对话右侧的设置面板共用同一套，
 * 所以两处的文案、形象的选择、可见范围的两档、说明永远一致。
 * 「模型」是一个下拉：按供应商分组。站点有默认模型时可以先不选（跟着站点默认）；没有就必须选一个。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Input, Segmented, Select } from 'antd';
import { app } from '../../store/app';
import { modelLabel } from '../../store/real/format';
import { refreshBots } from '../../store/real/bots';
import { refreshProviders } from '../../store/real/providers';
import { BOT_VISIBILITY, modelPickOf, parseModelPick, type Bot } from '../../store/types';
import { BOT_AVATARS, DEFAULT_BOT_AVATAR } from '../../assets/avatars';
import { BotAvatar } from './BotAvatar';

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/** 后端没给模型名时显示的这个。 */
const DEFAULT_MODEL_NAME = '本地模型';

/** 表单里编辑的内容。isPublic 为真就是「团队」；model 是它背后那个模型的名字（只用来显示）；
 *  modelPick 是下拉里选中的是哪一个（'' = 跟着站点默认，否则是「供应商 id::模型名」）；avatar 是预设形象里的一个。 */
export interface BotFormValue {
  avatar: string;
  name: string;
  bio: string;
  persona: string;
  model: string;
  modelPick: string;
  isPublic: boolean;
}

/** 新建时的空白表单：模型先跟着站点默认（后端给的 model_name），还不知道就写「本地模型」。 */
export const emptyBotForm = (): BotFormValue => ({
  avatar: DEFAULT_BOT_AVATAR, name: '', bio: '', persona: '', model: app.get().modelName || DEFAULT_MODEL_NAME, modelPick: '', isPublic: false,
});

export const botFormOf = (bot?: Partial<Bot>): BotFormValue => ({
  avatar: bot?.avatar || DEFAULT_BOT_AVATAR,
  name: bot?.name ?? '',
  bio: bot?.bio ?? '',
  persona: bot?.persona ?? '',
  model: bot?.model || app.get().modelName || DEFAULT_MODEL_NAME,
  modelPick: bot?.providerId && bot?.modelId ? modelPickOf(bot.providerId, bot.modelId) : '',
  isPublic: !!bot?.isPublic,
});

/** 保存前整理一遍：去首尾空白，没选形象就用默认的。 */
export function normalizeBotForm(value: BotFormValue): Omit<Bot, 'id' | 'ownerId'> {
  return {
    avatar: value.avatar || DEFAULT_BOT_AVATAR,
    name: value.name.trim(),
    bio: value.bio.trim(),
    persona: value.persona.trim(),
    model: value.model || app.get().modelName || DEFAULT_MODEL_NAME,
    modelPick: value.modelPick,
    isPublic: value.isPublic,
  };
}

/** 隐私说明。创建者和非创建者看到的是同一句。 */
export const BOT_PRIVACY_NOTE = '你和它的对话只属于你自己；创建者看不到别人和它的私聊。';

/** 它在群里的样子。 */
export const BOT_GROUP_NOTE = '在群里被 @ 或被引用时，它会回应。';

interface Props {
  value: BotFormValue;
  onChange: (patch: Partial<BotFormValue>) => void;
  nameError?: string;
  /** 「模型」那一栏的错（站点没有默认模型却没选） */
  modelError?: string;
  /** 打开就把光标放进名字输入框（新建弹窗用） */
  autoFocusName?: boolean;
  /** 「重新选择」按下的时刻（每次都是一个新的数字）：滚到「模型」那一栏并把下拉打开 */
  repickModelAt?: number;
}

/**
 * 「模型」：能选的供应商和模型（管理员是全部，别人只有被共享的），外加一项「站点默认」。
 * 它正带着的模型已经不在能选的范围里了（比如那个供应商取消了共享）：也列进去一项，照旧显示它正在用的。
 */
function ModelField({ value, current, error, onChange, repickAt }: { value: string; current: string; error?: string; onChange: (pick: string) => void; repickAt?: number }) {
  const providers = app.use(s => s.providers);
  const hasDefault = app.use(s => s.hasDefaultModel);
  const modelName = app.use(s => s.modelName);
  const ref = useRef<React.ComponentRef<typeof Select>>(null);
  const [forcedOpen, setForcedOpen] = useState(false);

  // 每次画出来都对一遍供应商和名册：管理员刚添加（或者刚取消共享）的供应商、刚设的站点默认，
  // 已经登录着的别人不用刷新页面就选得到
  useEffect(() => {
    void refreshProviders();
    void refreshBots();
  }, []);

  useEffect(() => {
    if (!repickAt) return;
    ref.current?.nativeElement?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setForcedOpen(true);
  }, [repickAt]);

  const groups = useMemo(
    () =>
      providers
        .filter(p => p.models.length > 0)
        .map(p => ({ label: p.name, options: p.models.map(m => ({ value: modelPickOf(p.id, m.id), label: modelLabel(m) })) })),
    [providers],
  );
  const known = groups.some(g => g.options.some(o => o.value === value));
  const defaultName = modelName || DEFAULT_MODEL_NAME;
  const options = [
    ...(hasDefault ? [{ label: '站点', options: [{ value: '', label: `站点默认（${defaultName}）` }] }] : []),
    // 它带着的那个模型已经不在能选的范围里了（被移出名单、供应商取消了共享）：也列一项，照旧显示它正在用的。
    // 写它自己的模型名：这时后端给的 model_name 是「本地模型」（它现在一个能用的都没有），不是它原来那一个
    ...(value && !known ? [{ label: '正在用的', options: [{ value, label: parseModelPick(value)?.modelId || current || '正在用的模型' }] }] : []),
    ...groups,
  ];

  return (
    <>
      <Select
        ref={ref}
        className="cx-bot-model"
        data-shot="bot-model"
        aria-label="模型"
        status={error ? 'error' : undefined}
        value={value || undefined}
        placeholder={hasDefault ? `站点默认（${defaultName}）` : '选一个模型'}
        options={options}
        onChange={v => onChange(v ?? '')}
        showSearch
        optionFilterProp="label"
        popupMatchSelectWidth={false}
        open={forcedOpen ? true : undefined}
        onDropdownVisibleChange={open => {
          if (!open) setForcedOpen(false);
        }}
      />
      <div className="cx-field-desc" data-shot="bot-model-desc">
        {hasDefault ? `不选就用站点默认（${defaultName}）。地址和密钥由站点保管。` : '这个站点还没有默认模型，要选一个。地址和密钥由站点保管。'}
      </div>
      {error ? <div className="cx-field-error">{error}</div> : null}
    </>
  );
}

export function BotFormFields({ value, onChange, nameError, modelError, autoFocusName, repickModelAt }: Props) {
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

      {/* 它用哪个模型：从管理员配好的供应商里选一个，或者跟着站点默认。地址和密钥都在服务端，这里没有也不该有填它们的地方 */}
      <div className="cx-field">
        <span className="cx-field-label">模型<em>{app.get().hasDefaultModel ? '选填' : '必填'}</em></span>
        <ModelField value={value.modelPick} current={value.model} error={modelError} onChange={pick => set('modelPick', pick)} repickAt={repickModelAt} />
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

/** 建机器人 / 改机器人的时候「模型」那一栏选得对不对：站点没有默认模型就必须自己选一个。返回一句错，或者空。 */
export function botModelError(form: Omit<Bot, 'id' | 'ownerId'>): string {
  if (!app.get().hasDefaultModel && !parseModelPick(form.modelPick)) return '这个站点还没有默认模型，请选一个';
  return '';
}
