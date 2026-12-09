/**
 * 插件门面的 React 那一半：右侧抽屉的壳子、选本窗口，以及把它们接到 CNGP 上的桥。
 *
 * 插件画的东西 React 不管：抽屉正文、选本窗口的正文都是一块不受 React 管理的 DOM。
 * 插件登记了什么（标题、render），到 cngp.ts 里取；这里只管壳子和「什么时候该重画一遍」。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { App as AntApp, Button, Drawer, Modal, Tooltip } from 'antd';
import { CloseOutlined, ReloadOutlined } from '@ant-design/icons';
import { app } from '../store/app';
import { bindConfirm, closePanel, context, installCngp, panelSpecOf, refreshPanel, type Picker } from './cngp';

/** 插件登记了面板的会话：右侧那块抽屉。 */
export function PluginDrawer({ isMobile }: { isMobile: boolean }) {
  const panel = app.use(s => s.pluginPanel);
  const open = app.use(s => s.drawerOpen);
  const [body, setBody] = useState<HTMLDivElement | null>(null);

  // 抽屉开着的时候才画。panel.version 每变一次（插件又登记了一遍、或者调了 refresh()）就重画一遍
  useEffect(() => {
    if (!body || !panel || !open) return;
    const spec = panelSpecOf(panel.convId);
    body.replaceChildren();
    if (!spec?.render) return;
    try {
      spec.render(body, context());
    } catch {
      // 插件画错了不影响聊天（和旧版一样吞掉）
    }
  }, [body, panel, open]);

  return (
    <Drawer
      open={!!panel && open}
      getContainer={false}
      mask={isMobile ? { blur: true } : false}
      push={false}
      placement="right"
      size={isMobile ? '100%' : 340}
      onClose={closePanel}
      closable={false}
      rootClassName="cx-plugin-drawer"
      classNames={{ header: 'cx-drawer-head', body: 'cx-drawer-body' }}
      styles={{ mask: { background: 'rgba(8,8,7,0.5)' } }}
      title={<span className="cx-drawer-title">{panel?.title ?? '面板'}</span>}
      extra={
        // 收起按钮固定在这一行最右边（机主要求）：左边是标题，插件自己的操作按钮（如海龟汤的刷新）排在它左边
        <span className="cx-drawer-extra">
          <Tooltip title="刷新面板">
            <Button type="text" size="small" shape="circle" icon={<ReloadOutlined />} aria-label="刷新面板" onClick={refreshPanel} />
          </Tooltip>
          <Tooltip title="收起插件面板">
            <Button type="text" size="small" shape="circle" className="cx-drawer-close" icon={<CloseOutlined />} aria-label="收起插件面板" onClick={closePanel} />
          </Tooltip>
        </span>
      }
    >
      <div ref={setBody} className="cx-plugin-body" data-shot="plugin-panel" />
    </Drawer>
  );
}

interface PickerItem extends Picker {
  id: number;
  title: string;
}

let pickerSeq = 0;

/** 把插件手里那两个节点（正文、取消按钮）放进 React 管的这一块地方。只放一次。 */
function Adopt({ nodes }: { nodes: HTMLElement[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    for (const node of nodes) if (node.parentNode !== el) el.appendChild(node);
  }, [nodes]);
  // cx-picker-body：旧界面 .picker-panel 的那一块，选本窗口的旧样式只在它下面生效（plugin-surface.css）
  return <div ref={ref} className="cx-picker-body" />;
}

/**
 * 桥：把 CNGP 装到 window 上，确认窗口接到 antd，选本窗口按旧版 openPicker 的样子给插件三个东西。
 * 只在正式界面、登录以后挂一个。
 */
export function CompatHost() {
  const { modal } = AntApp.useApp();
  const [pickers, setPickers] = useState<PickerItem[]>([]);

  useEffect(() => {
    bindConfirm(opts => {
      modal.confirm({
        title: opts.title,
        content: opts.body,
        okText: opts.okText,
        okButtonProps: opts.danger ? { danger: true } : undefined,
        cancelText: '取消',
        onOk: opts.onOk,
      });
    });
  }, [modal]);

  // 插件拿到手的 panel 是一块还没挂到页面上的节点：它先往里画，React 这边随后把这块节点放进窗口。
  // 和旧版的顺序一样，插件不用等
  const openPicker = useCallback((title: string): Picker => {
    const id = ++pickerSeq;
    const panel = document.createElement('div');
    panel.className = 'cx-picker-panel';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cx-picker-cancel';
    cancel.textContent = '取消';
    const close = () => setPickers(list => list.filter(p => p.id !== id));
    cancel.onclick = close;
    setPickers(list => [...list, { id, title, panel, cancel, close }]);
    return { panel, cancel, close };
  }, []);

  useEffect(() => {
    installCngp(openPicker);
  }, [openPicker]);

  return (
    <>
      {pickers.map(p => (
        <Modal
          key={p.id}
          open
          title={p.title}
          footer={null}
          width={420}
          onCancel={p.close}
          className="cx-picker"
          styles={{ body: { maxHeight: '60vh', overflowY: 'auto' } }}
          data-shot="plugin-picker"
        >
          <Adopt nodes={[p.panel, p.cancel]} />
        </Modal>
      ))}
    </>
  );
}
