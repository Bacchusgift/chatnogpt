'use strict';

// 两个“把窗口真正拿到前台”的场景，只在没人在用这台电脑的时候跑，而且要加 --focus（不然窗口不会被真的激活），
// 显示器也要开着：显示器休眠或者没接的时候（人不在、只远程用），系统不画材质的模糊，屏幕上还会留着已经关掉的窗口
// （2026-12-07 实测：窗口在前台，玻璃区域量出来标准差是 0）。
// 窗口在前台时亚克力才透出后面内容的模糊，不在前台时是一整块纯色。拿前台会打断正在用这台电脑的人，
// 所以先看已经空闲了多久，不到十分钟就什么都不做，只记一笔跳过了。
//   active       玻璃测试页：前台时材质本身的样子
//   active-next  新界面：后面垫两种“壁纸”各量一次，看侧栏上的字还看不看得清（需要 --app 指向本地服务）
// 壳只在启动时认一个站点，所以这是两个场景、两个进程，不能在同一个窗口里从测试页跳到新界面。

const { contrast, hex, medianColor, lumaStats, textContrast, screenAgreesWithPage } = require('./colors');
const { sendWS } = require('./ws-client');

const MIN_IDLE = 600;

// 侧栏上几种文字在页面上的位置（逻辑像素）
const TEXT_RECTS = `(() => { const out = {}; const pick = (k, s) => { const el = document.querySelector(s); if (!el) return; const r = el.getBoundingClientRect(); if (r.width && r.height) out[k] = { x: r.left, y: r.top, width: r.width, height: r.height }; }; pick('brand', '.cx-side-brand-name'); pick('nav', '.cx-nav-label'); pick('section', '.cx-side-section-title'); pick('convName', '.cx-conv-name'); pick('convExcerpt', '.cx-conv-excerpt'); pick('convTime', '.cx-conv-time'); pick('account', '.cx-account-name'); pick('tool', '.cx-side-tool .anticon'); return out; })()`;

// 没人在用这台电脑才继续；返回 false 表示这一轮跳过
async function nobodyIsUsing(ctx) {
  const { result, ps } = ctx;
  if (!ctx.FOCUS) { result.info.skipped = '要加 --focus 跑（不然窗口不会被真的激活）'; return false; }
  const idle = await ps({ Mode: 'idle' });
  result.info.idle = idle;
  if (!(idle.idleSeconds >= MIN_IDLE)) { result.info.skipped = `有人正在用这台电脑（${idle.idleSeconds} 秒前还有输入），不拿前台`; return false; }
  return true;
}

// 把“壁纸”和应用窗口提到最前面，再按壳真实的做法显示、聚焦。
// 系统对“总在最前”的窗口一律用纯色的材质（见 probe 场景），所以叫到前面以后要把两个窗口都取消置顶，
// 再把“壁纸”紧挨着排到应用窗口后面——这样看到的才是用户实际会看到的样子。
async function bringToFront(ctx, api) {
  const { wait } = ctx;
  const win = api.window;
  const backdrop = ctx.backdrop();
  const alive = () => backdrop && !backdrop.isDestroyed();
  if (alive()) {
    backdrop.setAlwaysOnTop(true, 'screen-saver');
    backdrop.showInactive();
  }
  win.setAlwaysOnTop(true, 'screen-saver');
  api.reveal();
  await wait(1300);
  // 再按“壁纸在下、窗口在上”的顺序取消置顶：先取消壁纸的（它落到普通窗口的最上面），再取消窗口的（它落在壁纸上面）。
  // 这里不对壁纸窗口调 showInactive：实测那一下会让应用窗口丢掉前台，而 focus() 要不回来
  if (alive()) backdrop.setAlwaysOnTop(false);
  win.setAlwaysOnTop(false);
  await wait(800);
  return (await ctx.ps({ Mode: 'backdrop', Hwnd: ctx.hwndOf(win) })).isForeground;
}

