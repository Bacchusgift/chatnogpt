/**
 * 机器人：名册（自己创建的 + 团队可见的）、新建、改资料、删除。
 * 机器人背后用的是哪个模型：别人只看得到显示名（model_name）；地址和密钥不出服务端；
 * 供应商 id 和真正的模型名只有创建者拿得到，创建者可以给它换一个（自带，provider_id + model），不自带就跟着站点默认。
 */

import { api, errMsg } from '../../api/http';
import { toast } from '../../lib/toast';
import { app, notePeople, sessionId, settle, OK, FAIL } from './state';
import { presetNumber, toBot, type ApiBot } from './format';
import { openConversation, refreshConvs } from './conversations';
import { parseModelPick, type Bot, type Gate } from '../types';

function applyBot(bot: Bot) {
  app.set(s => ({ bots: s.bots.some(b => b.id === bot.id) ? s.bots.map(b => (b.id === bot.id ? bot : b)) : [...s.bots, bot] }));
  notePeople([{ id: bot.id, nickname: bot.name, isBot: true, avatar: bot.avatar, isTeam: bot.isPublic }]);
}

/**
 * 取一次名册。enabled 是「能不能建/用普通的 AI 机器人」（站点有没有能用的模型）——
 * 没有时普通的机器人不给，但对话方（阅读的书）不依赖模型，照样在列表里，侧栏、标签、播放都照常。
 * has_default：站点有没有默认模型——没有的话建机器人时「模型」就得选。
 */
export async function refreshBots(): Promise<void> {
  const my = sessionId();
  try {
    const d = await api<{ enabled?: boolean; bots: ApiBot[]; model_name?: string; has_default?: boolean }>('/api/bots');
    if (my !== sessionId()) return;
    const modelName = d.model_name || '本地模型';
    const bots = (d.bots ?? []).map(toBot);
    // 已经删掉的机器人留下的那段对话还要能画出来，所以那几条「已删除」的资料留着
    const stubs = app.get().bots.filter(b => b.deleted && !bots.some(x => x.id === b.id));
    app.set({
      bots: [...bots, ...stubs],
      botsEnabled: !!d.enabled,
      ...(d.enabled ? { modelName, hasDefaultModel: !!d.has_default } : { hasDefaultModel: false }),
    });
    notePeople(bots.map(b => ({ id: b.id, nickname: b.name, isBot: true, avatar: b.avatar, isTeam: b.isPublic })));
  } catch {
    // 网络不好：下一处用到名册的地方再取
  }
}

/**
 * 新建（不给 id）或者改资料（给 id）。新建以后直接进入和它的那段对话，它会先打个招呼。
 * 模型：表单里选了就自带那个（供应商 + 模型）；没选就跟着站点默认。
 * 失败时抛出来（名字被占用、模型选不了之类），message 是后端给的那句。返回机器人的 id。
 */
export async function saveBot(input: Omit<Bot, 'id' | 'ownerId'>, id?: string): Promise<string> {
  const body: Record<string, unknown> = {
    name: input.name.trim(),
    bio: input.bio.trim(),
    persona: input.persona.trim(),
    public: input.isPublic,
  };
  const pick = parseModelPick(input.modelPick);
  if (pick) {
    body.provider_id = pick.providerId;
    body.model = pick.modelId;
  } else if (id) {
    // 改资料时没选 = 明确改成「跟着站点默认」（站点没有默认模型时后端会拒，界面让它必选）
    body.provider_id = '';
    body.model = '';
  };
  // 头像是上传的图片就原样交回去；选了预设形象就交编号，后端会把图片清掉
  if (input.avatar.startsWith('image:')) body.avatar_image = input.avatar.slice('image:'.length);
  else body.avatar_preset = presetNumber(input.avatar);
  if (id) {
    const d = await api<{ bot: ApiBot }>(`/api/bots/${encodeURIComponent(id)}`, { method: 'PATCH', body });
    applyBot(toBot(d.bot));
    void refreshConvs();
    return id;
  }
  const d = await api<{ bot: ApiBot; conversation: { id: string } }>('/api/bots', { body });
  applyBot(toBot(d.bot));
  await refreshBots();
  await openConversation(d.conversation.id);
  return d.bot.id;
}

/** 删除机器人：它不再回应、从各处名单消失；已有的私聊和历史消息保留（只读）。 */
export async function deleteBot(botId: string): Promise<Gate> {
  try {
    await api(`/api/bots/${encodeURIComponent(botId)}`, { method: 'DELETE' });
  } catch (e) {
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
  // 列表还没带上「已删除」之前，先把眼前的界面改成只读
  app.set(s => ({
    bots: s.bots.map(b => (b.id === botId ? { ...b, deleted: true } : b)),
    convs: s.convs.map(c => (c.peerId === botId ? { ...c, peerBotDeleted: true } : c)),
    botPanelOpen: false,
  }));
  await settle(refreshBots(), refreshConvs());
  return OK;
}
