import { app } from '../store/app';

/**
 * 打字机的节奏，和旧版 animateAI 一致：每次吐「字数 / 230」向上取整个字（至少 1 个），每 26ms 一次，
 * 所以步数封顶在 230 步（约 6 秒），再加上句号之后的停顿（在 TypingText 里）。
 * typingRate 是截图用的覆盖值（把节奏定在半句），平时为空。
 */
export function typingRateFor(text: string) {
  const override = app.get().typingRate;
  if (override) return override;
  const total = Array.from(text).length;
  return { step: Math.max(1, Math.ceil(total / 230)), interval: 26 };
}
