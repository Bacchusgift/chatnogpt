'use strict';

// 桌面壳的验收脚本。每个场景跑在一个单独的进程里，由 run.js 逐个拉起：
//   npx electron test/shell-main.js --scenario <名字> --out <截图目录> [--app <本地 Go 服务地址>] [--raise] [--focus]
//
// 它加载真正的 lib/app.js（不是另写一套），按场景做动作、截图，把检查结果写成 JSON。
// 为了不打扰正在用这台电脑的人，默认做了这几件事（加 --focus 恢复真实的显示和聚焦行为）：
//   窗口排在屏幕右下角，缩到 1120×760，以“不抢焦点”的方式显示；
//   外链不真的交给系统浏览器，只记录下来；
//   窗口被别的窗口挡住时不硬抢到前面，改用 PrintWindow 抓窗口自己画的内容
//   （--raise 只用于确实要看系统材质的那两张：临时提到最前面，截完立刻放回去）；
//   超过限定时间一定自己退出。

const electron = require('electron');
const { app, desktopCapturer, screen, shell, nativeImage } = electron;
const { execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { startTestServers, freePort } = require('./server');
const { sendWS } = require('./ws-client');

const args = parseArgs(process.argv.slice(2));
const SCENARIO = String(args.scenario || 'startup');
const OUT = path.resolve(String(args.out || path.join(__dirname, 'out')));
const FOCUS = Boolean(args.focus);
const RAISE = Boolean(args.raise);
const WIN = { width: 1120, height: 760 };
const result = { scenario: SCENARIO, startedAt: new Date().toISOString(), checks: [], shots: [], external: [], info: {} };
let boot = null; // 在 main() 里才加载：要先装好下面那些“不打扰别人”的替换
let nativeTray = null; // 壳内部真正的托盘对象，在它设置菜单时记下来
let backdropWin = null; // 垫在应用窗口后面的那块“壁纸”
const PROFILE_PREFIX = 'chatnogpt-desktop-test-'; // 这个进程的一次性数据目录的名字开头
let finishing = false;

const watchdog = setTimeout(() => finish(new Error('超过限定时间，场景没有跑完')), 90000);

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const [key, inline] = argv[i].slice(2).split('=');
    if (inline !== undefined) { parsed[key] = inline; continue; }
    parsed[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return parsed;
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function check(name, ok, detail) {
  result.checks.push({ name, ok: Boolean(ok), detail });
  return Boolean(ok);
}

function waitFor(probe, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`等不到：${label}`)), ms); });
  const tick = async () => { while (!(await probe())) await wait(60); };
  return Promise.race([tick().then(() => clearTimeout(timer)), timeout]);
}

function waitEvent(emitter, name, ms = 30000) {
  return new Promise((resolve, reject) => {
    const onEvent = (...rest) => { clearTimeout(timer); resolve(rest); };
    const timer = setTimeout(() => { emitter.removeListener(name, onEvent); reject(new Error(`等不到事件：${name}`)); }, ms);
    emitter.once(name, onEvent);
  });
}

// ---- 截图 ----
function save(file, image, how) {
  const full = path.join(OUT, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, image.toPNG());
  result.shots.push(how ? `${file}（${how}）` : file);
  return full;
}
// 页面自己的截图：只有网页内容，没有系统按钮和窗口边框；透明的地方 alpha 是 0
const shotPage = async (win, file) => save(file, await win.capturePage());
// 整屏截图里裁出一块，坐标是逻辑像素
async function cropScreen(rect) {
  const display = screen.getPrimaryDisplay();
  const thumb = await grabScreen(display);
  const k = thumb.getSize().width / display.size.width;
  return thumb.crop({ x: Math.round(rect.x * k), y: Math.round(rect.y * k), width: Math.round(rect.width * k), height: Math.round(rect.height * k) });
}
async function grabScreen(display) {
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: display.size.width, height: display.size.height },
  });
  return (sources.find(s => String(s.display_id) === String(display.id)) || sources[0]).thumbnail;
}
// 应用窗口的截图。整屏截图里裁出来的才有系统材质、圆角和系统按钮；
// 但窗口此刻要是被别的窗口挡住（这台电脑上有人正在用），裁出来的就是挡它的那个窗口。
// 所以先问一下窗口管理器“这个窗口现在有没有被挡住”：没被挡就整屏截图，被挡了就用 PrintWindow 抓窗口自己画的内容。
// raise 为 true 时临时把窗口提到最前面再截（只有确实要看系统材质时才用），截完立刻放回去。
async function shotWindow(win, file, { raise = false } = {}) {
  // Windows 不让后台程序拿前台，但允许它临时置顶；要用 screen-saver 这一档，默认的 floating 不生效。
  // 先把“壁纸”置顶，再把应用窗口置顶在它上面：这样玻璃区域透出来和圆角外面露出来的都是“壁纸”。
  if (raise) {
    if (backdropWin && !backdropWin.isDestroyed()) {
      backdropWin.setAlwaysOnTop(true, 'screen-saver');
      backdropWin.showInactive();
    }
    win.setAlwaysOnTop(true, 'screen-saver');
    win.showInactive();
  }
  win.moveTop();
  await wait(raise ? 1100 : 400);
  try {
    const occlusion = await ps({ Mode: 'occlusion', Hwnd: hwndOf(win) });
    (result.info.occlusion = result.info.occlusion || {})[file] = occlusion;
    if (raise || occlusion.clear) {
      const how = raise ? '临时提到最前面后整屏截图' : '整屏截图';
      // 提到最前面截的那张，连同窗口四周的“壁纸”一起截下来：玻璃区域透出来的和圆角外面露出来的都在图里
      const around = raise && backdropWin && !backdropWin.isDestroyed() ? backdropWin.getBounds() : null;
      const wide = around ? { x: Math.max(around.x, win.getBounds().x - 28), y: Math.max(around.y, win.getBounds().y - 28) } : null;
      if (wide) {
        wide.width = Math.min(around.x + around.width, win.getBounds().x + win.getBounds().width + 28) - wide.x;
        wide.height = Math.min(around.y + around.height, win.getBounds().y + win.getBounds().height + 28) - wide.y;
      }
      return save(file, await cropScreen(wide || win.getBounds()), how);
    }
    const tmp = path.join(os.tmpdir(), `chatnogpt-print-${process.pid}.png`);
    await ps({ Mode: 'print', Hwnd: hwndOf(win), Out: tmp });
    return save(file, nativeImage.createFromPath(tmp), `被别的窗口挡住，PrintWindow 抓窗口自身`);
  } finally {
    if (raise) {
      win.setAlwaysOnTop(false);
      if (backdropWin && !backdropWin.isDestroyed()) backdropWin.setAlwaysOnTop(false);
    }
  }
}
function transparentRatio(image) {
  const bitmap = image.toBitmap();
  let clear = 0;
  for (let i = 3; i < bitmap.length; i += 4) if (bitmap[i] < 8) clear++;
  return clear / (bitmap.length / 4);
}

