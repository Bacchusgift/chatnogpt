'use strict';

// 预加载脚本。运行在隔离环境里（contextIsolation 开着、拿不到 Node），
// 对网页来说只做五件事，约定全部写在 INTEGRATION.md：
//   1. 给配置站点的 <html> 打上桌面端标记（is-desktop 类和几个 data-* 属性）
//   2. 注入一小段基础样式（拖动区的写法）
//   3. 暴露 window.chatnogptDesktop 这一个对象
//   4. 窗口最小化期间让页面是 hidden（Chromium 是按“有没有被别的窗口完全挡住”来判断的，最小化不一定算）
//   5. 让网页自己调用的“应用角标”接口不起作用（它会在任务栏、程序坞的图标上放数字）
// 壳自己的内嵌页面、弹出的预览窗口不属于配置站点，什么都不做。

const { contextBridge, ipcRenderer, webFrame } = require('electron');

function argOf(prefix) {
  const hit = process.argv.find(a => a.startsWith(prefix));
  return hit ? decodeURIComponent(hit.slice(prefix.length)) : '';
}

const APP_ORIGIN = argOf('--chatnogpt-origin=');

if (APP_ORIGIN && location.origin === APP_ORIGIN) {
  const platform = argOf('--chatnogpt-platform=');
  const controls = argOf('--chatnogpt-controls=');

  // ---- 1. 根元素标记 ----
  // 预加载脚本执行时 <html> 还没被解析出来，所以等它一出现就打标记，
  // 这样在首帧绘制之前、在任何网页脚本运行之前标记就已经在了。
  let material = argOf('--chatnogpt-material=');
  function markRoot() {
    const root = document.documentElement;
    if (!root) return false;
    root.classList.add('is-desktop');
    root.setAttribute('data-desktop-platform', platform);
    root.setAttribute('data-desktop-material', material);
    root.setAttribute('data-desktop-controls', controls);
    return true;
  }
  if (!markRoot()) {
    const observer = new MutationObserver(() => {
      if (markRoot()) observer.disconnect();
    });
    observer.observe(document, { childList: true });
  }
  // 用户在系统设置里开关“透明效果”时，壳会通知材质变了。
  ipcRenderer.on('chatnogpt:material-changed', (_event, next) => {
    material = String(next || 'none');
    markRoot();
  });

  // ---- 2. 基础样式 ----
  webFrame.insertCSS(`
    /* 标了 data-app-drag 的元素可以拖动窗口；里面的控件照常可点 */
    html.is-desktop [data-app-drag] { -webkit-app-region: drag; }
    html.is-desktop [data-app-drag] :is(a, button, input, select, textarea, video, audio, iframe, [contenteditable], [role="button"], [role="textbox"], [tabindex], [data-app-no-drag]),
    html.is-desktop [data-app-no-drag] { -webkit-app-region: no-drag; }
  `);

  // ---- 3. 桥 ----
  const CLICK_TOPIC = 'chatnogpt:notification-click';
  const VISIBILITY_TOPIC = 'chatnogpt:visibility';
  const clickListeners = new Set();
  // 网页环境那边转来的“通知被点击了”：先告诉壳，壳把窗口显示到最前以后再回话，这时才去调用页面的回调
  window.addEventListener('message', event => {
    if (event.source !== window || !event.data || event.data.__chatnogptDesktop !== CLICK_TOPIC) return;
    ipcRenderer.send('chatnogpt:notification-clicked', { title: String(event.data.title || ''), tag: String(event.data.tag || '') });
  });
  ipcRenderer.on('chatnogpt:notification-click', (_event, info) => {
    const detail = { title: String((info && info.title) || ''), tag: String((info && info.tag) || '') };
    for (const listener of clickListeners) invoke(listener, detail);
  });

  function invoke(fn, arg) {
    try { fn(arg); } catch { /* 页面自己的回调出错，不影响壳 */ }
  }

  contextBridge.exposeInMainWorld('chatnogptDesktop', Object.freeze({
    isDesktop: true,
    platform,
    // 通知被点击时调用 callback({ title, tag })；返回取消订阅的函数
    onNotificationClick(callback) {
      const listener = info => callback(info);
      clickListeners.add(listener);
      return () => clickListeners.delete(listener);
    },
    // 有没有未读。只认“有 / 没有”两种状态，传数字进来也只取真假，不会显示条数。
    setUnread(hasUnread) {
      ipcRenderer.send('chatnogpt:set-unread', Boolean(hasUnread));
    },
  }));

  // 页面用 new Notification() 发出的系统通知，被点击时只有网页自己知道。
  // 这里在网页环境里给 Notification 挂一个点击监听，把点击转告给壳，
  // 壳据此把窗口显示到最前。网页自己的 onclick 照常生效。
  webFrame.executeJavaScript(`(${function notificationHook(topic) {
    const Original = window.Notification;
    if (typeof Original !== 'function') return;
    function Notification(title, options) {
      const notification = new Original(title, options);
      notification.addEventListener('click', function () {
        const tag = options && typeof options.tag === 'string' ? options.tag : '';
        window.postMessage({ __chatnogptDesktop: topic, title: String(title), tag }, location.origin);
      });
      return notification;
    }
    Notification.prototype = Original.prototype;
    Object.setPrototypeOf(Notification, Original);
    const permission = Object.getOwnPropertyDescriptor(Original, 'permission');
    Object.defineProperty(Notification, 'permission', permission && permission.get
      ? { get: permission.get, set: permission.set, configurable: true }
      : { value: Original.permission, configurable: true });
    Notification.requestPermission = Original.requestPermission.bind(Original);
    Notification.maxActions = Original.maxActions;
    window.Notification = Notification;
  }.toString()})(${JSON.stringify(CLICK_TOPIC)});`).catch(() => { /* 页面不允许执行时忽略，只是失去“点击通知唤起窗口” */ });

  // ---- 4. 最小化期间页面是 hidden ----
  // 壳在窗口最小化、恢复时告诉页面。页面里“切到后台时怎么处理”的那套代码（本来是为浏览器页签写的，
  // 看的是 document.hidden 和 visibilitychange 事件）在桌面端里于是也一样管用。
  ipcRenderer.on(VISIBILITY_TOPIC, (_event, minimized) => {
    window.postMessage({ __chatnogptDesktop: VISIBILITY_TOPIC, minimized: Boolean(minimized) }, location.origin);
  });

  webFrame.executeJavaScript(`(${function visibilityHook(topic) {
    const hidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    const visibility = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
    if (!hidden || !hidden.get || !visibility || !visibility.get) return;
    let minimized = false;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get() { return minimized || hidden.get.call(document); },
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get() { return document.hidden ? 'hidden' : visibility.get.call(document); },
    });
    window.addEventListener('message', function (event) {
      if (event.source !== window || !event.data || event.data.__chatnogptDesktop !== topic) return;
      const before = document.hidden;
      minimized = Boolean(event.data.minimized);
      if (before !== document.hidden) document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    });
  }.toString()})(${JSON.stringify(VISIBILITY_TOPIC)});`).catch(() => { /* 页面不允许执行时忽略，只是最小化期间页面不知道自己看不到 */ });

  // ---- 5. 不让数字出现在任务栏和程序坞上 ----
  // 网页自己调用的“应用角标”接口（navigator.setAppBadge）本来是给装成应用的网站用的，
  // 在这里是生效的：任务栏图标上会出现数字。产品上不要数字，未读只通过 setUnread 传，只有“有 / 没有”。
  // 所以把这个接口换成什么都不做（现在线上的界面没有调过 setUnread，壳是靠标题里的计数认出它有未读的，见 INTEGRATION.md 第 4 节）。
  webFrame.executeJavaScript(`(${function badgeHook() {
    const nothing = () => Promise.resolve(undefined);
    for (const name of ['setAppBadge', 'clearAppBadge']) {
      if (typeof navigator[name] !== 'function') continue;
      Object.defineProperty(navigator, name, { configurable: true, writable: true, value: nothing });
    }
  }.toString()})();`).catch(() => { /* 页面不允许执行时忽略，只是任务栏图标上可能出现数字 */ });
}
