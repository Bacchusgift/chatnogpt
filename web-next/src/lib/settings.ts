/**
 * 存在这个浏览器里的几项设置。键名和以前的界面是同一套：换了界面，登录过的浏览器和以前的设置都还在。
 */

import type { AccentId } from '../theme/tokens';
import type { Effort } from '../store/types';

const KEY = {
  token: 'cngp_token',
  effort: 'cngp_effort',
  sound: 'cngp_sound',
  reveal: 'cngp_reveal_opacity',
  accent: 'cngp_accent',
  /** 壁纸：'space'（默认）或内置的其它 id，或 'custom'（图本体在 IndexedDB 里，见 theme/wallpaper.ts） */
  wallpaper: 'cngp_wallpaper',
  /** 「开启系统通知」那一行点过「暂不」：和旧界面同一个键 */
  notifBanner: 'cngp_notif_banner',
};

const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 隐私模式下可能写不进去：这次会话里照常用，关掉就没了 */
  }
};
const remove = (key: string) => {
  try {
    localStorage.removeItem(key);
  } catch {}
};

export const prefs = {
  token: () => read(KEY.token) || '',
  setToken: (token: string) => (token ? write(KEY.token, token) : remove(KEY.token)),
  effort: (): Effort => (read(KEY.effort) === 'max' ? 'max' : 'off'),
  setEffort: (effort: Effort) => write(KEY.effort, effort === 'max' ? 'max' : 'off'),
  /** 提示音旧界面默认是关的，只有存了 '1' 才算开。 */
  sound: () => read(KEY.sound) === '1',
  setSound: (on: boolean) => write(KEY.sound, on ? '1' : '0'),
  revealOpacity: () => {
    const n = Number.parseInt(read(KEY.reveal) ?? '', 10);
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : 100;
  },
  setRevealOpacity: (value: number) => write(KEY.reveal, String(value)),
  accent: (): AccentId => (read(KEY.accent) === 'violet' ? 'violet' : 'electric'),
  setAccent: (accent: AccentId) => write(KEY.accent, accent),
  wallpaper: (): string => read(KEY.wallpaper) || 'space',
  setWallpaper: (id: string) => (id === 'space' ? remove(KEY.wallpaper) : write(KEY.wallpaper, id)),
  /** 「开启系统通知」的引导点过「暂不」以后就不再出来（只存 '0' 才算点过，和旧界面一致） */
  notifDismissed: () => read(KEY.notifBanner) === '0',
  setNotifDismissed: (dismissed: boolean) => (dismissed ? write(KEY.notifBanner, '0') : remove(KEY.notifBanner)),
};
