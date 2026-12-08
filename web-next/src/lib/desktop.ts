/**
 * 桌面端标记：桌面壳（Electron 的 preload）在页面任何脚本运行之前给 <html> 打上 is-desktop 类。
 * 界面里凡是「桌面端装不了浏览器扩展」的地方都从这里问。
 */
export const isDesktop = (): boolean =>
  typeof document !== 'undefined' && document.documentElement.classList.contains('is-desktop');
