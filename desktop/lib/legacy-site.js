'use strict';

// 旧界面（现在线上的这一版）在桌面壳里的适配，样式在 legacy-site.css。
// 新前端自己按 INTEGRATION.md 标拖动区、给系统按钮让位，上线后把这两个文件一起删掉。

const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, 'legacy-site.css'), 'utf8');

// 样式只对当前这个文档有效，所以每次加载新文档都要重新注入。
function installLegacySiteCompat(webContents) {
  webContents.insertCSS(css).catch(() => { /* 只在页面正在关闭时发生 */ });
}

module.exports = { installLegacySiteCompat };
