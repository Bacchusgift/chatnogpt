/**
 * 一段会话在界面上叫什么。
 *
 * - 和机器人的私聊：一直是机器人自己的名字（它改名，侧栏和顶栏跟着变）。
 * - 和真人的私聊：这个人没给会话改过标题时，显示对方的名字。服务端给私聊起的标题是随机的
 *   （「功能规划 · 72ft」这种），照设计稿，界面上看到的是对方。
 * - 群聊、改过标题的私聊：显示标题。
 */

import { who } from '../../store/who';
import type { Bot, Conv } from '../../store/types';

export function convName(conv?: Conv | null, bots: Bot[] = []): string {
  if (!conv) return '';
  const peer = conv.peerId;
  if (conv.kind === 'dm' && peer) {
    const bot = bots.find(b => b.id === peer);
    if (bot) return bot.name;
    if (!conv.titleCustom) return who(peer)?.nickname || conv.peerNickname || conv.title;
  }
  return conv.title;
}
