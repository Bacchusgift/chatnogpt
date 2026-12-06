/**
 * 应用状态里用到的类型：界面上各个零件只认这里的形状。
 * 设计稿（store/demo，假数据）和正式实现（store/real，连后端）都按同一套形状产出数据，
 * 所以界面组件不用管数据是从哪来的。
 */

import type { createStore } from '../lib/store';
import type { AccentId } from '../theme/tokens';

export type Store<T extends object> = ReturnType<typeof createStore<T>>;

export type Effort = 'off' | 'max';
export type View = 'chat' | 'bots' | 'plugins';
export type Vote = 'up' | 'down';

/** 动作能不能做：不能做时带一句给人看的原因。 */
export type Gate = { ok: true } | { ok: false; reason: string };

export interface Account {
  id: string;
  /** 登录名，也是别人眼里的「模型名」 */
  username: string;
  /** 以 AI 身份发言时显示的名字 */
  nickname: string;
  /** 头像底色 */
  color: string;
  /** 模型选择器里的介绍（维持 AI 网站的观感） */
  desc: string;
  online?: boolean;
}

export interface Bot {
  id: string;
  name: string;
  /**
   * 头像。预设形象里的一个 id（见 src/assets/avatars）；
   * 或者「image:图片id」——创建者在后端接口上传的图片，取图要带登录头。
   */
  avatar: string;
  /** 一句话介绍 */
  bio: string;
  /** 人设：只有创建者看得到 */
  persona: string;
  /**
   * 可见范围，对应后端的 public 字段：
   * false = 私人（只有创建者看得到、用得到）；
   * true = 团队（本站的其他成员都能看到它、和它私聊、把它拉进群聊）。
   */
  isPublic: boolean;
  /** 它背后用的模型叫什么。地址和密钥都留在服务端，界面只拿得到名字。 */
  model: string;
  ownerId: string;
  deleted?: boolean;
}

/** 两个可见范围选项，界面上的文案只写在这里。 */
export const BOT_VISIBILITY = {
  private: { label: '私人', desc: '只有你看得到、用得到。' },
  team: { label: '团队', desc: '这个站点的其他成员都能看到它、和它私聊、把它拉进群聊。' },
} as const;

export interface ImageRef {
  src: string;
  w: number;
  h: number;
  alt: string;
  /** 真实数据：服务端的图片 id。地址不能直接写（取图要带登录头），所以由零件拿它去换。 */
  imageId?: string;
}

export interface Msg {
  id: string;
  senderId: string;
  nickname: string;
  isBot?: boolean;
  text: string;
  image?: ImageRef;
  /** unix 秒 */
  ts: number;
  /** 实时收到时记下的「思考时长」；历史消息没有 */
  thoughtSec?: number;
  replyTo?: string;
  /** emoji → 回应的人 */
  reactions?: Record<string, string[]>;
  /** 正在打字机输出 */
  typing?: boolean;
  /** 自己撤回过的消息 */
  recalled?: boolean;
  /** 真实数据：自己发的那条还没被服务端确认时，手里只有这个本地的编号 */
  clientMsgId?: string;
}

export type ConvKind = 'dm' | 'room';

export interface Conv {
  id: string;
  kind: ConvKind;
  title: string;
  /** 私聊对方 */
  peerId?: string;
  /** 私聊对方的名字（会话列表直接给的，不用另外去查） */
  peerNickname?: string;
  /** 群聊成员（真人和机器人）。列表接口里没有，要另外取一次会话详情 */
  memberIds?: string[];
  ownerId?: string;
  /** 群聊的对话模式（插件贡献） */
  mode?: string;
  pinned?: boolean;
  projectId?: string;
  archived?: boolean;
  unread?: number;
  /** 私聊对方是已删除的机器人：只读 */
  peerBotDeleted?: boolean;
  /** 这个人给会话改过标题。没改过的私聊显示对方的名字（见 features/chat/display.ts） */
  titleCustom?: boolean;
  /** 群里几个人（列表接口给的；成员名单还没取到时先用它） */
  memberCount?: number;
  /** 这段会话里谁正在输入，或者哪个机器人正在生成回答。不含自己 */
  typingIds?: string[];
  /** 最后一条消息。真实数据里只有打开过的会话才有完整的消息，其余的靠它显示摘要 */
  lastMsg?: Msg;
}

