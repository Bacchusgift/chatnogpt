/**
 * 对话方（插件提供的虚拟说话者）：门面 CNGP.speakers 背后的实现。
 * 登记（create / list / remove）落到服务端 /api/speakers；say 按顺序替对话方把每段发出去
 * （每段一条消息，发到它和当前用户的私聊里，没有就先建），textFont() 登记的正文字体随 say 一起交上去。
 * 只有创建者用得了——越权服务端直接回 403 / 404。
 * create 之后把名册和会话列表对一遍（新对话方的私聊这就在侧栏出现了），顺手打开那段私聊——
 * 「添加书目」点完应该直接看到这本书。
 */

import { api } from '../../api/http';
import { app } from './state';
import { bindSpeakers, takePendingFontURL, type SpeakerCreateSpec, type SpeakerInfo } from '../../compat/cngp';
import { openConversation, refreshConvs } from './conversations';
import { refreshBots } from './bots';

interface ApiSpeaker {
  id: string;
  name: string;
  kind?: string;
  plugin?: string;
  ref?: string;
  conversation?: { id: string };
}

const toSpeaker = (s: ApiSpeaker): SpeakerInfo & { conversationId?: string } => ({
  id: s.id,
  name: s.name,
  plugin: s.plugin || undefined,
  ref: s.ref || undefined,
  conversationId: s.conversation?.id || undefined,
});

bindSpeakers({
  create: async (spec: SpeakerCreateSpec) => {
    const d = await api<{ speaker: ApiSpeaker; conversation?: { id: string } }>('/api/speakers', {
      body: { name: spec.name, plugin: spec.plugin, ref: spec.ref },
    });
    const out = toSpeaker(d.speaker);
    // conversation 在响应顶层（不在 speaker 里）：建好就把它和我的那段私聊打开
    out.conversationId = d.conversation?.id;
    // 名册和列表对一遍（speaker 出现在侧栏的「机器人」分区），再打开那段私聊
    await refreshBots();
    await refreshConvs();
    if (out.conversationId) void openConversation(out.conversationId);
    return out;
  },
  list: async () => {
    const d = await api<{ speakers: ApiSpeaker[] }>('/api/speakers');
    return (d.speakers ?? []).map(toSpeaker);
  },
  remove: async id => {
    await api(`/api/speakers/${encodeURIComponent(id)}`, { method: 'DELETE' });
    app.set(s => ({
      bots: s.bots.map(b => (b.id === id ? { ...b, deleted: true } : b)),
      convs: s.convs.map(c => (c.peerId === id ? { ...c, peerBotDeleted: true } : c)),
      botPanelOpen: false,
    }));
    await refreshBots();
    await refreshConvs();
  },
  say: async (id, segments) => {
    // textFont() 登记过的字体在这里用掉（一次 say 一条字体地址，存进这几条消息）
    const body: Record<string, unknown> = { segments };
    const font = takePendingFontURL();
    if (font) body.font_url = font;
    await api(`/api/speakers/${encodeURIComponent(id)}/say`, { body });
  },
});
