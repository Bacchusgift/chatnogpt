'use strict';

// 桌面壳的常量与配置。和品牌观感有关的数值都集中在这里，
// 新界面定稿后要换颜色、换尺寸，只改这一处。

const path = require('path');

const DEFAULT_URL = 'https://chatnogpt.autowired.cn/';

// 地址优先级：环境变量 CHATNOGPT_URL > 命令行里的 http 参数 > 线上地址
function resolveURL(env = process.env, argv = process.argv) {
  if (env.CHATNOGPT_URL) return env.CHATNOGPT_URL;
  const arg = (argv || []).find(a => /^https?:\/\//.test(a));
  return arg || DEFAULT_URL;
}

// 取自新界面的侧栏样稿（sidebar-desktop-v4.png）
const BRAND = {
  name: 'ChatNoGPT',
  bg: '#0d0e14',            // 界面最深处的底色
  glowA: '#1a1425',         // 侧栏顶部的紫色微光
  accent: '#497af0',        // 强调色（自己的气泡）
  fg: '#ececf1',            // 主要文字
  fgDim: '#9a9aa8',         // 次要文字
  line: '#443f4e',          // 描边按钮的边线
  captionSymbol: '#c9c9d2', // 系统标题栏按钮的符号颜色
  titleBarHeight: 40,       // 系统标题栏按钮区域的高度（逻辑像素）
};

// 内嵌页面用的字体：新界面是 Inter + 思源黑体；这里先跟着系统字体走，
// 机器上装了 Inter / 思源黑体就会自动用上。
const FONT_STACK = 'Inter, "Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", "Source Han Sans SC", system-ui, sans-serif';

const paths = {
  pages: path.join(__dirname, '..', 'pages'),
  icons: path.join(__dirname, '..', 'icons'),
  preload: path.join(__dirname, '..', 'preload.js'),
};

// macOS 程序包的标识
const BUNDLE_ID = 'cn.autowired.chatnogpt';

// Windows 上程序发通知时带着的应用标识。系统靠它在开始菜单里找到对应的快捷方式，
// 通知横幅上才显示得出程序的名字和图标；找不到时横幅上就只写这一串。
// 安装包建开始菜单的快捷方式时写的是同一个标识（installer/chatnogpt-setup.ps1）。
const WINDOWS_APP_ID = 'ChatNoGPT.Desktop';

module.exports = { DEFAULT_URL, resolveURL, BRAND, FONT_STACK, paths, BUNDLE_ID, WINDOWS_APP_ID };
