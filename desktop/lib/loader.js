'use strict';

// 主窗口的加载流程：
//   启动   启动画面先显示 → 页面加载完 → 启动画面撤掉，主窗口顶到前面
//   失败   主窗口里换成断网页面（说清原因，提供重试和“在浏览器中打开”）
//   重试   点了断网页面上的“重试” → 启动画面盖在主窗口上 → 成功就撤掉，失败还是断网页面

const { isInternalPageURL, offlinePageURL } = require('./pages');

function attachLoader({ win, appURL, showCover, hideSplash, pageVars, events }) {
  const wc = win.webContents;
  const origin = new URL(appURL).origin;
  let phase = 'loading';   // loading | ready | offline
  let trip = 0;            // 每开始一次主文档导航就加一，用来丢弃过期的“加载被中止”
  let hasAppPage = false;  // 窗口里现在是不是一个加载成功的配置站点页面
  let shownOnce = false;   // 主窗口有没有显示过

  const isAppPage = url => {
    try { return new URL(url).origin === origin; } catch { return false; }
  };

  function showOffline(error) {
    phase = 'offline';
    hasAppPage = false;
    hideSplash();
    events.emit('offline', error);
    wc.loadURL(offlinePageURL({ ...pageVars, url: appURL, error })).catch(() => { /* 只在窗口正在关闭时发生 */ });
    if (!shownOnce) { shownOnce = true; win.show(); }
  }

  wc.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    trip++;
    events.emit('navigate', details.url);
    if (!isAppPage(details.url)) return;
    const fromOffline = phase === 'offline';
    phase = 'loading';
    // 断网页面上点了“重试”：加载期间让启动画面盖在窗口上
    if (fromOffline) showCover();
  });

  wc.on('did-finish-load', () => {
    // 加载失败以后系统还会补发一次“加载完成”（这时地址还是失败的那个），不算加载成功。
    if (phase === 'offline' || isInternalPageURL(wc.getURL())) return;
    const waited = phase === 'loading';
    phase = 'ready';
    hasAppPage = true;
    if (waited) {
      hideSplash();
      // 窗口本来就开着，或者还从来没显示过（启动、重试）才出面；缩在托盘里时不把它弹出来
      if (win.isVisible() || !shownOnce) win.show();
    }
    shownOnce = true;
    events.emit('ready', wc.getURL());
  });

  wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (errorCode === -3) {
      // ERR_ABORTED：这次导航被下一次导航取代（比如连点了两下重试），或者被壳拦下转给了浏览器。
      // 手上已经有一个能用的页面时不算失败；否则稍等一下再看——
      // 之后没有新的加载接上，才当成失败，免得一直停在启动画面上。
      const at = trip;
      setTimeout(() => {
        if (at === trip && phase === 'loading' && !hasAppPage) {
          showOffline({ code: errorCode, description: errorDescription, url: validatedURL });
        }
      }, 800);
      return;
    }
    showOffline({ code: errorCode, description: errorDescription, url: validatedURL });
  });

  return {
    start() {
      phase = 'loading';
      wc.loadURL(appURL).catch(() => { /* 失败由 did-fail-load 统一处理 */ });
    },
    phase: () => phase,
  };
}

module.exports = { attachLoader };
