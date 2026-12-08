import { useEffect, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import { App as AntApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { XProvider } from '@ant-design/x';
import xZhCN from '@ant-design/x/locale/zh_CN';
// 中文用的思源黑体：包里自带 101 个带 unicode-range 的切片，浏览器按需下载。
// 它的样式表有 100 KB 左右（每条 @font-face 都带一长串 unicode-range），所以不并进主样式表挡首屏，
// 而是画面出来之后再动态引入：反正字体是换入式的，切片本来就要等。
import './theme/global.css';
import './theme/app.css';
import './theme/overlays.css';
import './theme/auth.css';
import './theme/desktop.css';
// 插件自己画的那一块（面板、选本窗口）靠的旧样式，只在插件面板和选本窗口里生效（见 compat/plugin-surface.css）
import './compat/plugin-surface.css';
import { App } from './App';
import { app, MODE } from './store/app';
import { boot } from './store/real/session';
import { initInstall } from './lib/install';
import { applyCssVars, buildTheme } from './theme/tokens';
import { initWallpaper } from './theme/wallpaper';
import './size-probe';

dayjs.locale('zh-cn');

if (MODE === 'demo') {
  // 设计稿的「场景」：用 ?s=xxx 直接摆好某个界面状态，方便截图和逐个查看。
  const { applyScenario } = await import('./mock/scenarios');
  applyScenario(new URLSearchParams(location.search).get('s'));
  // 设计稿照默认壁纸出图；对比度脚本要看某张壁纸下的画面时用 ?wallpaper= 指定
  initWallpaper('demo');
} else {
  // 正式界面：拿着上次的登录态去认一下这个人；顺便开始听浏览器给不给「安装到桌面」的提示（见 lib/install.ts）
  initInstall();
  // 上回选的壁纸先套上（登录页也在用这张壁纸，越早越好）
  initWallpaper('real');
  void boot();
}

void import('@fontsource-variable/noto-sans-sc/wght.css');

/*
 * 低端设备的判断很粗：核数不超过 4，或者浏览器报的内存不超过 4GB。
 * 判中的给 <html> 加 cngp-lite：玻璃不再做背景模糊（退回成不透明的面），光晕不呼吸。
 * 判错的代价很小——只是少了一层模糊。真正的退回靠样式表里的 @supports，不依赖这里的判断。
 */
const nav = navigator as Navigator & { deviceMemory?: number };
if ((nav.hardwareConcurrency && nav.hardwareConcurrency <= 4) || (nav.deviceMemory && nav.deviceMemory <= 4)) {
  document.documentElement.classList.add('cngp-lite');
}
// 截图和对比度自查用：?lite=1 强制走低端方案
if (new URLSearchParams(location.search).get('lite')) document.documentElement.classList.add('cngp-lite');

/*
 * 桌面端的标记（约定见 desktop/INTEGRATION.md，样式见 theme/desktop.css）平时由桌面壳在首帧之前打上。
 * 在普通浏览器里可以用参数模拟，看它在桌面壳里各自的样子（验收脚本也靠这个）：
 *   ?desktop=acrylic|mica|none  再加 &controls=overlay|traffic   &caption=136 是系统按钮占了多宽
 */
{
  const params = new URLSearchParams(location.search);
  const material = params.get('desktop');
  if (material) {
    document.documentElement.classList.add('is-desktop');
    document.documentElement.dataset.desktopMaterial = material;
    document.documentElement.dataset.desktopControls = params.get('controls') ?? 'none';
    if (material !== 'none') document.documentElement.dataset.desktopPlatform = params.get('controls') === 'traffic' ? 'darwin' : 'win32';
    const caption = Number(params.get('caption'));
    if (caption > 0) document.documentElement.style.setProperty('--cngp-titlebar-width', `calc(100vw - ${caption}px)`);
  }
}

function Root() {
  const accent = app.use(s => s.accent);
  const theme = useMemo(() => buildTheme(accent), [accent]);
  useEffect(() => {
    applyCssVars(accent);
  }, [accent]);

  return (
    <XProvider
      locale={xZhCN}
      theme={theme}
      conversations={{ styles: { root: { padding: 0, gap: 2 } } }}
      sender={{ styles: { input: { fontSize: 16, lineHeight: 1.6 } } }}
      bubble={{ styles: { root: { paddingBlock: 12 } } }}
    >
      <ConfigProvider locale={zhCN}>
        <AntApp>
          <App />
        </AntApp>
      </ConfigProvider>
    </XProvider>
  );
}

createRoot(document.getElementById('root')!).render(<Root />);
