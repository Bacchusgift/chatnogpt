// 由 scripts/avatars.mjs 生成，不要手改；要增减或更换预设，改那个脚本里的 PRESETS 再跑一遍。
// 形象来自开源的 DiceBear「Bottts」（设计 Pablo Stanley，个人和商业都可以免费使用；代码 MIT）。

import bot_01 from './bot-01.svg';
import bot_02 from './bot-02.svg';
import bot_03 from './bot-03.svg';
import bot_04 from './bot-04.svg';
import bot_05 from './bot-05.svg';
import bot_06 from './bot-06.svg';
import bot_07 from './bot-07.svg';
import bot_08 from './bot-08.svg';
import bot_09 from './bot-09.svg';
import bot_10 from './bot-10.svg';
import bot_11 from './bot-11.svg';
import bot_12 from './bot-12.svg';

export interface BotAvatar {
  id: string;
  src: string;
  /** 形象的主色（底色深的那一头）。界面上跟着形象走的点缀用它，比如名片角落里那一团淡淡的光。 */
  tint: string;
}

/** 机器人的预设形象。第一个是默认的。 */
export const BOT_AVATARS: BotAvatar[] = [
  { id: 'bot-01', src: bot_01, tint: '#ff8f6b' },
  { id: 'bot-02', src: bot_02, tint: '#7c6bff' },
  { id: 'bot-03', src: bot_03, tint: '#5cc98a' },
  { id: 'bot-04', src: bot_04, tint: '#5f7dff' },
  { id: 'bot-05', src: bot_05, tint: '#f0b64c' },
  { id: 'bot-06', src: bot_06, tint: '#ef7fab' },
  { id: 'bot-07', src: bot_07, tint: '#54b4d6' },
  { id: 'bot-08', src: bot_08, tint: '#b39b7d' },
  { id: 'bot-09', src: bot_09, tint: '#9a6bff' },
  { id: 'bot-10', src: bot_10, tint: '#a3c25a' },
  { id: 'bot-11', src: bot_11, tint: '#7f95e8' },
  { id: 'bot-12', src: bot_12, tint: '#e8734f' },
];

export const DEFAULT_BOT_AVATAR = BOT_AVATARS[0].id;

const findAvatar = (id: string) => BOT_AVATARS.find(a => a.id === id) ?? BOT_AVATARS[0];

export const botAvatarSrc = (id: string) => findAvatar(id).src;

export const botAvatarTint = (id: string) => findAvatar(id).tint;