// 屏幕上的画面是不是在更新。人离开久了显示器会休眠，那时截屏截到的是很久以前的画面（实测：窗口都关掉了，
// 那一块还留着启动画面的残影），不能拿来当证据。用“页面自己画的不透明的地方和屏幕截图对不对得上”来判断。
async function screenIsLive(ctx, win) {
  const page = await win.capturePage();
  const shot = await ctx.grabWindow(win);
  const pageScale = page.getSize().width / win.getContentSize()[0];
  const agreement = screenAgreesWithPage(page, pageScale, shot, win.getBounds());
  if (agreement.live !== true) {
    // 对不上时把两张图留下来（只有窗口自己那一块），看看到底是屏幕没在更新，还是别的窗口压在上面
    ctx.save('debug-not-live-page.png', page);
    ctx.save('debug-not-live-screen.png', shot.image);
  }
  return { ...agreement, live: agreement.live === true };
}

// 页面上的逻辑像素 → 窗口截图里的图像像素
function pageRect(win, shot, rect) {
  const b = win.getBounds(); const k = shot.scale;
  return { x: (b.x - shot.origin.x + rect.x) * k, y: (b.y - shot.origin.y + rect.y) * k, width: rect.width * k, height: rect.height * k };
}

// ---- active：玻璃测试页 ----
async function glass(t, ctx) {
  const { check, result, js, wait, waitEvent, captureWindow, openShell, setBackdrop } = ctx;
  if (!(await nobodyIsUsing(ctx))) return;
  const api = await openShell(`${t.servers.origin}/bridge.html`);
  const win = api.window;
  await waitEvent(api.events, 'ready');
  await wait(600);
  await setBackdrop('bands');
  const foreground = await bringToFront(ctx, api);
  const state = await ctx.ps({ Mode: 'backdrop', Hwnd: ctx.hwndOf(win) });
  result.info.front = state;
  const live = await screenIsLive(ctx, win);
  result.info.screen = live;
  if (!live.live) { result.info.skipped = `屏幕上的画面没有在更新（页面自己画的和屏幕截图对得上的只有 ${live.ratio}，亮像素的占比 ${live.textRatio} 倍），多半是显示器休眠了。这一轮的前台截图不可信，不算数`; return; }
  check('窗口拿到了前台', foreground === true, JSON.stringify(state));
  check('窗口没有停在“总在最前”（置顶的窗口系统只给纯色的材质）', win.isAlwaysOnTop() === false);
  const shot = await ctx.grabWindow(win);
  ctx.save('30-active-glass-test.png', shot.image);
  // 清玻璃那一栏：中间三分之一，取下面没有字的那一段（取到标题和说明文字的话，字本身就够让“明暗有变化”成立）
  const colW = Math.round(win.getBounds().width / 3);
  const glassArea = lumaStats(shot.image, pageRect(win, shot, { x: colW + 30, y: 330, width: colW - 60, height: win.getBounds().height - 370 }));
  result.info.glassOnScreen = glassArea;
  check('前台时玻璃区域透出来的是被糊开的壁纸（明暗有变化），不是一整块纯色', foreground && glassArea.std > 6, JSON.stringify(glassArea));
}

