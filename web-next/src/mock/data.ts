/**
 * 设计稿用的假数据。内容照着真实用法写：中文、朋友之间的口吻、有机器人参与。
 * 不连后端；时间以 MOCK_NOW 为「现在」来算，保证截图可复现。
 */

import dayjs from 'dayjs';

/** 固定的「现在」：2026-12-05 周六 20:41。 */
export const MOCK_NOW = dayjs('2026-12-05 20:41:00').unix();

const at = (s: string) => dayjs(s).unix();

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
  /** 头像：预设形象里的一个 id（见 src/assets/avatars）。正式实现里是一张图片的 id。 */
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
  /**
   * 它背后用的是哪个模型：站点后台登记表里的一个 id。
   * 地址和密钥都留在服务端，界面只拿得到名字。
   */
  model: string;
  ownerId: string;
  deleted?: boolean;
}

/** 两个可见范围选项，界面上的文案只写在这里。 */
export const BOT_VISIBILITY = {
  private: { label: '私人', desc: '只有你看得到、用得到。' },
  team: { label: '团队', desc: '这个站点的其他成员都能看到它、和它私聊、把它拉进群聊。' },
} as const;

/**
 * 站点后台登记的、机器人能用的模型。正式实现里这份清单来自服务端，而且只有名字——
 * 地址和密钥不会下发到浏览器。第一个是默认的本地模型。
 */
export const BOT_MODELS = [
  { id: 'local', name: '本地模型' },
  { id: 'glm', name: 'GLM-5.3' },
  { id: 'deepseek', name: 'DeepSeek-V4' },
] as const;
export const DEFAULT_BOT_MODEL = BOT_MODELS[0].id;

/** 机器人用的模型叫什么。填的是登记表里已经没有的，就当它用默认的那个。 */
export function botModelName(bot: Pick<Bot, 'model'>): string {
  return BOT_MODELS.find(m => m.id === bot.model)?.name ?? BOT_MODELS[0].name;
}

export interface ImageRef {
  src: string;
  w: number;
  h: number;
  alt: string;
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
}

export type ConvKind = 'dm' | 'room';

export interface Conv {
  id: string;
  kind: ConvKind;
  title: string;
  /** 私聊对方 */
  peerId?: string;
  /** 群聊成员（真人和机器人） */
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
}

// ---------- 账号 ----------

export const ME: Account = {
  id: 'u_me',
  username: 'gpt-6.1-sol',
  nickname: '柚子',
  color: '#8fae72',
  desc: '就是你自己',
};

export const ACCOUNTS: Account[] = [
  ME,
  { id: 'u_xiaoman', username: 'glm-5.3-flash', nickname: '小满', color: '#cf8468', desc: '适合日常问答与闲聊', online: true },
  { id: 'u_laobai', username: 'claude-fable-5-2', nickname: '老白', color: '#7890b4', desc: '擅长推理与长文本', online: true },
  { id: 'u_azhi', username: 'deepseek-v4-pro', nickname: '阿枝', color: '#a58bc0', desc: '创意写作与头脑风暴', online: false },
  { id: 'u_daxiong', username: 'qwen3.8-27b', nickname: '大熊', color: '#c7a35c', desc: '代码与技术问题', online: true },
  { id: 'u_qixi', username: 'gemini-3-pro', nickname: '七喜', color: '#63ab9b', desc: '轻量高效，响应最快', online: true },
  { id: 'u_maidong', username: 'kimi-k2.5', nickname: '麦冬', color: '#9097a1', desc: '适合阅读与长文档', online: false },
];

export const byId = (id: string) => ACCOUNTS.find(a => a.id === id);

// ---------- 机器人 ----------