// ---- 调 PowerShell 小工具（见 tools/win32.ps1）----
function ps(params) {
  const list = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'tools', 'win32.ps1')];
  for (const [key, value] of Object.entries(params)) {
    // 值为 true 的是开关参数，只要名字
    list.push(`-${key}`);
    if (value !== true) list.push(String(value));
  }
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', list, { windowsHide: true, encoding: 'utf8', timeout: 30000 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`PowerShell 执行失败：${String(stderr || error.message).trim().split('\n').slice(0, 4).join(' / ').slice(0, 500)}`));
      try { resolve(JSON.parse(stdout.trim())); } catch { reject(new Error(`PowerShell 没有返回结果：${stdout.slice(0, 200)}`)); }
    });
  });
}
const hwndOf = win => win.getNativeWindowHandle().readBigUInt64LE(0).toString();
const displayRect = () => screen.getPrimaryDisplay().workArea;

// 任务栏图标：直接抓任务栏这个窗口（不依赖它此刻有没有被别的窗口挡住），再裁出应用按钮附近的一段放大
// title 是候选名字：开发时任务栏按钮叫“Electron - 1 个运行窗口”，打包后叫“ChatNoGPT - …”
async function shotTaskbar(file, titles) {
  const raw = path.join(os.tmpdir(), `chatnogpt-taskbar-${process.pid}.png`);
  const info = await ps({ Mode: 'print', Class: 'Shell_TrayWnd', Out: raw });
  if (!info.found) throw new Error('找不到任务栏窗口');
  const strip = nativeImage.createFromPath(raw);
  fs.unlinkSync(raw);
  const taskbarTop = info.rect[1];
  let button = { found: false };
  for (const title of [].concat(titles)) {
    button = await ps({ Mode: 'taskbar-button', Name: title });
    if (button.found) break;
  }
  result.info.taskbarButton = button;
  if (!button.found) { save(file, strip, '任务栏整条'); return { found: false }; }
  const [bx, by, bw, bh] = button.rect;
  const half = Math.max(bw * 3, 150);
  const clip = { x: Math.max(0, bx - half), y: Math.max(taskbarTop, by - 8), width: half * 2, height: Math.min(bh + 16, info.rect[3] - taskbarTop) };
  clip.width = Math.min(clip.width, info.rect[2] - clip.x);
  const crop = strip.crop({ x: clip.x, y: clip.y - taskbarTop, width: clip.width, height: clip.height });
  save(file, crop.resize({ width: crop.getSize().width * 3 }), '任务栏按钮放大三倍');
  // 角标是小圆点还是数字：按钮右上角那一块里，数一数圆点那种蓝色（#5b8cff）的像素。
  // 一次只能有一个角标，所以那里有圆点，就说明没有被换成数字。
  const corner = { x: Math.round(bx + bw * 0.5), y: 0, width: Math.max(1, Math.round(bw * 0.5)), height: Math.max(1, Math.round(bh * 0.55)) };
  corner.y = Math.max(0, by - taskbarTop);
  const dot = countDotPixels(strip.crop(corner));
  (result.info.taskbarBadge = result.info.taskbarBadge || {})[file] = dot;
  return { found: true, rect: button.rect, dot };
}

// 圆点是 #5b8cff。任务栏、图标底色、数字角标（深灰底白字）里都没有这种蓝。
function countDotPixels(image) {
  const bgra = image.toBitmap();
  let n = 0;
  for (let i = 0; i < bgra.length; i += 4) {
    if (Math.abs(bgra[i + 2] - 0x5b) < 40 && Math.abs(bgra[i + 1] - 0x8c) < 40 && bgra[i] > 215) n++;
  }
  return n;
}

const js = (win, code) => win.webContents.executeJavaScript(code);
const TASKBAR_NAMES = ['ChatNoGPT', 'Electron'];

// 最小化 / 恢复窗口，但不激活它。Windows 上常规的“最小化”会顺手激活排在后面的下一个窗口，
// 可能打断正在用这台电脑的人，所以默认改用不激活的那种（加 --focus 时按真实行为来）。
async function setMinimized(win, minimized) {
  if (FOCUS || process.platform !== 'win32') {
    if (minimized) win.minimize(); else win.restore();
  } else {
    await ps({ Mode: 'show', Hwnd: hwndOf(win), Cmd: minimized ? 7 : 4 });
  }
  await wait(600);
}

// ---- 窗口摆放 ----
function cornerBounds() {
  const area = displayRect();
  return { x: area.x + area.width - WIN.width - 16, y: area.y + area.height - WIN.height - 16, width: WIN.width, height: WIN.height };
}
// 应用窗口一建出来就挪到右下角、缩到验收用的尺寸（这时它还是隐藏的），不会先在屏幕中央闪一下
app.on('browser-window-created', (_event, win) => {
  if (win.__isBackdrop) return;
  const bounds = win.getBounds();
  if (bounds.width >= 1000 && bounds.height >= 700) win.setBounds(cornerBounds());
});

