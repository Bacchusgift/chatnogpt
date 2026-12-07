import { useEffect, useMemo, useState } from 'react';
import { App as AntApp, Button, Form, Input, Modal, Segmented, Select, Tag } from 'antd';
import { app, createRoom, MODE } from '../../store/app';
import { candidatesOf } from '../../store/real/directory';
import { ModalTitle, useModal } from '../ui/ModalTitle';
import { PersonAvatar } from '../ui/PersonAvatar';
import { BotTag } from '../ui/BotTag';

interface Candidate {
  id: string;
  name: string;
  sub: string;
  isBot: boolean;
}

/** 已选中的成员：value 是 id（手敲的则是名字本身），label 是标签上显示的名字。 */
interface Picked {
  value: string;
  label: string;
}

/** 创建群聊室：起名、搜人邀请、选对话模式（插件贡献的模式也在里面）。 */
export function CreateRoomModal() {
  const open = useModal('createRoom');
  const draft = app.use(s => (s.modal?.kind === 'createRoom' ? s.modal.draft : undefined));
  const { message } = AntApp.useApp();
  const bots = app.use(s => s.bots);
  const people = app.use(s => s.people);
  const models = app.use(s => s.models);
  const plugins = app.use(s => s.plugins);
  const meId = app.use(s => s.me.id);
  const [title, setTitle] = useState('');
  const [invite, setInvite] = useState<Picked[]>([]);
  const [mode, setMode] = useState('');
  const [search, setSearch] = useState('');
  const [dropOpen, setDropOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const candidates: Candidate[] = useMemo(
    () => candidatesOf(people, models, bots, meId).map(c => ({ id: c.id, name: c.name, sub: c.sub, isBot: c.isBot })),
    [people, models, bots, meId],
  );
  // 对话模式：「普通对话」加上启用着的插件贡献的那几种（目录里带 room_modes 的）。一种都没有时这一项不显示。
  // 标着「升级中」的插件（小说阅读）在新界面里不加载，它的模式也不给
  const modes = useMemo(
    () => [{ id: '', label: '普通对话' }, ...plugins.filter(p => p.enabled && !p.upgrading).flatMap(p => p.modes ?? [])],
    [plugins],
  );
  const nameOf = (value: string) => candidates.find(c => c.id === value)?.name ?? value;
  const chosen = invite.map(i => i.value);
  const needle = search.trim().toLowerCase();
  // 下拉里只列还没选的；已经在标签里的不再出现
  const options = candidates
    .filter(c => !chosen.includes(c.id) && (!needle || c.name.toLowerCase().includes(needle) || c.sub.toLowerCase().includes(needle)))
    .map(c => ({ value: c.id, label: c.name, candidate: c }));

  // 打开时把预填内容带进来（平时没有）
  useEffect(() => {
    if (!open) return;
    setTitle(draft?.title ?? '');
    setInvite((draft?.invite ?? []).map(value => ({ value, label: nameOf(value) })));
    setMode(draft?.mode ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, draft]);

  const close = () => app.set({ modal: null });

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      // 手敲回车加进来、但没对上任何成员的名字，会被原样带过去
      const resolved = chosen.map(v => candidates.find(c => c.id === v || c.name === v)?.id ?? v);
      const id = await createRoom({ title, invite: resolved, mode });
      if (!id) return;
      // 对不上人的名字：正式数据里服务端会报，设计稿里在这里报
      const missing = MODE === 'demo' ? resolved.filter((x, i) => x === chosen[i] && !candidates.some(c => c.name === x)) : [];
      if (missing.length) message.warning('未找到成员：' + missing.join('、'));
      else if (mode === 'turtle-soup') message.info('已进入海龟汤房间：在右侧面板选一个故事本开局');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={close}
      title={<ModalTitle title="创建群聊室" sub="邀请成员一起聊天，或开启插件玩法。" />}
      width={580}
      centered
      destroyOnHidden
      mask={{ blur: true }}
      className="cx-modal"
      data-shot="create-room"
      footer={
        <>
          <Button onClick={close}>取消</Button>
          <Button type="primary" loading={busy} onClick={() => void submit()}>创建房间</Button>
        </>
      }
    >
      <Form layout="vertical" className="cx-form" requiredMark={false}>
        <Form.Item label="房间名称">
          <Input size="large" maxLength={60} placeholder="给这个群起个名字" value={title} onChange={e => setTitle(e.target.value)} autoFocus />
        </Form.Item>

        <Form.Item label="邀请成员" extra="也可以留空，稍后再邀请。">
          <div data-shot="invite">
            <Select
              mode="tags"
              labelInValue
              className="cx-invite"
              value={invite}
              onChange={(vals: { value: string; label?: React.ReactNode }[]) => {
                // 手敲进来、正好是某个成员名字的那一项，和这个成员是同一个人：只留先选的那个
                const seen = new Set<string>();
                const next: Picked[] = [];
                for (const v of vals) {
                  const key = candidates.find(c => c.id === v.value || c.name === v.value)?.id ?? v.value;
                  if (seen.has(key)) continue;
                  seen.add(key);
                  next.push({ value: v.value, label: String(v.label ?? nameOf(v.value)) });
                }
                setInvite(next);
                setSearch('');
              }}
              options={options}
              open={dropOpen && options.length > 0}
              onFocus={() => setDropOpen(true)}
              onBlur={() => setDropOpen(false)}
              onSearch={setSearch}
              searchValue={search}
              filterOption={false}
              optionFilterProp={['value', 'label']}
              // 敲的就是某个成员的名字时，不再多给一项「回车添加「某某」」（那是个对不上人的名字）；其余时候真人排在前面，回车选中的是人
              filterSort={(a, b) => Number(!a.candidate) - Number(!b.candidate)}
              notFoundContent={null}
              suffix={null}
              placeholder="搜索模型名或机器人，回车确认"
              tokenSeparators={[',', '，']}
              tagRender={({ value, closable, onClose }) => (
                <Tag variant="filled" closable={closable} onClose={onClose} className="cx-invite-chip">
                  <PersonAvatar id={String(value)} size={16} />
                  {nameOf(String(value))}
                </Tag>
              )}
              optionRender={opt => {
                // 手敲的文字在 tags 模式下也会经过这里，那时还没有对应的候选
                const c = (opt.data as { candidate?: Candidate }).candidate;
                // tags 模式下，手敲的文字会作为一个「新名字」出现在候选里
                if (!c) return opt.value === search ? <span className="cx-opt-raw">回车添加「{opt.label}」</span> : opt.label;
                return (
                  <div className="cx-opt">
                    <PersonAvatar id={c.id} />
                    <span className="cx-opt-main">
                      <span className="cx-opt-name">
                        {c.name}
                        {c.isBot ? <BotTag bot={bots.find(b => b.id === c.id)} withTip={false} /> : null}
                      </span>
                      {c.sub ? <span className="cx-opt-sub cngp-ellipsis">{c.sub}</span> : null}
                    </span>
                  </div>
                );
              }}
            />
          </div>
        </Form.Item>

        {modes.length > 1 ? (
          <Form.Item label="对话模式" style={{ marginBottom: 0 }}>
            <Segmented<string> block className="cx-modes" value={mode} onChange={value => setMode(value)} options={modes.map(m => ({ label: m.label, value: m.id }))} />
          </Form.Item>
        ) : null}
      </Form>
    </Modal>
  );
}