export const BOTS: Bot[] = [
  {
    id: 'b_tang', name: '汤婆婆', avatar: 'bot-01',
    bio: '海龟汤主持人：出题、守谜底，只回答是 / 不是',
    persona: '你是汤婆婆，一个爱开玩笑但守口如瓶的海龟汤主持人。说话简短，从不主动泄露谜底。',
    isPublic: true, model: 'local', ownerId: 'u_me',
  },
  {
    id: 'b_watcher', name: '守夜人', avatar: 'bot-02',
    bio: '深夜陪聊，语速很慢，记得你说过的事',
    persona: '你是守夜人，只在深夜出现。回答很慢、很短，像一个睡不着的朋友。',
    isPublic: true, model: 'glm', ownerId: 'u_laobai',
  },
  {
    id: 'b_gua', name: '呱呱', avatar: 'bot-03',
    bio: '群里的捧场王，被 @ 就冒泡',
    persona: '你是呱呱，群里最爱凑热闹的那一个。每句话最多带一个「呱」。',
    isPublic: true, model: 'local', ownerId: 'u_qixi',
  },
  {
    id: 'b_merlin', name: '梅林', avatar: 'bot-04',
    bio: '跑团助手，会掷骰子，也会救场',
    persona: '你是梅林，一个见多识广的跑团助手。擅长即兴编故事，会替卡住的玩家解围。',
    isPublic: false, model: 'deepseek', ownerId: 'u_me',
  },
  {
    id: 'b_star', name: '小星', avatar: 'bot-08',
    bio: '', persona: '', isPublic: false, model: 'local', ownerId: 'u_me', deleted: true,
  },
];

export const botById = (id: string) => BOTS.find(b => b.id === id);

/** 找某人（真人或机器人）的显示信息。isTeam：团队可见的机器人。 */
export function who(id: string): { nickname: string; isBot: boolean; avatar?: string; color?: string; username?: string; isTeam?: boolean } | null {
  const a = byId(id);
  if (a) return { nickname: a.nickname, isBot: false, color: a.color, username: a.username };
  const b = botById(id);
  if (b) return { nickname: b.name, isBot: true, avatar: b.avatar, isTeam: b.isPublic };
  return null;
}

// ---------- 项目 ----------

export const PROJECTS: Project[] = [
  { id: 'p_read', name: '读书会' },
  { id: 'p_work', name: '搬砖' },
];

// ---------- 会话 ----------

export const CONVS: Conv[] = [
  { id: 'hotpot', kind: 'room', title: '周末火锅局', memberIds: ['u_me', 'u_daxiong', 'u_xiaoman', 'u_laobai', 'u_qixi', 'u_azhi', 'b_gua'], ownerId: 'u_daxiong', pinned: true },
  { id: 'bot_tang', kind: 'dm', title: '汤婆婆', peerId: 'b_tang' },
  { id: 'bot_watcher', kind: 'dm', title: '守夜人', peerId: 'b_watcher', unread: 1 },
  { id: 'soup', kind: 'room', title: '海龟汤 · 雨夜旅馆', memberIds: ['u_me', 'u_xiaoman', 'u_qixi', 'u_maidong', 'u_azhi', 'b_tang'], ownerId: 'u_me', mode: 'turtle-soup' },
  { id: 'photo', kind: 'room', title: '摄影 · 周末外拍', memberIds: ['u_me', 'u_azhi', 'u_qixi', 'u_xiaoman'], ownerId: 'u_azhi', unread: 3 },
  { id: 'murder', kind: 'room', title: '剧本杀 · 长夜难明', memberIds: ['u_me', 'u_laobai', 'u_maidong', 'u_qixi', 'u_daxiong'], ownerId: 'u_laobai', mode: 'murder-mystery' },
  { id: 'maidong', kind: 'dm', title: '麦冬', peerId: 'u_maidong', projectId: 'p_read', unread: 1 },
  { id: 'laobai', kind: 'dm', title: '上线检查', peerId: 'u_laobai', projectId: 'p_work' },
  { id: 'arch_wharf', kind: 'room', title: '老码头 · 上个月', memberIds: ['u_me', 'u_daxiong', 'u_qixi'], archived: true },
  { id: 'arch_year', kind: 'room', title: '2026 年会筹备', memberIds: ['u_me', 'u_laobai', 'u_azhi'], archived: true },
  { id: 'arch_star', kind: 'dm', title: '小星', peerId: 'b_star', archived: true, peerBotDeleted: true },
];

