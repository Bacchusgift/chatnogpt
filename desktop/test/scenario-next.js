'use strict';

// 对着新界面（web-next）在真正的桌面壳里走一遍。需要一个用 -ui=next 起的本地 Go 服务（--app <地址>）：
//   根元素上的标记和材质、侧栏是不是真正的玻璃、拖动区和系统按钮让位、窗口失去焦点时侧栏的字看不看得清、
//   下拉菜单、切换会话、右侧面板、内嵌页、未读角标、通知被点击、托盘、单实例、站外链接、登录状态存在哪里。
// 截图按 20 起编号，和其它场景的不重名。

const path = require('path');
const { spawn } = require('child_process');
const { sendWS } = require('./ws-client');

const { parseColor, luminance, contrast, hex, medianColor, alphaStats, textContrast, screenAgreesWithPage } = require('./colors');

// 把值写进 React 管理的输入框：要用浏览器自己的赋值方法，再派发 input 事件
const fill = (js, win, selector, value) => js(win, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return 'missing'; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; el.focus(); set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return 'ok'; })()`);

module.exports = async function scenarioNext(t, ctx) {
  const { args, check, result, js, wait, waitFor, waitEvent, ps, hwndOf, shotWindow, shotTaskbar, setMinimized, openShell, captureWindow, electron, profileDir } = ctx;
  const base = String(args.app || '').replace(/\/$/, '');
  if (!base) throw new Error('这个场景需要 --app 指向本地起的 Go 服务（用 -ui=next 起）');
  const suffix = Date.now().toString(36);
  const password = 'desktop-test';
  const nameA = `desk-a-${suffix}`;
  const post = async (p, body, token) => {
    const res = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
    return data;
  };

  // 另一个人（真人）先注册好；第一个账号走界面上真实的注册流程
  const other = await post('/api/register', { name: `desk-b-${suffix}`, password });

  const api = await openShell(`${base}/`);
  const win = api.window;
  // 启动画面：本地服务很快，它可能只闪一下
  await waitFor(() => Boolean(api.splash && api.splash.isVisible()) || !api.splash, 10000, '启动画面显示出来或者被撤掉');
  result.info.splashSeen = Boolean(api.splash && api.splash.isVisible());
  if (result.info.splashSeen) ctx.save('20-splash.png', await api.splash.capturePage());
  await waitEvent(api.events, 'ready');
  await waitFor(() => js(win, `!!document.querySelector('.cx-auth')`), 20000, '登录页出现');
  await wait(500);

  // ---- a. 根元素上的标记、材质 ----
  const marks = await js(win, `({ className: document.documentElement.className, material: document.documentElement.dataset.desktopMaterial, controls: document.documentElement.dataset.desktopControls, platform: document.documentElement.dataset.desktopPlatform, bridge: typeof window.chatnogptDesktop, cores: navigator.hardwareConcurrency || 0, memory: navigator.deviceMemory || 0 })`);
  result.info.marks = marks;
  check('页面上有 is-desktop 类', marks.className.split(/\s+/).includes('is-desktop'), marks.className);
  check('页面上写的材质是 acrylic', marks.material === 'acrylic', String(marks.material));
  check('页面上写的系统按钮形态是 overlay、平台是 ' + process.platform, marks.controls === 'overlay' && marks.platform === process.platform, `${marks.controls} / ${marks.platform}`);
  check('这台机器没有被当成低端设备（被当成的话玻璃那一段样式不生效）', !/(^|\s)cngp-lite(\s|$)/.test(marks.className), marks.className);
  const dwm = await ps({ Mode: 'backdrop', Hwnd: hwndOf(win) });
  check('窗口自身是亚克力材质（DWM 背板类型 = 3）', dwm.backdrop === 3, JSON.stringify(dwm));

  // ---- 登录页 ----
  const auth = await js(win, `(() => { const region = el => (el ? getComputedStyle(el).getPropertyValue('-webkit-app-region').trim() : null); const drag = document.querySelector('.cx-auth-drag'); const card = document.querySelector('.cx-auth-card'); return { drag: region(drag), height: drag ? drag.getBoundingClientRect().height : null, card: region(card), cardTop: card ? card.getBoundingClientRect().top : null, page: document.querySelector('.cx-auth') ? getComputedStyle(document.querySelector('.cx-auth')).backgroundColor : null }; })()`);
  result.info.auth = auth;
  check('登录页：卡片上头那一条可以拖动窗口', auth.drag === 'drag' && auth.height === 40, JSON.stringify(auth));
  check('登录页的卡片本身不在拖动区里', auth.card === 'none', String(auth.card));
  const authPage = await win.capturePage();
  const authAlpha = alphaStats(authPage, { whole: { x: 8, y: 8, width: authPage.getSize().width - 16, height: authPage.getSize().height - 16 } });
  check('登录页是整页不透明的壁纸（没有透明的地方）', authAlpha.whole.clear < 0.001, JSON.stringify(authAlpha.whole));
  await shotWindow(win, '20-auth-window.png', { raise: ctx.RAISE });

  // ---- 注册第一个账号：走界面上真实的注册表单 ----
  result.info.register = 'ok';
  try {
    await js(win, `document.querySelectorAll('.ant-segmented-item')[1].click()`);
    await waitFor(() => js(win, `!!document.querySelector('input[autocomplete="new-password"]')`), 6000, '注册表单');
    await wait(900); // 它会先替你想一个名字，等那个请求回来，不然会盖掉这里填的
    await fill(js, win, 'input[autocomplete="username"]', nameA);
    await fill(js, win, 'input[autocomplete="new-password"]', password);
    await js(win, `document.querySelector('.cx-auth-submit').click(); undefined`);
    await waitFor(() => js(win, `!!document.querySelector('.cx-shell')`), 15000, '注册以后进入主界面');
  } catch (error) {
    result.info.register = `${error.message} / ${await js(win, `(document.querySelector('.cx-auth-error') || {}).textContent || ''`)}`;
  }
  if (result.info.register !== 'ok') {
    // 表单没走通就用接口注册，再用登录表单进去
    await post('/api/register', { name: nameA, password });
    await js(win, `document.querySelectorAll('.ant-segmented-item')[0].click()`);
    await waitFor(() => js(win, `!!document.querySelector('input[autocomplete="current-password"]')`), 6000, '登录表单');
    await fill(js, win, 'input[autocomplete="username"]', nameA);
    await fill(js, win, 'input[autocomplete="current-password"]', password);
    await js(win, `document.querySelector('.cx-auth-submit').click(); undefined`);
    await waitFor(() => js(win, `!!document.querySelector('.cx-shell')`), 15000, '登录以后进入主界面');
  }
  await waitFor(() => js(win, `!!document.querySelector('.cx-sidebar') && !!document.querySelector('.cx-head')`), 20000, '主界面出现');
  const tokenA = await js(win, `localStorage.getItem('cngp_token')`);
  result.info.login = { tokenKept: typeof tokenA === 'string' && tokenA.length > 10, userData: electron.app.getPath('userData'), storagePath: typeof electron.session.defaultSession.getStoragePath === 'function' ? electron.session.defaultSession.getStoragePath() : null };
  check('登录状态存在桌面端自己的数据目录里（和浏览器的不在一起）', result.info.login.tokenKept && result.info.login.userData.startsWith(profileDir) && (!result.info.login.storagePath || result.info.login.storagePath.startsWith(profileDir)), JSON.stringify(result.info.login));

  // ---- 造一点内容：和另一个人的对话、三句消息、一个机器人（用来打开右侧面板） ----
  const { conversation } = await post('/api/conversations/with', { peer_id: other.user.id }, tokenA);
  const wsURL = `ws://${new URL(base).host}/ws?conv=${encodeURIComponent(conversation.id)}&token=${encodeURIComponent(other.token)}`;
  for (const content of ['晚上好，这是桌面端验收时发来的消息。', '这条消息是用来把窗口填出一点内容的。', '顺便看看右上角的系统按钮下面够不够深。']) {
    await sendWS(wsURL, { type: 'msg', content, client_msg_id: `t-${suffix}-${Math.random()}` });
  }
  // 机器人的名字全站唯一，所以带上这一轮的编号
  const botMade = await post('/api/bots', { name: `桌面验收机器人 ${suffix}`, bio: '桌面端验收用', persona: '你是桌面端验收用的机器人，简短回答。' }, tokenA).then(d => d.conversation, error => String(error.message));
  const bot = typeof botMade === 'object' ? botMade : null;
  check('能建一个机器人（右侧面板要用它打开；需要服务端有一份 llm.json）', Boolean(bot), typeof botMade === 'string' ? botMade : 'ok');
  // 机器人是用接口建的，页面要重新加载一次才会把它记进名册（顶栏才会换成机器人的那一套）
  const reloaded = waitEvent(api.events, 'ready');
  js(win, `location.reload(); undefined`).catch(() => {});
  await reloaded;
  await waitFor(() => js(win, `!!document.querySelector('.cx-shell')`), 20000, '主界面重新出现');
  const convLabel = `[data-shot="conv-${conversation.id}"]`;
  await waitFor(() => js(win, `!!document.querySelector(${JSON.stringify(convLabel)})`), 15000, '侧栏里出现这段对话');
  const openConv = async label => {
    await js(win, `(() => { const el = document.querySelector(${JSON.stringify(label)}); const row = el.closest('.ant-conversations-item') || el.closest('button') || el; row.click(); return 'ok'; })()`);
    await wait(900);
  };
  await openConv(convLabel);

  // ---- b. 顶栏、拖动区、系统按钮让位；a. 侧栏的玻璃 ----
  const layout = await js(win, `(() => {
    const region = el => (el ? getComputedStyle(el).getPropertyValue('-webkit-app-region').trim() : null);
    const probe = document.createElement('div'); probe.style.cssText = 'position:absolute;visibility:hidden;width:env(titlebar-area-width,0px)'; document.body.appendChild(probe);
    const reserved = innerWidth - probe.getBoundingClientRect().width; probe.remove();
    const q = s => document.querySelector(s);
    const right = el => (el ? Math.round(innerWidth - el.getBoundingClientRect().right) : null);
    const side = q('.cx-sidebar'); const sr = side.getBoundingClientRect();
    return {
      reserved,
      head: region(q('.cx-head')), headPaddingRight: parseFloat(getComputedStyle(q('.cx-head')).paddingRight),
      brand: region(q('.cx-side-brand')),
      headButtons: [...document.querySelectorAll('.cx-head-actions button')].map(b => ({ label: b.getAttribute('aria-label'), right: right(b), region: region(b) })),
      sideTools: [...document.querySelectorAll('.cx-side-tools button, .cx-account')].map(b => ({ label: b.getAttribute('aria-label') || b.className, region: region(b) })),
      sidebar: { left: sr.left, right: sr.right, top: sr.top, width: sr.width, height: sr.height, background: getComputedStyle(side).backgroundColor },
      body: getComputedStyle(document.body).backgroundColor, shell: getComputedStyle(q('.cx-shell')).backgroundColor,
      wallpaperLeft: q('.cx-wallpaper').getBoundingClientRect().left,
      size: [innerWidth, innerHeight],
    };
  })()`);
  result.info.layout = layout;
  check('顶栏可以拖动窗口', layout.head === 'drag' && layout.headButtons.length > 0, `${layout.head}`);
  check('侧栏顶上的品牌行可以拖动窗口', layout.brand === 'drag', String(layout.brand));
  check('顶栏上的按钮不在拖动区里，照常可点', layout.headButtons.every(b => b.region !== 'drag'), JSON.stringify(layout.headButtons));
  check('侧栏底下的工具按钮不在拖动区里', layout.sideTools.every(b => b.region !== 'drag'), JSON.stringify(layout.sideTools));
  check('顶栏给系统按钮让出的宽度 = 系统说的宽度', Math.abs(layout.headPaddingRight - layout.reserved) < 1, `让出 ${layout.headPaddingRight}，系统按钮区 ${layout.reserved}`);
  check('顶栏自己的按钮没有伸进系统按钮区', layout.headButtons.every(b => b.right >= layout.reserved - 1), JSON.stringify(layout.headButtons.map(b => b.right)));
  check('html、body、壳子都不铺底色（材质才透得出来）', ['body', 'shell'].every(k => (parseColor(layout[k]) || { a: 1 }).a === 0), `${layout.body} / ${layout.shell}`);
  const sideTint = parseColor(layout.sidebar.background);
  check('侧栏是压了一层暗色的透明面（着色玻璃）', Boolean(sideTint) && sideTint.a > 0.2 && sideTint.a < 0.9 && Math.max(sideTint.r, sideTint.g, sideTint.b) < 60, layout.sidebar.background);
  check('壁纸只画在侧栏右边（对话区），侧栏背后留空', Math.abs(layout.wallpaperLeft - layout.sidebar.right) < 1, `壁纸从 ${layout.wallpaperLeft} 开始，侧栏到 ${layout.sidebar.right}`);

  // 页面自己截图：侧栏那一条应该是透明的，右边整块应该是实心的
  const pageScale = image => image.getSize().width / layout.size[0];
  // 页面截图是按屏幕缩放比例出的（这台机器上 1 个逻辑像素 = 1.5 个图像像素），所以要把逻辑像素换算过去
  const pageRects = image => {
    const k = pageScale(image);
    const px = rect => ({ x: rect.x * k, y: rect.y * k, width: rect.width * k, height: rect.height * k });
    return {
      sidebar: px({ x: layout.sidebar.left + 6, y: layout.sidebar.top + 60, width: layout.sidebar.width - 12, height: Math.max(40, layout.sidebar.height - 90) }),
      stage: px({ x: layout.sidebar.right + 8, y: 48, width: layout.size[0] - layout.sidebar.right - 24, height: layout.size[1] - 64 }),
    };
  };
  const page1 = await win.capturePage();
  ctx.save('21-main-page.png', page1);
  const alpha1 = alphaStats(page1, pageRects(page1));
  result.info.alpha = { chat: alpha1 };
  check('侧栏在页面里是透明的（透出系统材质）', alpha1.sidebar.clear > 0.6, JSON.stringify(alpha1.sidebar));
  check('侧栏右边整块是实心的，透明处没有漏出别的东西', alpha1.stage.solid > 0.999, JSON.stringify(alpha1.stage));

  // 系统按钮底下那一块：从页面截图里取色，要够深
  const captionRect = { x: (layout.size[0] - layout.reserved + 14) * pageScale(page1), y: 6 * pageScale(page1), width: (layout.reserved - 28) * pageScale(page1), height: 28 * pageScale(page1) };
  const captionAlpha = alphaStats(page1, { caption: captionRect });
  const underCaption = medianColor(page1, captionRect);
  const captionSymbol = parseColor(ctx.BRAND.captionSymbol);
  const captionContrast = underCaption ? contrast(captionSymbol, underCaption) : 0;
  result.info.caption = { under: underCaption && hex(underCaption), symbol: hex(captionSymbol), contrast: captionContrast, alpha: captionAlpha.caption };
  check('系统按钮底下那一块是页面自己画的深色（实心，和浅色的按钮符号对比度 ≥ 3）', Boolean(underCaption) && captionAlpha.caption.solid > 0.99 && luminance(underCaption) < 0.1 && captionContrast >= 3, JSON.stringify(result.info.caption));

  await shotWindow(win, '21-main-window.png', { raise: ctx.RAISE });

  // ---- c. 窗口失去焦点时，侧栏上的字看不看得清 ----
  // 亚克力在窗口不是前台时是一整块纯色。从窗口截图里量出侧栏底色，再和页面里几种文字的颜色算对比度。
  // 侧栏上几种文字在页面上的位置。从窗口截图里量每种字实际看起来的颜色（字芯是那一块里最亮的像素），
  // 再和量到的底色算对比度：这样量出来的是实际看起来的样子，不用管页面是怎么把字调淡的
  const textRects = await js(win, `(() => { const out = {}; const pick = (k, s) => { const el = document.querySelector(s); if (!el) return; const r = el.getBoundingClientRect(); if (r.width && r.height) out[k] = { x: r.left, y: r.top, width: r.width, height: r.height }; }; pick('brand', '.cx-side-brand-name'); pick('nav', '.cx-nav-label'); pick('section', '.cx-side-section-title'); pick('convName', '.cx-conv-name'); pick('convExcerpt', '.cx-conv-excerpt'); pick('convTime', '.cx-conv-time'); pick('account', '.cx-account-name'); pick('tool', '.cx-side-tool .anticon'); return out; })()`);
  // 页面上的逻辑像素 → 窗口截图里的图像像素
  const toImage = (shot, rect) => { const b = win.getBounds(); const k = shot.scale; return { x: (b.x - shot.origin.x + rect.x) * k, y: (b.y - shot.origin.y + rect.y) * k, width: rect.width * k, height: rect.height * k }; };
  // 侧栏左边的留白里没有字，量到的中位数就是底色
  const measureSide = shot => medianColor(shot.image, toImage(shot, { x: layout.sidebar.left + 4, y: layout.sidebar.top + 130, width: 10, height: Math.max(60, Math.min(380, layout.sidebar.height - 220)) }));
  const readability = (label, shot, bg) => {
    const measured = textContrast(shot.image, rect => toImage(shot, rect), textRects, bg);
    result.info.readability = { ...(result.info.readability || {}), [label]: { background: bg && hex(bg), ...measured } };
    return measured;
  };
  // 量“不在前台”的样子一律用 PrintWindow 抓窗口自己画的内容：窗口不在前台时材质就是那一整块纯色，
  // 和屏幕上实际看到的一样，而且不受“窗口被挡住”“显示器休眠了屏幕画面不更新”的影响
  const inactiveShot = await captureWindow(win, { forcePrint: true });
  result.info.readabilityHow = { how: inactiveShot.how, foreground: (await ps({ Mode: 'backdrop', Hwnd: hwndOf(win) })).isForeground };
  const sideInactive = measureSide(inactiveShot);
  const inactive = readability('inactive', inactiveShot, sideInactive);
  check('窗口失去焦点时，侧栏上主要的字还看得清（对比度 ≥ 4.5）', inactive.primary !== null && inactive.primary >= 4.5, `${inactive.primary}（底色 ${sideInactive && hex(sideInactive)}）`);
  check('窗口失去焦点时，侧栏上次要的字也看得清（对比度 ≥ 3）', inactive.secondary !== null && inactive.secondary >= 3, `${inactive.secondary}`);
  await shotWindow(win, '22-sidebar-inactive.png');
  if (ctx.RAISE) {
    // 拿一张很亮的“壁纸”垫在后面，从屏幕上截一张、量一遍。窗口不在前台时材质是一整块纯色，和后面是什么无关。
    // 先确认屏幕上的画面在更新（人离开久了显示器会休眠，那时截到的是旧画面），不更新就跳过这一项
    await ctx.setBackdrop('light');
    const bright = await captureWindow(win, { raise: true });
    const pageNow = await win.capturePage();
    const live = screenAgreesWithPage(pageNow, pageNow.getSize().width / layout.size[0], bright, win.getBounds());
    result.info.screenBright = live;
    if (live.live) {
      const sideBright = measureSide(bright);
      const brightRows = readability('inactive-bright-wallpaper', bright, sideBright);
      ctx.save('23-sidebar-inactive-bright-wallpaper.png', bright.image);
      const near = (p, q) => Boolean(p && q) && Math.abs(p.r - q.r) + Math.abs(p.g - q.g) + Math.abs(p.b - q.b) < 12;
      check('后面垫一张很亮的壁纸、窗口不在前台：侧栏底色和刚才一样（纯色），字照样看得清', near(sideBright, sideInactive) && brightRows.secondary !== null && brightRows.secondary >= 3, JSON.stringify({ background: sideBright && hex(sideBright), primary: brightRows.primary, secondary: brightRows.secondary }));
    } else {
      result.info.brightSkipped = `屏幕上的画面没有在更新（多半是显示器休眠了），很亮壁纸的那一张没有截到`;
    }
    await ctx.setBackdrop('bands');
  }

  // ---- 对话内容 ----
  const countMessages = () => js(win, `[...document.querySelectorAll('.cx-msg')].filter(el => !el.classList.contains('cx-msg-sys')).length`);
  const messages = await countMessages();
  check('对话内容正常显示', messages >= 3, `${messages} 条`);

  // ---- f. 下拉菜单和拖动区不打架 ----
  await js(win, `document.querySelector('[aria-label="更多操作"]').click(); undefined`);
  await waitFor(() => js(win, `!!document.querySelector('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu-item')`), 5000, '「更多操作」的菜单弹出来');
  await wait(350);
  const dropdown = await js(win, `(() => { const d = document.querySelector('.ant-dropdown:not(.ant-dropdown-hidden)'); const r = d.getBoundingClientRect(); return { region: getComputedStyle(d).getPropertyValue('-webkit-app-region').trim(), items: [...d.querySelectorAll('.ant-dropdown-menu-item')].map(i => i.textContent.trim()), top: Math.round(r.top) }; })()`);
  result.info.dropdown = dropdown;
  check('顶栏「更多操作」的菜单弹出来了，而且不在拖动区里', dropdown.region === 'none' && dropdown.items.length >= 3, JSON.stringify(dropdown));
  await shotWindow(win, '24-dropdown.png');
  // 等页面上出现这个元素再点它（页面重画的时候元素可能有一瞬间不在）
  const clickSel = (selector, label = selector) => waitFor(() => js(win, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`), 6000, `${label} 出现`).then(() => wait(250));
  const openMenu = async () => {
    await clickSel('[aria-label="更多操作"]', '顶栏的「更多操作」按钮');
    await waitFor(() => js(win, `document.querySelectorAll('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu-item').length > 0`), 5000, '「更多操作」的菜单弹出来');
    await wait(300);
  };
  const menuItems = () => js(win, `[...document.querySelectorAll('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu-item')].map(i => i.textContent.trim())`);
  // 收起时记一下现场（窗口是不是被挡住了、菜单停在哪一步），没等到的时候好查
  const menuState = () => js(win, `({ visibility: document.visibilityState, dropdowns: [...document.querySelectorAll('.ant-dropdown')].filter(d => !d.classList.contains('ant-dropdown-hidden')).map(d => ({ className: d.className, items: [...d.querySelectorAll('.ant-dropdown-menu-item')].map(i => i.textContent.trim()), animations: d.getAnimations({ subtree: true }).map(a => a.playState + ':' + a.animationName) })) })`);
  const menuClosed = () => waitFor(() => js(win, `document.querySelectorAll('.ant-dropdown:not(.ant-dropdown-hidden)').length === 0`), 5000, '菜单收起').catch(async error => {
    result.info.menuStuck = { ...(await menuState()), alwaysOnTop: win.isAlwaysOnTop() };
    throw error;
  });
  const clickItem = async label => {
    await waitFor(async () => (await menuItems()).includes(label), 5000, `菜单里出现「${label}」`);
    await js(win, `[...document.querySelectorAll('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu-item')].find(i => i.textContent.trim() === ${JSON.stringify(label)}).click(); undefined`);
  };
  // 页面被别的窗口完全盖住时，系统不让它重画，菜单收起的动画走不完。点菜单之前先确认页面在重画：不在就把窗口挪回最前面再等一会儿
  const rendering = async () => {
    if ((await js(win, `document.visibilityState`)) === 'visible') return true;
    win.moveTop();
    return waitFor(() => js(win, `document.visibilityState === 'visible'`), 4000, '页面恢复重画').then(() => true, () => false);
  };
  if (dropdown.items.includes('置顶') && !(await rendering())) {
    ctx.skip('菜单里的项点得动（点了「置顶」，侧栏出现「置顶」一栏）', '窗口被别的窗口完全盖住了，页面不重画，看不到菜单收起');
    await js(win, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); undefined`);
  } else if (dropdown.items.includes('置顶')) {
    // 点一项要等它收起（有收起的动画），再点开，不然第二下会被当成“连点两下”把菜单又合上
    await clickItem('置顶');
    await menuClosed();
    const pinned = await js(win, `[...document.querySelectorAll('.cx-side-section-title')].some(t => t.textContent.trim() === '置顶')`);
    check('菜单里的项点得动（点了「置顶」，侧栏出现「置顶」一栏）', pinned === true);
    await openMenu();
    await clickItem('取消置顶');
    await menuClosed();
  } else {
    await js(win, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); undefined`);
  }

  // ---- f. 右侧面板（机器人的资料和设置挂在右边时，窗口右上角是它的标题栏） ----
  if (bot) {
    const botLabel = `[data-shot="conv-${bot.id}"]`;
    await waitFor(() => js(win, `!!document.querySelector(${JSON.stringify(botLabel)})`), 15000, '侧栏里出现和机器人的对话');
    await openConv(botLabel);
    // 点了以后顶栏应该换成机器人的那一套（头像 + 名字，点它打开右边的面板）
    await waitFor(() => js(win, `!!document.querySelector('[aria-label="查看机器人资料与设置"]')`), 8000, '顶栏换成机器人的那一套');
    result.info.botHeader = await js(win, `({ botHead: !!document.querySelector('.cx-bot-head'), title: (document.querySelector('.cx-head-title .cx-head-name') || document.querySelector('.cx-bot-head .cx-head-name') || {}).textContent || '', labels: [...document.querySelectorAll('.cx-head button')].map(b => b.getAttribute('aria-label') || b.textContent.trim()).slice(0, 6), botRow: !!document.querySelector(${JSON.stringify(botLabel)}) })`);
    check('打开和机器人的对话：顶栏换成机器人的那一套', Boolean(result.info.botHeader.botHead), JSON.stringify(result.info.botHeader));
    await clickSel('[aria-label="查看机器人资料与设置"]', '顶栏的机器人头像');
    await waitFor(() => js(win, `!!document.querySelector('.cx-bot-panel .ant-drawer-header')`), 8000, '右侧的机器人面板打开');
    await wait(700);
    const panel = await js(win, `(() => { const h = document.querySelector('.cx-bot-panel .ant-drawer-header'); const d = document.querySelector('.cx-bot-panel'); const probe = document.createElement('div'); probe.style.cssText = 'position:absolute;visibility:hidden;width:env(titlebar-area-width,0px)'; document.body.appendChild(probe); const reserved = innerWidth - probe.getBoundingClientRect().width; probe.remove(); const close = d.querySelector('.ant-drawer-close'); return { padding: parseFloat(getComputedStyle(h).paddingRight), reserved, closeRight: close ? Math.round(innerWidth - close.getBoundingClientRect().right) : null, closeTop: close ? Math.round(close.getBoundingClientRect().top) : null, headerBackground: getComputedStyle(h).backgroundColor, width: Math.round(d.querySelector('.ant-drawer-content-wrapper').getBoundingClientRect().width) }; })()`);
    result.info.panel = panel;
    check('右侧面板的标题栏给系统按钮让了位，关闭按钮没有伸进系统按钮区', panel.padding >= panel.reserved - 1 && panel.closeRight >= panel.reserved - 1, JSON.stringify(panel));
    await shotWindow(win, '25-bot-panel.png', { raise: ctx.RAISE });
    const pagePanel = await win.capturePage();
    const alphaPanel = alphaStats(pagePanel, { stage: pageRects(pagePanel).stage });
    result.info.alpha.panel = alphaPanel.stage;
    check('右侧面板打开时，侧栏右边仍然是实心的（透明处没有漏出别的东西）', alphaPanel.stage.solid > 0.99, JSON.stringify(alphaPanel.stage));
    await js(win, `document.querySelector('.cx-bot-panel .ant-drawer-close').click(); undefined`);
    await wait(600);
  }

  // ---- f. 内嵌页（机器人、插件）和切换会话 ----
  for (const [label, file, name] of [['机器人', '26-bots-view.png', 'bots'], ['插件', '27-plugins-view.png', 'plugins']]) {
    await js(win, `document.querySelector('[aria-label="${label}"]').click(); undefined`);
    await waitFor(() => js(win, `!!document.querySelector('.cx-page-head')`), 8000, `${label}页出现`);
    await wait(700);
    const view = await js(win, `(() => { const h = document.querySelector('.cx-page-head'); const probe = document.createElement('div'); probe.style.cssText = 'position:absolute;visibility:hidden;width:env(titlebar-area-width,0px)'; document.body.appendChild(probe); const reserved = innerWidth - probe.getBoundingClientRect().width; probe.remove(); const buttons = [...h.querySelectorAll('button')].map(b => Math.round(innerWidth - b.getBoundingClientRect().right)); return { region: getComputedStyle(h).getPropertyValue('-webkit-app-region').trim(), padding: parseFloat(getComputedStyle(h).paddingRight), reserved, buttons }; })()`);
    result.info[name] = view;
    check(`${label}页的页头可以拖动窗口，并且给系统按钮让了位`, view.region === 'drag' && Math.abs(view.padding - view.reserved) < 1 && view.buttons.every(r => r >= view.reserved - 1), JSON.stringify(view));
    if (name === 'bots') await shotWindow(win, file, { raise: ctx.RAISE }); else await shotWindow(win, file);
    const pageView = await win.capturePage();
    const alphaView = alphaStats(pageView, pageRects(pageView));
    result.info.alpha[name] = alphaView;
    check(`${label}页：侧栏是玻璃，右边整块是实心的`, alphaView.sidebar.clear > 0.6 && alphaView.stage.solid > 0.999, JSON.stringify(alphaView));
  }
  await openConv(convLabel);
  const switched = { messages: await countMessages(), title: await js(win, `(document.querySelector('.cx-head-title .cx-head-name') || {}).textContent || ''`) };
  result.info.switched = switched;
  check('切换回原来的对话：内容还在', switched.messages >= 3, JSON.stringify(switched));

  // ---- e. 未读角标（页面自己还没接：在测试里直接调） ----
  await js(win, `chatnogptDesktop.setUnread(true)`);
  await waitFor(() => api.unread === true, 4000, 'setUnread(true)');
  const on = await shotTaskbar('28-taskbar-unread-on.png', ctx.TASKBAR_NAMES);
  check('setUnread(true)：任务栏图标上出现小圆点（不是数字）', on.found && on.dot > 40, `按钮右上角圆点那种蓝色的像素 ${on.dot} 个`);
  check('setUnread(true)：托盘图标换成有未读的那一张（角上带蓝点）', trayHasDot(ctx) === true, JSON.stringify(ctx.result.info.trayImage));
  await js(win, `chatnogptDesktop.setUnread(false)`);
  await waitFor(() => api.unread === false, 4000, 'setUnread(false)');
  const off = await shotTaskbar('28-taskbar-unread-off.png', ctx.TASKBAR_NAMES);
  check('setUnread(false)：圆点去掉', off.found && off.dot < 40 && trayHasDot(ctx) === false, `按钮右上角圆点那种蓝色的像素 ${off.dot} 个，托盘 ${JSON.stringify(ctx.result.info.trayImage)}`);

  // 窗口最小化时来消息（现在页面还没接 setUnread，这里只是证明最小化的窗口上角标照常显示）
  await setMinimized(win, true);
  await js(win, `chatnogptDesktop.setUnread(true)`);
  await waitFor(() => api.unread === true, 4000, '最小化时 setUnread(true)');
  const minimized = await shotTaskbar('28-taskbar-unread-minimized.png', ctx.TASKBAR_NAMES);
  check('窗口最小化时任务栏按钮还在，圆点照常显示', win.isMinimized() && minimized.found && minimized.dot > 40, JSON.stringify({ minimized: win.isMinimized(), dot: minimized.dot }));
  await setMinimized(win, false);
  await js(win, `chatnogptDesktop.setUnread(false)`);
  await waitFor(() => api.unread === false, 4000, 'setUnread(false)');

  // ---- e. 通知被点击（照 bridge.html 的办法：给真实的通知对象派发一次点击事件） ----
  win.hide();
  await waitFor(() => !win.isVisible(), 3000, '窗口缩进托盘');
  await js(win, `window.__clicks = []; chatnogptDesktop.onNotificationClick(info => window.__clicks.push(info)); 'ok'`);
  const clicked = waitEvent(api.events, 'notification:clicked');
  await js(win, `(() => { const n = new Notification('ChatNoGPT 测试通知', { silent: true, tag: 'cngp-next' }); n.onclick = () => { window.__own = true; }; n.dispatchEvent(new Event('click')); n.close(); return 'ok'; })()`);
  const [info] = await clicked;
  check('通知被点击：壳收到了点击（带标题和 tag）', info.title === 'ChatNoGPT 测试通知' && info.tag === 'cngp-next', JSON.stringify(info));
  await waitFor(() => win.isVisible(), 5000, '点击通知后窗口显示出来');
  await wait(400);
  const afterClick = await js(win, `({ clicks: window.__clicks, own: window.__own === true })`);
  check('通知被点击：窗口显示出来，页面通过 onNotificationClick 收到了点击', win.isVisible() && afterClick.clicks.length === 1 && afterClick.clicks[0].tag === 'cngp-next' && afterClick.own, JSON.stringify(afterClick));

  // ---- d. 关窗缩到托盘、托盘左键显示、单实例 ----
  win.close();
  await waitFor(() => !win.isVisible(), 3000, '关窗后缩进托盘');
  check('点关闭：窗口缩进托盘，托盘图标还在', !win.isVisible() && Boolean(api.tray) && Boolean(ctx.nativeTray()));
  ctx.nativeTray().emit('click');
  await waitFor(() => win.isVisible(), 4000, '托盘左键把窗口显示出来');
  check('左键托盘图标：窗口显示出来', win.isVisible());
  win.showInactive();
  const again = spawn(electron.app.getPath('exe'), [path.join(__dirname, '..'), `--user-data-dir=${profileDir}`], { env: { ...process.env, CHATNOGPT_URL: base }, stdio: 'ignore', windowsHide: true });
  const exitCode = new Promise(resolve => again.on('exit', code => resolve(code)));
  const handed = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 20000);
    electron.app.once('second-instance', () => { clearTimeout(timer); resolve(true); });
  });
  const code = await exitCode;
  check('再启动一次：新进程把事情交给已经在运行的这个（窗口被叫到前面），自己退出', handed && code === 0, `收到通知：${handed}，第二个进程的退出码 ${code}`);

  // ---- d. 站外链接交给系统浏览器 ----
  const foreign = 'https://example.com/desktop-check';
  await js(win, `window.open(${JSON.stringify(foreign)}); undefined`);
  await wait(600);
  check('window.open 打开站外地址：交给系统浏览器，桌面端的窗口还停在站内', result.external.includes(foreign) && win.webContents.getURL().startsWith(base), result.external.join(' '));
  await js(win, `document.title = '(5) ChatNoGPT'`);
  await wait(400);
  check('页面把未读条数写进标题：窗口标题不变，任务栏上不出现数字', win.getTitle() === 'ChatNoGPT' && api.unread === false, win.getTitle());
};

// 托盘图标角上的小点是强调蓝（#5b8cff）；平时那一张一个蓝像素都没有。
// 壳最后一次交给托盘的那张图在验收脚本里记着（见 shell-main.js）。
function trayHasDot(ctx) {
  const image = ctx.trayImage();
  if (!image || image.isEmpty()) { ctx.result.info.trayImage = null; return false; }
  const { width } = image.getSize();
  const bgra = image.toBitmap();
  let blue = 0;
  for (let i = 0; i < bgra.length; i += 4) if (Math.abs(bgra[i + 2] - 0x5b) < 40 && Math.abs(bgra[i + 1] - 0x8c) < 40 && bgra[i] > 215) blue++;
  ctx.result.info.trayImage = { width, blue };
  return blue > 3;
}
