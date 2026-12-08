'use strict';

// 桌面壳的验收脚本。每个场景跑在一个单独的进程里，由 run.js 逐个拉起：
//   npx electron test/shell-main.js --scenario <名字> --out <截图目录> [--app <本地 Go 服务地址>] [--raise] [--focus]
//
// 它加载真正的 lib/app.js（不是另写一套），按场景做动作、截图，把检查结果写成 JSON。
// 为了不打扰正在用这台电脑的人，默认做了这几件事（加 --focus 恢复真实的显示和聚焦行为）：
//   窗口排在屏幕左下角，缩到 1120×760，以“不抢焦点”的方式显示（左下角没有系统通知卡片来挡）；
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
const scenarioNext = require('./scenario-next');
const scenarioActive = require('./scenario-active');
const { screenAgreesWithPage } = require('./colors');

const args = parseArgs(process.argv.slice(2));
const SCENARIO = String(args.scenario || 'startup');
const OUT = path.resolve(String(args.out || path.join(__dirname, 'out')));
const FOCUS = Boolean(args.focus);
const RAISE = Boolean(args.raise);
const WIN = { width: 1120, height: 760 };
const result = { scenario: SCENARIO, startedAt: new Date().toISOString(), checks: [], shots: [], external: [], info: {} };
let boot = null; // 在 main() 里才加载：要先装好下面那些“不打扰别人”的替换
let nativeTray = null; // 壳内部真正的托盘对象，在它设置菜单时记下来
let lastTrayImage = null; // 壳最后一次交给托盘的那张图
let profileDir = ''; // 这个进程用的一次性数据目录
let backdropWin = null; // 垫在应用窗口后面的那块“壁纸”
let backdropKind = 'bands'; // 现在垫着的是哪一张
const PROFILE_PREFIX = 'chatnogpt-desktop-test-'; // 这个进程的一次性数据目录的名字开头
let finishing = false;

// 场景卡住也不让它一直占着屏幕。对着新界面的那个场景要做的事情多，给的时间也长
const watchdog = setTimeout(() => finish(new Error('超过限定时间，场景没有跑完')), SCENARIO === 'app' ? 200000 : 90000);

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

