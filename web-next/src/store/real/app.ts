/**
 * 正式实现的对外出口：界面零件用到的那组动作（和设计稿 store/demo 同名同形，见 types.ts 的 AppApi），
 * 再加上几样只有真实数据才需要的（登录、往上翻历史、输入时打招呼）。
 */

import type { AppApi, Effort, Vote } from '../types';
import { prefs } from '../../lib/settings';
import { app } from './state';
import * as conv from './conversations';
import {
  loadOlder, sendTyping, sendMessage, sendForPlugin, toggleReaction, startReply, editMessage, recallMessage, sendQuoteReply,
} from './messages';
import * as bots from './bots';
import * as rooms from './rooms';
import * as plugins from './plugins';
import * as session from './session';
// 对话方（插件的虚拟说话者）：把 CNGP.speakers 的实现接上门面（bindSpeakers）
import './speakers';
import { refreshBots } from './bots';
import { loadModels, searchUsers } from './directory';
// 打字机打完了：播放队列收尾、接着播下一条（见 playback.ts）
import { onTyped } from './playback';
import { bindContextSource, bindPluginSend } from '../../compat/cngp';

export {
  app,
  // 登录
  session,
  // 只有真实数据才用得到的
  loadOlder as loadOlderMessages,
  sendTyping,
  searchUsers,
  refreshBots,
};

// 插件门面要的两样：眼前这段会话的详情（原样），和「替插件发一条消息」（见 compat/cngp.ts）
bindContextSource(() => conv.convDetailOf(app.get().activeId));
bindPluginSend(sendForPlugin);

/** 用户自己展开 / 收起右侧的插件面板。收起是在这个会话里收起的：插件再登记面板也不替他展开 */
function toggleDrawer(open?: boolean) {
  app.set(s => {
    const next = open ?? !s.drawerOpen;
    return { drawerOpen: next, ...(!next ? { drawerClosedFor: s.activeId ?? null } : {}) };
  });
}

/** 「新建会话」的面板打开时：把真人的名单和机器人的名册对一遍。取不到也不影响聊天，下次打开再对 */
async function refreshDirectory() {
  await Promise.all([loadModels().catch(() => undefined), refreshBots().catch(() => undefined)]);
}

function setVote(msgId: string, vote: Vote | null) {
  app.set(s => {
    const votes = { ...s.votes };
    if (vote) votes[msgId] = vote;
    else delete votes[msgId];
    return { votes };
  });
}

function setEffort(effort: Effort) {
  app.set({ effort });
  prefs.setEffort(effort);
}

export const real: AppApi = {
  app,
  openConversation: conv.openConversation,
  hasPanel: conv.hasPanel,
  isBotChat: conv.isBotChat,
  toggleBotPanel: (open?: boolean) => {
    app.set({ botPanelOpen: open ?? !app.get().botPanelOpen });
  },
  toggleDrawer,
  openView: view => {
    app.set({ view, mobileSidebar: false, modal: null });
  },
  selectTarget: conv.selectTarget,
  startChatWith: conv.startChatWith,
  refreshDirectory,
  sendMessage,
  onTyped,
  toggleReaction,
  setVote,
  startReply,
  flashMessage: conv.flashMessage,
  editMessage,
  recallMessage,
  sendQuoteReply,
  togglePin: conv.togglePin,
  setArchived: conv.setArchived,
  deleteConversation: conv.deleteConversation,
  renameConversation: conv.renameConversation,
  toggleProjectOpen: conv.toggleProjectOpen,
  moveConversation: conv.moveConversation,
  createProject: conv.createProject,
  createRoom: rooms.createRoom,
  addMember: rooms.addMember,
  removeMember: rooms.removeMember,
  saveBot: bots.saveBot,
  deleteBot: bots.deleteBot,
  togglePlugin: plugins.togglePlugin,
  setAttachment: att => {
    app.set({ attachment: att });
  },
  setEffort,
  setPrefill: prefill => {
    app.set({ prefill });
  },
};
