/**
 * 「处理中」：一段会话里现在有谁在忙——真人在输入，或者机器人在生成回答。不含自己。
 *
 * 眼前这个会话用连接实时收到的（AppState.typingIn）；其余的用会话列表带的 typing_ids（5 秒刷新一次）。
 * 侧栏的行、顶栏和侧栏里机器人头像外的那圈光环、输入框上方的提示都从这里问。
 * 眼前这段会话里，机器人在想（思考行）、在逐字输出（打字机没打完）的这段时间也算处理中，播完才停。
 */

import type { AppState } from '../../store/types';

const NO_ONE: string[] = [];

/** 眼前这段会话里正在逐字输出的那几条消息是谁的。平时最多一条。只看最后几条：打字中的那条后面可能又来了几条别人的。 */
function typingOut(s: AppState, convId: string): string[] {
  const list = s.messages[convId];
  if (!list) return NO_ONE;
  const out: string[] = [];
  for (let i = list.length - 1; i >= 0 && i >= list.length - 8; i--) {
    if (list[i].typing && !out.includes(list[i].senderId)) out.push(list[i].senderId);
  }
  return out;
}

export function processingOf(s: AppState, convId: string): string[] {
  if (s.activeId !== convId) return s.convs.find(c => c.id === convId)?.typingIds ?? NO_ONE;
  // 眼前这段：连接实时收到的，加上正在思考的那位、正在逐字输出的那条
  const out = [...s.typingIn];
  if (s.thinking?.convId === convId && !out.includes(s.thinking.senderId)) out.push(s.thinking.senderId);
  for (const id of typingOut(s, convId)) if (!out.includes(id)) out.push(id);
  return out;
}

/** 这段会话里是不是有机器人在生成回答。 */
export const botWorking = (s: AppState, convId: string) => processingOf(s, convId).some(id => !!s.people[id]?.isBot);

/** 这段会话里正在输入的真人（第一个）。 */
export const humanTyping = (s: AppState, convId: string) => processingOf(s, convId).find(id => !s.people[id]?.isBot) ?? null;

/** 某个人（或机器人）在这段会话里是不是正忙着。 */
export const busyIn = (s: AppState, convId: string, senderId: string) => processingOf(s, convId).includes(senderId);
