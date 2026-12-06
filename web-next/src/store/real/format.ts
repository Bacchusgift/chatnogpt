/**
 * 后端接口的数据长什么样，以及怎么把它变成界面上用的形状。
 * 接口的字段名和 web/app.js 里用的是同一套；这里只写用得到的那几个。
 */

import { imageSize } from '../../api/images';
import { app } from './state';
import type { Bot, Msg, Project } from '../types';

// ---------- 接口的形状 ----------

export interface ApiMessage {
  id: string;
  sender_id: string;
  nickname: string;
  content: string;
  ts: number;
  client_msg_id?: string;
  image_id?: string;
  reply_to?: string;
  /** 聚合好的表情回应（读历史时才有） */
  reactions?: { msg_id?: string; emoji: string; user_id?: string; nickname: string }[];
}

export interface ApiConvSummary {
  id: string;
  title: string;
  kind: number;
  member_count: number;
  created_at: number;
  last_ts: number;
  unread_count: number;
  archived_at?: number;
  peer_id?: string;
  peer_nickname?: string;
  project_id?: string;
  peer_bot_deleted?: boolean;
  title_custom?: boolean;
  pinned_at?: number;
  last_msg_id?: string;
  last_sender_id?: string;
  last_preview?: string;
  last_image_id?: string;
  typing_ids?: string[];
}

export interface ApiMember {
  id: string;
  nickname: string;
  is_bot?: boolean;
  avatar_preset?: number;
  avatar_image?: string;
}

export interface ApiConvDetail {
  id: string;
  title: string;
  kind: number;
  creator_id: string;
  member_count: number;
  peer_id?: string;
  peer_nickname?: string;
  peer_bot?: boolean;
  peer_bot_deleted?: boolean;
  members: ApiMember[];
}

export interface ApiBot {
  id: string;
  name: string;
  bio?: string;
  public: boolean;
  owner_id: string;
  avatar_preset?: number;
  avatar_image?: string;
  model_name?: string;
  persona?: string;
  created_at?: number;
}

export interface ApiModel {
  id: string;
  name: string;
  is_bot?: boolean;
  bio?: string;
  avatar_preset?: number;
  avatar_image?: string;
}

export interface ApiUser extends ApiModel {
  username?: string;
}

export interface ApiPlugin {
  name: string;
  title: string;
  desc: string;
  icon?: string;
  enabled: boolean;
  detail?: { type: string; text: string }[];
  room_modes?: { id: string; label: string }[];
  /** 前端脚本的地址：只有启用着才给 */
  script?: string;
  download?: string;
}

// ---------- 变成界面的形状 ----------

/** 撤回过的消息，服务端存的就是这一句占位。 */
export const RECALLED = '消息已撤回';

/** 预设形象的编号（1–12）→ 形象 id（bot-01 … bot-12）。没有或者超范围的都是第一个。 */
export const presetId = (n: number | undefined) => 'bot-' + String(Math.min(12, Math.max(1, Math.floor(n ?? 0) || 1))).padStart(2, '0');

/** 形象 id → 编号。上传的图片（image:…）和认不出的一律当 0，后端见 0 就保留原来的。 */
export const presetNumber = (avatar: string) => {
  const m = /^bot-(\d{2})$/.exec(avatar);
  return m ? Number(m[1]) : 0;
};

/** 头像：上传的图片优先，否则是预设形象。 */
export const avatarOf = (preset?: number, image?: string) => (image ? 'image:' + image : presetId(preset));

export function toReactions(list: ApiMessage['reactions']): Record<string, string[]> | undefined {
  if (!list?.length) return undefined;
  const out: Record<string, string[]> = {};
  for (const r of list) (out[r.emoji] ??= []).push(r.nickname);
  return Object.keys(out).length ? out : undefined;
}

export function toMsg(m: ApiMessage): Msg {
  const mine = m.sender_id === app.get().me.id;
  return {
    id: m.id,
    senderId: m.sender_id,
    nickname: m.nickname,
    isBot: app.get().people[m.sender_id]?.isBot,
    text: m.content,
    image: m.image_id ? { src: '', w: imageSize(m.image_id)?.w ?? 4, h: imageSize(m.image_id)?.h ?? 3, alt: '聊天图片', imageId: m.image_id } : undefined,
    ts: m.ts,
    replyTo: m.reply_to || undefined,
    reactions: toReactions(m.reactions),
    clientMsgId: m.client_msg_id || undefined,
    // 撤回是服务端把内容换成占位的那一句；别人撤回的也长这样，照原样显示
    recalled: mine && m.content === RECALLED && !m.image_id,
  };
}

export function toBot(b: ApiBot): Bot {
  return {
    id: b.id,
    name: b.name,
    avatar: avatarOf(b.avatar_preset, b.avatar_image),
    bio: b.bio ?? '',
    persona: b.persona ?? '',
    isPublic: !!b.public,
    model: b.model_name || '本地模型',
    ownerId: b.owner_id,
  };
}

export const toProject = (p: { id: string; name: string }): Project => ({ id: p.id, name: p.name });
