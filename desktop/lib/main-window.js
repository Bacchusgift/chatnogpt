'use strict';

// 主窗口：外观（不要系统标题栏，但保留系统按钮）和导航规则（只停在配置站点上）。

const { BrowserWindow, shell } = require('electron');
const { installLegacySiteCompat } = require('./legacy-site');

const sameOrigin = (origin, url) => {
  try { return new URL(url).origin === origin; } catch { return false; }
};

// 有系统材质时窗口底色是全透明：网页画成透明的地方直接透出系统材质；
// 没有材质时用界面的底色，不然透明的地方会是一块黑。
function baseColor(shell, brand) {
  return shell.material === 'none' ? brand.bg : '#00000000';
}

// 窗口外观里和平台有关的部分。启动画面和主窗口共用，这样两边看起来是同一个窗口。
function windowChrome(shell, brand) {
  if (process.platform === 'darwin') {
    // 红绿灯留在左上角，网页的顶栏给它让出位置
    return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 16 } };
  }
  if (shell.controls === 'overlay') {
    return {
      titleBarStyle: 'hidden',
      // 覆盖层的底色透明：系统按钮所在的那一条直接透出网页，不会多出一块色带
      titleBarOverlay: { color: '#00000000', symbolColor: brand.captionSymbol, height: brand.titleBarHeight },
    };
  }
  return {};
}

function materialOptions(shell) {
  if (process.platform === 'win32' && shell.material !== 'none') return { backgroundMaterial: shell.material };
  if (process.platform === 'darwin' && shell.material !== 'none') return { vibrancy: 'under-window' };
  return {};
}

function createMainWindow({ url, shell, brand, preload, icon, onTitle }) {
  const origin = new URL(url).origin;
  const win = new BrowserWindow({
    width: 1280,
    height: 900,
    title: brand.name,
    icon,
    show: false, // 等页面加载完再显示，中间由启动画面顶着，不会闪一下空白
    autoHideMenuBar: true,
    backgroundColor: baseColor(shell, brand),
    ...materialOptions(shell),
    ...windowChrome(shell, brand),
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [
        `--chatnogpt-origin=${encodeURIComponent(origin)}`,
        `--chatnogpt-platform=${process.platform}`,
        `--chatnogpt-material=${shell.material}`,
        `--chatnogpt-controls=${shell.controls}`,
      ],
    },
  });

  const wc = win.webContents;
  // 窗口标题固定为产品名：页签标题里的未读计数（旧界面会写进标题）不会出现在任务栏和程序坞上。
  // 必须监听窗口上的这个事件才拦得住——同一事件在 webContents 上是拦不住标题变化的。
  win.on('page-title-updated', (event, title) => {
    event.preventDefault();
    onTitle(title);
  });
  guardNavigation(win, origin);
  // 窗口最小化期间页面是看不到的。Chromium 自己是按“有没有被别的窗口完全挡住”来判断的，窗口最小化以后
  // 不一定算作看不到（实测在 Windows 上时灵时不灵），所以由壳明确告诉页面，见 INTEGRATION.md 第 4 节。
  win.on('minimize', () => wc.send('chatnogpt:visibility', true));
  win.on('restore', () => wc.send('chatnogpt:visibility', false));
  // 旧界面的适配样式（拖动区、给系统按钮让位），每次加载新文档后重新注入
  wc.on('dom-ready', () => {
    if (!sameOrigin(origin, wc.getURL())) return;
    installLegacySiteCompat(wc);
    // 页面在窗口最小化的状态下加载：新页面要知道窗口现在是最小化的
    if (win.isMinimized()) wc.send('chatnogpt:visibility', true);
  });
  return win;
}

// 只允许窗口停在配置站点上。其它地址的跳转一律取消，http(s) 的交给系统浏览器打开。
function guardNavigation(win, origin) {
  const wc = win.webContents;
  const allowed = url => sameOrigin(origin, url);
  const handOff = url => {
    if (/^https?:/i.test(url)) shell.openExternal(url).catch(() => { /* 没有默认浏览器之类的失败，不打扰使用 */ });
  };

  // 页面里的链接、location 跳转。地址、是否主框架这些信息挂在第一个参数（事件对象）上。
  wc.on('will-navigate', event => {
    if (event.isSameDocument || allowed(event.url)) return;
    event.preventDefault();
    handOff(event.url);
  });
  // 服务器端的跳转（302 等）落到了站外
  wc.on('will-redirect', event => {
    if (!event.isMainFrame || allowed(event.url)) return;
    event.preventDefault();
    handOff(event.url);
  });
  // window.open：站内图片点击会用它打开 blob 预览，这种放行；带 http(s) 地址的交给系统浏览器
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) {
      handOff(url);
      return { action: 'deny' };
    }
    return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true } };
  });
}

// 材质可能在运行中变化（用户在系统设置里关掉“透明效果”）。系统按钮的形态建好窗口后就固定了。
function applyShell(win, shell, brand) {
  if (!win || win.isDestroyed()) return;
  if (process.platform === 'win32') win.setBackgroundMaterial(shell.material === 'none' ? 'none' : shell.material);
  if (process.platform === 'darwin') win.setVibrancy(shell.material === 'none' ? null : 'under-window');
  win.setBackgroundColor(baseColor(shell, brand));
  win.webContents.send('chatnogpt:material-changed', shell.material);
}

module.exports = { createMainWindow, applyShell, windowChrome };
