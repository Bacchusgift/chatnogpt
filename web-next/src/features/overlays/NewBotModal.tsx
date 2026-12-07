import { useEffect, useState } from 'react';
import { App as AntApp, Button, Modal } from 'antd';
import { app, saveBot } from '../../store/app';
import { ModalTitle, useModal } from '../ui/ModalTitle';
import { BotFormFields, botFormOf, botModelError, emptyBotForm, normalizeBotForm, type BotFormValue } from '../ui/BotFields';

/**
 * 新建机器人。只填名字就能用；默认是「私人」的，想让别人也用得到，再改成「团队」。
 * 模型：站点有默认模型时可以先不选；没有就必须选一个。
 */
export function NewBotModal() {
  const open = useModal('botNew');
  const draft = app.use(s => (s.modal?.kind === 'botNew' ? s.modal.draft : undefined));
  const { message } = AntApp.useApp();
  const [value, setValue] = useState<BotFormValue>(emptyBotForm);
  const [nameError, setNameError] = useState('');
  const [modelError, setModelError] = useState('');
  const [busy, setBusy] = useState(false);

  // 每次打开都从空白（或预填内容）开始
  useEffect(() => {
    if (!open) return;
    setValue(botFormOf(draft));
    setNameError('');
    setModelError('');
  }, [open, draft]);

  const close = () => app.set({ modal: null });

  const submit = async () => {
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
    setBusy(true);
    try {
      await saveBot(form);
      message.success('机器人已创建，它先跟你打了个招呼');
    } catch (e) {
      // 名字被占用之类的：后端给的那句话就是原因
      setNameError(e instanceof Error ? e.message : '没有创建成功，请稍后再试');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={close}
      title={<ModalTitle title="新建机器人" sub="填个名字就能用，其余都可以以后再改。" />}
      width={520}
      centered
      destroyOnHidden
      mask={{ blur: true }}
      className="cx-modal"
      data-shot="bot-modal"
      footer={
        <>
          <Button onClick={close}>取消</Button>
          <Button type="primary" loading={busy} onClick={() => void submit()}>创建机器人</Button>
        </>
      }
    >
      <BotFormFields
        value={value}
        onChange={patch => {
          setValue(v => ({ ...v, ...patch }));
          if (patch.name !== undefined) setNameError('');
          if (patch.modelPick !== undefined) setModelError('');
        }}
        nameError={nameError}
        modelError={modelError}
        autoFocusName
      />
    </Modal>
  );
}
