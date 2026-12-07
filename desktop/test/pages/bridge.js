// 桌面端测试页自己的脚本。放在 <head> 里、页面其它内容之前，
// 所以它运行时记录到的根元素状态，就是壳的预加载脚本在“首帧之前”留下的状态。
(function () {
  const root = document.documentElement;
  window.__atHead = {
    className: root.className,
    material: root.getAttribute('data-desktop-material'),
    platform: root.getAttribute('data-desktop-platform'),
    controls: root.getAttribute('data-desktop-controls'),
    bridge: typeof window.chatnogptDesktop,
    // 壳给 Notification 挂了点击监听后，Notification.prototype.constructor 就不再指向它自己
    hook: window.Notification.prototype.constructor !== window.Notification,
    ua: navigator.userAgent,
  };

  const region = el => getComputedStyle(el).getPropertyValue('-webkit-app-region').trim();
  const envValue = name => {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:absolute;visibility:hidden;width:env(' + name + ',0px);height:2px';
    document.body.appendChild(probe);
    const value = probe.getBoundingClientRect().width;
    probe.remove();
    return value;
  };

  // 等壳渲染完以后由验收脚本调用
  window.__probe = () => ({
    atHead: window.__atHead,
    bridgeKeys: window.chatnogptDesktop ? Object.keys(window.chatnogptDesktop) : [],
    bridgeFrozen: window.chatnogptDesktop ? Object.isFrozen(window.chatnogptDesktop) : null,
    dragHeader: region(document.querySelector('header')),
    dragButton: region(document.querySelector('#btnDragChild')),
    bodyRegion: region(document.body),
    titlebar: {
      x: envValue('titlebar-area-x'),
      y: envValue('titlebar-area-y'),
      width: envValue('titlebar-area-width'),
      height: envValue('titlebar-area-height'),
    },
    innerWidth: window.innerWidth,
    reservedWidth: window.innerWidth - envValue('titlebar-area-width'),
    headerPaddingRight: parseFloat(getComputedStyle(document.querySelector('header')).paddingRight),
    notification: {
      permission: Notification.permission,
      requestPermission: typeof Notification.requestPermission,
      maxActions: Notification.maxActions,
    },
    materialNow: root.getAttribute('data-desktop-material'),
  });
})();
