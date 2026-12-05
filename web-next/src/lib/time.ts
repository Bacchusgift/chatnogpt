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

/** 只有跨天才留一条居中的小字：12月3日、昨天、今天。五分钟一条的分割线不再有。 */
export function needDayDivider(prev: number | undefined, ts: number) {
  if (!prev) return true;
  return !dayjs(prev * 1000).isSame(dayjs(ts * 1000), 'day');
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 跨天那条小字的文字。 */
export function dayLabel(ts: number) {
  const d = dayjs(ts * 1000);
  const current = dayjs(now());
  if (d.isSame(current, 'day')) return '今天';
  if (d.isSame(current.subtract(1, 'day'), 'day')) return '昨天';
  const md = `${d.month() + 1}月${d.date()}日 ${WEEKDAYS[d.day()]}`;
  return d.isSame(current, 'year') ? md : `${d.year()}年${md}`;
}

/** 问候语按时段变。 */
export function greetingWord(ts: number = now() / 1000) {
  const h = dayjs(ts * 1000).hour();
  if (h < 5) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 13) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

/** 侧栏里「上一条消息」是什么时候的：刚刚、N 分钟、N 小时、昨天、N 天、N 周，更早就写日期。 */
export function relativeTime(ts: number) {
  const diff = Math.max(0, now() / 1000 - ts);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return Math.floor(diff / 60) + ' 分钟';
  if (diff < 86400 && dayjs(ts * 1000).isSame(dayjs(now()), 'day')) return Math.floor(diff / 3600) + ' 小时';
  if (dayjs(ts * 1000).isSame(dayjs(now()).subtract(1, 'day'), 'day')) return '昨天';
  if (diff < 7 * 86400) return Math.floor(diff / 86400) + ' 天';
  if (diff < 30 * 86400) return Math.floor(diff / (7 * 86400)) + ' 周';
  return dayjs(ts * 1000).format('M月D日');
}
