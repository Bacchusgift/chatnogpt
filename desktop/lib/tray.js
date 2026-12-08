'use strict';

// 系统托盘：图标是和新界面一致的六边形线条；有未读时角上加一个小点。
// Windows 的任务栏跟着系统主题走（系统设置里的“Windows 模式”，不是应用的深色主题——应用主题固定深色，见 lib/app.js），
// 所以深色任务栏配浅色线条、浅色任务栏配深色线条，从注册表里读这一项，读不到按深色任务栏算。
// macOS 用模板图，系统自己挑看得清的颜色。

const { Tray, Menu, nativeImage, nativeTheme } = require('electron');
const { execFile } = require('child_process');
const path = require('path');
const { paths } = require('./config');

// 托盘菜单的内容：显示、退出。
function trayMenuTemplate({ brand, onShow, onQuit }) {
  return [
    { label: `显示 ${brand.name}`, click: onShow },
    { type: 'separator' },
    { label: '退出', click: onQuit },
  ];
}

// 注册表里的“Windows 模式”：SystemUsesLightTheme = 1 表示任务栏是浅色。读不到按深色算。
function taskbarPrefersLight() {
  return new Promise(resolve => {
    execFile('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', '/v', 'SystemUsesLightTheme'], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
      resolve(!error && /0x1\b/.test(String(stdout)));
    });
  });
}

function trayImage(unread, taskbarTheme) {
  // 文件名里的 dark / light 指的是任务栏的颜色
  const theme = process.platform === 'darwin' ? 'light' : taskbarTheme;
  const image = nativeImage.createFromPath(path.join(paths.icons, 'tray', `tray-on-${theme}${unread ? '-unread' : ''}.png`));
  if (process.platform === 'darwin') image.setTemplateImage(true);
  return image;
}

function createTray({ brand, onShow, onQuit }) {
  let taskbarTheme = 'dark';
  const tray = new Tray(trayImage(false, taskbarTheme));
  let unread = false;

  tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate({ brand, onShow, onQuit })));
  // 左键显示窗口；菜单在右键
  tray.on('click', onShow);

  const render = () => {
    tray.setImage(trayImage(unread, taskbarTheme));
    tray.setToolTip(unread ? `${brand.name} · 有新消息` : brand.name);
  };
  // 把任务栏真正的明暗读出来，和现在用的那张不一样就换。系统换了主题以后“updated”再响一次就再读一次
  // （应用主题固定成深色以后这个事件还响不响要看系统，最迟重启应用时也会用对的那张）。
  const refreshTaskbarTheme = () => {
    if (process.platform !== 'win32') return Promise.resolve();
    return taskbarPrefersLight().then(light => {
      const next = light ? 'light' : 'dark';
      if (next !== taskbarTheme) {
        taskbarTheme = next;
        render();
      }
    });
  };
  const onThemeUpdated = () => { refreshTaskbarTheme(); };
  nativeTheme.on('updated', onThemeUpdated);
  refreshTaskbarTheme();
  render();

  return {
    setUnread(value) {
      if (value === unread) return;
      unread = value;
      render();
    },
    destroy() {
      nativeTheme.removeListener('updated', onThemeUpdated);
      tray.destroy();
    },
  };
}

module.exports = { createTray, trayImage, trayMenuTemplate };
