// ChatNoGPT 新界面的 Service Worker：只缓存应用外壳和带版本的静态资源。
// /api/、/ws、/downloads/ 一律直连，聊天数据永不落盘（伪装隐私优先）。
//
// 下面两个常量由 scripts/build-web.mjs 在构建时写入（npm run build:web），不要手改产物里的值：
// - VERSION：package.json 的版本号 + 产物内容的哈希。每次重新构建都会变，版本一变两个缓存就整体换新，
//   旧的在 activate 里清掉。
// - BASE：新界面资源的前缀。过渡期是 /next/，正式切换后是 /。
// 旧界面用的是根下的 /sw.js，和这个文件互不相干：缓存名带 cngp-next- 前缀，各管各的。
const VERSION = '__CNGP_VERSION__';
const BASE = '__CNGP_BASE__';
const OWN = 'cngp-next-';
const SHELL_CACHE = OWN + 'shell-' + VERSION;
const ASSET_CACHE = OWN + 'asset-' + VERSION;

/** 页面外壳：主站入口、/s/<code> 分享落地页，以及过渡期新界面自己的目录。 */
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
  // 只清自己以前版本的缓存；旧界面（/sw.js）的 cngp-shell-*、cngp-asset-* 不动。
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(OWN) && key !== SHELL_CACHE && key !== ASSET_CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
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