// ---- active-next：新界面 ----
async function next(t, ctx) {
  const { args, check, result, js, wait, waitFor, waitEvent, captureWindow, openShell, setBackdrop } = ctx;
  if (!(await nobodyIsUsing(ctx))) return;
  const base = String(args.app || '').replace(/\/$/, '');
  if (!base) throw new Error('这个场景需要 --app 指向本地起的 Go 服务（用 -ui=next 起）');

  const suffix = Date.now().toString(36);
  const password = 'desktop-test';
  const post = async (p, body, token) => {
    const res = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
    return data;
  };
  const me = await post('/api/register', { name: `desk-a-${suffix}`, password });
  const other = await post('/api/register', { name: `desk-b-${suffix}`, password });
  const { conversation } = await post('/api/conversations/with', { peer_id: other.user.id }, me.token);
  const wsURL = `ws://${new URL(base).host}/ws?conv=${encodeURIComponent(conversation.id)}&token=${encodeURIComponent(other.token)}`;
  for (const content of ['窗口在前台时，看看侧栏上的字还看不看得清。', '这是第二条，用来把对话区填出一点内容。', '第三条。']) {
    await sendWS(wsURL, { type: 'msg', content, client_msg_id: `t-${suffix}-${Math.random()}` });
  }

  const api = await openShell(`${base}/`);
  const win = api.window;
  await waitEvent(api.events, 'ready');
  await waitFor(() => js(win, `!!document.querySelector('.cx-auth')`), 20000, '登录页出现');
  await js(win, `localStorage.setItem('cngp_token', ${JSON.stringify(me.token)}); undefined`);
  const reloaded = waitEvent(api.events, 'ready');
  js(win, `location.reload(); undefined`).catch(() => {});
  await reloaded;
  const convLabel = `[data-shot="conv-${conversation.id}"]`;
  await waitFor(() => js(win, `!!document.querySelector('.cx-shell') && !!document.querySelector(${JSON.stringify(convLabel)})`), 20000, '主界面出现，侧栏里有这段对话');
  await js(win, `(() => { const el = document.querySelector(${JSON.stringify(convLabel)}); (el.closest('.ant-conversations-item') || el).click(); return 'ok'; })()`);
  await wait(1000);
  const side = await js(win, `(() => { const r = document.querySelector('.cx-sidebar').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`);
  const looks = await js(win, TEXT_RECTS);

  // 量一次：换成某种“壁纸”，把窗口拿到前台，从屏幕上把窗口截下来，量侧栏的底色和每种字的对比度。
  // 图先留在手里，存不存等下面判断完再定
  const measure = async backdrop => {
    await setBackdrop(backdrop);
    const foreground = await bringToFront(ctx, api);
    const shot = await ctx.grabWindow(win);
    // 侧栏左边的留白里没有字：中位数就是底色，明暗的起伏说明透出来的东西在变
    const strip = { x: side.left + 2, y: side.top + 130, width: 16, height: Math.max(60, Math.min(380, side.height - 220)) };
    const bg = medianColor(shot.image, pageRect(win, shot, strip));
    const spread = lumaStats(shot.image, pageRect(win, shot, strip));
    // 每种字实际看起来的颜色从截图里量（字芯是那一块里最亮的像素），再和底色算对比度
    const seen = textContrast(shot.image, rect => pageRect(win, shot, rect), looks, bg);
    const after = (await ctx.ps({ Mode: 'backdrop', Hwnd: ctx.hwndOf(win) })).isForeground;
    const { image, ...info } = { foreground: foreground && after, background: bg && hex(bg), rgb: bg, spread, ...seen, image: shot.image };
    return { info, image };
  };
  // 明暗相间 → 很亮 → 再换回明暗相间，一共三次
  const first = await measure('bands');
  const bright = await measure('light');
  const again = await measure('bands');
  const bands = first.info; const back = again.info;
  result.info.bands = bands; result.info.bright = bright.info; result.info.bandsAgain = back;
  win.setAlwaysOnTop(false);
  if (ctx.backdrop() && !ctx.backdrop().isDestroyed()) ctx.backdrop().setAlwaysOnTop(false);

  // 屏幕上的画面是不是在更新，只能从量出来的数本身判断：换了“壁纸”，底色要跟着变；换回去，要变回原来的样子。
  // 人离开久了显示器会休眠，那时从屏幕上截到的可能是很久以前的画面（实测连已经关掉的窗口都还留在上面）
  const distance = (p, q) => (p && q ? Math.abs(p.r - q.r) + Math.abs(p.g - q.g) + Math.abs(p.b - q.b) : null);
  const drift = distance(bands.rgb, bright.rgb);
  const roundTrip = distance(bands.rgb, back.rgb);
  const live = drift !== null && drift > 12 && roundTrip !== null && roundTrip < 6;
  if (!live) {
    ctx.save('debug-active-sidebar-bands.png', first.image);
    ctx.save('debug-active-sidebar-bright.png', bright.image);
    result.info.skipped = `屏幕上的画面没有在更新：换了“壁纸”以后侧栏的底色是 ${bands.background} → ${bright.info.background} → ${back.background}（换得动才对，换回去要一样），多半是显示器休眠了。这一轮的前台截图不可信，不算数`;
    return;
  }
  ctx.save('31-active-sidebar-bands.png', first.image);
  ctx.save('32-active-sidebar-bright.png', bright.image);

  check('窗口在前台（三次量的时候都是）', bands.foreground && bright.info.foreground && back.foreground, JSON.stringify({ bands: bands.foreground, bright: bright.info.foreground, back: back.foreground }));
  check('前台时侧栏透出来的是后面的壁纸（换了壁纸，底色跟着变）', drift > 12, `明暗壁纸 ${bands.background}，很亮的壁纸 ${bright.info.background}，再换回明暗壁纸 ${back.background}`);
  for (const [label, info] of [['明暗相间的壁纸', bands], ['很亮的壁纸', bright.info]]) {
    check(`窗口在前台、后面是${label}：侧栏上主要的字看得清（对比度 ≥ 4.5）`, info.primary !== null && info.primary >= 4.5, `${info.primary}（底色 ${info.background}）`);
    check(`窗口在前台、后面是${label}：侧栏上次要的字看得清（对比度 ≥ 3）`, info.secondary !== null && info.secondary >= 3, `${info.secondary}`);
  }
}

