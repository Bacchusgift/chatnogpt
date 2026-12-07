/**
 * 登录态：启动、登录、注册、退出。
 * 令牌存在 localStorage 的 cngp_token，和以前的界面是同一个键：换了界面不用重新登录。
 */

import { api, onAuthExpired } from '../../api/http';
import { clearImageCache } from '../../api/images';
import { setTokenReader } from '../../api/ws';
import { prefs } from '../../lib/settings';
import { createStore } from '../../lib/store';
import { setCoverLines } from '../../lib/coverLines';
import { toast } from '../../lib/toast';
import { app, colorFor, freshState, newSession, sessionId } from './state';
import { loadProjects, openConversation, startPolling, stopPolling } from './conversations';
import { listenWake, teardownMessages } from './messages';
import { bindNotifOpen, initDesktopBridge, notifBannerWanted } from './notify';
import { refreshBots } from './bots';
import { refreshProviders } from './providers';
import { loadPlugins } from './plugins';

/** 登录页要知道的两件事：是不是正拿着已有的令牌在试；上次是不是因为网络不好没连上。 */
export const sessionInfo = createStore({ trying: false, offline: false });

/** 登录以后要做的事：认下这个人，然后让各块各管各的。 */
async function enter(): Promise<void> {
  const my = newSession();
  const d = await api<{ user: { id: string; username: string; nickname: string }; is_admin?: boolean }>('/api/me');
  if (my !== sessionId()) return;
  teardownMessages();
  app.set({
    ...freshState(),
    me: { id: d.user.id, username: d.user.username, nickname: d.user.nickname, color: colorFor(d.user.id), desc: '' },
    authed: true,
    // 还没开系统通知、也没点过「暂不」：消息流末尾放一行引导（MIGRATION.md 4.3）
    notifBanner: notifBannerWanted(),
    // 是不是管理员：决定「个人设置」里给不给「模型供应商」
    isAdmin: !!d.is_admin,
  });
  listenWake();
  // 点了通知要切到对应的会话
  bindNotifOpen(id => {
    void openConversation(id);
  });
  // 不着急的几样：取不到也不影响聊天
  void loadProjects().catch(() => undefined);
  void refreshBots();
  // 建机器人时「模型」下拉里的供应商（管理员是全部，别人只有被共享的）
  void refreshProviders();
  void loadPlugins();
  void api<{ lines: string[] }>('/api/cover-lines')
    .then(r => setCoverLines(r.lines))
    .catch(() => undefined);
  // 列表开始轮询；第一次拿到的名字并进名单，选模型的几个地方才画得出头像
  await startPolling();
  if (my !== sessionId()) return;
  // 在桌面壳里的话，把有没有没看的消息告诉壳。列表读出来了才开始：不然会先说「没有」、紧接着又改口
  initDesktopBridge();
}

/**
 * 页面打开时调用一次。存着令牌就试着用它；令牌已经失效就回到登录页，网络不好就显示「正在连接」并等着重试。
 */
export async function boot(): Promise<void> {
  setTokenReader(prefs.token);
  onAuthExpired(() => {
    if (!app.get().authed) return;
    toast.warning('登录状态已失效，请重新登录');
    void signOut(false);
  });
  // 几项设置（提示音、光圈可见度、强调色）是零件直接写进状态的：跟着存回浏览器，下次打开还是这样
  let last = app.get();
  app.subscribe(() => {
    const s = app.get();
    if (s.sound !== last.sound) prefs.setSound(s.sound);
    if (s.revealOpacity !== last.revealOpacity) prefs.setRevealOpacity(s.revealOpacity);
    if (s.accent !== last.accent) prefs.setAccent(s.accent);
    last = s;
  });
  if (!prefs.token()) return;
  sessionInfo.set({ trying: true, offline: false });
  await tryEnter();
}

async function tryEnter(): Promise<void> {
  try {
    await enter();
    sessionInfo.set({ trying: false, offline: false });
  } catch (e) {
    // 令牌不对（401）就清掉它，回到登录页；只是网络不好就留着令牌，登录页上给一个「重试」
    const expired = (e as { status?: number }).status === 401;
    if (expired) prefs.setToken('');
    sessionInfo.set({ trying: false, offline: !expired });
  }
}

/** 网络恢复以后再试一次手里的令牌。 */
export async function retryEnter(): Promise<void> {
  if (!prefs.token() || sessionInfo.get().trying) return;
  sessionInfo.set({ trying: true });
  await tryEnter();
}

export async function login(name: string, password: string): Promise<void> {
  const d = await api<{ token: string }>('/api/login', { body: { name: name.trim(), password }, anonymous: true });
  prefs.setToken(d.token);
  await enter();
}

/** 注册。名字已经被别人用了时后端会自动分配一个，返回的昵称可能和填的不一样。 */
export async function register(name: string, password: string): Promise<{ nickname: string }> {
  const d = await api<{ token: string; user: { nickname: string } }>('/api/register', { body: { name: name.trim(), password }, anonymous: true });
  prefs.setToken(d.token);
  await enter();
  return { nickname: d.user.nickname };
}

/** 「换一个名字」：后端建议一个还没被用的模型名。 */
export async function suggestName(): Promise<string> {
  const d = await api<{ name: string }>('/api/model-suggest', { anonymous: true });
  return d.name || '';
}

/** 退出登录：告诉服务端、清掉令牌、把界面收拾成没登录的样子。 */
export async function signOut(tellServer = true): Promise<void> {
  if (tellServer && prefs.token()) {
    // 等服务端把令牌作废；它太慢或者网络不好，最多等三秒
    await Promise.race([
      api('/api/logout', { method: 'POST', body: {}, quiet401: true }).catch(() => undefined),
      new Promise(resolve => window.setTimeout(resolve, 3000)),
    ]);
  }
  newSession();
  prefs.setToken('');
  stopPolling();
  teardownMessages();
  clearImageCache();
  sessionInfo.set({ trying: false, offline: false });
  app.set(freshState());
}
