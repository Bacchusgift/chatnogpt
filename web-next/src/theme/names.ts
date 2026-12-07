/**
 * 群聊里靠名字的颜色区分说话的人（学 Discord）：每个成员一个固定的颜色。
 *
 * 八个颜色都挑过：在四层底上对比度都不低于 9:1，饱和度压得比较低，放在一堆消息里不吵。
 * 按在这个会话里第一次说话的先后分配，所以同一个会话里每次打开都一样。
 */

export const NAME_COLORS = ['#9ecbff', '#8fe3c0', '#f5c784', '#f0a8c4', '#c8b8ff', '#9fdcf2', '#d6e39a', '#e3b49a'] as const;

/** 给一组说话的人分配颜色：按出现的先后，循环使用八个颜色。 */
export function nameColorMap(idsInOrder: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  for (const id of idsInOrder) {
    if (id in out) continue;
    out[id] = NAME_COLORS[i % NAME_COLORS.length];
    i += 1;
  }
  return out;
}