// ---- probe：排查用。窗口在前台时，置顶和不置顶看到的材质不一样 ----
// 2026-12-07 在这台机器上看到的：已经开着的前台窗口一旦被设成“总在最前”，材质就变成一整块纯色；取消置顶才又透出糊开的壁纸。
// 所以 active 场景把窗口叫到前面以后要把两个窗口都取消置顶；壳自己把窗口叫到前面时的那一下置顶也是马上就取消的。
async function probe(t, ctx) {
  const { check, result, wait, waitEvent, openShell, setBackdrop } = ctx;
  if (!(await nobodyIsUsing(ctx))) return;
  const api = await openShell(`${t.servers.origin}/bridge.html`);
  const win = api.window;
  await waitEvent(api.events, 'ready');
  await wait(600);
  await setBackdrop('bands');
  await bringToFront(ctx, api);
  const live = await screenIsLive(ctx, win);
  result.info.screen = live;
  if (!live.live) { result.info.skipped = '屏幕上的画面没有在更新（多半是显示器休眠了），这一轮不算数'; return; }
  const samples = [];
  result.info.samples = samples;
  const sample = async label => {
    const shot = await ctx.grabWindow(win);
    const colW = Math.round(win.getBounds().width / 3);
    const s = lumaStats(shot.image, pageRect(win, shot, { x: colW + 30, y: 90, width: colW - 60, height: win.getBounds().height - 130 }));
    const fg = (await ctx.ps({ Mode: 'backdrop', Hwnd: ctx.hwndOf(win) })).isForeground;
    samples.push({ label, foreground: fg, mean: s.mean, std: s.std });
  };
  await sample('在前台，没有置顶');
  win.setAlwaysOnTop(true, 'screen-saver');
  await wait(1000);
  await sample('在前台，设成“总在最前”');
  win.setAlwaysOnTop(false);
  await wait(1000);
  await sample('又取消置顶');
  const clear = samples[0];
  check('在前台、没有置顶时：玻璃透出来的是被糊开的壁纸', clear.foreground && clear.std > 10, JSON.stringify(samples));
  check('设成“总在最前”后材质变成一整块纯色，取消置顶才恢复', samples[1].std < samples[0].std - 10 && samples[2].std > 10, JSON.stringify(samples));
}

module.exports = { glass, next, probe };
