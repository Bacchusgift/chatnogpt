/**
 * 壁纸：内置几套同一风格的深空图（scripts/wallpaper.mjs 生成的），也可以用自己的图。
 *
 * - 选了哪一张记在本机这个浏览器里（localStorage，和其它偏好同一个地方）；自己上传的那张图
 *   存在 IndexedDB 里，不传服务器。
 * - 生效的写法和 tokens.ts 是同一套：把地址写进 CSS 变量 --cngp-wallpaper-src。自己上传的图
 *   颜色不定，所以在变量 --cngp-wallpaper-shade 里再放一层深色遮罩（深浅按图里最亮的那一小撮
 *   像素算，保证最暗一档的字压在任何一块玻璃后面都还有 4.5:1，算法见 computeShade）。
 * - 非默认的几张用动态 import 按需加载，首屏不带它们的字节。
 * - 桌面端（html.is-desktop + 材质标记）默认用系统材质、不铺壁纸；选了非默认的壁纸（内置的或自己的）
 *   就给 <html> 打 data-wallpaper 标记，desktop.css 里隐藏壁纸、给侧栏换材质玻璃的那几条规则
 *   看到它就让位——面板跟着网页那一套走。恢复默认就回到系统材质。
 * - 低端设备、系统要求减少透明度、不支持背景模糊：global.css 末尾把 --cngp-wallpaper 整个设成 none，
 *   那几条规则写在样式表里，压得过这里写进变量的地址，所以退回方案照旧优先。
 */

import wallpaperSpace from '../assets/wallpaper-space.webp';
import wallpaperSpaceThumb from '../assets/wallpaper-space-thumb.webp';
import wallpaperAuroraThumb from '../assets/wallpaper-aurora-thumb.webp';
import wallpaperVioletThumb from '../assets/wallpaper-violet-thumb.webp';
import wallpaperInkThumb from '../assets/wallpaper-ink-thumb.webp';
import wallpaperDuskThumb from '../assets/wallpaper-dusk-thumb.webp';
import wallpaperObsidianThumb from '../assets/wallpaper-obsidian-thumb.webp';
import { prefs } from '../lib/settings';

export type WallpaperId = 'space' | 'aurora' | 'violet' | 'ink' | 'dusk' | 'obsidian' | 'custom';

interface BuiltinWallpaper {
  id: Exclude<WallpaperId, 'custom'>;
  label: string;
  thumb: string;
  /** 主图按需加载（默认那张随首屏的包来，其余的只在选中时才取） */
  load: () => Promise<{ default: string }>;
}

export const BUILTIN_WALLPAPERS: BuiltinWallpaper[] = [
  { id: 'space', label: '深空', thumb: wallpaperSpaceThumb, load: async () => ({ default: wallpaperSpace }) },
  { id: 'aurora', label: '极光', thumb: wallpaperAuroraThumb, load: () => import('../assets/wallpaper-aurora.webp') },
  { id: 'violet', label: '暗紫', thumb: wallpaperVioletThumb, load: () => import('../assets/wallpaper-violet.webp') },
  { id: 'ink', label: '墨蓝', thumb: wallpaperInkThumb, load: () => import('../assets/wallpaper-ink.webp') },
  { id: 'dusk', label: '暖霞', thumb: wallpaperDuskThumb, load: () => import('../assets/wallpaper-dusk.webp') },
  { id: 'obsidian', label: '黑曜', thumb: wallpaperObsidianThumb, load: () => import('../assets/wallpaper-obsidian.webp') },
];

/** 自己上传的那张：缩到长边不超过这个值再转 WebP */
const MAX_SIDE = 2560;
/** 存下来不超过这个体积（字节），超了就降一档质量重来 */
const LIMIT = 1.5 * 1024 * 1024;
/** 自定义壁纸上的深色遮罩：图里最亮的像素被它压过以后不超过这个相对亮度——
 *  这是内置壁纸「左边 55%」的同一个上限（scripts/wallpaper.mjs 的 CAP），侧栏那块玻璃（72% 不透明）
 *  后面最暗一档的字（62% 的白）在这个亮度上还有 4.5:1。 */
