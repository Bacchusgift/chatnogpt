import { useEffect, useState } from 'react';
import { App as AntApp, Button, Divider, Form, Input, Modal, Popconfirm, Segmented } from 'antd';
import { DeleteOutlined } from '@ant-design/icons';
import { app, deleteBot, saveBot } from '../../store/app';
import { ModalTitle, useModal } from '../ui/ModalTitle';

const BOT_EMOJIS = ['🤖', '🦊', '🐱', '🐼', '🦉', '🐸', '🐳', '🦋', '🌵', '🎓', '🧙', '🧪'];

/** 新建 / 编辑机器人。只填名字就能用，其余都是选填。 */
export function BotEditModal() {
  const isNew = useModal('botNew');
  const editingId = app.use(s => (s.modal?.kind === 'botEdit' ? s.modal.botId : ''));
  const bot = app.use(s => s.bots.find(b => b.id === editingId));
  const open = isNew || !!bot;
  const editing = !!bot && !isNew;
  const draft = app.use(s => (s.modal?.kind === 'botNew' ? s.modal.draft : undefined));
  const { message } = AntApp.useApp();

  const [emoji, setEmoji] = useState('');
  const [name, setName] = useState('');
  const [bio, setBio] = useState('');
  const [persona, setPersona] = useState('');
  const [scope, setScope] = useState<'private' | 'public'>('private');
  const [reply, setReply] = useState<'mention' | 'all'>('mention');
  const [nameError, setNameError] = useState('');

  // 每次打开都从机器人当前设置里读一遍
  useEffect(() => {
    if (!open) return;
    const from = editing ? bot : draft;
    setEmoji(from?.emoji ?? '');
    setName(from?.name ?? '');
    setBio(from?.bio ?? '');
    setPersona(from?.persona ?? '');
    setScope(from?.isPublic ? 'public' : 'private');
    setReply(from?.replyAll ? 'all' : 'mention');
    setNameError('');
  }, [open, bot, draft, editing]);

  const close = () => app.set({ modal: null });

  const submit = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setNameError('请先给机器人起个名字');
      return;
    }
    saveBot(
      { name: trimmed, emoji: emoji.trim() || '🤖', bio: bio.trim(), persona: persona.trim(), isPublic: scope === 'public', replyAll: reply === 'all' },
      bot?.id,
    );
    close();
    if (editing) message.success('已保存');
    else message.success('机器人已创建，它先跟你打了个招呼');
  };

  return (
    <Modal
      open={open}
      onCancel={close}
      title={editing ? <ModalTitle title="机器人设置" sub="改动立即生效。" /> : <ModalTitle title="新建机器人" sub="填个名字就能用，其余都可以以后再改。" />}
      width={520}
      centered
      destroyOnHidden
      mask={{ blur: true }}
      className="cx-modal"
      data-shot="bot-modal"
      footer={
        <div className="cx-modal-foot">
          {editing ? (
            <Popconfirm
              title="删除这个机器人？"
              description="它不再回应任何消息，聊天记录保留，名字可以重新使用。"
              okText="删除"
              okButtonProps={{ danger: true }}
              cancelText="取消"
              placement="topRight"
              onConfirm={() => {
                deleteBot(bot.id);
                message.success('机器人已删除');
              }}
            >
              <Button type="text" danger icon={<DeleteOutlined />}>删除机器人</Button>
            </Popconfirm>
          ) : (
            <span />
          )}
          <span className="cx-modal-foot-spacer" />
          <Button onClick={close}>{editing ? '完成' : '取消'}</Button>
          <Button type="primary" onClick={submit}>{editing ? '保存设置' : '创建机器人'}</Button>
        </div>
      }
    >
      <Form layout="vertical" className="cx-form" requiredMark={false}>
        <Form.Item label="名字" validateStatus={nameError ? 'error' : undefined} help={nameError || undefined} style={{ marginBottom: 8 }}>
          <div className="cx-bot-name-row">
            <Input
              className="cx-bot-emoji-field"
              maxLength={8}
              value={emoji}
              onChange={e => setEmoji(e.target.value)}
              placeholder="🤖"
              aria-label="图标"
            />
            <Input maxLength={30} value={name} onChange={e => { setName(e.target.value); setNameError(''); }} placeholder="名字（必填，全站唯一）" autoFocus={!editing} />
          </div>
        </Form.Item>
        <div className="cx-bot-emoji-row">
          {BOT_EMOJIS.map(e => (
            <button
              key={e}
              type="button"
              className={emoji === e ? 'cx-bot-emoji is-active' : 'cx-bot-emoji'}
              onClick={() => setEmoji(e)}
              aria-label={'图标 ' + e}
            >
              {e}
            </button>
          ))}
        </div>

        <Form.Item label="一句话介绍（选填）">
          <Input maxLength={60} showCount value={bio} onChange={e => setBio(e.target.value)} placeholder="显示在模型列表里，比如：海龟汤主持人" />
        </Form.Item>

        <Form.Item label="人设（选填）">
          <Input.TextArea
            rows={4}
            maxLength={2000}
            showCount
            value={persona}
            onChange={e => setPersona(e.target.value)}
            placeholder="它是谁、怎么说话……留空用默认性格"
          />
        </Form.Item>

        <Divider className="cx-form-divider" />

        <Form.Item label="谁可以使用" extra="「仅自己」的机器人别人看不到，也拉不进新群。">
          <Segmented<string>
            block
            value={scope}
            onChange={v => setScope(v as 'private' | 'public')}
            options={[{ label: '仅自己', value: 'private' }, { label: '所有人', value: 'public' }]}
          />
        </Form.Item>

        <Form.Item label="群里回应方式" extra="私聊里它每条都回；机器人之间不会互相回应。">
          <Segmented<string>
            block
            value={reply}
            onChange={v => setReply(v as 'mention' | 'all')}
            options={[{ label: '被 @ 或引用时才回', value: 'mention' }, { label: '每条都回', value: 'all' }]}
          />
        </Form.Item>
      </Form>
    </Modal>
  );
}