// 某一项因为当时的条件测不了（比如窗口被别人完全挡住）：记一笔“没测”和原因，不算通过，也不算没通过
function skip(name, reason) {
  (result.skipped = result.skipped || []).push({ name, reason });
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
// 返回 { image, scale, origin, how }：scale 是一个逻辑像素占几个图像像素，origin 是图像左上角在屏幕上的位置（逻辑像素）。
// forcePrint 为 true 时不看屏幕，一律用 PrintWindow 抓窗口自己画的内容（排查“屏幕上的和页面自己画的不是一回事”时用）。
async function captureWindow(win, { raise = false, forcePrint = false } = {}) {
  // Windows 不让后台程序拿前台，但允许它临时置顶；要用 screen-saver 这一档，默认的 floating 不生效。
  // 先把“壁纸”置顶，再把应用窗口置顶在它上面：这样玻璃区域透出来和圆角外面露出来的都是“壁纸”。
  if (raise) {
    if (backdropWin && !backdropWin.isDestroyed()) {
      backdropWin.setAlwaysOnTop(true, 'screen-saver');
      backdropWin.showInactive();
    }
    win.setAlwaysOnTop(true, 'screen-saver');
    // 窗口已经开着就不要再碰它：对已经是前台的那个窗口调 showInactive，可能让系统不再把它当成活动的窗口，
    // 系统材质就退回成一整块纯色（active 场景要看的是前台时的样子）
    if (!win.isVisible()) win.showInactive();
  }
  win.moveTop();
  await wait(raise ? 1100 : 400);
  // 启动画面这类待不久的窗口，可能等这一下的时候已经关了
  if (win.isDestroyed()) throw new Error('窗口已经关掉了');
  try {
    const occlusion = await ps({ Mode: 'occlusion', Hwnd: hwndOf(win) });
    const bounds = win.getBounds();
    const around = raise && backdropWin && !backdropWin.isDestroyed() ? backdropWin.getBounds() : null;
    if ((raise || occlusion.clear) && !forcePrint) {
      // 范围就是“壁纸”那一块（窗口在它里面，四周已经留了边）：图里只有窗口和壁纸，不会带上别人的窗口。
      // 窗口要是有一截伸出了“壁纸”，就取两个合起来的那一片
      const area = displayRect();
      const wide = around ? {
        x: Math.max(area.x, Math.min(around.x, bounds.x)),
        y: Math.max(area.y, Math.min(around.y, bounds.y)),
      } : null;
      if (wide) {
        wide.width = Math.min(area.x + area.width, Math.max(around.x + around.width, bounds.x + bounds.width)) - wide.x;
        wide.height = Math.min(area.y + area.height, Math.max(around.y + around.height, bounds.y + bounds.height)) - wide.y;
      }
      const rect = wide || bounds;
      // 整屏截图是按逻辑像素出的图（一个逻辑像素一个图像像素）
      return { image: await cropScreen(rect), scale: 1, origin: { x: rect.x, y: rect.y }, how: raise ? '临时提到最前面后整屏截图' : '整屏截图', occlusion };
    }
    const tmp = path.join(os.tmpdir(), `chatnogpt-print-${process.pid}.png`);
    await ps({ Mode: 'print', Hwnd: hwndOf(win), Out: tmp });
    const image = nativeImage.createFromPath(tmp);
    fs.unlinkSync(tmp);
    return { image, scale: image.getSize().width / bounds.width, origin: { x: bounds.x, y: bounds.y }, how: '被别的窗口挡住，PrintWindow 抓窗口自身', occlusion };
  } finally {
    // 取消置顶的次序有讲究：先取消“壁纸”的（它落到普通窗口的最上面），再取消应用窗口的（它落在“壁纸”上面）。
    // 反过来做的话“壁纸”会压在应用窗口上面，把它整个盖住——窗口一被盖住系统就不让页面重画了
    if (raise) {
      if (backdropWin && !backdropWin.isDestroyed()) backdropWin.setAlwaysOnTop(false);
      win.setAlwaysOnTop(false);
    }
  }
}
// 只从屏幕上把窗口那一块裁下来，不对窗口做任何操作（要看“现在这个状态下”的样子时用）。pad 是四周多裁多少逻辑像素
async function grabWindow(win, pad = 0) {
  const b = win.getBounds();
  const display = screen.getPrimaryDisplay();
  const rect = { x: Math.max(0, b.x - pad), y: Math.max(0, b.y - pad) };
  rect.width = Math.min(display.size.width, b.x + b.width + pad) - rect.x;
  rect.height = Math.min(display.size.height, b.y + b.height + pad) - rect.y;
  return { image: await cropScreen(rect), scale: 1, origin: { x: rect.x, y: rect.y }, how: '整屏截图' };
}
async function shotWindow(win, file, { raise = false } = {}) {
  let shot = await captureWindow(win, { raise });
  if (!shot.how.includes('PrintWindow')) {
    // 从屏幕上截的图要核对一下：人离开久了显示器会休眠，那时屏幕上的画面不再更新，截到的是很久以前的残影
    const page = await win.capturePage();
    const live = screenAgreesWithPage(page, page.getSize().width / win.getContentSize()[0], shot, win.getBounds());
    (result.info.screen = result.info.screen || {})[file] = live;
    if (!live.live) shot = await captureWindow(win, { forcePrint: true });
  }
  (result.info.occlusion = result.info.occlusion || {})[file] = shot.occlusion;
  save(file, shot.image, shot.how);
  return shot;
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
// 摆在左下角。不摆右下角：右下角是系统弹通知卡片的地方，一有通知就压在窗口上，从屏幕上截的图就被挡住一块
// （这个验收自己就会发通知，别的程序也在发）
function cornerBounds() {
  const area = displayRect();
  return { x: area.x + 16, y: area.y + area.height - WIN.height - 16, width: WIN.width, height: WIN.height };
}
// 应用窗口一建出来就挪到左下角、缩到验收用的尺寸（这时它还是隐藏的），不会先在屏幕中央闪一下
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
  // 先按小尺寸建、建好再摆到位置上：上面那个“一建出来就挪到左下角”的处理会把够大的窗口一律改成应用窗口的尺寸
  const win = new electron.BrowserWindow({
    x: rect.x, y: rect.y, width: 800, height: 600, show: false, frame: false, focusable: false, skipTaskbar: true, hasShadow: false,
    backgroundColor: '#f1e9ff', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.__isBackdrop = true;
  win.setBounds(rect);
  win.setMenu(null);
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(WALLPAPER));
  win.showInactive();
  backdropWin = win;
  result.info.backdrop = rect;
  return win;
}

// 换掉垫在应用窗口后面的那块“壁纸”。light 是一整块很亮的白，用来看亮壁纸透过来时侧栏上的字还看不看得清。
const BACKDROP_LIGHT = '<!doctype html><body style="margin:0;overflow:hidden;background:#f4f4f6"></body>';
async function setBackdrop(kind) {
  if (!backdropWin || backdropWin.isDestroyed()) return false;
  await backdropWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(kind === 'light' ? BACKDROP_LIGHT : WALLPAPER));
  // 等它真的画出来（被挡住的窗口可能要晚一点才画）
  await wait(400);
  backdropWin.showInactive();
  backdropWin.moveTop();
  // “壁纸”要紧挨在应用窗口后面、别的窗口前面。刚把它提到了最前面，再把应用窗口挪回它上面：
  // 不然应用窗口被“壁纸”整个盖住，系统就不让页面重画了（菜单收起的动画会走不完）
  // （从最下面的一个开始挪，原来在上面的还在上面）
  for (const other of electron.BrowserWindow.getAllWindows().slice().reverse()) {
    if (other !== backdropWin && !other.isDestroyed() && other.isVisible() && !other.isMinimized()) other.moveTop();
  }
  backdropKind = kind;
  return true;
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
  // 1.2.1 起：壳在建窗口之前把应用主题固定为深色，材质深浅和页面配色都不跟随系统外观（INTEGRATION.md 第 3 节）
  result.info.themeSource = electron.nativeTheme.themeSource;
  check('壳把应用主题固定为深色（nativeTheme.themeSource = dark）', electron.nativeTheme.themeSource === 'dark', String(result.info.themeSource));
  const ready = waitEvent(api.events, 'ready');
  await waitFor(() => api.splash.isVisible(), 10000, '启动画面显示出来');
  await wait(600);
  await shotPage(api.splash, '01-splash.png');
  // 页面要是恰好在这时加载完，启动画面就被撤掉了，这一张截不到：记一笔，不算没通过
  await shotWindow(api.splash, '01-splash-window.png').catch(error => skip('启动画面在屏幕上的样子（01-splash-window.png）', `截这一张的时候页面刚好加载完，启动画面已经撤掉了（${error.message}）`));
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

  // ---- 未读只认 setUnread：标题里写了条数也不算（壳里没有看标题的兼容逻辑了） ----
  await js(api.window, `document.title = '(3) ChatNoGPT'`);
  await wait(500);
  check('标题里写了未读条数，也不会出现角标', api.unread === false);
  check('窗口标题并没有跟着变（任务栏上不出现数字）', api.window.getTitle() === 'ChatNoGPT', api.window.getTitle());
  await js(api.window, `document.title = 'ChatNoGPT'`);

  // 网页自己调用的“应用角标”接口在桌面端里本来是生效的，会让图标上出现数字；壳把它换成了什么都不做
  const badging = await js(api.window, `(async () => { const has = typeof navigator.setAppBadge === 'function'; let error = ''; try { if (has) await navigator.setAppBadge(9); } catch (e) { error = String(e); } return { has, error, native: has && /native code/.test(String(navigator.setAppBadge)) }; })()`);
  await wait(500);
  result.info.badging = badging;
  check('网页自己调用的应用角标接口（navigator.setAppBadge）不起作用，图标上不会出现数字', !badging.has || (!badging.native && !badging.error && api.unread === false), JSON.stringify({ ...badging, unread: api.unread }));

  // ---- 页面的做法：调 setUnread ----
  const unreadEvent = waitEvent(api.events, 'unread');
  await js(api.window, `chatnogptDesktop.setUnread(true)`);
  await unreadEvent;
  check('setUnread(true) 之后任务栏角标出现', api.unread === true);
  const badgeOn = await shotTaskbar('03-taskbar-unread-on.png', TASKBAR_NAMES);
  check('任务栏角标是小圆点，不是数字', badgeOn.found && badgeOn.dot > 40, `按钮右上角圆点那种蓝色的像素 ${badgeOn.dot} 个`);
  await js(api.window, `chatnogptDesktop.setUnread(false)`);
  await waitFor(() => api.unread === false, 4000, 'setUnread(false) 生效');
  const badgeOff = await shotTaskbar('03-taskbar-unread-off.png', TASKBAR_NAMES);
  check('setUnread(false) 之后角标去掉', badgeOff.found && badgeOff.dot < 40, `按钮右上角圆点那种蓝色的像素 ${badgeOff.dot} 个`);
  await js(api.window, `chatnogptDesktop.setUnread(7)`);
  await waitFor(() => api.unread === true, 4000, 'setUnread(7) 算有未读');
  check('setUnread 传数字也只当“有未读”，不显示条数', api.unread === true);
  await js(api.window, `chatnogptDesktop.setUnread(0)`);
  await waitFor(() => api.unread === false, 4000, 'setUnread(0) 算没有未读');
  check('setUnread(0) 算没有未读', api.unread === false);

  // ---- 页面重新加载以后，之前的未读状态不作数 ----
  await js(api.window, `chatnogptDesktop.setUnread(true)`);
  await waitFor(() => api.unread === true, 4000, 'setUnread(true)');
  const reloaded = waitEvent(api.events, 'ready');
  js(api.window, `location.reload(); undefined`).catch(() => {});
  await reloaded;
  await wait(300);
  check('页面重新加载以后未读状态清零（等新页面自己再报）', api.unread === false);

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
  // 所以由壳明确告诉页面。页面就是靠 document.hidden 判断“用户现在看不看得到这条消息”的。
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
  // 临时目录里那张原图用完就删（之前每跑一次留一张）
  fs.rmSync(raw, { force: true });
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

// active 和 active-next 不在默认清单里：它们要把窗口真正拿到前台，只在没人在用这台电脑的时候
// 用 --only active,active-next --focus --app <地址> 单独跑
const SCENARIOS = { focus: scenarioFocus, startup: scenarioStartup, bridge: scenarioBridge, csp: scenarioCsp, offline: scenarioOffline, tray: scenarioTray, app: t => scenarioNext(t, buildContext()), active: t => scenarioActive.glass(t, buildContext()), 'active-next': t => scenarioActive.next(t, buildContext()), probe: t => scenarioActive.probe(t, buildContext()) };

// 对着新界面的两个场景放在 scenario-next.js / scenario-active.js 里，这里把它们要用的工具递过去
function buildContext() {
  return {
    args, result, check, skip, js, wait, waitFor, waitEvent, ps, hwndOf, save, shotPage, shotWindow, shotTaskbar, captureWindow, grabWindow, setMinimized, setBackdrop, openShell,
    nativeTray: () => nativeTray,
    trayImage: () => lastTrayImage,
    backdrop: () => backdropWin,
    backdropKind: () => backdropKind,
    electron,
    BRAND: require('../lib/config').BRAND,
    profileDir,
    RAISE,
    FOCUS,
    TASKBAR_NAMES,
  };
}

async function main() {
  // 真正的托盘对象在壳的内部，验收脚本要直接操作它来弹出菜单：在它设置菜单时把实例记下来，
  // 在它换图标时把那张图记下来（验收要看托盘图标是不是换成了带小圆点的那一张）
  const trayProto = electron.Tray.prototype;
  const realSetContextMenu = trayProto.setContextMenu;
  trayProto.setContextMenu = function patched(menu) {
    nativeTray = this;
    return realSetContextMenu.call(this, menu);
  };
  const realSetImage = trayProto.setImage;
  trayProto.setImage = function patchedImage(image) {
    lastTrayImage = image;
    return realSetImage.call(this, image);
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
  profileDir = fs.mkdtempSync(path.join(temp, PROFILE_PREFIX));
  app.setPath('userData', profileDir);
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
  for (const line of result.skipped || []) console.log(`SKIP  ${line.name}  ← ${line.reason}`);
  if (error) console.error('ERROR', result.error);
  for (const win of electron.BrowserWindow.getAllWindows()) { try { win.destroy(); } catch { /* 已经没了 */ } }
  app.exit(result.ok ? 0 : 1);
}

process.on('unhandledRejection', error => finish(error));
main().then(() => finish(), finish);
