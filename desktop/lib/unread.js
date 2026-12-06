'use strict';

// 未读状态：只有“有 / 没有”两种，不带条数。它同时体现在三个地方：
//   Windows 任务栏图标右上角的小圆点（setOverlayIcon）
//   托盘图标角上的小点
//   macOS 程序坞图标上的小红点
// 状态有两个来源：新前端通过 window.chatnogptDesktop.setUnread() 明说；
// 旧界面不认识桥，它把未读条数写进页签标题“（3）ChatNoGPT”，壳只据此判断有没有未读，不显示数字。

const { app, nativeImage } = require('electron');
const path = require('path');
const { paths } = require('./config');

function createIndicator() {
  let value = false;
  let toldByPage = false; // 页面这次加载后有没有调过 setUnread；调过之后就不再看标题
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
    // 新前端调用：只取真假
    fromPage(hasUnread) {
      toldByPage = true;
      update(Boolean(hasUnread));
    },
    // 旧界面兼容：标题是“（3）ChatNoGPT”这种样子就说明有未读
    fromTitle(title) {
      if (toldByPage) return;
      update(/^\(\d+\)\s/.test(String(title || '')));
    },
    // 页面换了（重新加载、跳到别的地址）之后之前的状态就不作数了
    resetForNavigation() {
      toldByPage = false;
      update(false);
    },
  };
}

module.exports = { createIndicator };
