package main

import (
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"
	"unicode"
)

var (
	ErrUnauthorized = errors.New("未登录或登录状态已失效")
	ErrNameTaken    = errors.New("用户名已被注册")
	ErrNickTaken    = errors.New("该模型名称已被使用")
	ErrBadAccount   = errors.New("名称或密码不正确")
	ErrNotFound     = errors.New("聊天不存在")
	ErrBadCode      = errors.New("链接无效或已失效")
	ErrForbidden    = errors.New("无权访问该聊天")
	ErrUserNotFound = errors.New("模型不存在")
	ErrSelfPeer     = errors.New("不能选择自己作为模型")
	ErrNoDatabase   = errors.New("该功能需要数据库模式：用 -db-dsn 或 CHATNOGPT_DB_DSN 配置后重启")

	ErrBotDisabled  = errors.New("机器人功能未开启")
	ErrBotNameTaken = errors.New("这个名字已被使用")
	ErrNotBotOwner  = errors.New("只有创建者可以修改这个机器人")
	ErrIsBot        = errors.New("机器人不能登录")

	// ---- 后台管理（v2.9.0，见 admin.go）----
	ErrBanned         = errors.New("该账号已被封禁，如有疑问请联系管理员")
	ErrDeactivated    = errors.New("该账号已注销")
	ErrRegisterClosed = errors.New("站点已关闭注册")
	ErrConvReadOnly   = errors.New("对方已注销，这段对话只读")

	ErrBadSpeaker = errors.New("对话方不存在")
)

// BotKindSpeaker 对话方类别（Bot.Kind）。空字符串是普通机器人。
const BotKindSpeaker = "speaker"

type User struct {
	ID        string `json:"id"`
	Username  string `json:"username"`
	Nickname  string `json:"nickname"` // 以 AI 身份发言时显示的名字
	Salt      string `json:"salt"`
	Hash      string `json:"hash"`
	CreatedAt int64  `json:"created_at"`
	// DisabledPlugins 该用户停用的插件名（JSON 存于 users.disabled_plugins）
	DisabledPlugins []string `json:"disabled_plugins,omitempty"`
	// IsBot 机器人账号：没有口令、拿不到 token，由服务端的回复器代为发言
	IsBot bool `json:"is_bot,omitempty"`
	// SignupSeq 第几个注册的（从 1 起；升级以前的老账号在文件里是 0，在数据库里是升级那一刻补上的编号）。
	// 「最早注册的账号是管理员」靠它定：注册时间只记到秒，同一秒里注册的两个按时间分不出先后。
	// 只加不减：老程序不认识这个字段，照样读写。
	SignupSeq int64 `json:"signup_seq,omitempty"`
	// IsAdmin 后台里「设为管理员」记下的标记（v2.9.0 起）。和 CHATNOGPT_ADMINS、
	// 最早注册两条是并集，见 provider.go 的 isAdmin。只加不减。
	IsAdmin bool `json:"is_admin,omitempty"`
	// BannedAt 封禁的时刻（非 0 = 封禁中）：不能登录、令牌全部作废、名册和搜索里不出现；随时可以解封。
	BannedAt int64 `json:"banned_at,omitempty"`
	// DeactivatedAt 注销的时刻（非 0 = 已注销）：不能登录、名册里消失；消息保留，别人和它的私聊只读。
	// 昵称查重用的列换成占位（数据库 nickname_lc / 文件 ByNick），名字可以让新账号再用。
	DeactivatedAt int64 `json:"deactivated_at,omitempty"`
}

// hiddenAccount 封禁或注销了的账号：登录、令牌、名册、搜索、建群一律当它不存在。
func hiddenAccount(u *User) bool { return u == nil || u.BannedAt != 0 || u.DeactivatedAt != 0 }