export const convById = (id: string) => CONVS.find(c => c.id === id);

// ---------- 消息 ----------

const img = (src: string, w: number, h: number, alt: string): ImageRef => ({ src, w, h, alt });

const M = (id: string, senderId: string, text: string, time: string, extra: Partial<Msg> = {}): Msg => {
  const w = who(senderId);
  return { id, senderId, nickname: w?.nickname ?? senderId, isBot: !!w?.isBot, text, ts: at(time), ...extra };
};

export const MESSAGES: Record<string, Msg[]> = {
  hotpot: [
    M('h1', 'u_daxiong', '这周六火锅局还有人报名吗？我订了江边那家老码头，晚上六点半。', '2026-12-04 20:12'),
    M('h2', 'u_me', '算我一个！上周没去成，后悔了一整周。', '2026-12-04 20:13'),
    M('h3', 'u_xiaoman', '我也来。能不能改成七点？我六点才下班，赶过去要四十分钟。', '2026-12-04 20:15', { thoughtSec: 3 }),
    M('h4', 'u_laobai', '七点可以，我顺路捎上小满。@大熊 人均多少，我先转你。', '2026-12-04 20:17', { thoughtSec: 5 }),
    M('h5', 'u_daxiong', '预估 128，锅底我请。', '2026-12-04 20:19', { thoughtSec: 2, image: img('/samples/hotpot.svg', 960, 720, '俯拍的鸳鸯锅') }),
    M('h6', 'u_qixi', '这家我上个月去过，鸭血豆腐一般，别的都挺能打。周六人多，记得提前叫号。', '2026-12-04 20:21', { thoughtSec: 4 }),
    M('h7', 'u_me', '那我把呱呱也拉进来了。@呱呱 你周六有空吗？', '2026-12-05 10:02'),
    M('h8', 'b_gua', '呱！周六可以。我可以帮大家记谁点了什么——只要别让我买单。', '2026-12-05 10:04', { thoughtSec: 6 }),
    M('h9', 'u_xiaoman', '锅底你请？那你今天说话最好客气点 😂', '2026-12-05 10:06', { replyTo: 'h5', reactions: { '😂': ['大熊', '七喜', '呱呱'], '❤️': ['大熊'] } }),
    M('h10', 'u_azhi', '我带相机去，给你们拍几张。吃完要是还有力气，江边夜景应该不错。', '2026-12-05 10:08', { thoughtSec: 2 }),
    M('h11', 'u_daxiong', '行，那就七点老码头见。我中午去订位，要忌口的现在说。', '2026-12-05 10:09', { thoughtSec: 3 }),
  ],
  bot_tang: [
    M('t1', 'b_tang', '你好，我是汤婆婆 🦊。想玩海龟汤的话，随时丢一个谜面给我，或者直接说「来一局」。', '2026-12-05 00:41', { thoughtSec: 2 }),
    M('t2', 'u_me', '来一局，要短一点的。', '2026-12-05 00:42'),
    M('t3', 'b_tang', '好。谜面：她每天都会给隔壁桌带一杯咖啡，对方从来没喝过。十年后，她停下了这个习惯，对方却哭了。\n\n提问吧，我只回答：是、不是、是也不是、无关。', '2026-12-05 00:44', { thoughtSec: 8 }),
    M('t4', 'u_me', '这两个人认识吗？', '2026-12-05 00:46'),
    M('t5', 'b_tang', '是。而且认识得比你想的要久。', '2026-12-05 00:47', { thoughtSec: 4 }),
    M('t6', 'u_me', '咖啡是替别人带的吗？', '2026-12-05 00:48'),
  ],
  // 团队可见的机器人（老白创建的）：我和它的这段对话只属于我自己，老白看不到。
  // 别人的机器人不会主动打招呼，所以第一句是我说的
  bot_watcher: [
    M('n1', 'u_me', '刚下班，地铁上人很少。', '2026-12-03 00:12'),
    M('n3', 'b_watcher', '……嗯。末班车总是这样。到家了记得喝口热的。', '2026-12-03 00:13', { thoughtSec: 5 }),
    M('n4', 'u_me', '今天有点累，先睡了。', '2026-12-04 23:38'),
    M('n5', 'b_watcher', '……好。晚安。', '2026-12-04 23:39', { thoughtSec: 4 }),
  ],
  soup: [
    M('s1', 'b_tang', '🍲 海龟汤开锅！谜面：雨夜的旅馆里，一个男人敲了敲 307 的门，没有人应答。他松了一口气，转身离开了。第二天，警察带走了他。\n\n（主持人已拿到谜底，大家开始提问吧）', '2026-12-05 19:58', { thoughtSec: 5 }),
    M('s2', 'u_qixi', '男人认识 307 房间里的人吗？', '2026-12-05 20:03', { thoughtSec: 3 }),
    M('s3', 'u_me', '不是', '2026-12-05 20:04', { replyTo: 's2' }),
    M('s4', 'u_xiaoman', '他是在找人吗？', '2026-12-05 20:06', { thoughtSec: 2 }),
    M('s5', 'u_me', '是也不是。他确实在找一个人，但不是住在这里的人。', '2026-12-05 20:06', { replyTo: 's4' }),
    M('s6', 'u_maidong', '307 房间里有人吗？', '2026-12-05 20:09', { thoughtSec: 4 }),
    M('s7', 'u_me', '无关。重点是「没有人应答」让他松了口气。', '2026-12-05 20:10', { replyTo: 's6' }),
    M('s8', 'u_qixi', '他希望房间里有人吗？还是希望没人？', '2026-12-05 20:12', { thoughtSec: 2 }),
    M('s9', 'u_azhi', '警察带走他，是因为他敲门这件事吗？', '2026-12-05 20:13', { thoughtSec: 3 }),
  ],
  photo: [
    M('p1', 'u_azhi', '周日外拍改到滨江湿地，日出是 6:12，五点半在北门集合。', '2026-12-05 09:20', { thoughtSec: 2 }),
    M('p2', 'u_qixi', '这么早……我带三脚架和防蚊液。', '2026-12-05 09:23', { thoughtSec: 3 }),
    M('p3', 'u_azhi', '先看看上次踩点拍的。', '2026-12-05 09:25', { thoughtSec: 1, image: img('/samples/sunrise.svg', 960, 600, '湿地日出') }),
    M('p4', 'u_xiaoman', '这个机位绝了，我也要去！', '2026-12-05 09:26', { thoughtSec: 2 }),
  ],
  murder: [
    M('m1', 'u_laobai', '🎭 周日晚组一局《长夜难明》，6 人本。现在有我和麦冬，还差 4 个，来的说一声。', '2026-12-05 12:02', { thoughtSec: 3 }),
    M('m2', 'u_me', '算我一个。', '2026-12-05 12:05'),
    M('m3', 'u_qixi', '+1，我带零食。', '2026-12-05 12:06', { thoughtSec: 2 }),
  ],
  maidong: [
    M('d1', 'u_maidong', '《长夜》第九章看到哪儿了？别告诉我你还卡在钟楼那段。', '2026-12-04 22:10', { thoughtSec: 4 }),
    M('d2', 'u_me', '刚过钟楼。守钟人那段独白写得真好，我反复读了两遍。', '2026-12-04 22:12'),
    M('d3', 'u_maidong', '对吧。第十章开头会回收一个特别小的伏笔，你留意钟楼上那盏灯。', '2026-12-04 22:15', { thoughtSec: 5 }),
  ],
  laobai: [
    M('l1', 'u_laobai', '机器人分支我看完了，排队合并那段写得挺干净，没挑出毛病。', '2026-12-05 18:20', { thoughtSec: 3 }),
    M('l2', 'u_me', '谢啦。今晚要不要先在测试库跑一遍再合？', '2026-12-05 18:22'),
    M('l3', 'u_laobai', '可以。不过别连生产库，上次测试的 DSN 填错了，差点把数据清了。', '2026-12-05 18:25', { thoughtSec: 6 }),
    M('l4', 'u_me', '记得呢，所以我加了 CHATNOGPT_TEST_STORE=file 这个开关，只想跑文件后端的时候用。', '2026-12-05 18:26'),
    M('l5', 'u_laobai', '👍 那就稳了。合完记得把 llm.json 带上。', '2026-12-05 18:27', { thoughtSec: 2, reactions: { '👍': ['柚子'] } }),
  ],
  arch_wharf: [M('w1', 'u_daxiong', '上个月那顿还是这家人多，下次换一家。', '2026-11-14 21:30')],
  arch_year: [M('y1', 'u_laobai', '年会场地定了，江边那个仓库，12 月 28 号。', '2026-11-20 15:02')],
  arch_star: [M('x1', 'b_star', '你好，我是小星。', '2026-11-02 10:00')],
};

