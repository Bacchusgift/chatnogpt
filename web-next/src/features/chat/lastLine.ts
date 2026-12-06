/**
 * 「上一条消息」的摘要：谁说的、说了什么（一行）、什么时候。
 * 侧栏的会话行和机器人名册的卡片都用它。
 * 思考伪装·最高档下摘要也是密文——列表里和对话里看到的得是同一套，不然侧栏就把原文漏出去了。
 */
import { relativeTime } from '../../lib/time';
import type { Conv, Msg } from '../../mock/data';
import { coverTextFor, ownCoverText } from './MessageParts';

export const NOTHING_YET = '还没有消息';

export function lastLineOf(messages: Msg[] | undefined, conv: Conv, me: string, covered: boolean): { text: string; time: string } {
  const m = messages?.[messages.length - 1];
  if (!m) return { text: NOTHING_YET, time: '' };
  let text = covered ? (m.senderId === me ? ownCoverText(m.text) : coverTextFor(m.id)) : m.text;
  if (m.recalled) text = '消息已撤回';
  else if (!text && m.image) text = '[图片]';
  else if (m.typing) text = '正在输出…';
  const prefix = m.senderId === me ? '我' : conv.kind === 'room' ? m.nickname : '';
  return { text: (prefix ? prefix + '：' : '') + text.replace(/\s+/g, ' '), time: relativeTime(m.ts) };
}