// signUpBefore a 是不是比 b 注册得早：先看注册时间（秒），同一秒里看第几个注册的，都一样才比 id。
func signUpBefore(a, b *User) bool {
	if a.CreatedAt != b.CreatedAt {
		return a.CreatedAt < b.CreatedAt
	}
	if a.SignupSeq != b.SignupSeq {
		return a.SignupSeq < b.SignupSeq
	}
	return a.ID < b.ID
}

// Bot 是机器人的档案。机器人同时是一个 IsBot 的 User：名字、会话、成员、消息、
// 未读与广播全部复用现有通道，这里只多出“它是谁的、怎么说话”。
type Bot struct {
	ID        string `json:"id"`
	OwnerID   string `json:"owner_id"`
	Name      string `json:"name"`
	Emoji     string `json:"emoji,omitempty"`
	Bio       string `json:"bio,omitempty"`
	Persona   string `json:"persona,omitempty"`
	Public    bool   `json:"public"`
	CreatedAt int64  `json:"created_at"`
	DeletedAt int64  `json:"deleted_at,omitempty"` // 非 0 = 已删除

	// 头像。两者只留一个：上传了图片（AvatarImage，是 /api/images 里的图片 id）就用图片；
	// 没有的是预设形象的编号 AvatarPreset（1 到 botAvatarPresets，见 web-next/src/assets/avatars）。
	// 都没有 = 还没选。
	AvatarPreset int    `json:"avatar_preset,omitempty"`
	AvatarImage  string `json:"avatar_image,omitempty"`

	// ProviderID、Model 这个机器人自带哪个供应商的哪个模型。两个都为空 = 不自带，用站点默认模型（见 provider.go）。
	ProviderID string `json:"provider_id,omitempty"`
	Model      string `json:"model,omitempty"`

	// Kind 机器人的类别：空 = 普通机器人；BotKindSpeaker = 插件提供的「对话方」——
	// 会话里的一个虚拟说话者（比如把书一段一段念给你听的「阅读」插件）。
	// 对话方不是大模型：机器人引擎完全不管它（不生成、被 @ 不回、不开场白、不进群），
	// 它说的话由插件经服务端的 say 接口交进来，播放（排队、思考、打字机、密文）照机器人那一条路走。
	Kind string `json:"kind,omitempty"`
	// Plugin kind=speaker 时它属于哪个插件（目录里的插件名）。
	Plugin string `json:"plugin,omitempty"`
	// Ref kind=speaker 时指向插件自己的存储里的对象（比如一本书的 id）：插件拿它找回自己的对话方。
	Ref string `json:"ref,omitempty"`
}

// botAvatarPresets 新界面里预备的形象有几个；botMaxAvatarBytes 上传的头像最大多大。
const (
	botAvatarPresets  = 12
	botMaxAvatarBytes = 256 << 10
)

// BotProfile 是创建机器人时填写的字段（名字单独传）。
type BotProfile struct {
	Emoji        string
	Bio          string
	Persona      string
	Public       bool
	AvatarPreset int
	AvatarImage  string
	// ProviderID、Model 自带的模型；都为空 = 用站点默认。接口层先核对过（checkBotModel），这里只管存
	ProviderID string
	Model      string
	// Kind、Plugin、Ref 对话方专用（见 Bot 同名字段）。普通机器人留空。
	// kind=speaker 时 Public 一律按私有存：对话方只有创建者用得到。
	Kind   string
	Plugin string
	Ref    string
}

// BotPatch 是修改机器人时的部分字段，nil 表示不改。
// Public 从 true 改成 false（可见范围改回「私人」）时，机器人会退出它所在的全部群聊。
// AvatarPreset 传 0、AvatarImage 传空串都是「把它清掉」。
// ProviderID、Model 两个一起给：都传空串 = 不再自带模型，改用站点默认。
type BotPatch struct {
	Name         *string
	Emoji        *string
	Bio          *string
	Persona      *string
	Public       *bool
	AvatarPreset *int
	AvatarImage  *string
	ProviderID   *string
	Model        *string
}