const CAP = 0.26;
/** 遮罩的颜色：和聊天区的遮罩（rgba(13,14,20)）是一家的深色 */
const SHADE_RGB = [10, 12, 18] as const;
/** 遮罩透明度的上下限：再暗的图也压一层（和玻璃面板统一），亮图最多压到 0.92（再厚壁纸就看不见了） */
const ALPHA_MIN = 0.25;
const ALPHA_MAX = 0.92;

/** IndexedDB：库 cngp-wallpaper、仓 custom，键 'image' 存 { blob }。隐私模式打不开就算了：这次会话里照常用。 */
const DB_NAME = 'cngp-wallpaper';
const STORE = 'custom';
const KEY = 'image';

function idbOpen(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(): Promise<Blob | null> {
  try {
    const db = await idbOpen();
    return await new Promise((resolve, reject) => {
      const req = db.transaction(STORE).objectStore(STORE).get(KEY);
      req.onsuccess = () => resolve((req.result as { blob: Blob } | undefined)?.blob ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function idbPut(blob: Blob): Promise<void> {
  const db = await idbOpen();
  await new Promise<void>((resolve, reject) => {
    const req = db.transaction(STORE, 'readwrite').objectStore(STORE).put({ blob }, KEY);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function idbDelete(): Promise<void> {
  try {
    const db = await idbOpen();
    await new Promise<void>((resolve, reject) => {
      const req = db.transaction(STORE, 'readwrite').objectStore(STORE).delete(KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    /* 打不开就算了 */
  }
}

// ---------- 当前状态（给设置页的小组件用） ----------

let currentId: WallpaperId = 'space';
/** 自己上传那张的 blob: 地址（设置页的缩略图也用它） */
let customUrl = '';
const listeners = new Set<() => void>();

export const getWallpaperId = (): WallpaperId => currentId;
export const getCustomWallpaperUrl = (): string => customUrl;
export const onWallpaperChange = (cb: () => void) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
};
const notify = () => listeners.forEach(cb => cb());

// ---------- 遮罩：按图里最亮的那一小撮像素定深浅 ----------

/**
 * 把图缩到 64×36 数一遍亮度，取 99.5% 那一档（Y995）：比平均值严——一张大片很黑的图，
 * 中间有一块白，平均亮度照样及格，白块那几处却会顶到玻璃后面去。
 * 遮罩透明度让「Y995 被压完正好等于 CAP」：a = (Y995 − CAP) / (Y995 − Y遮罩)。
 * Y995 已经低于上限的暗图按 ALPHA_MIN 压一层薄纱，纯是为了和玻璃面板的观感统一。
 * 返回 0 表示不用遮罩（只会发生在 ALPHA_MIN 为 0 的将来参数下）。
 */
async function computeShade(blob: Blob): Promise<{ alpha: number; y995: number }> {
  const bitmap = await createImageBitmap(blob);
  const w = 64;
  const h = 36;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  const d = ctx.getImageData(0, 0, w, h).data;
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const ys: number[] = [];
  for (let i = 0; i < d.length; i += 4) {
    ys.push(0.2126 * lin(d[i]) + 0.7152 * lin(d[i + 1]) + 0.0722 * lin(d[i + 2]));
  }
  ys.sort((a, b) => a - b);
  const y995 = ys[Math.min(ys.length - 1, Math.floor(0.995 * (ys.length - 1)))];
  const yShade = 0.2126 * lin(SHADE_RGB[0]) + 0.7152 * lin(SHADE_RGB[1]) + 0.0722 * lin(SHADE_RGB[2]);
  const raw = (y995 - CAP) / (y995 - yShade);
  const alpha = Math.min(ALPHA_MAX, Math.max(ALPHA_MIN, raw));
  return { alpha, y995 };
}

// ---------- 生效 ----------

const builtinUrls = new Map<string, string>([['space', wallpaperSpace]]);

async function builtinUrl(id: BuiltinWallpaper['id']): Promise<string> {
  const cached = builtinUrls.get(id);
  if (cached) return cached;
  const w = BUILTIN_WALLPAPERS.find(b => b.id === id)!;
  const mod = await w.load();
  builtinUrls.set(id, mod.default);
  return mod.default;
}

function setVars(url: string, shadeAlpha: number | null) {
  const root = document.documentElement;
  root.style.setProperty('--cngp-wallpaper-src', `url("${url}")`);
  if (shadeAlpha != null) {
    root.style.setProperty('--cngp-wallpaper-shade', `linear-gradient(rgba(${SHADE_RGB.join(',')},${shadeAlpha.toFixed(3)}),rgba(${SHADE_RGB.join(',')},${shadeAlpha.toFixed(3)}))`);
  } else {
    root.style.removeProperty('--cngp-wallpaper-shade');
  }
  // 桌面端：默认壁纸让位给系统材质；非默认的（内置的或自己的）按网页那一套铺（desktop.css 看这个标记让位）
  if (currentId === 'space') root.removeAttribute('data-wallpaper');
  else root.dataset.wallpaper = currentId;
}

async function apply(id: WallpaperId): Promise<void> {
  if (id === 'custom') {
    const blob = await idbGet();
    if (!blob) {
      // 图没了（清了浏览器数据）：回到默认，别停在一张加载不出的壁纸上
      await select('space');
      return;
    }
    const url = URL.createObjectURL(blob);
    const { alpha, y995 } = await computeShade(blob);
    const old = customUrl;
    customUrl = url;
    currentId = 'custom';
    setVars(url, alpha);
    if (old) URL.revokeObjectURL(old);
    // 给验收和对比度汇报读数：遮罩透明度、图里最亮一撮的亮度、被遮罩压完以后的亮度
    (window as unknown as { __cngpWallpaperShade?: { alpha: number; y995: number; composed: number } }).__cngpWallpaperShade = {
      alpha,
      y995,
      composed: y995 * (1 - alpha) + alpha * 0.0037,
    };
  } else {
    const url = await builtinUrl(id);
    currentId = id;
    setVars(url, null);
  }
  notify();
}

/** 切到哪一张（内置的 id，或 'custom'）。设置页点缩略图、上传成功、恢复默认都走这里。 */
export async function select(id: WallpaperId): Promise<void> {
  prefs.setWallpaper(id);
  await apply(id);
}

/**
 * 界面打开时调用一次：把上回选的壁纸套上。地址带 ?wallpaper= 时以它为准（对比度脚本用），
 * 但不写回偏好。设计稿（demo）不带偏好，只认这个参数。
 */
export function initWallpaper(mode: 'real' | 'demo'): void {
  const param = new URLSearchParams(location.search).get('wallpaper');
  const id = (param as WallpaperId) || (mode === 'real' ? (prefs.wallpaper() as WallpaperId) : 'space');
  void apply(id === 'custom' || BUILTIN_WALLPAPERS.some(b => b.id === id) ? id : 'space');
}

// ---------- 上传 / 删除自定义壁纸 ----------

export type UploadResult = { ok: true } | { ok: false; reason: string };

/** 选了一张本地图片：缩到长边 ≤2560 → WebP（质量 0.85，超体积就降档）→ 存 IndexedDB → 立即生效。 */
export async function uploadCustom(file: Blob): Promise<UploadResult> {
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return { ok: false, reason: '这不是能显示的图片' };
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  let blob: Blob | null = null;
  for (const q of [0.85, 0.75, 0.65, 0.5]) {
    const candidate = await new Promise<Blob | null>(r => canvas.toBlob(r, 'image/webp', q));
    if (!candidate) continue;
    blob = candidate;
    if (candidate.size <= LIMIT) break;
  }
  if (!blob) return { ok: false, reason: '图片转存失败，换一张试试' };
  if (blob.size > LIMIT) return { ok: false, reason: '这张图太大了，换小一点的' };
  try {
    await idbPut(blob);
  } catch {
    return { ok: false, reason: '这台浏览器存不了壁纸（隐私模式？）' };
  }
  await apply('custom');
  prefs.setWallpaper('custom');
  return { ok: true };
}

/** 删掉自己上传的那张（设置页缩略图上的小叉）。正在用它的话先回到默认。 */
export async function removeCustom(): Promise<void> {
  await idbDelete();
  const old = customUrl;
  customUrl = '';
  if (currentId === 'custom') await select('space');
  else notify();
  if (old) URL.revokeObjectURL(old);
}
