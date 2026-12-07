/**
 * 界面零件唯一的状态出口。
 *
 * 正式界面（默认）用 store/real：连后端，数据是真的。
 * 设计稿用 store/demo：地址带 ?s=场景 或 ?demo=1 时才启用，数据是假的、时钟是固定的，给截图和逐个查看用。
 * 两边对外是同一组动作（types.ts 的 AppApi），所以零件不用管数据从哪来。
 * 设计稿那一块（连同假数据）单独打成一个包，只有进设计稿时才会下载。
 */

import * as realStore from './real/app';
import { loadOlderMessages, searchUsers, sendTyping, refreshBots, session } from './real/app';
import type { AppApi } from './types';

export type {
  Account, AppApi, AppState, Attachment, Bot, Conv, ConvKind, Effort, Gate, HistoryState, ImageRef, ModelInfo, Msg, ModalState, Person,
  PluginMeta, Project, ReplyTo, Thinking, View, Vote,
} from './types';
export { BOT_VISIBILITY } from './types';

const params = new URLSearchParams(location.search);
export const MODE: 'demo' | 'real' = params.has('s') || params.has('demo') ? 'demo' : 'real';

const impl: AppApi = MODE === 'demo' ? await import('./demo/app') : realStore.real;

export const app = impl.app;
export const openConversation = impl.openConversation;
export const hasPanel = impl.hasPanel;
export const isBotChat = impl.isBotChat;
export const toggleBotPanel = impl.toggleBotPanel;
export const toggleDrawer = impl.toggleDrawer;
export const openView = impl.openView;
export const selectTarget = impl.selectTarget;
export const startChatWith = impl.startChatWith;
export const refreshDirectory = impl.refreshDirectory;
export const sendMessage = impl.sendMessage;
export const onTyped = impl.onTyped;
export const toggleReaction = impl.toggleReaction;
export const setVote = impl.setVote;
export const startReply = impl.startReply;
export const flashMessage = impl.flashMessage;
export const editMessage = impl.editMessage;
export const recallMessage = impl.recallMessage;
export const sendQuoteReply = impl.sendQuoteReply;
export const togglePin = impl.togglePin;
export const setArchived = impl.setArchived;
export const deleteConversation = impl.deleteConversation;
export const renameConversation = impl.renameConversation;
export const toggleProjectOpen = impl.toggleProjectOpen;
export const moveConversation = impl.moveConversation;
export const createProject = impl.createProject;
export const createRoom = impl.createRoom;
export const addMember = impl.addMember;
export const removeMember = impl.removeMember;
export const saveBot = impl.saveBot;
export const deleteBot = impl.deleteBot;
export const togglePlugin = impl.togglePlugin;
export const setAttachment = impl.setAttachment;
export const setEffort = impl.setEffort;
export const setPrefill = impl.setPrefill;

// 只有真实数据才用得到的几样：登录、往上翻更早的消息、输入时告诉别人、搜群成员
export { session, loadOlderMessages, sendTyping, searchUsers, refreshBots };
// 系统通知：现在是什么状态、怎么去要权限、被拒了怎么说（MIGRATION.md 4.3）
export { notifState, requestNotif, notifDeniedText, askNotifPermission } from './real/notify';