// botUsableBy 这个人能不能用这个机器人：创建者本人，或者机器人是公开的（「团队」）。
// 改回「私人」以后别人就用不了了——选不进会话、不再回话。
func botUsableBy(b *Bot, userID string) bool { return b.OwnerID == userID || b.Public }

// isSpeaker 这个机器人是不是插件提供的对话方。
func isSpeaker(b *Bot) bool { return b != nil && b.Kind == BotKindSpeaker }

type Member struct {
	UserID      string `json:"user_id"`
	Title       string `json:"title"` // 每个成员给会话自己取的名字
	ProjectID   string `json:"project_id,omitempty"`
	JoinedAt    int64  `json:"joined_at"`
	UnreadCount int    `json:"unread_count,omitempty"`
	ArchivedAt  int64  `json:"archived_at,omitempty"`
	DeletedAt   int64  `json:"deleted_at,omitempty"`
	// PinnedAt 我置顶它的时间（非 0 = 置顶）。置顶是每个成员自己的事，别人看不到
	PinnedAt int64 `json:"pinned_at,omitempty"`
	// JoinedAfter 加入时会话里最后一条消息的 id：机器人只看这条之后的消息
	JoinedAfter string `json:"joined_after,omitempty"`
}

type Project struct {
	ID        string `json:"id"`
	OwnerID   string `json:"owner_id"`
	Name      string `json:"name"`
	CreatedAt int64  `json:"created_at"`
}

const recalledMessageText = "消息已撤回"

type Message struct {
	ID          string `json:"id"`
	SenderID    string `json:"sender_id"`
	Nickname    string `json:"nickname"` // 发送时的昵称快照
	Content     string `json:"content"`
	TS          int64  `json:"ts"`
	ClientMsgID string `json:"client_msg_id,omitempty"`
	ImageID     string `json:"image_id,omitempty"`
	ReplyTo     string `json:"reply_to,omitempty"` // 引用回复的目标消息 id
	// FontURL 这条消息的正文要用哪个网络字体显示（woff2）。对话方念混淆字体的章节时由插件带上；
	// 存在消息上，换设备、刷新以后那段字还是用同一个字体渲染。空 = 用界面自己的字体。
	FontURL   string        `json:"font_url,omitempty"`
	Reactions []MsgReaction `json:"reactions,omitempty"` // 聚合的表情回应（读取时拼装）
	// SenderDeactivated 发送者已经注销（读取时现查，不落库）：前端把发送者显示成「已注销的模型」
	SenderDeactivated bool `json:"sender_deactivated,omitempty"`
}

// MsgReaction 单条表情回应（Nickname 为回应者昵称快照）。
type MsgReaction struct {
	MsgID    string `json:"msg_id"`
	Emoji    string `json:"emoji"`
	UserID   string `json:"user_id,omitempty"`
	Nickname string `json:"nickname"`
}

type Conv struct {
	ID        string `json:"id"`
	Code      string `json:"code"`
	Title     string `json:"title"` // 创建者取的原始标题
	CreatorID string `json:"creator_id"`
	CreatedAt int64  `json:"created_at"`
	CreatedNS int64  `json:"created_ns,omitempty"`
	Kind      int    `json:"kind"` // 0=一对一，1=群聊室
}

type convBrief struct {
	ID    string `json:"id"`
	Title string `json:"title"` // 当前用户视角的标题
	Code  string `json:"code"`
	Kind  int    `json:"kind"`
}

