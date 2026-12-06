/**
 * 「上一条消息」的摘要：谁说的、说了什么（一行）、什么时候。
 * 侧栏的会话行和机器人名册的卡片都用它。
 * 思考伪装·最高档下摘要也是密文——列表里和对话里看到的得是同一套，不然侧栏就把原文漏出去了。
 *
 * last 是这段会话的最后一条：打开过的会话给完整的那条消息，没打开过的给会话列表里带的摘要（见 types.ts 的 Conv）。
 */

import { who } from '../../store/who';
import { relativeTime } from '../../lib/time';
import type { Conv, Msg } from '../../store/types';
import { coverTextFor, ownCoverText } from './MessageParts';

export const NOTHING_YET = '还没有消息';

/** 会话列表里，只带图片的消息写成「[图片]」，图片带字的写成「[图片] 文字」。 */
const IMAGE_PREFIX = '[图片]';

export function lastLineOf(last: Msg | undefined, conv: Conv, me: string, covered: boolean): { text: string; time: string } {
  if (!last) return { text: NOTHING_YET, time: '' };
  const imageFirst = !!last.image && (last.text === IMAGE_PREFIX || last.text.startsWith(IMAGE_PREFIX + ' '));
  const body = imageFirst ? last.text.slice(IMAGE_PREFIX.length).trim() : last.text;
  let text = covered ? (last.senderId === me ? ownCoverText(body) : coverTextFor(last.id)) : body;
  if (last.recalled) text = '消息已撤回';
  else if (!text && (last.image || imageFirst)) text = IMAGE_PREFIX;
  else if (imageFirst) text = IMAGE_PREFIX + ' ' + text;
  else if (last.typing) text = '正在输出…';
  const whoSaid = last.nickname || who(last.senderId)?.nickname || '';
  const prefix = last.senderId === me ? '我' : conv.kind === 'room' ? whoSaid : '';
  return { text: (prefix ? prefix + '：' : '') + text.replace(/\s+/g, ' '), time: relativeTime(last.ts) };
}

/** 这段会话的最后一条：手里有读出来的消息就用它（比列表新），否则用列表带的那条。 */
export const lastMessageOf = (loaded: Msg[] | undefined, conv: Conv): Msg | undefined => {
  const mine = loaded?.[loaded.length - 1];
  const listed = conv.lastMsg;
  if (mine && listed) return listed.ts > mine.ts ? listed : mine;
  return mine ?? listed;
};
