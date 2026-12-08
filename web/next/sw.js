// ChatNoGPT 主站的 Service Worker：只缓存应用外壳和带版本的静态资源。
// /api/、/ws、/downloads/ 一律直连，聊天数据永不落盘（伪装隐私优先）。
//
// 下面两个常量由 scripts/build-web.mjs 在构建时写入（npm run build:web），不要手改产物里的值：
// - VERSION：package.json 的版本号 + 产物内容的哈希。每次重新构建都会变，版本一变两个缓存就整体换新，
//   旧的在 activate 里清掉。
// - BASE：新界面资源的前缀（/next/）。入口页在根路径下，这个文件在 /next/sw.js，接管的是整个站点。
//
// 以前旧界面的 Service Worker 在根下的 /sw.js，缓存名是 cngp-shell-* 和 cngp-asset-*。旧界面下线以后：
// - 多数浏览器会先取到 /sw.js 上只做清理的最后一版，由它清掉旧缓存、注销自己；
// - 也有的浏览器是这里先顶替了它（入口页一加载就注册了这里）：它留下的缓存就由这里在 activate 时顺手清掉。
<<<<<<< HEAD
const VERSION = '2.8.0+635fbb3a035a';
=======
const VERSION = '2.8.1+ff1ae4bbc7e3';
>>>>>>> main
const BASE = '/next/';
const OWN = 'cngp-next-';
const SHELL_CACHE = OWN + 'shell-' + VERSION;
const ASSET_CACHE = OWN + 'asset-' + VERSION;
// 以前旧界面（/sw.js）留下的缓存：页面外壳、带版本号的文件各一个前缀，和 web/sw.js 里是同一份名单；别的缓存不动
const LEGACY_CACHES = ['cngp-shell-', 'cngp-asset-'];
const isLegacyCache = key => LEGACY_CACHES.some(prefix => key.startsWith(prefix));

/** 页面外壳：主站入口（/、/index.html）、/s/<code> 分享落地页，以及 /next/ 自己。 */
function isShell(pathname) {
  return pathname === '/' || pathname === '/index.html' || pathname === BASE || pathname === BASE + 'index.html' || pathname.startsWith('/s/');
}

async function cacheFirst(cacheName, req) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res && res.ok) cache.put(req, res.clone());
  return res;
}

async function networkFirst(req) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = (await cache.match(req)) || (await cache.match('/'));
    if (hit) return hit;
    return new Response('离线且暂无缓存', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}

self.addEventListener('install', event => {
  // 第一次打开时页面还不是由 Service Worker 接管的，外壳没进缓存：安装时先取一次，断网才回得去。
  event.waitUntil(caches.open(SHELL_CACHE).then(cache => cache.add('/').catch(() => {})));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  // 清掉自己以前版本的缓存，再清掉旧界面（/sw.js）留下的缓存；别的缓存不动
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        const staleOwn = key.startsWith(OWN) && key !== SHELL_CACHE && key !== ASSET_CACHE;
        if (staleOwn || isLegacyCache(key)) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

/**
 * 激活以后再清一遍旧界面的缓存（每个版本只做一次，在它处理的第一个请求上顺带做）。
 * 这里是先顶替旧的那一份的那条路：被顶替的那一个手里还没办完的请求，会在上面清完以后才写进旧缓存。
 * 不放在 activate 里等：activate 没结束的时候，新打开的页面要等着它（那几秒里刷新一下页面就卡住了）。
 */
let swept = false;
function sweepLegacyCachesSoon(event) {
  if (swept) return;
  swept = true;
  event.waitUntil(
    new Promise(resolve => setTimeout(resolve, 5000)).then(async () => {
      for (const key of await caches.keys()) {
        if (isLegacyCache(key)) await caches.delete(key);
      }
    }),
  );
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  sweepLegacyCachesSoon(event);
  // 隐私与动态内容：消息、登录态、上传下载、WebSocket 全部直连，绝不缓存
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws' || url.pathname.startsWith('/downloads/')) return;

  // 应用资源（JS、CSS、字体切片）：文件名带内容哈希，缓存优先
  if (url.pathname.startsWith(BASE + 'assets/')) {
    event.respondWith(cacheFirst(ASSET_CACHE, req));
    return;
  }

  // 页面外壳：网络优先，断网回退缓存（放在 ?v= 那条前面：外壳带什么查询参数都先问网络）
  if (isShell(url.pathname)) {
    event.respondWith(networkFirst(req));
    return;
  }

  // 带版本号的静态资源（插件脚本 ?v=）：内容随版本号变，缓存优先
  if (/[?&]v=/.test(url.search)) {
    event.respondWith(cacheFirst(ASSET_CACHE, req));
    return;
  }

  // 其余同源静态（图标、manifest）：缓存优先
  event.respondWith(cacheFirst(ASSET_CACHE, req));
});
