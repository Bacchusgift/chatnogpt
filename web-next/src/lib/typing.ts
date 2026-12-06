import { app } from '../store/app';

/**
 * 打字机的节奏，和旧版一致：每次吐「字数 / 230」向上取整个字（至少 1 个），每个字 26 毫秒，
 * 所以步数封顶在 230 步；句号、感叹号、问号、换行之后停 160 毫秒（一步吐好几个字的时候，
 * 这一步的字里有句末就停一次）。
 *
 * 有一条时间预算：再长的消息也在 8.5 秒内打完（验收要的是 10 秒内，留一点余量）。
 * 按上面的节奏算下来超了（一千字、句末又多的那种），就把每个字的间隔和句末的停顿等比压短——
 * 间隔最短 6 毫秒，停顿最短 30 毫秒。「句末停一下」这个节奏不丢。
 *
 * typingRate 是截图用的覆盖值（把节奏定在半句），平时为空。
 */
export const TYPING_BUDGET_MS = 8500;

export function typingRateFor(text: string) {
  const override = app.get().typingRate;
  if (override) return { step: override.step, interval: override.interval, pause: override.interval + 200 };
  const glyphs = Array.from(text);
  const step = Math.max(1, Math.ceil(glyphs.length / 230));
  const steps = Math.ceil(glyphs.length / step);
  const marks = glyphs.reduce((n, g) => (/[。！？\n]/.test(g) ? n + 1 : n), 0);
  // 一步里可能有好几个句末：一步最多停一次
  const pauses = Math.min(marks, steps);
  let interval = 26;
  let pause = 160;
  if (steps * interval + pauses * pause > TYPING_BUDGET_MS) {
    interval = Math.max(6, Math.floor((interval * TYPING_BUDGET_MS) / (steps * interval + pauses * pause)));
    pause = Math.max(30, Math.floor(Math.max(0, TYPING_BUDGET_MS - steps * interval) / Math.max(1, pauses)));
  }
  return { step, interval, pause };
}
