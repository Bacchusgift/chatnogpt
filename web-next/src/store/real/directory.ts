/**
 * 名单：站里有哪些人（模型）、哪些机器人。头像和名字都从这里查（store/who）。
 * 新建会话、建群、加群成员的候选也都从这里来。
 */

import { api } from '../../api/http';
import { app, notePeople } from './state';
import { avatarOf, type ApiModel } from './format';
import type { Bot, Person } from '../types';

/** 模型列表：除了自己以外的所有人，再加上自己能用的机器人。 */
export async function loadModels(): Promise<void> {
  const d = await api<{ models: ApiModel[] }>('/api/models');
  notePeople(
    d.models.map(m => ({
      id: m.id,
      nickname: m.name,
      isBot: !!m.is_bot,
      avatar: m.is_bot ? avatarOf(m.avatar_preset, m.avatar_image) : undefined,
    })),
  );
  app.set({ models: d.models.filter(m => !m.is_bot).map(m => ({ id: m.id, name: m.name })) });
}

/** 按名字找人（搜群成员用）：结果并进名单，返回 id。 */
export async function searchUsers(q: string): Promise<string[]> {
  const d = await api<{ users: (ApiModel & { username?: string })[] }>('/api/users?q=' + encodeURIComponent(q));
  notePeople(
    d.users.map(u => ({
      id: u.id,
      nickname: u.name,
      isBot: !!u.is_bot,
      username: u.username,
      avatar: u.is_bot ? avatarOf(u.avatar_preset, u.avatar_image) : undefined,
    })),
  );
  return d.users.map(u => u.id);
}

/** 能用的机器人：自己创建的 + 团队可见的（已删除的不算）。别人的私人机器人不在名单里。
 * 对话方（插件的）不在这里——它不是「模型」，不该出现在选人、建群、输入框换模型那些地方；
 * 侧栏和它自己的私聊照常（那两处直接看 bots，不走这里）。 */
export const usableBots = (bots: Bot[], meId: string) =>
  bots.filter(b => !b.deleted && b.kind !== 'speaker' && (b.isPublic || b.ownerId === meId));

export interface Candidate {
  id: string;
  /** 名字 */
  name: string;
  /** 名字下面的一行小字 */
  sub: string;
  isBot: boolean;
  /** 当「模型」看时的名字 */
  model: string;
}

/**
 * 候选人：真人在前（按名字排），机器人在后。
 * 真人的 name 和 model 是同一个（后端只给出昵称，也就是登录用的那个模型名）；机器人的 model 是它背后那个模型的名字。
 */
export function candidatesOf(people: Record<string, Person>, models: { id: string; name: string }[], bots: Bot[], meId: string): Candidate[] {
  const humans: Candidate[] = models.map(m => ({
    id: m.id,
    name: people[m.id]?.nickname ?? m.name,
    sub: '',
    isBot: false,
    model: people[m.id]?.nickname ?? m.name,
  }));
  const team: Candidate[] = usableBots(bots, meId).map(b => ({ id: b.id, name: b.name, sub: b.bio, isBot: true, model: b.name }));
  return [...humans, ...team];
}
