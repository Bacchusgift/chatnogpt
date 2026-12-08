import { useEffect, useState } from 'react';
import { App as AntApp, Button, Divider, Input, Modal, Segmented, Slider, Switch, Tag } from 'antd';
import { DesktopOutlined, UndoOutlined } from '@ant-design/icons';
import {
  app, deleteConversation, isBotChat, renameConversation, setArchived, setEffort, type Effort,
} from '../../store/app';
import { ACCENTS, type AccentId } from '../../theme/tokens';
import { ModalTitle, useModal } from '../ui/ModalTitle';
import { signOut } from '../../store/real/session';
import { notifDeniedText, notifState, requestNotif, type NotifState } from '../../store/real/notify';
import { installState, onInstallChange, promptInstall, type InstallState } from '../../lib/install';
import { convName } from '../chat/display';
import { WallpaperSection } from '../settings/WallpaperSection';

/** 修改会话标题：只影响自己看到的标题。 */
export function RenameModal() {
  const open = useModal('rename');
  const convId = app.use(s => (s.modal?.kind === 'rename' ? s.modal.convId : ''));
  const conv = app.use(s => s.convs.find(c => c.id === convId));
  const [value, setValue] = useState('');

  // 打开的时候（开着的时候换了会话也算）把现在的名字带进来。只认打开和会话 id：
  // 会话列表每几秒刷新一次，每次都是新的会话对象，跟着它走会把正在改的名字冲掉
  useEffect(() => {
    if (!open) return;
    const current = app.get().convs.find(c => c.id === convId);
    if (current) setValue(convName(current, app.get().bots));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, convId]);

  const save = () => {
    const next = value.trim();
    if (!next || !conv) return;
    // 没保存成功（网络、服务端拒绝）时窗口不关，错误已经提示过了
    void renameConversation(conv.id, next);
  };

  return (
    <Modal
      open={open && !!conv}
      onCancel={() => app.set({ modal: null })}
      title={<ModalTitle title="修改会话标题" sub="标题只有你自己看得到。" />}
      width={440}
      centered
      destroyOnHidden
      mask={{ blur: true }}
      className="cx-modal"
      data-shot="rename"
      footer={
        <>
          <Button onClick={() => app.set({ modal: null })}>取消</Button>
          <Button type="primary" disabled={!value.trim()} onClick={save}>保存标题</Button>
        </>
      }
    >
      <Input
        autoFocus
        size="large"
        maxLength={60}
        value={value}
        onChange={e => setValue(e.target.value)}
        onFocus={e => e.target.select()}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) save();
        }}
      />
    </Modal>
  );
}

/** 删除会话 / 退出群聊 / 退出登录：都用 antd 的确认框。 */
export function ConfirmHost() {
  const kind = app.use(s => s.modal?.kind ?? null);
  const convId = app.use(s => (s.modal && 'convId' in s.modal ? s.modal.convId : ''));
  const { modal, message } = AntApp.useApp();

  useEffect(() => {
    if (kind !== 'delete' && kind !== 'logout') return;
    const s = app.get();
    const conv = s.convs.find(c => c.id === convId);
    const isRoom = conv?.kind === 'room';
    const name = convName(conv, s.bots);
    const instance = modal.confirm({
      title: kind === 'logout' ? '退出登录？' : isRoom ? '退出群聊' : '删除会话',
      content:
        kind === 'logout'
          ? '退出后，这个浏览器里的登录状态会清除；已建立的连接在断开前仍然有效。'
          : isRoom
            ? `退出「${name}」后，将不再收到该群消息；需要重新被邀请才能进入。`
            : isBotChat(conv)
              ? `删除「${name}」只影响你自己的列表，下次打开它会重新开始一段对话。确定删除？`
              : `删除「${name}」只影响你自己的列表，${conv?.peerId ? '对方仍保留对话。' : ''}确定删除？`,
      okText: kind === 'logout' ? '退出' : isRoom ? '退出' : '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      centered: true,
      onOk: async () => {
        if (kind === 'logout') {
          await signOut(true);
          return;
        }
        const res = await deleteConversation(convId);
        if (res.ok) message.success(isRoom ? '已退出群聊' : '会话已删除');
      },
      afterClose: () => app.set({ modal: null }),
    });
    return () => instance.destroy();
  }, [kind, convId]);

  return null;
}