type convSummary struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	Code         string `json:"code"`
	Kind         int    `json:"kind"`
	MemberCount  int    `json:"member_count"`
	CreatedAt    int64  `json:"created_at"`
	LastTS       int64  `json:"last_ts"`
	UnreadCount  int    `json:"unread_count"`
	ArchivedAt   int64  `json:"archived_at,omitempty"`
	PeerID       string `json:"peer_id,omitempty"`
	PeerNickname string `json:"peer_nickname,omitempty"`
	ProjectID    string `json:"project_id,omitempty"`
	// PeerBotDeleted 一对一会话的对方是已删除的机器人（前端在名字旁标「已删除」）
	PeerBotDeleted bool `json:"peer_bot_deleted,omitempty"`
	// PeerDeactivated 一对一会话的对方已注销（前端照「只读」处理）
	PeerDeactivated bool `json:"peer_deactivated,omitempty"`
	// PinnedAt 非 0 = 我置顶了它。置顶的排在列表最前面，其余按最后一条消息的时间倒序
	PinnedAt int64 `json:"pinned_at,omitempty"`
	// 最后一条消息：id、是谁发的、一行预览（见 messagePreview）、带的图片。会话里还没有消息时这四项都没有
	LastMsgID    string `json:"last_msg_id,omitempty"`
	LastSenderID string `json:"last_sender_id,omitempty"`
	LastPreview  string `json:"last_preview,omitempty"`
	LastImageID  string `json:"last_image_id,omitempty"`
	// TitleCustom 这个人给会话改过标题（手里的标题和会话原来那个不一样）。
	// 私聊刚建好时两头都是服务端随机起的「×× · abcd」：新界面靠这一项决定一段私聊显示对方的名字，还是显示改过的标题。
	TitleCustom bool `json:"title_custom,omitempty"`
	// TypingIDs 这个会话里现在正在输入的人（机器人生成回答期间也算），不含请求者自己。
	// 来自内存里的登记（typing.go），不属于存储，由接口层填。
	TypingIDs []string `json:"typing_ids,omitempty"`
}

// previewMaxRunes 会话列表里「上一条消息」预览的最长字数：够侧栏的一行和名册卡片的两行用，
// 又不至于每 5 秒轮询一次就把每个会话最后一条的全文都传一遍。
const previewMaxRunes = 80

// messagePreview 一条消息在会话列表里的样子：换行和连续空白压成一个空格，超过 previewMaxRunes 个字截断。
// 撤回的消息存的就是占位的「消息已撤回」；带图片的消息是「[图片]」，图片外还有文字的写成「[图片] 文字」
// （和给模型看的历史一个写法）。
func messagePreview(m *Message) string {
	text := strings.Join(strings.Fields(m.Content), " ")
	if m.ImageID != "" {
		if text == "" {
			return "[图片]"
		}
		text = "[图片] " + text
	}
	if r := []rune(text); len(r) > previewMaxRunes {
		text = string(r[:previewMaxRunes]) + "…"
	}
	return text
}

// setLastMessage 把最后一条消息填进会话摘要（两个后端共用）。m 为 nil 表示会话里还没有消息。
func (c *convSummary) setLastMessage(m *Message) {
	if m == nil {
		return
	}
	c.LastMsgID, c.LastSenderID, c.LastPreview, c.LastImageID = m.ID, m.SenderID, messagePreview(m), m.ImageID
}

// sortConvs 会话列表的顺序：置顶的在前，其余按最后一条消息的时间倒序，一样新按创建时间倒序。
func sortConvs(list []convSummary) {
	sort.Slice(list, func(i, j int) bool {
		if (list[i].PinnedAt != 0) != (list[j].PinnedAt != 0) {
			return list[i].PinnedAt != 0
		}
		if list[i].LastTS != list[j].LastTS {
			return list[i].LastTS > list[j].LastTS
		}
		return list[i].CreatedAt > list[j].CreatedAt
	})
}

// UserBrief 群成员搜索结果（仅公开字段）。机器人带着头像。
type UserBrief struct {
	ID           string `json:"id"`
	Nickname     string `json:"nickname"`
	IsBot        bool   `json:"is_bot,omitempty"`
	Emoji        string `json:"emoji,omitempty"`
	Bio          string `json:"bio,omitempty"`
	AvatarPreset int    `json:"avatar_preset,omitempty"`
	AvatarImage  string `json:"avatar_image,omitempty"`
}

