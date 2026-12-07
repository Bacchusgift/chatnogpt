'use strict';

// 系统托盘：图标是和新界面一致的六边形线条；有未读时角上加一个小点。
// Windows 的任务栏跟着系统主题走，所以深色任务栏配浅色线条、浅色任务栏配深色线条。
// macOS 用模板图，系统自己挑看得清的颜色。

const { Tray, Menu, nativeImage, nativeTheme } = require('electron');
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

function trayImage(unread) {
  // 文件名里的 dark / light 指的是任务栏的颜色
  const theme = process.platform === 'darwin' ? 'light' : nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  const image = nativeImage.createFromPath(path.join(paths.icons, 'tray', `tray-on-${theme}${unread ? '-unread' : ''}.png`));
  if (process.platform === 'darwin') image.setTemplateImage(true);
  return image;
}

function createTray({ brand, onShow, onQuit }) {
  const tray = new Tray(trayImage(false));
  let unread = false;

  tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate({ brand, onShow, onQuit })));
  // 左键显示窗口；菜单在右键
  tray.on('click', onShow);

  const render = () => {
    tray.setImage(trayImage(unread));
    tray.setToolTip(unread ? `${brand.name} · 有新消息` : brand.name);
  };
  const onThemeUpdated = () => render();
  nativeTheme.on('updated', onThemeUpdated);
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