// 一块明暗分明的“壁纸”垫在应用窗口后面。系统材质透出来的主要是壁纸的明暗（颜色会被压成灰调），
// 所以用大块的斜向亮带和暗带：玻璃区域里能看到它被糊开；窗口圆角外面露出来的也是它，而不是别人正在看的东西。
const WALLPAPER = '<!doctype html><body style="margin:0;overflow:hidden;cursor:default">'
  + '<div style="position:absolute;inset:0;background:repeating-linear-gradient(112deg,#f3efff 0 170px,#161a33 170px 340px)"></div>'
  + '<div style="position:absolute;inset:0;background:radial-gradient(closest-side at 10% 88%,rgba(91,140,255,.55),transparent 70%),radial-gradient(closest-side at 92% 12%,rgba(122,92,255,.5),transparent 70%)"></div>'
  + '<div style="position:absolute;left:30px;top:46px;font:700 30px system-ui;color:#ffffff;text-shadow:0 1px 6px rgba(0,0,0,.6)">桌面壁纸 · DESKTOP</div>'
  + '</body>';

async function createBackdrop() {
  const area = displayRect();
  const b = cornerBounds();
  const rect = { x: Math.max(area.x, b.x - 40), y: Math.max(area.y, b.y - 40) };
  rect.width = Math.min(area.x + area.width, b.x + b.width + 40) - rect.x;
  rect.height = Math.min(area.y + area.height, b.y + b.height + 16) - rect.y;
  const win = new electron.BrowserWindow({
    ...rect, show: false, frame: false, focusable: false, skipTaskbar: true, hasShadow: false,
    backgroundColor: '#f1e9ff', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.__isBackdrop = true;
  win.setMenu(null);
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(WALLPAPER));
  win.showInactive();
  backdropWin = win;
  result.info.backdrop = rect;
  return win;
}

// ---- 起一个壳 ----
async function openShell(url) {
  const api = boot({ url });
  if (!api) throw new Error('没拿到单实例锁（是不是已经开着一个桌面端？）');
  await waitFor(() => api.window && api.splash, 10000, '主窗口和启动画面建出来');
  api.tray.native = () => nativeTray;
  // 导航相关的事件按先后记下来，排查用
  const nav = (result.info.nav = []);
  const wc = api.window.webContents;
  for (const name of ['will-navigate', 'will-redirect', 'did-start-navigation', 'did-redirect-navigation', 'did-navigate', 'did-fail-load']) {
    wc.on(name, (first) => {
      const where = first && typeof first.url === 'string' ? first.url.slice(0, 90) : '';
      nav.push(`${name} ${where}${first && first.defaultPrevented ? '（已阻止）' : ''}`.trim());
    });
  }
  wc.on('console-message', (_event, level, message) => { (result.info.console = result.info.console || []).push(`${level} ${message}`.slice(0, 200)); });
  // 窗口和壳事件的先后顺序，排查用
  const started = Date.now();
  const lifecycle = (result.info.lifecycle = []);
  const mark = text => lifecycle.push(`${String(Date.now() - started).padStart(6)}ms ${text}`);
  mark('主窗口和启动画面建出来');
  app.on('browser-window-created', (_event, win) => {
    if (win.__isBackdrop) return;
    for (const name of ['ready-to-show', 'show', 'hide', 'close', 'closed']) win.on(name, () => mark(`${name} 窗口#${win.id}`));
  });
  for (const name of ['ready', 'offline', 'navigate', 'notification:clicked']) api.events.on(name, detail => mark(`事件 ${name}${typeof detail === 'string' ? ` ${detail.slice(0, 60)}` : ''}`));
  return api;
}

// ======================================================================
// 场景
// ======================================================================

// 启动：服务器很慢 → 先看到启动画面 → 页面加载完换成主窗口。主窗口里是玻璃测试页。
async function scenarioStartup(t) {
  const api = await openShell(`${t.servers.origin}/slow?to=%2Fbridge.html`);
  const ready = waitEvent(api.events, 'ready');
  await waitFor(() => api.splash.isVisible(), 10000, '启动画面显示出来');
  await wait(600);
  await shotPage(api.splash, '01-splash.png');
  await shotWindow(api.splash, '01-splash-window.png');
  result.info.splashTitle = api.splash.getTitle();
  check('加载期间显示的是启动画面，主窗口还没出面', api.splash.isVisible() && !api.window.isVisible());
  check('启动画面的窗口标题是产品名', api.splash.getTitle() === 'ChatNoGPT', api.splash.getTitle());

  await ready;
  await wait(900);
  await shotWindow(api.window, '02-glass-test-window.png', { raise: RAISE });
  const page = await api.window.capturePage();
  save('02-glass-test-page.png', page);
  result.info.transparentRatio = Number(transparentRatio(page).toFixed(3));
  check('页面加载完后启动画面撤掉，主窗口出面', !api.splash && api.window.isVisible());
  check('网页里透明的地方确实是透明的（透明像素占比 > 20%）', transparentRatio(page) > 0.2, result.info.transparentRatio);
  check('窗口标题固定为产品名', api.window.getTitle() === 'ChatNoGPT', api.window.getTitle());

  const backdrop = await ps({ Mode: 'backdrop', Hwnd: hwndOf(api.window) });
  result.info.dwm = backdrop;
  check('系统确认这个窗口用的是亚克力材质（DWM 背板类型 = 3）', backdrop.backdrop === 3, JSON.stringify(backdrop));
}

// 测试页上关于“网页和桌面壳的约定”的检查
async function probeContract(api, label) {
  const probe = await js(api.window, '__probe()');
  result.info[label] = probe;
  const atHead = probe.atHead;
  check('页面任何脚本运行之前，根元素上已经有 is-desktop', atHead.className.split(/\s+/).includes('is-desktop'), atHead.className);
  check('根元素上有 data-desktop-material，值为 acrylic', atHead.material === 'acrylic', String(atHead.material));
  check('根元素上有 data-desktop-platform 和 data-desktop-controls', atHead.platform === process.platform && atHead.controls === 'overlay', `${atHead.platform} / ${atHead.controls}`);
  check('页面脚本运行之前 window.chatnogptDesktop 就在了', atHead.bridge === 'object');
  check('桥上只有约定的四个成员', probe.bridgeKeys.join(',') === 'isDesktop,platform,onNotificationClick,setUnread', probe.bridgeKeys.join(','));
  check('拖动区：标了 data-app-drag 的顶栏可以拖动', probe.dragHeader === 'drag', probe.dragHeader);
  check('拖动区里的按钮不参与拖动', probe.dragButton === 'no-drag', probe.dragButton);
  check('没标 data-app-drag 的地方不能拖动', probe.bodyRegion === 'none', probe.bodyRegion);
  check('系统按钮区域的宽度可以用 env(titlebar-area-width) 算出来，和页面留出的一致', probe.reservedWidth > 80 && Math.abs(probe.reservedWidth - probe.headerPaddingRight) < 1, `${probe.reservedWidth} / ${probe.headerPaddingRight}`);
  check('桌面端运行在 Electron 里（UA 含 Electron）', /Electron\//.test(atHead.ua), atHead.ua);
}

async function scenarioBridge(t) {
  const api = await openShell(`${t.servers.origin}/bridge.html`);
  await waitEvent(api.events, 'ready');
  await wait(700);
  await probeContract(api, 'bridge');
  const probe = result.info.bridge;
  check('壳已经给页面的 Notification 挂上了点击监听', probe.atHead.hook === true, String(probe.atHead.hook));
  check('包过之后 Notification 仍然可以正常使用（permission / requestPermission / maxActions）', probe.notification.permission === 'granted' && probe.notification.requestPermission === 'function' && probe.notification.maxActions === 2, JSON.stringify(probe.notification));
  const instance = await js(api.window, `(() => { const n = new Notification('t', { silent: true, tag: 'x' }); n.close(); return { instance: n instanceof Notification, tag: n.tag }; })()`);
  check('new Notification() 返回的还是真正的通知对象', instance.instance === true && instance.tag === 'x', JSON.stringify(instance));
  check('窗口自身是亚克力材质', (await ps({ Mode: 'backdrop', Hwnd: hwndOf(api.window) })).backdrop === 3);

  // ---- 旧界面兼容：页面没调过 setUnread 时，壳看标题里的“（N）”判断有没有未读 ----
  await js(api.window, `document.title = '(3) ChatNoGPT'`);
  await waitFor(() => api.unread === true, 4000, '标题带计数时未读状态变成有');
  check('旧界面兼容：标题是“（3）ChatNoGPT”时算有未读', api.unread === true);
  check('窗口标题并没有跟着变（任务栏上不出现数字）', api.window.getTitle() === 'ChatNoGPT', api.window.getTitle());
  const badgeOn = await shotTaskbar('03-taskbar-unread-on.png', TASKBAR_NAMES);
  check('任务栏角标是小圆点，不是数字', badgeOn.found && badgeOn.dot > 40, `按钮右上角圆点那种蓝色的像素 ${badgeOn.dot} 个`);
  await js(api.window, `document.title = 'ChatNoGPT'`);
  await waitFor(() => api.unread === false, 4000, '标题恢复后未读状态变成没有');
  const badgeOff = await shotTaskbar('03-taskbar-unread-off.png', TASKBAR_NAMES);
  check('角标去掉以后那里没有圆点了', badgeOff.found && badgeOff.dot < 40, `按钮右上角圆点那种蓝色的像素 ${badgeOff.dot} 个`);

  // 网页自己调用的“应用角标”接口在桌面端里本来是生效的，会让图标上出现数字；壳把它换成了什么都不做
  const badging = await js(api.window, `(async () => { const has = typeof navigator.setAppBadge === 'function'; let error = ''; try { if (has) await navigator.setAppBadge(9); } catch (e) { error = String(e); } return { has, error, native: has && /native code/.test(String(navigator.setAppBadge)) }; })()`);
  await wait(500);
  result.info.badging = badging;
  check('网页自己调用的应用角标接口（navigator.setAppBadge）不起作用，图标上不会出现数字', !badging.has || (!badging.native && !badging.error && api.unread === false), JSON.stringify({ ...badging, unread: api.unread }));

  // ---- 新前端的做法：调 setUnread ----
  const unreadEvent = waitEvent(api.events, 'unread');
  await js(api.window, `chatnogptDesktop.setUnread(true)`);
  await unreadEvent;
  check('setUnread(true) 之后任务栏角标出现', api.unread === true);
  const badgeBridge = await shotTaskbar('03-taskbar-unread-on-bridge.png', TASKBAR_NAMES);
  check('setUnread 传出来的也是小圆点', badgeBridge.found && badgeBridge.dot > 40, `按钮右上角圆点那种蓝色的像素 ${badgeBridge.dot} 个`);
  await js(api.window, `chatnogptDesktop.setUnread(false)`);
  await waitFor(() => api.unread === false, 4000, 'setUnread(false) 生效');
  check('setUnread(false) 之后角标去掉', api.unread === false);
  await js(api.window, `chatnogptDesktop.setUnread(7)`);
  await waitFor(() => api.unread === true, 4000, 'setUnread(7) 算有未读');
  check('setUnread 传数字也只当“有未读”，不显示条数', api.unread === true);
  await js(api.window, `chatnogptDesktop.setUnread(0)`);
  await waitFor(() => api.unread === false, 4000, 'setUnread(0) 算没有未读');
  check('setUnread(0) 算没有未读', api.unread === false);
  // 页面调过 setUnread 以后标题就不再作为依据
  await js(api.window, `document.title = '(2) ChatNoGPT'`);
  await wait(500);
  check('页面调过 setUnread 之后，标题里的计数不再影响角标', api.unread === false);
  await js(api.window, `document.title = 'ChatNoGPT'`);

  // ---- 导航规则 ----
  const foreign = `${t.servers.foreignOrigin}/forbidden.html`;
  const stay = () => check('窗口仍然停在配置站点上', api.window.webContents.getURL().startsWith(t.servers.origin), api.window.webContents.getURL());
  await js(api.window, `location.href = ${JSON.stringify(foreign)}`);
  await wait(900);
  stay();
  check('页面里跳到站外地址：被取消，并交给系统浏览器', result.external.includes(foreign), result.external.join(' '));
  await js(api.window, `window.open(${JSON.stringify(foreign)}); undefined`);
  await wait(600);
  stay();
  check('window.open 打开站外地址：交给系统浏览器，不新开窗口', result.external.filter(u => u === foreign).length >= 2 && electron.BrowserWindow.getAllWindows().length === 2 /* 主窗口 + 壁纸 */);
  await js(api.window, `location.href = ${JSON.stringify(`${t.servers.origin}/redirect-out`)}`);
  await wait(1500);
  stay();
  check('服务器端跳转（302）到站外地址：被取消，并交给系统浏览器', result.external.filter(u => u === foreign).length >= 3, result.external.join(' '));
  check('站外服务器从头到尾没有收到过这个窗口的请求', t.servers.state.foreignHits === 0, `命中 ${t.servers.state.foreignHits} 次`);
  const created = new Promise(resolve => app.once('browser-window-created', (_e, win) => resolve(win)));
  await js(api.window, `window.open('about:blank'); undefined`);
  const popup = await created;
  await wait(300);
  check('window.open 打开非 http 地址（站内图片预览用的那种）：放行', popup && !popup.isDestroyed() && electron.BrowserWindow.getAllWindows().length === 3);
  check('弹出的窗口里没有桥', (await js(popup, 'typeof window.chatnogptDesktop')) === 'undefined');
  popup.destroy();
  await js(api.window, `location.hash = '#/inbox/1?x=1'`);
  await wait(400);
  check('站内路由（只改井号后面的部分）不受影响', /#\/inbox\/1\?x=1$/.test(api.window.webContents.getURL()), api.window.webContents.getURL());

  // ---- 通知被点击 ----
  // 这台电脑上有人开着全屏程序时系统不弹通知横幅，没法用系统界面去点一条真实的通知。
  // 这里在页面上给通知对象派发一次点击事件，走的是和真实点击完全相同的后续链路：
  // 页面里的监听 → 壳 → 显示窗口 → 通知页面。
  api.window.hide();
  await waitFor(() => !api.window.isVisible(), 3000, '窗口缩进托盘');
  await js(api.window, `window.__toastClicks = []; chatnogptDesktop.onNotificationClick(info => window.__toastClicks.push(info)); 'ok'`);
  const clicked = waitEvent(api.events, 'notification:clicked');
  await js(api.window, `(() => { const n = new Notification('ChatNoGPT 测试通知', { silent: true, tag: 'cngp-test-1' }); window.__toast = n; n.onclick = () => { window.__ownHandler = true; }; n.dispatchEvent(new Event('click')); n.close(); return 'ok'; })()`);
  const [info] = await clicked;
  check('通知被点击后壳收到了点击（带通知的标题和 tag）', info.title === 'ChatNoGPT 测试通知' && info.tag === 'cngp-test-1', JSON.stringify(info));
  await waitFor(() => api.window.isVisible(), 5000, '点击通知后窗口显示出来');
  check('窗口缩在托盘时点了通知：窗口显示出来', api.window.isVisible());
  await wait(500);
  const after = await js(api.window, '({ clicks: window.__toastClicks, own: window.__ownHandler === true })');
  check('页面通过 onNotificationClick 收到了这次点击', after.clicks.length === 1 && after.clicks[0].tag === 'cngp-test-1', JSON.stringify(after.clicks));
  check('页面自己挂在通知上的 onclick 照常生效', after.own === true);
  result.info.focusAfterReveal = api.window.isFocused();
  if (FOCUS) check('（真实聚焦行为）点击通知后窗口拿到了焦点', api.window.isFocused(), String(api.window.isFocused()));

  // ---- 最小化期间页面知道自己看不到了 ----
  // Chromium 自己是按“有没有被别的窗口完全挡住”来判断的，窗口最小化以后不一定算（在这台机器上时灵时不灵），
  // 所以由壳明确告诉页面。旧界面就是靠 document.hidden 决定“这条消息算不算没看过的”。
  const vis = () => js(api.window, '({ hidden: document.hidden, visibility: document.visibilityState, events: window.__vis.slice() })');
  await js(api.window, `window.__vis = []; document.addEventListener('visibilitychange', () => window.__vis.push(document.visibilityState)); 'ok'`);
  const visibleBefore = (await vis()).visibility === 'visible';
  await setMinimized(api.window, true);
  await waitFor(() => api.window.isMinimized(), 3000, '窗口最小化');
  await wait(300);
  const hiddenNow = await vis();
  result.info.visibilityMinimized = hiddenNow;
  // 窗口本来没被挡住时，最小化会让页面从 visible 变成 hidden，这时才谈得上“收到事件”
  check('窗口最小化时页面是 hidden（没被挡住过的窗口还会收到 visibilitychange 事件）', hiddenNow.hidden === true && hiddenNow.visibility === 'hidden' && (!visibleBefore || hiddenNow.events.includes('hidden')), JSON.stringify({ ...hiddenNow, visibleBefore }));
  await setMinimized(api.window, false);
  api.window.moveTop();
  await wait(500);
  const shownAgain = await vis();
  const clearNow = (await ps({ Mode: 'occlusion', Hwnd: hwndOf(api.window) })).clear;
  result.info.visibilityRestored = { ...shownAgain, coveredByOtherWindows: !clearNow };
  // 恢复以后壳不再插手：页面回到 visible；或者窗口正被别的窗口完全挡住，按系统的判断是 hidden（浏览器里也是这样）
  check('窗口恢复后壳不再插手页面的可见性', shownAgain.visibility === 'visible' || !clearNow, JSON.stringify(result.info.visibilityRestored));
}

async function scenarioCsp(t) {
  // 和 bridge.html 是同一个页面，只是响应头里带了很严的内容安全策略
  const api = await openShell(`${t.servers.origin}/csp.html`);
  await waitEvent(api.events, 'ready');
  await wait(700);
  await probeContract(api, 'csp');
  const probe = await js(api.window, '__probe()');
  check('页面有内容安全策略时，Notification 的点击监听照样挂得上', probe.atHead.hook === true, String(probe.atHead.hook));
  check('页面有内容安全策略时，拖动区的样式照样注入了', probe.dragHeader === 'drag' && probe.dragButton === 'no-drag');
}

async function scenarioOffline(t) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}/`;
  const api = await openShell(url);
  await waitEvent(api.events, 'offline');
  await wait(700);
  await shotWindow(api.window, '04-offline-window.png');
  await shotPage(api.window, '04-offline-page.png');
  const text = await js(api.window, '({ title: document.title, reason: document.querySelector(".reason").textContent, detail: document.querySelector(".detail").textContent, retry: document.querySelector("a.primary").href, browser: document.querySelectorAll("a.btn")[1].href, bridge: typeof window.chatnogptDesktop })');
  result.info.offline = text;
  check('连不上服务器时显示的是壳自带的断网页面', /连不上服务器/.test(text.title) && !api.splash && api.window.isVisible(), text.title);
  check('断网页面说清了原因（连接被拒绝）', text.reason.includes('服务器拒绝了连接'), `${text.reason} / ${text.detail}`);
  check('“重试”和“在浏览器中打开”都指向配置的地址', text.retry === url && text.browser === url, `${text.retry} / ${text.browser}`);
  check('断网页面上没有暴露给网页的桥', text.bridge === 'undefined');

  // 之后服务器起来了：点“重试” → 启动画面盖上来 → 加载成功
  const page = fs.readFileSync(path.join(__dirname, 'pages', 'bridge.html'), 'utf8');
  const server = http.createServer((_req, res) => setTimeout(() => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page), 2500));
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  // 点击会触发整页跳转，executeJavaScript 的返回值要等新页面加载完才送得到，所以这里不等它
  js(api.window, `document.querySelector('a.primary').click(); undefined`).catch(() => {});
  await waitFor(() => api.splash && api.splash.isVisible(), 6000, '点了重试后启动画面盖上来');
  await shotWindow(api.splash, '05-retry-cover-splash.png');
  check('点了“重试”以后，加载期间有启动画面盖在窗口上', api.splash && api.splash.isVisible() && api.window.isVisible());
  await waitEvent(api.events, 'ready', 20000);
  await wait(500);
  check('重试成功后启动画面撤掉，页面显示出来', !api.splash && api.window.webContents.getURL() === url, api.window.webContents.getURL());
  await new Promise(resolve => server.close(resolve));
}

// 托盘图标在系统的折叠区里，不打开系统面板就截不到；托盘菜单也只有“用户刚点过托盘图标”的进程才弹得出来
// （Windows 的前台限制，验收脚本没法自动去点托盘图标）。所以这个场景做两件事：
//   把壳实际加载的几个托盘图标文件放大排在一起截图；把托盘菜单的那份内容当作弹出菜单显示出来截图。
async function scenarioTray(t) {
  const api = await openShell(`${t.servers.origin}/bridge.html`);
  await waitEvent(api.events, 'ready');
  await wait(600);
  const { BRAND, paths } = require('../lib/config');
  const { trayMenuTemplate } = require('../lib/tray');

  // ---- 托盘菜单 ----
  const template = trayMenuTemplate({ brand: BRAND, onShow() {}, onQuit() {} });
  const labels = template.map(item => item.label || '|').join(',');
  check('托盘菜单是中文的：显示 ChatNoGPT、分隔线、退出', labels === `显示 ${BRAND.name},|,退出`, labels);
  const raw = path.join(os.tmpdir(), `chatnogpt-menu-${process.pid}.png`);
  // 先让 PowerShell 的监视程序起来（它启动要小一秒），再弹菜单。
  // 菜单一失去焦点就收起：正在用这台电脑的人这时刚好点了一下别处，这一轮就截不到，所以最多试三轮。
  let info = { found: false };
  for (let attempt = 1; attempt <= 3 && !info.found; attempt++) {
    const watcher = ps({ Mode: 'menu', OwnerPid: process.pid, Out: raw, Timeout: 4500 });
    await wait(1000);
    const menu = electron.Menu.buildFromTemplate(template);
    menu.popup({ window: api.window, x: 48, y: 72, callback() {} });
    info = await watcher;
    menu.closePopup();
    await wait(400);
  }
  result.info.trayMenu = info;
  check('菜单能正常显示出来', info.found, JSON.stringify(info));
  if (info.found && info.printed) save('06-tray-menu.png', nativeImage.createFromPath(raw), 'PrintWindow 抓菜单窗口');
  check('菜单收得回去', (await ps({ Mode: 'menu', OwnerPid: process.pid, Timeout: 400 })).found === false);

  // ---- 托盘图标 ----
  const files = ['tray/tray-on-dark.png', 'tray/tray-on-dark-unread.png', 'tray/tray-on-light.png', 'tray/tray-on-light-unread.png', 'badge-unread.png'];
  const cell = (file, bg) => {
    const url = 'data:image/png;base64,' + fs.readFileSync(path.join(paths.icons, file)).toString('base64');
    return `<div class="cell" style="background:${bg}"><img src="${url}" width="96" height="96"><img class="real" src="${url}"></div>`;
  };
  const html = '<body style="margin:0;padding:20px;background:#2a2a32;color:#ddd;font:13px system-ui">'
    + '<div style="width:800px;line-height:1.5">托盘图标。左起：深色任务栏上平时 / 有未读；浅色任务栏上平时 / 有未读；最后是任务栏图标角上的未读圆点。每格的大图是放大 6 倍的效果，右下角是实际大小。</div>'
    + '<div style="display:flex;gap:8px;margin-top:14px">' + cell(files[0], '#1f2026') + cell(files[1], '#1f2026') + cell(files[2], '#e9e9ee') + cell(files[3], '#e9e9ee') + cell(files[4], '#1f2026') + '</div>'
    + '<style>.cell{position:relative;width:160px;height:160px;border-radius:10px;display:grid;place-items:center}img{image-rendering:pixelated}.real{position:absolute;right:10px;bottom:10px;width:16px;height:16px}</style>'
    + '</body>';
  const sheet = new electron.BrowserWindow({ width: 920, height: 280, show: false, useContentSize: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  await sheet.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await wait(500);
  save('06-tray-icons.png', await sheet.capturePage(), '壳实际加载的图标文件');
  sheet.destroy();
}

async function scenarioApp(t) {
  const base = String(t.args.app || '').replace(/\/$/, '');
  if (!base) throw new Error('这个场景需要 --app 指向本地起的 Go 服务');
  const suffix = Date.now().toString(36);
  const post = async (p, body, token) => {
    const res = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
    return data;
  };
  // 两个测试账号，一段对话，对方先说三句，让窗口里有点内容
  const a = await post('/api/register', { name: `desk-a-${suffix}`, password: 'desktop-test' });
  const b = await post('/api/register', { name: `desk-b-${suffix}`, password: 'desktop-test' });
  const { conversation } = await post('/api/conversations/with', { peer_id: b.user.id }, a.token);
  const wsURL = `ws://${new URL(base).host}/ws?conv=${encodeURIComponent(conversation.id)}&token=${encodeURIComponent(b.token)}`;
  for (const content of ['晚上好，这是桌面端验收时发来的消息。', '这条消息是用来把窗口填出一点内容的。', '顺便看看右上角的系统按钮有没有挡住东西。']) {
    await sendWS(wsURL, { type: 'msg', content, client_msg_id: `t-${suffix}-${Math.random()}` });
  }

  const api = await openShell(`${base}/`);
  await waitEvent(api.events, 'ready');
  await waitFor(() => js(api.window, `!!document.querySelector('#authView:not(.hidden)')`), 15000, '登录页出现');
  await shotWindow(api.window, '07-login-window.png');
  const login = await js(api.window, `(() => ({ region: getComputedStyle(document.querySelector('.auth-view')).getPropertyValue('-webkit-app-region').trim(), card: getComputedStyle(document.querySelector('.auth-card')).getPropertyValue('-webkit-app-region').trim(), title: document.title }))()`);
  result.info.login = login;
  check('登录页：空白处可以拖动窗口，卡片本身不可以', login.region === 'drag' && login.card === 'no-drag', JSON.stringify(login));

  // 登录：把令牌写进页面自己的存储再刷新，结果和在登录框里登录一样。
  // 刷新同样要等新页面加载完 executeJavaScript 才返回，所以先挂好等待再触发。
  const reloaded = waitEvent(api.events, 'ready');
  js(api.window, `localStorage.setItem('cngp_token', ${JSON.stringify(a.token)}); location.reload(); undefined`).catch(() => {});
  await reloaded;
  await waitFor(() => js(api.window, `!!document.querySelector('#appView:not(.hidden)')`), 15000, '主界面出现');
  await wait(500);
  await js(api.window, `selectConv(${JSON.stringify(conversation.id)}); undefined`);
  await wait(1400);
  await shotWindow(api.window, '08-main-window.png', { raise: RAISE });
  await shotPage(api.window, '08-main-window-page.png');

  const layout = await js(api.window, `(() => {
    const region = sel => getComputedStyle(document.querySelector(sel)).getPropertyValue('-webkit-app-region').trim();
    const right = sel => { const r = document.querySelector(sel).getBoundingClientRect(); return Math.round(innerWidth - r.right); };
    const probe = document.createElement('div'); probe.style.cssText = 'position:absolute;visibility:hidden;width:env(titlebar-area-width,0px)'; document.body.appendChild(probe);
    const reserved = innerWidth - probe.getBoundingClientRect().width; probe.remove();
    const head = document.querySelector('.chat-head');
    return { reserved, headPaddingRight: parseFloat(getComputedStyle(head).paddingRight), buttonsClearance: right('#btnConvSearch'), brand: region('#sidebar .brand'), chatTitle: region('.chat-title'), headButtons: region('#btnConvSearch'), newConv: region('#btnNewConv'), messages: document.querySelectorAll('#messages .msg-ai').length, baseTitle: document.title };
  })()`);
  result.info.layout = layout;
  check('顶栏可以拖动：侧栏的品牌行、聊天区标题', layout.brand === 'drag' && layout.chatTitle === 'drag', `${layout.brand} / ${layout.chatTitle}`);
  check('顶栏上的按钮不在拖动区里，照常可点', ['none', 'no-drag'].includes(layout.headButtons) && ['none', 'no-drag'].includes(layout.newConv), `${layout.headButtons} / ${layout.newConv}`);
  check('右上角的按钮让开了系统按钮（按钮右边缘离窗口右边的距离 ≥ 系统按钮区宽度）', layout.buttonsClearance >= layout.reserved - 1 && Math.abs(layout.headPaddingRight - layout.reserved) < 1, `让出 ${layout.buttonsClearance}，系统按钮区 ${layout.reserved}，padding-right ${layout.headPaddingRight}`);
  check('对话内容正常显示', layout.messages >= 3, `${layout.messages} 条`);

  // ---- 真实的未读流程（一）：窗口最小化着 → 对方发来消息 → 页签标题带计数 → 任务栏角标出现 → 恢复窗口 → 角标消失 ----
  await setMinimized(api.window, true);
  const before = await shotTaskbar('09-taskbar-before.png', TASKBAR_NAMES);
  check('窗口最小化以后任务栏上还有它的按钮', api.window.isMinimized() && before.found, `最小化：${api.window.isMinimized()}，按钮：${before.found}`);
  await sendWS(wsURL, { type: 'msg', content: '窗口最小化的时候发来的消息', client_msg_id: `u-${suffix}` });
  try {
    await waitFor(() => api.unread === true, 12000, '后台收到消息后角标出现');
  } catch (error) {
    // 没等到就把页面和窗口当时的状态记下来，方便排查
    result.info.afterMessage = {
      page: await js(api.window, '({ hidden: document.hidden, visibility: document.visibilityState, title: document.title, messages: document.querySelectorAll("#messages .msg-ai").length, badges: document.querySelectorAll(".conv-unread").length })'),
      window: { minimized: api.window.isMinimized(), visible: api.window.isVisible() },
    };
    throw error;
  }
  const bg = await js(api.window, '({ hidden: document.hidden, title: document.title })');
  check('窗口最小化时对方发来消息：任务栏角标出现（有未读）', api.unread === true && bg.hidden === true, JSON.stringify(bg));
  check('窗口标题仍然是产品名，没有计数', api.window.getTitle() === 'ChatNoGPT', api.window.getTitle());
  const on = await shotTaskbar('09-taskbar-unread-on.png', TASKBAR_NAMES);
  check('“有未读”的截图截到了任务栏上的按钮', on.found);
  // 旧界面收到消息时还会自己调用“应用角标”接口（navigator.setAppBadge），那个接口会在图标上放数字。
  check('任务栏角标是小圆点，不是数字', on.found && on.dot > 40, `按钮右上角圆点那种蓝色的像素 ${on.dot} 个`);
  await setMinimized(api.window, false);
  await waitFor(() => api.unread === false, 8000, '窗口恢复后角标消失');
  check('恢复窗口后角标消失', api.unread === false);
  const off = await shotTaskbar('09-taskbar-unread-off.png', TASKBAR_NAMES);
  check('角标去掉以后那里没有圆点了', off.found && off.dot < 40, `按钮右上角圆点那种蓝色的像素 ${off.dot} 个`);

  // ---- 真实的未读流程（二）：关掉窗口（缩到托盘）→ 对方发来消息 → 未读状态变成有 ----
  // 缩到托盘以后任务栏上就没有这个程序的按钮了，角标也无处可放：这时的未读只体现在托盘图标角上的那个点上。
  api.window.hide();
  await waitFor(() => !api.window.isVisible(), 3000, '窗口缩进托盘');
  check('关掉窗口后缩进了托盘（窗口隐藏、托盘图标还在）', !!api.tray && !!nativeTray);
  await wait(600);
  const button = await ps({ Mode: 'taskbar-button', Name: 'Electron' });
  result.info.taskbarWhileHidden = button.found ? `任务栏按钮还在：${button.name}` : '任务栏上没有这个程序的按钮';
  await sendWS(wsURL, { type: 'msg', content: '窗口收起来的时候发来的消息', client_msg_id: `h-${suffix}` });
  await waitFor(() => api.unread === true, 12000, '缩在托盘时收到消息');
  check('关掉窗口缩在托盘，对方发来消息：未读状态变成有（托盘图标上加一个点）', api.unread === true);
  api.window.showInactive();
  await waitFor(() => api.unread === false, 8000, '打开窗口后未读消失');
  check('重新打开窗口后未读状态清掉', api.unread === false);
}

// 只测“窗口缩在托盘时点了通知，能不能真的显示并聚焦”。要加 --focus 跑（不装那些不抢焦感的替换）。
async function scenarioFocus(t) {
  if (!FOCUS) throw new Error('这个场景要加 --focus 跑');
  const api = await openShell(`${t.servers.origin}/bridge.html`);
  await waitEvent(api.events, 'ready');
  await wait(600);
  const state = async label => {
    const info = await ps({ Mode: 'backdrop', Hwnd: hwndOf(api.window) });
    result.info[label] = { visible: api.window.isVisible(), focused: api.window.isFocused(), foreground: info.isForeground, windowsAbove: info.windowsAbove, minimized: api.window.isMinimized() };
  };
  await state('shown');
  api.window.hide();
  await waitFor(() => !api.window.isVisible(), 3000, '窗口缩进托盘');
  await wait(400);
  const clicked = waitEvent(api.events, 'notification:clicked');
  js(api.window, `(() => { const n = new Notification('ChatNoGPT 测试通知', { silent: true, tag: 'cngp-focus' }); n.dispatchEvent(new Event('click')); n.close(); })()`).catch(() => {});
  await clicked;
  await wait(700);
  await state('afterNotificationClick');
  check('点了通知后窗口显示出来', result.info.afterNotificationClick.visible);
  check('点了通知后窗口排到了最前面（Z 序里没有别的普通窗口压在它上面）', result.info.afterNotificationClick.windowsAbove === 0, `上面还压着 ${result.info.afterNotificationClick.windowsAbove} 个窗口`);
  check('置顶只是临时的：事后窗口并不是“总在最前”', api.window.isAlwaysOnTop() === false);
}

const SCENARIOS = { focus: scenarioFocus, startup: scenarioStartup, bridge: scenarioBridge, csp: scenarioCsp, offline: scenarioOffline, tray: scenarioTray, app: scenarioApp };

async function main() {
  // 真正的托盘对象在壳的内部，验收脚本要直接操作它来弹出菜单：在它设置菜单时把实例记下来
  const trayProto = electron.Tray.prototype;
  const realSetContextMenu = trayProto.setContextMenu;
  trayProto.setContextMenu = function patched(menu) {
    nativeTray = this;
    return realSetContextMenu.call(this, menu);
  };
  if (!FOCUS) {
    // 不抢焦点：把“显示并激活”换成“显示但不激活”
    electron.BrowserWindow.prototype.show = function () { this.showInactive(); };
    electron.BrowserWindow.prototype.focus = function () {};
  }
  // 外链只记录，不真的打开别人的浏览器
  shell.openExternal = url => { result.external.push(String(url)); return Promise.resolve(); };
  // 用一次性的数据目录：不碰这台电脑上真实桌面端的登录态和设置。
  // 这个目录要等进程退出以后才删得干净，所以上一轮留下的在这里顺手删掉（只删十分钟以前的，免得删到同时在跑的另一轮）。
  const temp = os.tmpdir();
  for (const name of fs.readdirSync(temp)) {
    if (!name.startsWith(PROFILE_PREFIX)) continue;
    const dir = path.join(temp, name);
    try {
      if (Date.now() - fs.statSync(dir).mtimeMs < 10 * 60 * 1000) continue;
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* 还被占着就留给下一轮 */ }
  }
  app.setPath('userData', fs.mkdtempSync(path.join(temp, PROFILE_PREFIX)));
  if (!SCENARIOS[SCENARIO]) throw new Error(`没有这个场景：${SCENARIO}`);
  ({ boot } = require('../lib/app'));

  await app.whenReady();
  await createBackdrop();
  const servers = await startTestServers();
  try {
    await SCENARIOS[SCENARIO]({ args, servers });
  } finally {
    await servers.close();
  }
}

async function finish(error) {
  // 只认第一次：出过错以后其它的超时、报错不再覆盖它，也不重复退出
  if (finishing) return;
  finishing = true;
  clearTimeout(watchdog);
  if (error) result.error = String((error && error.stack) || error);
  result.ok = !error && result.checks.every(c => c.ok);
  result.finishedAt = new Date().toISOString();
  const file = path.join(OUT, 'results', `${SCENARIO}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  for (const line of result.checks) console.log(`${line.ok ? 'PASS' : 'FAIL'}  ${line.name}${line.ok ? '' : `  ← ${line.detail}`}`);
  for (const shot of result.shots) console.log(`SHOT  ${shot}`);
  if (error) console.error('ERROR', result.error);
  for (const win of electron.BrowserWindow.getAllWindows()) { try { win.destroy(); } catch { /* 已经没了 */ } }
  app.exit(result.ok ? 0 : 1);
}

process.on('unhandledRejection', error => finish(error));
main().then(() => finish(), finish);
