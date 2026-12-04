import dayjs from 'dayjs';
import { MOCK_NOW } from '../mock/data';

/** 设计稿里的「现在」。真实运行时换成 dayjs() 即可。 */
export const now = () => MOCK_NOW * 1000;

const pad2 = (n: number) => String(n).padStart(2, '0');

export function fmtClock(ts: number) {
  const d = dayjs(ts * 1000);
  return pad2(d.hour()) + ':' + pad2(d.minute());
}

/** 时间分割线的文字：当天 HH:MM，昨天加「昨天」，更早显示日期。 */
export function dividerLabel(ts: number) {
  const d = dayjs(ts * 1000);
  const current = dayjs(now());
  const hm = fmtClock(ts);
  if (d.isSame(current, 'day')) return hm;
  if (d.isSame(current.subtract(1, 'day'), 'day')) return '昨天 ' + hm;
  if (d.isSame(current, 'year')) return `${d.month() + 1}月${d.date()}日 ${hm}`;
  return `${d.year()}年${d.month() + 1}月${d.date()}日 ${hm}`;
}

/** 悬停消息时看的完整时间戳。 */
export function fullStamp(ts: number) {
  return dayjs(ts * 1000).format('YYYY-MM-DD HH:mm:ss');
}

/** 间隔超过 5 分钟或跨天，就插一条时间分割线。 */
export const DIVIDER_GAP_SEC = 5 * 60;

export function needDivider(prev: number | undefined, ts: number) {
  if (!prev) return true;
  const a = dayjs(prev * 1000);
  const b = dayjs(ts * 1000);
  return !a.isSame(b, 'day') || ts - prev >= DIVIDER_GAP_SEC;
}
