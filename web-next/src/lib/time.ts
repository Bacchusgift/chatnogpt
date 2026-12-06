import dayjs from 'dayjs';

/**
 * 「现在」（毫秒）。正式运行时是真实时钟；设计稿为了让截图可复现，把它换成固定的那一刻（见 store/demo）。
 */
let clock: () => number = () => Date.now();
export const setClock = (fn: () => number) => {
  clock = fn;
};
export const now = () => clock();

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

/**
 * 侧栏里「上一条消息」是什么时候的：只说隔了几天，不说几点几分。
 * 今天、昨天；这一周（周一起）里的写星期几（周三）；再往前写隔了几天（3 天前）、几周（1 周前）；更早写日期。
 * 按日历天算，不按满 24 小时算：昨晚十一点和今早八点之间只隔一个「昨天」。
 */
export function relativeTime(ts: number): string {
  const d = dayjs(ts * 1000).startOf('day');
  const today = dayjs(now()).startOf('day');
  const days = today.diff(d, 'day'); // 今天是 0，昨天是 1；时钟不准导致「未来」的消息是负数
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  const monday = today.subtract((today.day() + 6) % 7, 'day');
  if (!d.isBefore(monday, 'day')) return WEEKDAYS[d.day()];
  if (days < 7) return `${days} 天前`;
  if (days < 28) return `${Math.floor(days / 7)} 周前`;
  return d.isSame(today, 'year') ? `${d.month() + 1}月${d.date()}日` : `${d.year()}年${d.month() + 1}月${d.date()}日`;
}
