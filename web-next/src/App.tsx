import { useEffect } from 'react';
import { App as AntApp, Drawer, Grid } from 'antd';
import { SidebarBody } from './features/sidebar/Sidebar';
import { ChatStage } from './features/chat/ChatStage';
import { Torch } from './features/chat/MessageParts';
import { Modals } from './features/overlays/Modals';
import { BotsPanel } from './features/pages/BotsPanel';
import { PluginsPanel } from './features/pages/PluginsPanel';
import { app } from './store/app';

export function App() {
  const { message } = AntApp.useApp();
  const screens = Grid.useBreakpoint();
  // 断点还没量出来之前先按桌面渲染，避免首帧闪一下手机布局
  const isMobile = Object.keys(screens).length > 0 && !screens.md;
  const view = app.use(s => s.view);
  const mobileSidebar = app.use(s => s.mobileSidebar);

  // 快捷键：⌘P / Ctrl+P 搜索消息（沿用旧版的键位）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        app.set({ modal: { kind: 'search', scope: 'all' }, mobileSidebar: false });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // 截图用：?toast=文字 直接弹一条轻提示
  useEffect(() => {
    const text = new URLSearchParams(location.search).get('toast');
    if (text) message.success(text, 12);
  }, [message]);

  return (
    <div className="cx-shell">
      {/* 最底下那张深空壁纸：侧栏和聊天区都是盖在它上面的半透明的面 */}
      <div className="cx-wallpaper" aria-hidden />
      {isMobile ? (
        <Drawer
          open={mobileSidebar}
          onClose={() => app.set({ mobileSidebar: false })}
          placement="left"
          size={304}
          mask={{ blur: true }}
          closable={false}
          rootClassName="cx-side-drawer"
          styles={{ mask: { background: 'rgba(3,4,9,0.4)' }, body: { padding: 0 } }}
        >
          <SidebarBody inDrawer />
        </Drawer>
      ) : (
        <SidebarBody />
      )}

      <main className="cx-stage">
        {view === 'chat' ? <ChatStage isMobile={isMobile} /> : view === 'bots' ? <BotsPanel /> : <PluginsPanel />}
      </main>

      <Modals />
      <Torch />
    </div>
  );
}
