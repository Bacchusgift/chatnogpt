import { useEffect } from 'react';
import { App as AntApp, Drawer, Grid } from 'antd';
import { SidebarBody } from './features/sidebar/Sidebar';
import { ChatStage } from './features/chat/ChatStage';
import { AnnouncementBar } from './features/chat/AnnouncementBar';
import { Torch } from './features/chat/MessageParts';
import { Modals } from './features/overlays/Modals';
import { BotsPanel } from './features/pages/BotsPanel';
import { PluginsPanel } from './features/pages/PluginsPanel';
import { AuthPage } from './features/auth/AuthPage';
import { app, MODE } from './store/app';
import { bindToast } from './lib/toast';
import { CompatHost } from './compat/host';

/** 状态层、网络层里弹的轻提示（见 lib/toast）接到 antd 的 message 上。 */
function ToastBridge() {
  const { message } = AntApp.useApp();
  useEffect(() => {
    bindToast((kind, text) => {
      message[kind](text);
    });
  }, [message]);
  return null;
}

export function App() {
  const { message } = AntApp.useApp();
  const screens = Grid.useBreakpoint();
  const authed = app.use(s => s.authed);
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

  // 截图用：?toast=文字 直接弹一条轻提示（只有设计稿认这个参数）
  useEffect(() => {
    if (MODE !== 'demo') return;
    const text = new URLSearchParams(location.search).get('toast');
    if (text) message.success(text, 12);
  }, [message]);

  if (!authed) {
    return (
      <>
        <AuthPage />
        <ToastBridge />
      </>
    );
  }

  return (
    <div className="cx-viewport">
      {/* 管理员在后台开的公告：最上面一条安静的提示，可以关掉 */}
      <AnnouncementBar />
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
            styles={{ mask: { background: 'rgba(3,4,9,0.55)' }, body: { padding: 0 } }}
          >
            {/* 抽屉自己的一张壁纸：和底下页面那张铺得一样大、左缘对齐，所以看起来和桌面的侧栏一样是盖在深空壁纸上的玻璃，
                底下页面的气泡和文字不会透出来 */}
            <div className="cx-side-paper" aria-hidden />
            <SidebarBody inDrawer />
          </Drawer>
        ) : (
          <SidebarBody />
        )}

        <main className="cx-stage">
          {view === 'chat' ? <ChatStage isMobile={isMobile} /> : view === 'bots' ? <BotsPanel /> : <PluginsPanel />}
        </main>

        <Modals />
        {/* 插件门面：把 CNGP 装到 window 上，插件的面板、选本窗口、确认窗口的壳子（只在正式界面） */}
        {MODE === 'real' ? <CompatHost /> : null}
        <Torch />
        <ToastBridge />
      </div>
    </div>
  );
}