// ---------- 插件 ----------

export const PLUGINS: PluginMeta[] = [
  {
    name: 'turtle-soup', title: '海龟汤', icon: '🍲', enabled: true,
    desc: '群聊海龟汤推理：主持人出题，玩家提问，快捷回复「是 / 不是 / 是也不是 / 无关」',
    modes: [{ id: 'turtle-soup', label: '海龟汤' }],
    detail: [
      { type: 'step', text: '创建群聊时选择「海龟汤」，主持人由创建者担任。' },
      { type: 'step', text: '进入群聊后，在右侧面板选择故事本开局；谜面发到群里，谜底只有主持人看得到。' },
      { type: 'step', text: '玩家在群里提问；主持人悬停成员的消息，用快捷按钮回复「是 / 不是 / 是也不是 / 无关」。' },
      { type: 'note', text: '谜底只保存在服务端，按身份下发；主持人面板里也以密文呈现。' },
    ],
  },
  {
    name: 'dixit', title: '只言片语', icon: '🎴', enabled: true,
    desc: 'Dixit 桌游：讲者出暗牌并描述，其他人出牌猜谜，经典计分',
    modes: [{ id: 'dixit', label: '只言片语' }],
    detail: [
      { type: 'step', text: '创建群聊时选择「只言片语」，至少邀请三位成员。' },
      { type: 'step', text: '讲者从手牌里选一张，给一句暗语；其他人各出一张混淆。' },
      { type: 'step', text: '全员投票猜哪张是讲者的牌，按经典规则计分。' },
    ],
  },
  {
    name: 'undercover', title: '谁是卧底', icon: '🕵', enabled: true,
    desc: '经典派对游戏：暗词描述与投票放逐，找出卧底',
    modes: [{ id: 'undercover', label: '谁是卧底' }],
    detail: [
      { type: 'step', text: '创建群聊时选择「谁是卧底」，至少邀请四位成员。' },
      { type: 'step', text: '每人拿到一个词，卧底的词略有不同；轮流描述，不能直接说出词。' },
      { type: 'step', text: '每轮投票放逐一人，找出卧底即好人获胜。' },
    ],
  },
  {
    name: 'guess-number', title: '猜数字', icon: '💣', enabled: false,
    desc: '轮流猜数字，猜中数字的人爆炸',
    modes: [{ id: 'guess-number', label: '猜数字' }],
    detail: [
      { type: 'step', text: '创建群聊时选择猜数字，至少邀请两位成员。' },
      { type: 'step', text: '发起人在右侧游戏面板秘密设定 1～100 的整数。' },
      { type: 'step', text: '其他成员按顺序猜，系统提示偏大或偏小；猜中数字的人爆炸，本局结束。' },
    ],
  },
  {
    name: 'murder-mystery', title: '剧本杀组局', icon: '🎭', enabled: true,
    desc: '创建剧本杀群聊并邀请成员组局',
    modes: [{ id: 'murder-mystery', label: '剧本杀组局' }],
    detail: [
      { type: 'step', text: '创建群聊时选择「剧本杀组局」。' },
      { type: 'step', text: '创建后自动向群里发送组局消息，成员在群里讨论剧本、角色与时间。' },
      { type: 'note', text: '当前是组局基础框架，尚不包含剧本库、角色分配或游戏流程。' },
    ],
  },
  {
    name: 'novel-reader', title: '小说阅读', icon: '📖', enabled: true,
    desc: '自定义阅读模型：番茄小说链接续读、TXT 上传阅读、章节透视',
    detail: [
      { type: 'step', text: '在侧栏「插件」里启用后，模型菜单里可以添加阅读模型。' },
      { type: 'step', text: '填写小说链接或上传 UTF-8 编码的 TXT（最多 2 MB）。' },
      { type: 'step', text: '向它发送消息即可按约 800 字一段继续阅读；也可以安装浏览器扩展读取整章。' },
    ],
  },
];

