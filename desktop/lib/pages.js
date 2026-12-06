'use strict';

// 壳自己带的两个页面：启动画面（pages/splash.html）和断网页面（pages/offline.html）。
// 都是新界面的风格：深空底色、紫色和蓝色的光晕、六边形标记、描边按钮。
// 模板里的 {{占位符}} 在这里填好，整个页面以 data: 地址装进窗口，不依赖网络。

const fs = require('fs');
const path = require('path');
const { paths } = require('./config');

const escapeHTML = value => String(value).replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

function fill(file, vars) {
  const template = fs.readFileSync(path.join(paths.pages, file), 'utf8');
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (whole, key) => (key in vars ? escapeHTML(vars[key]) : whole));
}

function toPageURL(html) {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function splashPageURL({ brand, font }) {
  return toPageURL(fill('splash.html', {
    NAME: brand.name,
    BG: brand.bg,
    FG: brand.fg,
    FG_DIM: brand.fgDim,
    ACCENT: brand.accent,
    FONT: font,
  }));
}

// 断网原因按错误码说人话。编号是 Chromium 的 net error code，负数。
const REASONS = {
  '-106': '这台电脑现在没有连上网。',
  '-102': '服务器拒绝了连接，可能正在重启。',
  '-7': '等了很久，服务器一直没有回应。',
  '-118': '等了很久，服务器一直没有回应。',
  '-105': '找不到服务器的地址，检查一下网络或者 DNS。',
  '-130': '连不上代理服务器。',
  '-21': '网络刚刚切换过，稍等一下再试一般就好。',
  '-20': '这个地址不是配置的站点，桌面端没有打开它。',
  '-3': '加载被中止了。',
};

function describeLoadError({ code, description, url } = {}) {
  let reason = REASONS[String(code)];
  // 200 段是证书和安全握手相关的错误
  if (!reason && Math.abs(Number(code)) >= 200 && Math.abs(Number(code)) < 300) {
    reason = '和服务器建立安全连接失败，检查一下系统时间和网络。';
  }
  let host = '';
  try { host = new URL(url).host; } catch { /* 地址不完整时只显示错误码 */ }
  const detail = [host && `地址：${host}`, description && `${description}（${code}）`].filter(Boolean).join('　');
  return { reason: reason || '没有得到服务器的回应。', detail };
}

function offlinePageURL({ brand, font, url, error }) {
  const { reason, detail } = describeLoadError(error);
  const html = fill('offline.html', {
    NAME: brand.name,
    TITLE: '连不上服务器',
    REASON: reason,
    DETAIL: detail,
    URL: url,
    BG: brand.bg,
    FG: brand.fg,
    FG_DIM: brand.fgDim,
    LINE: brand.line,
    ACCENT: brand.accent,
    FONT: font,
  });
  return toPageURL(html);
}

// 壳自己的页面都是以 data: 地址装进主窗口的，靠这个前缀和配置站点区分。
const isInternalPageURL = url => /^data:text\/html/.test(url || '');

module.exports = { splashPageURL, offlinePageURL, isInternalPageURL, describeLoadError };