type publicMember struct {
	ID       string `json:"id"`
	Nickname string `json:"nickname"`
	JoinedAt int64  `json:"joined_at"`
	IsBot    bool   `json:"is_bot,omitempty"`
	// 机器人成员带着头像
	AvatarPreset int    `json:"avatar_preset,omitempty"`
	AvatarImage  string `json:"avatar_image,omitempty"`
}

type convOut struct {
	ID              string         `json:"id"`
	Title           string         `json:"title"`
	Code            string         `json:"code"`
	Kind            int            `json:"kind"`
	CreatorID       string         `json:"creator_id"`
	CreatedAt       int64          `json:"created_at"`
	MemberCount     int            `json:"member_count"`
	PeerID          string         `json:"peer_id,omitempty"`
	PeerNickname    string         `json:"peer_nickname,omitempty"`
	PeerBot         bool           `json:"peer_bot,omitempty"`
	PeerBotDeleted  bool           `json:"peer_bot_deleted,omitempty"`
	PeerDeactivated bool           `json:"peer_deactivated,omitempty"`
	Members         []publicMember `json:"members"`
}

type modelInfo struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	IsBot bool   `json:"is_bot,omitempty"`
	Emoji string `json:"emoji,omitempty"`
	Bio   string `json:"bio,omitempty"`
	// 机器人带着头像（图片 id 优先于预设形象编号）；真人没有这两项
	AvatarPreset int    `json:"avatar_preset,omitempty"`
	AvatarImage  string `json:"avatar_image,omitempty"`
}

type imageRecord struct {
	OwnerID string `json:"owner_id"`
}

type CustomModel struct {
	ID            string `json:"id"`
	OwnerID       string `json:"owner_id"`
	Name          string `json:"name"`
	URL           string `json:"url,omitempty"`
	Text          string `json:"text,omitempty"`
	Position      int64  `json:"position"`
	ChapterID     string `json:"chapter_id,omitempty"`
	ChapterOffset int64  `json:"chapter_offset,omitempty"`
	CreatedAt     int64  `json:"created_at"`
}

// SearchHit is one message matched by SearchMessages (database mode only).
type SearchHit struct {
	ConvID  string  `json:"conv_id"`
	Title   string  `json:"title"`
	Message Message `json:"message"`
}

// ---- 后台管理（v2.9.0，见 admin.go）----

// AdminUserRow 后台账号列表的一行（只有真人账号；机器人归「概览」的计数）。
type AdminUserRow struct {
	ID            string `json:"id"`
	Username      string `json:"username"`
	Nickname      string `json:"nickname"`
	CreatedAt     int64  `json:"created_at"`
	LastSeenAt    int64  `json:"last_seen_at,omitempty"` // 最近发言时间（全部会话里自己发的最后一条；没发过为 0）
	IsAdmin       bool   `json:"is_admin,omitempty"`
	BannedAt      int64  `json:"banned_at,omitempty"`
	DeactivatedAt int64  `json:"deactivated_at,omitempty"`
}

// AdminOp 操作记录的一条：管理员做过的每个操作（含失败的）。
type AdminOp struct {
	ID        int64  `json:"id"`
	AdminID   string `json:"admin_id"`
	AdminName string `json:"admin_name"`
	Action    string `json:"action"`
	Target    string `json:"target,omitempty"`
	Detail    string `json:"detail,omitempty"`
	OK        bool   `json:"ok"`
	CreatedAt int64  `json:"created_at"`
}

// AssetRec 一条素材的清单记录。图片文件在数据目录 assets/<插件>/<id>.<ext>，
// 数据库（或 data.json）里只记这份清单；仓库里不放任何图片。
type AssetRec struct {
	ID        string `json:"id"`
	Plugin    string `json:"plugin"`
	Slot      string `json:"slot"`
	Ext       string `json:"ext"`
	Note      string `json:"note,omitempty"`
	Source    string `json:"source,omitempty"` // 出处 / 授权
	Size      int64  `json:"size"`
	Sort      int64  `json:"sort"`
	CreatedBy string `json:"created_by,omitempty"`
	CreatedAt int64  `json:"created_at"`
}