export interface Project {
  id: string;
  name: string;
}

export interface PluginMeta {
  name: string;
  title: string;
  icon: string;
  desc: string;
  enabled: boolean;
  detail: { type: 'step' | 'note'; text: string }[];
  modes?: { id: string; label: string }[];
  /** 前端脚本的地址（只有启用着才给）。真实数据用 */
  script?: string;
  /** 浏览器扩展 / 资源的下载地址 */
  download?: string;
  /** 在新界面里暂时不能用、正在重做：开关点不了，卡片上标「升级中」 */
  upgrading?: boolean;
}

/**
 * 模型选择器里的一个「模型」——也就是站里的另一个成员。
 * 设计稿里登录名（gpt-6.1-sol 这种）当大字、介绍当小字；正式数据里后端只给出昵称，登录名别人看不到。
 */
export interface ModelInfo {
  id: string;
  name: string;
  username?: string;
  desc?: string;
}

/** 某个人（真人或机器人）的显示信息。 */
export interface Person {
  nickname: string;
  isBot: boolean;
  avatar?: string;
  color?: string;
  username?: string;
  /** 团队可见的机器人 */
  isTeam?: boolean;
}

export type ModalState =
  | { kind: 'newConv' }
  | { kind: 'createRoom'; draft?: { title?: string; invite?: string[]; mode?: string } }
  | { kind: 'members'; convId: string }
  | { kind: 'botNew'; draft?: Partial<Bot> }
  | { kind: 'rename'; convId: string }
  | { kind: 'delete'; convId: string }
  | { kind: 'search'; scope: 'all' | 'conv' }
  | { kind: 'settings' }
  | { kind: 'logout' }
  | null;

export interface Attachment {
  uid: string;
  name: string;
  size: number;
  src: string;
  w: number;
  h: number;
  /** 真实数据：原始文件，发出去之前要压缩再上传 */
  file?: File;
}

/** 「思考中 · Ns」那一行当前属于谁。frozenSec 只给截图用：把秒数定住。 */
export interface Thinking {
  convId: string;
  senderId: string;
  nickname: string;
  isBot: boolean;
  since: number;
  frozenSec?: number;
}

export interface ReplyTo {
  msgId: string;
  nickname: string;
  snippet: string;
  /** 被引用的是不是自己发的那条（思考伪装最高档下，自己发的和别人发的密文算法不一样） */
  own?: boolean;
}

/** 某个会话的历史消息加载到哪一步了。 */
export interface HistoryState {
  /** 第一次加载完了吗（没完之前不显示欢迎页，免得闪一下） */
  loaded: boolean;
  /** 正在取更早的消息 */
  loading: boolean;
  /** 更早的没有了 */
  done: boolean;
}

export interface AppState {
  me: Account;
  accent: AccentId;
  effort: Effort;
  access: string;
  sound: boolean;
  view: View;
  activeId: string | null;
  mobileSidebar: boolean;
  convs: Conv[];
  messages: Record<string, Msg[]>;
  bots: Bot[];
  /** 可以发起私聊的真人（不含自己） */
  models: ModelInfo[];
  plugins: PluginMeta[];
  projects: Project[];
  thinking: Thinking | null;
  /** 输入框里选中的模型 / 机器人 */
  targetId: string | null;
  replyTo: ReplyTo | null;
  attachment: Attachment | null;
  modal: ModalState;
  /** 用户在哪个会话里手动收起过面板（该会话内不再自动展开） */
  drawerClosedFor: string | null;
  notifBanner: boolean;
  /** 搜索 / 引用跳转后要高亮一下的消息 */
  flashMsgId: string | null;
  projectOpen: Record<string, boolean>;
  showArchived: boolean;
  votes: Record<string, Vote>;
  /** 截图用：预先填进输入框的文字 */
  prefill: string;
  /** 截图用：打字机停在某个节奏上 */
  typingRate: { step: number; interval: number } | null;
  /** 截图用：不再自动安排对方回复 */
  holdReplies: boolean;
  /** 正在原地点开编辑的自己那条消息 */
  editingId: string | null;
  /** 透视圆孔光圈的可见度（%） */
  revealOpacity: number;
  /** 插件面板（右侧抽屉）是否展开 */
  drawerOpen: boolean;
  /** 机器人对话右侧的资料与配置面板是否展开 */
  botPanelOpen: boolean;