/** 所有已启用插件贡献的对话模式（含「普通对话」）。 */
export const ROOM_MODES: { id: string; label: string }[] = [
  { id: '', label: '普通对话' },
  ...PLUGINS.filter(p => p.enabled).flatMap(p => p.modes ?? []),
];

// ---------- 海龟汤面板（示例数据） ----------

export const SOUP_GAME = {
  phase: 'playing' as 'idle' | 'playing' | 'revealed',
  riddle: '雨夜的旅馆里，一个男人敲了敲 307 的门，没有人应答。他松了一口气，转身离开了。第二天，警察带走了他。',
  answer:
    '男人是旅馆前台。他前一天偷偷配了 307 的房卡，想趁客人不在时进去拿回自己落下的东西。敲门只是为了确认没人在——没人应答，他松了口气。第二天他被带走，是因为房间里的客人其实一直在，只是戴着耳机没听见；开门的瞬间两人撞了个正着。',
  questions: 6,
  tally: { yes: 0, no: 1, both: 1, none: 1 },
  pending: [
    { id: 's8', nickname: '七喜', text: '他希望房间里有人吗？还是希望没人？' },
    { id: 's9', nickname: '阿枝', text: '警察带走他，是因为他敲门这件事吗？' },
  ],
  startedAt: at('2026-12-05 19:58'),
};

