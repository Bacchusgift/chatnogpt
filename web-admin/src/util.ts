/** 小工具：时间显示和上传前的图片压缩（大图缩到长边 1600 再传，gif 原样不重编码）。 */

import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import 'dayjs/locale/zh-cn';

dayjs.extend(relativeTime);
dayjs.locale('zh-cn');

export const fmtTime = (ts?: number) => (ts ? dayjs.unix(ts).format('YYYY-MM-DD HH:mm') : '—');

export const fmtFromNow = (ts?: number) => (ts ? dayjs.unix(ts).fromNow() : '—');

export const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1 << 20)).toFixed(2)} MB`);

export const ASSET_MAX_BYTES = 1536 * 1024; // 和服务端 assetMaxBytes 一致

export interface ResizedImage {
  blob: Blob;
  name: string;
}

/**
 * 上传前的压缩：图片的长边超过 1600 就用 canvas 缩到 1600（png 保持 png，其余转 jpeg），
 * 不超就按原文件传。gif 不重编码（canvas 会把动画压成第一帧）：超限就原样交上去，让服务端拒。
 */
export async function prepareImage(file: File): Promise<ResizedImage> {
  if (file.type === 'image/gif' || file.type === 'image/webp') {
    return { blob: file, name: file.name };
  }
  const bitmap = await createImageBitmap(file);
  const long = Math.max(bitmap.width, bitmap.height);
  if (long <= 1600) {
    bitmap.close();
    return { blob: file, name: file.name };
  }
  const scale = 1600 / long;
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  const keepPng = file.type === 'image/png';
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error('压缩失败'))), keepPng ? 'image/png' : 'image/jpeg', 0.9),
  );
  const name = keepPng ? file.name : file.name.replace(/\.[^.]+$/, '') + '.jpg';
  return { blob, name };
}