  // ---- 以下只有真实数据用得到；设计稿里是空值 ----
  /** 插件给眼前这段会话登记的面板（右侧抽屉的标题）。version 每登记一次加一，壳子看到它变了就重画 */
  pluginPanel: { convId: string; title: string; version: number } | null;
  /** 插件登记的操作条按钮变了（多了一个、或者它自己说状态变了）：加一，操作条重画 */
  actionsVersion: number;
  /** 登录了吗 */
  authed: boolean;
  /** 认识的人：id → 显示信息（真人和机器人）。头像、名字都从这里查 */
  people: Record<string, Person>;
  /** 每个会话的历史消息加载到哪一步了 */
  history: Record<string, HistoryState>;
  /** 眼前这个会话里谁正在输入（WebSocket 实时收到的，过几秒自动消失） */
  typingIn: string[];
  /** 每个会话里没发出去的草稿 */
  drafts: Record<string, string>;
  /** 这个站点开了机器人吗（没配模型就没开） */
  botsEnabled: boolean;
  /** 这个站点的机器人用的是哪个模型（只有显示名，后端给的 model_name） */
  modelName?: string;
}

/**
 * 设计稿和正式实现对外是同一组动作，界面组件只认这组名字。
 * 会改动服务端的动作都返回 Promise：成没成由调用方决定要不要提示。
 */
export interface AppApi {
  app: Store<AppState>;
  openConversation(id: string, opts?: { botPanel?: boolean }): void;
  hasPanel(conv?: Conv | null): boolean;
  isBotChat(conv?: Conv | null): boolean;
  toggleBotPanel(open?: boolean): void;
  toggleDrawer(open?: boolean): void;
  openView(view: View): void;
  selectTarget(id: string): void;
  startChatWith(peerId: string, opts?: { botPanel?: boolean; fresh?: boolean }): Promise<string>;
  /** 把「新建会话」要用的名单（真人的名单、机器人的名册）对一遍。打开那个面板的时候调用；假数据是现成的，什么都不做 */
  refreshDirectory(): Promise<void>;
  sendMessage(text: string): Promise<Gate>;
  onTyped(convId: string, msgId: string): void;
  toggleReaction(convId: string, msgId: string, emoji: string): Promise<Gate>;
  setVote(msgId: string, vote: Vote | null): void;
  startReply(convId: string, msgId: string): void;
  flashMessage(convId: string, msgId: string): void;
  editMessage(convId: string, msgId: string, text: string): Promise<Gate>;
  recallMessage(convId: string, msgId: string): Promise<Gate>;
  sendQuoteReply(convId: string, msgId: string, text: string): Promise<Gate>;
  togglePin(id: string): Promise<Gate>;
  setArchived(id: string, archived: boolean): Promise<Gate>;
  deleteConversation(id: string): Promise<Gate>;
  renameConversation(id: string, title: string): Promise<Gate>;
  toggleProjectOpen(pid: string): void;
  moveConversation(id: string, projectId: string | undefined): Promise<Gate>;
  createProject(name: string): Promise<Gate>;
  createRoom(input: { title: string; invite: string[]; mode: string }): Promise<string>;
  addMember(convId: string, userId: string): Promise<Gate>;
  removeMember(convId: string, userId: string): Promise<Gate>;
  saveBot(input: Omit<Bot, 'id' | 'ownerId'>, id?: string): Promise<string>;
  deleteBot(botId: string): Promise<Gate>;
  togglePlugin(name: string): Promise<Gate>;
  setAttachment(att: Attachment | null): void;
  setEffort(effort: Effort): void;
  setPrefill(prefill: string): void;
}
