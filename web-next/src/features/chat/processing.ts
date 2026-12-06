/**
 * 「处理中」：一段会话里现在有谁在忙——真人在输入，或者机器人在生成回答。不含自己。
 *
 * 眼前这个会话用连接实时收到的（AppState.typingIn）；其余的用会话列表带的 typing_ids（5 秒刷新一次）。
 * 侧栏的行、顶栏和侧栏里机器人头像外的那圈光环、输入框上方的提示都从这里问。
 * 这一步收到的消息是直接显示的，所以「处理中」只是个状态，不占消息流里的位置。
 */

import type { AppState } from '../../store/types';

const NO_ONE: string[] = [];

export function processingOf(s: AppState, convId: string): string[] {
  if (s.activeId === convId) return s.typingIn;
  return s.convs.find(c => c.id === convId)?.typingIds ?? NO_ONE;
}

/** 这段会话里是不是有机器人在生成回答。 */
export const botWorking = (s: AppState, convId: string) => processingOf(s, convId).some(id => !!s.people[id]?.isBot);

/** 这段会话里正在输入的真人（第一个）。 */
export const humanTyping = (s: AppState, convId: string) => processingOf(s, convId).find(id => !s.people[id]?.isBot) ?? null;

/** 某个人（或机器人）在这段会话里是不是正忙着。 */
export const busyIn = (s: AppState, convId: string, senderId: string) => processingOf(s, convId).includes(senderId);