// Store abstracts persistence: MariaDB/MySQL when configured, otherwise a
// JSON file in the data directory. Both backends implement the full surface;
// database-only capabilities (like message search) degrade gracefully.
type Store interface {
	CreateUser(username, nickname, password string) (*User, string, error)
	Register(name, password string) (*User, string, error)
	Login(name, password string) (*User, string, error)
	UserByToken(token string) *User
	DropToken(token string)
	SuggestModelName() string
	SearchUsers(q, excludeUserID string) []UserBrief
	CreateConv(u *User, title string) convBrief
	JoinConv(u *User, code, title string) (convBrief, error)
	ListConvs(userID string) []convSummary
	SetConvArchived(convID, userID string, archived bool) error
	SetConvDeleted(convID, userID string, deleted bool) error
	SetConvPinned(convID, userID string, pinned bool) error
	PurgeExpiredArchives() error
	MarkConvRead(convID, userID string) error
	GetConv(convID, userID string) (*Conv, error)
	ConvDetail(convID, userID string) (convOut, error)
	NewConvWith(aID, bID string) (convBrief, error)
	ConvWith(aID, bID string) (convBrief, error)
	RenameConv(convID, userID, title string) (convOut, error)
	RecordImage(id, owner string)
	ImageOwner(id string) string
	CanReadImage(id, userID string) (string, bool)
	ListModels(exceptUserID string) []modelInfo
	AddMessage(convID, senderID, nickname, content, clientMsgID string) (*Message, error)
	AddMessageWithImage(convID, senderID, nickname, content, clientMsgID, imageID, replyTo, fontURL string) (*Message, error)
	ToggleReaction(convID, msgID, userID, emoji string) (bool, error)
	ListReactions(convID string) ([]MsgReaction, error)
	UpdateOwnMessage(convID, senderID, msgID, content string, recall bool) (*Message, error)
	HistoryMessages(convID, userID string, afterTS, beforeTS int64, beforeID string, limit int) ([]*Message, error)
	CreateRoom(ownerID, title string, inviteNames []string) (convBrief, []string, error)
	RoomMembers(convID, userID string) ([]string, error)
	AddRoomMember(convID, actorID, name string) error
	RemoveRoomMember(convID, actorID, memberID string) error
	SetPluginDisabled(userID, plugin string, disabled bool) error
	SearchMessages(userID, query string, limit int) ([]SearchHit, error)
	SearchConversation(convID, userID, query string, limit int) ([]SearchHit, error)
	CreateProject(ownerID, name string) (Project, error)
	ListProjects(ownerID string) []Project
	RenameProject(userID, projectID, name string) (Project, error)
	DeleteProject(userID, projectID string) error
	SetConvProject(convID, userID, projectID string) error
	Fresh() error
	Close() error
	Dir() string

	// ---- 机器人 ----
	// CreateBot 建一个机器人账号（IsBot 的 User）和它的档案。名字全站唯一。
	CreateBot(ownerID, name string, p BotProfile) (*Bot, error)
	// UpdateBot 改档案，仅创建者可改；别人看到也返回不存在/无权。
	UpdateBot(botID, actorID string, patch BotPatch) (*Bot, error)
	// DeleteBot 软删除：名字释放、退出所有群聊，一对一 会话与历史消息保留。
	DeleteBot(botID, actorID string) error
	// ListBots 返回 actor 能使用的机器人（自己创建的 + 公开的），不含已删除。
	ListBots(actorID string) []Bot
	// BotByID / BotByName 返回未删除的机器人，不区分是否对该人可见。
	BotByID(id string) (*Bot, bool)
	BotByName(name string) (*Bot, bool)
	// SpeakerByRef 找 kind=speaker、属于 plugin、对应插件对象 ref 的对话方（不区分是否对该人可见）。
	SpeakerByRef(plugin, ref string) (*Bot, bool)
	// ConversationBots 返回会话里现存的机器人成员。
	ConversationBots(convID string) []Bot
	// ConvMemberJoinMark 返回成员加入会话时，会话里最后一条消息的 id
	// （空串 = 加入时还没有消息；不是现存成员时 ok=false）。
	ConvMemberJoinMark(convID, userID string) (lastMsgID string, ok bool)
	// MessageSender 取某条消息的发送者（用于判断引用回复了谁）。
	MessageSender(convID, msgID string) (senderID string, ok bool)

	// ---- 模型供应商（管理员在界面里添加的，见 provider.go）----
	// ListProviders 全部供应商，按创建先后。
	ListProviders() []Provider
	ProviderByID(id string) (*Provider, bool)
	// SaveProvider 新建或者整份替换（调用方已经校验过）。
	SaveProvider(p *Provider) error
	// DeleteProvider 删除供应商；自带它的那些机器人改成用站点默认（ProviderID、Model 清空）；它要是站点默认，默认也一起取消。
	DeleteProvider(id string) error
	// BotsUsingProvider 自带这个供应商的模型的机器人有几个（不含已删除的）。
	BotsUsingProvider(id string) int
	// BotsWithoutModel 没有自带模型、靠站点默认的机器人有几个（不含已删除的）。
	BotsWithoutModel() int
	// DefaultModel 管理员设的站点默认模型。
	DefaultModel() (DefaultModel, bool)
	// SetDefaultModel 设站点默认模型；nil = 取消。
	SetDefaultModel(d *DefaultModel) error

	// EarliestUser 最早注册的真人账号（没配 CHATNOGPT_ADMINS 时管理员就是它）；同一个账号都没有时返回 nil。
	EarliestUser() *User

	// ---- 后台管理（v2.9.0，admin.go）----
	// AdminListUsers 后台的账号列表（只有真人，封禁和注销的也在里头），按注册时间倒序；
	// q 按昵称 / 用户名模糊过滤，空串 = 全部。LastSeenAt 由实现顺带查好。
	AdminListUsers(q string, limit int) []AdminUserRow
	// SetUserBanned 封禁 / 解封。封禁应当让已登录的掉线：调用方随后调 DropUserTokens 并把 WS 踢下线。
	SetUserBanned(id string, banned bool) error
	// DeactivateUser 注销：昵称查重的键换成占位（名字可以再用），令牌全部作废。
	DeactivateUser(id string) error
	// SetUserAdmin 设为 / 取消管理员（users 上的标记；最后一名的保护在接口层）。
	SetUserAdmin(id string, admin bool) error
	// DropUserTokens 删掉一个账号的全部令牌（封禁、注销后立刻掉线用）。
	DropUserTokens(userID string) error
	// GetSetting / SetSetting 站点设置：一个名字一个值（文本）。注册开关、公告、
	// 插件全站停用名单、插件排序、插件自己的设置都放在这里。
	GetSetting(name string) (string, bool)
	SetSetting(name, value string) error
	// CountAccounts 概览计数：账号数（真人、不含已注销，封禁的照算）和机器人数量（不含已删除）。
	CountAccounts() (accounts, bots int)
	// MessagesSince 某一时刻以来的消息数和发过消息的真人个数（概览的「今天」两样）。
	MessagesSince(ts int64) (count, senders int)
	// AddAdminOp / ListAdminOps 操作记录：追加一条；ListAdminOps 按时间倒序最多 limit 条。
	AddAdminOp(op AdminOp) error
	ListAdminOps(limit int) []AdminOp
	// AddPluginPlay 插件一局开始记一次；PluginPlaysOnDay 数某一天（本地日期 "2006-01-02"）各插件几局。
	AddPluginPlay(plugin, userID, convID string) error
	PluginPlaysOnDay(day string) map[string]int
	// ListAssets 列一个插件的全部素材（含各槽位），按槽位、Sort 排；SaveAsset 新建或整体替换一条；
	// DeleteAsset 删清单记录（文件由调用方删）；SetAssetsOrder 按给定的 id 顺序重排一个槽位。
	ListAssets(plugin string) []AssetRec
	SaveAsset(a *AssetRec) error
	DeleteAsset(id string) error
	SetAssetsOrder(plugin, slot string, ids []string) error
}

