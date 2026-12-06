'use strict';

// 启动画面：一个独立的窗口，出现在主窗口将要出现的位置上，页面加载完就撤掉。

const { BrowserWindow } = require('electron');
const { windowChrome } = require('./main-window');

// covering 为 false（启动时）：主窗口还没显示，启动画面就是用户看到的那个窗口，
//   带系统按钮，可以拖动、关闭，在任务栏上有自己的按钮。
// covering 为 true（在断网页面点了重试）：主窗口已经在屏幕上，启动画面盖在它上面，
//   不抢焦点，也不多占任务栏按钮。
function showSplash({ bounds, shell, brand, icon, pageURL, covering, onUserClose }) {
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    title: brand.name,
    icon,
    show: false,
    backgroundColor: brand.bg,
    skipTaskbar: covering,
    ...windowChrome(shell, brand),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.setMenu(null);
  win.on('page-title-updated', event => event.preventDefault());
  win.on('close', event => {
    event.preventDefault();
    onUserClose();
  });
  win.once('ready-to-show', () => {
    if (covering) {
      win.showInactive();
      win.moveTop();
    } else {
      win.show();
    }
  });
  win.loadURL(pageURL).catch(() => { /* 只在窗口正在关闭时发生 */ });
  return win;
}

module.exports = { showSplash };
