'use strict';

// 判断这台机器能用上什么程度的“窗口外壳”：有没有系统材质、系统按钮长什么样。

const os = require('os');

// Windows 11 22H2（内部版本 22621）起才支持系统材质（亚克力 / 云母）和标题栏覆盖层。
const WIN11_22H2_BUILD = 22621;

function windowsBuild(release = os.release()) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(release || '');
  return m ? Number(m[3]) : 0;
}

// material 是网页要关心的那个值（会写到根元素的 data-desktop-material 上）：
//   acrylic / mica / tabbed —— Windows 11 的系统材质，网页画成透明的区域会透出系统材质
//   vibrancy                —— macOS 的系统材质
//   none                    —— 没有系统材质，网页必须自己画成不透明
function resolveShell({ platform = process.platform, reducedTransparency = false, override = '', release = os.release() } = {}) {
  const modernWindows = platform === 'win32' && windowsBuild(release) >= WIN11_22H2_BUILD;

  let material = 'none';
  if (modernWindows && !reducedTransparency) material = 'acrylic';
  else if (platform === 'darwin' && !reducedTransparency) material = 'vibrancy';

  // CHATNOGPT_MATERIAL 用来手动指定材质（排查问题时用）。
  // 系统本身不支持材质时不能强行打开：底色是透明的，窗口会变成一块黑。
  const wanted = String(override || '').toLowerCase();
  if (wanted === 'none' || (material !== 'none' && ['acrylic', 'mica', 'tabbed'].includes(wanted))) material = wanted;

  // 系统按钮的形态。它只取决于系统版本，和材质无关，窗口建好后也不会再变：
  //   overlay —— 右上角覆盖在网页上（Windows 11 22H2 及以上）
  //   traffic —— 左上角的红绿灯（macOS）
  //   none    —— 保留系统标题栏（其它情况）
  const controls = platform === 'darwin' ? 'traffic' : modernWindows ? 'overlay' : 'none';

  return { material, controls };
}

module.exports = { resolveShell, windowsBuild, WIN11_22H2_BUILD };
