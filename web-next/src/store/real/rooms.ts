/**
 * 群聊：建群、加成员、移除成员。只有群主能动人。
 * 接口按「名字」认人（昵称或登录名都行），候选里存的是 id，所以发之前先换成名字。
 */

import { api, errMsg } from '../../api/http';
import { toast } from '../../lib/toast';
import { app, OK, FAIL } from './state';
import { applyDetail, openConversation, refreshConvs } from './conversations';
import type { ApiConvDetail } from './format';
import type { Gate } from '../types';

const nameOf = (who: string) => app.get().people[who]?.nickname ?? who;

/** 建群。邀请名单里给的是 id（没对上候选的手敲名字原样带过去）；服务端找不到的会提示出来。返回群的 id，失败是空串。 */
export async function createRoom(input: { title: string; invite: string[]; mode: string }): Promise<string> {
  const names = [...new Set(input.invite.map(nameOf).filter(Boolean))];
  try {
    const d = await api<{ conversation: { id: string }; missing?: string[] }>('/api/rooms', {
      body: { title: input.title, invite: names },
    });
    if (d.missing?.length) toast.warning('未找到成员：' + d.missing.join('、'));
    void refreshConvs();
    await openConversation(d.conversation.id);
    return d.conversation.id;
  } catch (e) {
    toast.error(errMsg(e));
    return '';
  }
}

export async function addMember(convId: string, userId: string): Promise<Gate> {
  const name = app.get().people[userId]?.nickname;
  if (!name) return FAIL('找不到这个成员');
  try {
    const d = await api<{ conversation: ApiConvDetail }>(`/api/conversations/${encodeURIComponent(convId)}/members`, { body: { name } });
    applyDetail(d.conversation);
    return OK;
  } catch (e) {
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}

export async function removeMember(convId: string, userId: string): Promise<Gate> {
  try {
    const d = await api<{ conversation: ApiConvDetail }>(
      `/api/conversations/${encodeURIComponent(convId)}/members/${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    );
    applyDetail(d.conversation);
    return OK;
  } catch (e) {
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}
