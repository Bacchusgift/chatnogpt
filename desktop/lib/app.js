'use strict';

// 桌面壳的整体流程：单实例、托盘、主窗口、启动画面、页面里的桥。
// 入口 main.js 只调用这里的 boot()。

const { app, ipcMain, nativeTheme } = require('electron');
const { EventEmitter } = require('events');
const path = require('path');
const { BRAND, DEFAULT_URL, FONT_STACK, WINDOWS_APP_ID, paths, resolveURL } = require('./config');
const { resolveShell } = require('./platform');
const { applyShell, createMainWindow } = require('./main-window');
const { splashPageURL } = require('./pages');
const { showSplash } = require('./splash');
const { attachLoader } = require('./loader');
const { createIndicator } = require('./unread');
const { createTray } = require('./tray');

function normalizeURL(input) {
  try {
    const parsed = new URL(input);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
  } catch { /* 地址不合法时退回线上地址 */ }
  return DEFAULT_URL;
}

// 启动桌面壳。返回值是给托盘回调和验收脚本用的句柄；没拿到单实例锁（已经开着一个）时返回 null。
function boot({ url = resolveURL(), material = process.env.CHATNOGPT_MATERIAL || '' } = {}) {
  // 应用只有深色主题，外观不跟随系统。必须在建任何窗口之前设置：
  // macOS 上 Electron 会把 NSApp.appearance 固定成 darkAqua（themeSource = system 时置回 nil、跟随系统），
  // vibrancy 材质跟着窗口的 effectiveAppearance 走——不固定的话，系统外观是浅色时毛玻璃就取了白底（1.2.0 的毛病）；
  // Windows 上同一件事走 DWM 的深色标记（DWMWA_USE_IMMERSIVE_DARK_MODE 跟着 shouldUseDarkColors 走），亚克力同理。
  // 页面里的 prefers-color-scheme 也从这里恒定为 dark。
  nativeTheme.themeSource = 'dark';
  const appURL = normalizeURL(url);
  const origin = new URL(appURL).origin;
  // Windows 上用多尺寸的 ico，任务栏和各种缩放比例下都取到合适的那一张
  const icon = process.platform === 'win32' ? path.join(paths.icons, '..', 'icon.ico') : path.join(paths.icons, 'icon-256.png');
  const events = new EventEmitter();
  const pageVars = { brand: BRAND, font: FONT_STACK };

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return null;
  }

  const state = { win: null, loader: null, splash: null, splashCovering: false, tray: null, quitting: false };
  // 通知横幅上要显示“ChatNoGPT”和它的图标，靠的是这个标识（见 config.js）
  if (process.platform === 'win32') app.setAppUserModelId(WINDOWS_APP_ID);
  const indicator = createIndicator();
  const currentShell = () => resolveShell({ reducedTransparency: nativeTheme.prefersReducedTransparency, override: material });
  let shell = currentShell();

  // ---- 启动画面 ----
  function dismissSplash({ handOff }) {
    const splash = state.splash;
    state.splash = null;
    state.splashCovering = false;
    if (!splash || splash.isDestroyed()) return;
    const win = state.win;
    // 用户在加载期间拖动、缩放、最小化或最大化过启动画面，主窗口接着用同样的位置和状态
    if (handOff && win && !win.isDestroyed()) {
      if (splash.isMaximized()) win.maximize();
      else win.setBounds(splash.getBounds());
      if (splash.isMinimized()) win.minimize();
    }
    splash.destroy();
  }

  function coverWithSplash() {
    // 主窗口最大化时盖不整齐，缩在托盘里时没必要盖，这两种情况直接加载
    const win = state.win;
    if (!win || win.isDestroyed() || win.isMaximized() || !win.isVisible()) return;
    dismissSplash({ handOff: false });
    state.splashCovering = true;
    state.splash = showSplash({
      bounds: win.getBounds(),
      shell,
      brand: BRAND,
      icon,
      pageURL: splashPageURL(pageVars),
      covering: true,
      onUserClose: hideToTray,
    });
  }

  // ---- 主窗口 ----
  function ensureMainWindow() {
    if (state.win && !state.win.isDestroyed()) return state.win;
    const win = createMainWindow({ url: appURL, shell, brand: BRAND, preload: paths.preload, icon });
    state.win = win;
    indicator.attachWindow(win);
    // 页面换了（重新加载、跳到别的页面）以后，之前的未读状态就不作数了，等新页面自己再报
    win.webContents.on('did-start-navigation', event => {
      if (event.isMainFrame && !event.isSameDocument) indicator.resetForNavigation();
    });
    // 关闭窗口 = 缩到托盘，后台继续收消息；真正退出走托盘菜单
    win.on('close', event => {
      if (state.quitting) return;
      event.preventDefault();
      hideToTray();
    });
    win.on('closed', () => {
      if (state.win === win) state.win = null;
    });
    state.loader = attachLoader({
      win,
      appURL,
      pageVars,
      events,
      showCover: coverWithSplash,
      hideSplash: () => dismissSplash({ handOff: !state.splashCovering }),
    });
    return win;
  }

  function openMainWindow() {
    const win = ensureMainWindow();
    state.splashCovering = false;
    state.splash = showSplash({
      bounds: win.getBounds(),
      shell,
      brand: BRAND,
      icon,
      pageURL: splashPageURL(pageVars),
      covering: false,
      // 加载还没完成就点了关闭：这时用户看到的就是这一个窗口，关掉它等于退出
      onUserClose: quit,
    });
    state.loader.start();
    return win;
  }

  function hideToTray() {
    dismissSplash({ handOff: false });
    if (state.win && !state.win.isDestroyed()) state.win.hide();
  }

  function quit() {
    state.quitting = true;
    app.quit();
  }

  // 把窗口摆到用户面前：托盘、再次启动、点了通知、（macOS）点了程序坞图标都走这里
  function reveal() {
    // 启动画面还在：把启动画面提到前面即可，主窗口加载完会自己接上
    if (state.splash && !state.splashCovering) {
      state.splash.show();
      state.splash.focus();
      return;
    }
    // 窗口没了（正常情况下不会发生）：重新开一个，加载完会自己显示出来
    if (!state.win || state.win.isDestroyed()) {
      openMainWindow();
      return;
    }
    const win = state.win;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    // Windows 只让“用户刚刚操作过”的程序拿到前台。点了系统通知再回来时不一定算数，
    // 窗口虽然显示出来了，却可能压在别的窗口后面。所以临时置顶一次把它提到最前面，随即取消置顶。
    // 要用 screen-saver 这一档：默认的 floating 在后台进程里并不生效，反而会把窗口压得更低。
    if (process.platform === 'win32' && !win.isAlwaysOnTop()) {
      win.setAlwaysOnTop(true, 'screen-saver');
      win.setAlwaysOnTop(false);
    }
  }

  // ---- 页面通过桥发来的消息，只认配置站点主框架发来的 ----
  const fromAppPage = event => {
    if (!state.win || event.sender !== state.win.webContents) return false;
    const frame = event.senderFrame;
    if (!frame || frame.parent) return false;
    try { return new URL(frame.url).origin === origin; } catch { return false; }
  };

  ipcMain.on('chatnogpt:set-unread', (event, hasUnread) => {
    if (!fromAppPage(event)) return;
    indicator.fromPage(hasUnread);
    events.emit('unread', indicator.value);
  });

  // 页面里的系统通知被点击：先把窗口显示到最前，再告诉页面
  ipcMain.on('chatnogpt:notification-clicked', (event, info) => {
    if (!fromAppPage(event)) return;
    events.emit('notification:clicked', info || {});
    reveal();
    if (state.win && !state.win.isDestroyed()) state.win.webContents.send('chatnogpt:notification-click', info || {});
  });

  // ---- 生命周期 ----
  nativeTheme.on('updated', () => {
    const next = currentShell();
    if (next.material === shell.material) return;
    shell = next;
    applyShell(state.win, shell, BRAND);
    events.emit('shell', { ...shell });
  });

  app.on('second-instance', reveal);
  app.on('activate', reveal);
  // 窗口关掉（其实是缩到托盘）以后程序继续留着，托盘图标还在
  app.on('window-all-closed', () => {});
  app.on('before-quit', () => {
    state.quitting = true;
    dismissSplash({ handOff: false });
  });

  app.whenReady().then(() => {
    state.tray = createTray({ brand: BRAND, onShow: reveal, onQuit: quit });
    indicator.attachTray(state.tray);
    openMainWindow();
  });

  return {
    appURL,
    events,
    shell: () => ({ ...shell }),
    get unread() { return indicator.value; },
    get window() { return state.win && !state.win.isDestroyed() ? state.win : null; },
    get splash() { return state.splash && !state.splash.isDestroyed() ? state.splash : null; },
    get tray() { return state.tray; },
    reveal,
  };
}

module.exports = { boot, normalizeURL };