// now 当前时间（秒）。测试会替换它，给消息排出确定的先后顺序。
var now = func() int64 { return time.Now().Unix() }

const (
	botMaxNameRunes    = 30
	botMaxBioRunes     = 60
	botMaxPersonaRunes = 2000
	botMaxEmojiRunes   = 8
)

// validateBotName 机器人名字：1-30 个字符，全站唯一，不能带 @（会与 @ 提及冲突）和控制字符。
func validateBotName(name string) (string, error) {
	name = strings.TrimSpace(name)
	n := len([]rune(name))
	if n < 1 || n > botMaxNameRunes {
		return "", fmt.Errorf("名字需为 1-%d 个字符", botMaxNameRunes)
	}
	if strings.ContainsAny(name, "@＠") {
		return "", errors.New("名字里不能有 @")
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return "", errors.New("名字里不能有换行或控制字符")
		}
	}
	return name, nil
}

// validateBotKind 类别只有「普通机器人」和「对话方」两种。对话方必须带着所属插件，
// 一律私有（只有创建者用得到），也不能自带模型。
func validateBotKind(p *BotProfile) error {
	if p.Kind == "" {
		p.Plugin, p.Ref = "", ""
		return nil
	}
	if p.Kind != BotKindSpeaker {
		return errors.New("未知的机器人类别")
	}
	p.Plugin = strings.TrimSpace(p.Plugin)
	p.Ref = strings.TrimSpace(p.Ref)
	if p.Plugin == "" || len(p.Plugin) > 64 || len(p.Ref) > 64 {
		return errors.New("对话方要注明所属插件")
	}
	p.Public = false
	return nil
}

