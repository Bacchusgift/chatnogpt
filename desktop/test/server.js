'use strict';

// 验收用的本地站点。给桌面壳一个可以加载的“配置站点”（127.0.0.1），
// 再起一个端口的“站外地址”，用来验证窗口不会跑到别的站点上去。

const fs = require('fs');
const http = require('http');
const path = require('path');

const PAGES = path.join(__dirname, 'pages');
// 和正式站点一样发 Service Worker 相关的东西没有意义，这里只发静态文件
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

function read(name) {
  return fs.readFileSync(path.join(PAGES, name));
}

// delayMs：模拟的“服务器很慢”有多慢。启动画面在这期间顶着，startup 场景要在这段时间里给它截两张图
// （其中一张要等 PowerShell 起来量一下窗口），给短了页面会在截图截到一半时加载完、启动画面被撤掉
function startTestServers({ delayMs = 4000 } = {}) {
  const state = { delayMs, hits: [], foreignHits: 0 };
  let origin = '';
  let foreignOrigin = '';

  // 配置站点
  const site = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    state.hits.push(url.pathname);
    if (url.pathname === '/slow') {
      // 模拟慢网络：过一会儿再跳到测试页
      setTimeout(() => {
        const to = url.searchParams.get('to') || '/bridge.html';
        res.writeHead(302, { Location: to }).end();
      }, state.delayMs);
      return;
    }
    if (url.pathname === '/redirect-out') {
      // 服务器端跳转到了站外
      res.writeHead(302, { Location: `${foreignOrigin}/forbidden.html` }).end();
      return;
    }
    const file = { '/': '/bridge.html', '/bridge.html': '/bridge.html', '/csp.html': '/bridge.html' }[url.pathname] || url.pathname;
    if (!fs.existsSync(path.join(PAGES, file)) || !TYPES[path.extname(file)]) {
      res.writeHead(404).end('not found');
      return;
    }
    const headers = { 'Content-Type': TYPES[path.extname(file)], 'Cache-Control': 'no-store' };
    if (url.pathname === '/csp.html') {
      // 很严的内容安全策略：不许内联脚本和内联样式，只许同源资源
      headers['Content-Security-Policy'] = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' ws:; img-src 'self' data:; base-uri 'none'";
    }
    res.writeHead(200, headers).end(read(file));
  });

  // 站外地址
  const foreign = http.createServer((req, res) => {
    state.foreignHits++;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><title>站外页面</title><body style="background:#fff;color:#000;font:20px sans-serif">这个页面不应该出现在应用窗口里。</body>');
  });

  return new Promise((resolve, reject) => {
    site.listen(0, '127.0.0.1', () => {
      foreign.listen(0, '127.0.0.1', () => {
        origin = `http://127.0.0.1:${site.address().port}`;
        foreignOrigin = `http://127.0.0.1:${foreign.address().port}`;
        resolve({
          origin,
          foreignOrigin,
          state,
          close: () => new Promise(done => Promise.all([site, foreign].map(s => new Promise(r => s.close(() => r())))).then(done)),
        });
      }).on('error', reject);
    }).on('error', reject);
  });
}

// 挑一个现在没人用的端口，交给场景自己去监听（断网场景要先“连不上”，之后再把这个端口打开）
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    }).on('error', reject);
  });
}

module.exports = { startTestServers, freePort };