/** 「模型供应商」那一行下面的小字：有几句供应商、站点有没有默认模型。 */
function providersDesc(count: number, hasDefaultModel: boolean) {
  if (!count) return '还没有配置。添加一个 OpenAI 兼容的接口，机器人就有模型可用';
  return `${count} 个供应商；${hasDefaultModel ? '站点已经有默认模型' : '站点还没有默认模型，建机器人时要自己选'}`;
}

/** 个人设置：系统通知、提示音、思考伪装、模型供应商（只有管理员）、归档列表、安装到桌面。 */
export function SettingsModal() {
  const open = useModal('settings');
  const isAdmin = app.use(s => s.isAdmin);
  const providers = app.use(s => s.providers);
  const hasDefaultModel = app.use(s => s.hasDefaultModel);
  const { message } = AntApp.useApp();
  const sound = app.use(s => s.sound);
  const effort = app.use(s => s.effort);
  const revealOpacity = app.use(s => s.revealOpacity);
  const accent = app.use(s => s.accent);
  const convs = app.use(s => s.convs);
  const archived = convs.filter(c => c.archived);
  // 系统通知现在是什么状态：给浏览器要过权限以后会变，所以记在组件里
  const [notif, setNotif] = useState<NotifState>(() => notifState());
  const notifDesc =
    notif === 'granted'
      ? '已开启。不在窗口前时来的消息会提醒你，通知里只写「你有一条新消息」。'
      : notif === 'denied'
        ? notifDeniedText()
        : notif === 'unsupported'
          ? '当前浏览器不支持系统通知'
          : '还没开启。开启以后，不在窗口前时来的消息会提醒你。';
  const enableNotif = async () => {
    const res = await requestNotif();
    setNotif(notifState());
    if (res.ok) {
      app.set({ notifBanner: false });
      message.success('系统通知已开启');
    } else {
      message.warning(res.text ?? notifDeniedText());
    }
  };
  // 安装到桌面：什么时候给安装提示由浏览器说了算，给了才能装
  const [install, setInstall] = useState<InstallState>(() => installState());
  useEffect(() => onInstallChange(() => setInstall(installState())), []);
  const installDesc =
    install === 'ready'
      ? '装成一个独立窗口，从桌面直接打开，不用先开浏览器'
      : install === 'ios'
        ? '在 Safari 里点「分享」，再点「添加到主屏幕」'
        : install === 'none'
          ? '浏览器给出安装提示以后才能装（Chrome、Edge 地址栏右边那一枚图标）'
          : '';
  const doInstall = async () => {
    const outcome = await promptInstall();
    setInstall(installState());
    if (outcome === 'accepted') message.success('已安装到桌面');
  };

  return (
    <Modal
      open={open}
      onCancel={() => app.set({ modal: null })}
      title={<ModalTitle title="个人设置" sub="设置按账号保存在本机。" />}
      width={520}
      centered
      footer={null}
      mask={{ blur: true }}
      className="cx-modal"
    >
      <div className="cx-settings">
        <div className="cx-setting-row" data-shot="setting-notif">
          <span className="cx-setting-main">
            <span className="cx-setting-name">系统通知</span>
            <span className="cx-setting-desc">{notifDesc}</span>
          </span>
          {notif === 'granted' ? (
            <Tag variant="filled" className="cx-mini-tag">已开启</Tag>
          ) : notif === 'default' ? (
            <Button onClick={() => void enableNotif()} data-shot="setting-notif-enable">开启</Button>
          ) : null}
        </div>
        <div className="cx-setting-row" data-shot="setting-sound">
          <span className="cx-setting-main">
            <span className="cx-setting-name">新消息提示音</span>
            <span className="cx-setting-desc">收到消息时响一声，可以在「思考强度」菜单里随时关掉</span>
          </span>
          <Switch checked={sound} onChange={v => app.set({ sound: v })} />
        </div>
        <div className="cx-setting-row" data-shot="setting-effort">
          <span className="cx-setting-main">
            <span className="cx-setting-name">思考伪装</span>
            <span className="cx-setting-desc">最高档下对话显示为技术文稿，鼠标移上去用圆孔看原文</span>
          </span>
          <Segmented<string>
            value={effort}
            onChange={v => setEffort(v as Effort)}
            options={[{ label: '关闭', value: 'off' }, { label: '最高', value: 'max' }]}
          />
        </div>
        {effort === 'max' ? (
          <div className="cx-setting-row is-inner">
            <span className="cx-setting-name">透视范围可见度</span>
            <Slider min={0} max={100} step={5} value={revealOpacity} onChange={v => app.set({ revealOpacity: v })} tooltip={{ open: false }} className="cx-setting-slider" />
            <span className="cngp-tabular cx-setting-value">{revealOpacity}%</span>
          </div>
        ) : null}

        <Divider className="cx-form-divider" />

        <div className="cx-setting-row">
          <span className="cx-setting-main">
            <span className="cx-setting-name">强调色</span>
            <span className="cx-setting-desc">电蓝（默认）或紫：自己的气泡、发送键、未读点跟着变</span>
          </span>
          <Segmented<string>
            value={accent}
            onChange={v => app.set({ accent: v as AccentId })}
            options={(Object.keys(ACCENTS) as AccentId[]).map(id => ({ label: ACCENTS[id].label, value: id }))}
          />
        </div>

        <Divider className="cx-form-divider" />

        {/* 壁纸：内置几套 + 自己上传（存 IndexedDB，不传服务器）；登录页和桌面端也跟着换 */}
        <WallpaperSection />

        {/* 模型供应商：只有管理员看得到。普通用户那边连这一行都没有（更不会引导谁去配置） */}
        {isAdmin ? (
          <>
            <Divider className="cx-form-divider" />
            <div className="cx-setting-row" data-shot="setting-providers">
              <span className="cx-setting-main">
                <span className="cx-setting-name">模型供应商</span>
                <span className="cx-setting-desc" data-shot="setting-providers-desc">{providersDesc(providers.length, hasDefaultModel)}</span>
              </span>
              <Button onClick={() => app.set({ modal: { kind: 'providers' } })} data-shot="setting-providers-open">管理</Button>
            </div>
          </>
        ) : null}

        <Divider className="cx-form-divider" />

        <div className="cx-setting-row" data-shot="setting-install">
          <span className="cx-setting-main">
            <span className="cx-setting-name">{install === 'app' ? '已经是独立的应用' : '安装到桌面'}</span>
            <span className="cx-setting-desc">
              {install === 'app' ? '桌面端，或者已经从浏览器装过了' : installDesc}
            </span>
          </span>
          {install === 'ready' ? (
            <Button icon={<DesktopOutlined />} onClick={() => void doInstall()} data-shot="setting-install-btn">
              安装应用
            </Button>
          ) : null}
        </div>

        <Divider className="cx-form-divider" />
        <div className="cx-setting-row" data-shot="setting-about">
          <span className="cx-setting-main">
            <span className="cx-setting-name">关于</span>
            <span className="cx-setting-desc">ChatNoGPT v{__APP_VERSION__}。自己部署的 AI 助手。</span>
          </span>
        </div>

        {archived.length ? (
          <>
            <Divider className="cx-form-divider" />
            <div className="cx-label">归档的会话 <span className="cngp-tabular">{archived.length}</span>（30 天后自动清理）</div>
            <div className="cx-archive-list">
              {archived.map(c => (
                <div className="cx-archive-row" key={c.id}>
                  <span className="cx-archive-name cngp-ellipsis">
                    {convName(c, app.get().bots)}
                    {c.peerBotDeleted ? <Tag variant="filled" className="cx-mini-tag is-muted">已删除</Tag> : null}
                  </span>
                  <Button size="small" icon={<UndoOutlined />} onClick={() => setArchived(c.id, false)}>恢复</Button>
                </div>
              ))}
            </div>
          </>
        ) : null}
      </div>
    </Modal>
  );
}
