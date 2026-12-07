'use strict';

// 未读状态：只有“有 / 没有”两种，不带条数。它同时体现在三个地方：
//   Windows 任务栏图标右上角的小圆点（setOverlayIcon）
//   托盘图标角上的小点
//   macOS 程序坞图标上的小红点
// 状态只由页面通过 window.chatnogptDesktop.setUnread() 告诉壳；壳不替页面判断“看没看过”。
// 缩到托盘以后任务栏上没有这个程序的按钮，这时未读只体现在托盘图标上。

const { app, nativeImage } = require('electron');
const path = require('path');
const { paths } = require('./config');

function createIndicator() {
  let value = false;
  let win = null;
  let tray = null;
  let dot = null;

  function apply() {
    if (win && !win.isDestroyed() && process.platform === 'win32') {
      if (value && !dot) dot = nativeImage.createFromPath(path.join(paths.icons, 'badge-unread.png'));
      win.setOverlayIcon(value ? dot : null, value ? '有未读消息' : '');
    }
    if (tray) tray.setUnread(value);
    // 程序坞的角标只能放文字。放一个圆点符号，不放数字。
    if (process.platform === 'darwin' && app.dock) app.dock.setBadge(value ? '•' : '');
  }

  function update(next) {
    if (next === value) return;
    value = next;
    apply();
  }

  return {
    get value() { return value; },
    attachWindow(target) { win = target; apply(); },
    attachTray(target) { tray = target; apply(); },
    // 页面调用：只取真假，传数字进来也不会显示条数
    fromPage(hasUnread) {
      update(Boolean(hasUnread));
    },
    // 页面换了（重新加载、跳到别的地址）以后之前的状态就不作数了
    resetForNavigation() {
      update(false);
    },
  };
}

module.exports = { createIndicator };