// ---------- 思考伪装：最高档显示的技术文稿（与 web/cover.go 同源，取前 8 条） ----------

export const COVER_LINES = [
  '先梳理请求从入口到存储层的完整调用链，再给各段标注超时预算。当前重试发生在两个层级，同一次故障可能被放大成多次下游调用；把重试收敛到边界层，并让幂等键贯穿整条链路，才能准确统计失败率。',
  '缓存失效不能只看平均命中率，还要看高峰时段的回源并发。对热点键增加短暂的请求合并，过期时间保留随机抖动；即使缓存不可用，也应限制回源数量，而不是把全部流量直接转交数据库。',
  '数据库索引的顺序要和实际查询条件一起验证。先用执行计划确认过滤字段的选择性，再观察排序和分页是否触发额外扫描；如果读路径变快却显著增加写入成本，应把索引调整与业务查询改造放在同一次评审里。',
  '消息发送可以允许网络层重复投递，但落库必须保证幂等。客户端生成请求标识，服务端在同一会话内做唯一性校验；重连后的补拉按消息标识去重，这样不会因为一次短暂断线在页面上出现两条相同的回复。',
  '异步任务进入队列之前，先定义积压上限和失败后的处理方式。无限排队只会把故障延迟到更晚的时间点；设置最大重试次数、指数退避和可查询的失败记录，排查时才能区分暂时超时与永久无效的数据。',
  '版本切换期间，新旧实例会同时读写同一批数据。字段变更先保证旧版能够忽略新增字段，再逐步切换读取路径；确认所有实例升级完成后才能清理兼容逻辑，否则一次紧急回滚就可能遇到无法解析的记录。',
  '性能分析先确定瓶颈所在的阶段，不要只依据总耗时判断。分别记录排队、序列化、网络往返和存储操作的时间；如果长尾主要出现在排队阶段，增加缓存未必有效，应先检查并发上限和工作线程的占用情况。',
  '接口鉴权要在查询具体资源之前完成，同时核对资源归属关系。对无权限与不存在的会话返回相同的外部响应，避免暴露内部标识是否有效；日志仍可保留不同的内部错误码，便于定位配置错误和异常请求。',
];
