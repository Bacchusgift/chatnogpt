// ChatNoGPT：旧界面 Service Worker 的最后一版，只做清理，不再有任何旧界面的功能。
//
// 旧界面（根下的 index.html、app.js、style.css）已经下线，站点换成了新界面。新界面的 Service Worker 在 /next/sw.js，
// 由新界面的入口页自己注册。可是装过旧界面的浏览器（装成应用的也一样）手里还留着 /sw.js 上的这一份，
// 以及它写下的缓存：cngp-shell-<版本>、cngp-asset-<版本>（旧界面的页面、脚本、样式）。浏览器打开站点的时候会到这里来取新版本，
// 取到的就是这份文件。它只做三件事，做完就退出：
//
//   1. 清掉旧界面的一切缓存；
//   2. 注销自己；
//   3. 放开对页面的管辖：不认领已经打开的页面，也不接管任何请求。
//
// 所以这个文件里没有 fetch 处理，不打开、不写入任何缓存（web_ui_test.go 核对这几条）。不要再往里加功能：
// 要加缓存和离线能力，加在 /next/sw.js。

// 旧界面的 Service Worker 从第一个版本起只用过这两个前缀的缓存（页面外壳、带版本号的文件）。
// 别的缓存不动：新界面的是 cngp-next- 开头，web/next/sw.js 里也照这份名单清。
const LEGACY_CACHES = ['cngp-shell-', 'cngp-asset-'];

async function purgeLegacyCaches() {
  const keys = await caches.keys();
  await Promise.all(
    keys.filter(key => LEGACY_CACHES.some(prefix => key.startsWith(prefix))).map(key => caches.delete(key)),
  );
}

self.addEventListener('install', event => {
  // 装上就清一遍，并且马上顶替旧的那一份，不等它管着的页面都关掉。清不成就不算装好，下次取的时候再来
  event.waitUntil(purgeLegacyCaches());
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  // 顶替以后再清一遍，过几秒清最后一遍，然后才注销自己。
  // - 最后一遍：被顶替的那一下，旧的那一份手里还没办完的请求会往旧缓存里再写一笔（它替新界面的页面取的文件也写在这里）。
  // - 等在注销的前面：一注销，浏览器就把这个线程收走了，后面的事都做不成。
  // - 这个线程等几秒不碍事：它不接管请求，页面的请求都直接走网络。
  event.waitUntil(
    purgeLegacyCaches()
      .catch(() => {})
      .then(() => new Promise(resolve => setTimeout(resolve, 5000)))
      .then(purgeLegacyCaches)
      .catch(() => {})
      .then(() => {
        // 这几秒里入口页可能已经注册了新界面的那一份（在装、在等）：这个地址不再是自己的了，不要去动它
        const reg = self.registration;
        const mine = reg.active && reg.active.scriptURL === self.location.href;
        if (!mine || reg.installing || reg.waiting) return undefined;
        return reg.unregister();
      })
      .catch(() => {}),
  );
});