func validateBotProfile(p *BotProfile) error {
	p.Emoji = strings.TrimSpace(p.Emoji)
	if len([]rune(p.Emoji)) > botMaxEmojiRunes {
		return fmt.Errorf("图标最多 %d 个字符", botMaxEmojiRunes)
	}
	p.Bio = strings.TrimSpace(p.Bio)
	if len([]rune(p.Bio)) > botMaxBioRunes {
		return fmt.Errorf("介绍需在 %d 字以内", botMaxBioRunes)
	}
	p.Persona = strings.TrimSpace(p.Persona)
	if len([]rune(p.Persona)) > botMaxPersonaRunes {
		return fmt.Errorf("人设需在 %d 字以内", botMaxPersonaRunes)
	}
	p.AvatarImage = strings.TrimSpace(p.AvatarImage)
	if p.AvatarPreset < 0 || p.AvatarPreset > botAvatarPresets {
		return fmt.Errorf("形象编号需在 1-%d 之间", botAvatarPresets)
	}
	if p.AvatarImage != "" {
		p.AvatarPreset = 0 // 图片和形象同时给了：用图片
	}
	return nil
}

// OpenStore connects the database-backed store (advanced capabilities).
func OpenStore(dsn, dir string) (Store, error) { return newDBStore(dsn, dir) }

// OpenFileStore opens the zero-config JSON-file fallback.
func OpenFileStore(dir string) (Store, error) { return newFileStore(dir) }

func clampTitle(title string) string {
	title = strings.TrimSpace(title)
	if title == "" {
		return "新的会话"
	}
	if n := len([]rune(title)); n > 60 {
		title = string([]rune(title)[:60])
	}
	return title
}
