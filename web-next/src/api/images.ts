/**
 * 聊天里的图片和机器人的头像图片：地址都要带登录头才取得到，所以不能把 /api/images/xxx 直接写进 <img>。
 * 取回来的是 blob，换成 blob: 地址并按图片 id 缓存——同一张图在一个页面里只取一次
 * （头像会在名册、侧栏、模型菜单里反复出现）。
 */

import { useSyncExternalStore } from 'react';
import { authHeaders } from './http';

const urls = new Map<string, string>();
const sizes = new Map<string, { w: number; h: number }>();
const inflight = new Map<string, Promise<string>>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(l => l());

function load(id: string): Promise<string> {
  const cached = urls.get(id);
  if (cached) return Promise.resolve(cached);
  const running = inflight.get(id);
  if (running) return running;
  const token = authHeaders().Authorization;
  const task = (async () => {
    const res = await fetch('/api/images/' + encodeURIComponent(id), { headers: token ? { Authorization: token } : {} });
    if (!res.ok) throw new Error('无法读取图片');
    const blob = await res.blob();
    // 取图期间退出登录或换了账号：这张图不属于现在的登录态，不放回缓存
    if (authHeaders().Authorization !== token) throw new Error('无法读取图片');
    const url = URL.createObjectURL(blob);
    urls.set(id, url);
    const img = new Image();
    img.src = url;
    // 宽高只用来占位（气泡先按真实比例留出位置）；取不到就按 4:3
    await img.decode().catch(() => undefined);
    if (img.naturalWidth && img.naturalHeight) sizes.set(id, { w: img.naturalWidth, h: img.naturalHeight });
    emit();
    return url;
  })().finally(() => inflight.delete(id));
  inflight.set(id, task);
  return task;
}

/** 已经取到手的地址；还没取过或者取失败了就是 undefined。 */
export const imageUrl = (id: string) => urls.get(id);

/** 预取一张图（拿去显示之前先叫一声，之后的渲染里 imageUrl 就有值了）。失败不抛：那一格留空。 */
export const warmImage = (id: string) => {
  load(id).catch(() => undefined);
};

export function useImageUrl(id: string | undefined): string | undefined {
  const url = useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (id ? urls.get(id) : undefined),
    () => (id ? urls.get(id) : undefined),
  );
  if (id && !url) warmImage(id);
  return url;
}

export const imageSize = (id: string) => sizes.get(id);

/** 退出登录：把 blob 地址都收回，图片缓存清空。 */
export function clearImageCache() {
  urls.forEach(url => URL.revokeObjectURL(url));
  urls.clear();
  sizes.clear();
  inflight.clear();
  emit();
}

/**
 * 压成 WebP 再上传（和旧界面一样）：最长边缩到 1440，从质量 0.78 起往下试，直到 900 KB 以内。
 * 上传完返回图片 id。
 */
export async function compressAndUploadImage(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('请选择图片文件');
  if (file.size > 25 * 1024 * 1024) throw new Error('原图不能超过 25 MB');
  const source = URL.createObjectURL(file);
  let blob: Blob | null = null;
  try {
    const image = new Image();
    image.src = source;
    await image.decode();
    if (image.naturalWidth * image.naturalHeight > 50_000_000) throw new Error('图片像素过大');
    let scale = Math.min(1, 1440 / Math.max(image.naturalWidth, image.naturalHeight));
    for (let attempt = 0; attempt < 5; attempt++) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
      blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', Math.max(0.45, 0.78 - attempt * 0.08)));
      if (!blob || blob.type !== 'image/webp') throw new Error('当前浏览器无法生成 WebP 图片');
      if (blob.size <= 900 * 1024) break;
      scale *= 0.72;
    }
    if (!blob || blob.size > 900 * 1024) throw new Error('图片压缩后仍超过 900 KB，请换一张图片');
  } finally {
    URL.revokeObjectURL(source);
  }
  const form = new FormData();
  form.append('file', blob, 'image.webp');
  const headers = authHeaders();
  let res: Response;
  try {
    res = await fetch('/api/images', { method: 'POST', headers, body: form });
  } catch {
    throw new Error('网络连接不上，图片没有传上去');
  }
  if (res.status === 401) throw new Error('登录状态已失效，请重新登录');
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.id) throw new Error(data?.error || '图片上传失败');
  return String(data.id);
}
