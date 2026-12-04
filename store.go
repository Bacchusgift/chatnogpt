package main

import (
	"errors"
	"fmt"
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
)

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
	ReplyAll  bool   `json:"reply_all"`
	CreatedAt int64  `json:"created_at"`
	DeletedAt int64  `json:"deleted_at,omitempty"` // 非 0 = 已删除
}

// BotProfile 是创建机器人时填写的字段（名字单独传）。
type BotProfile struct {
	Emoji    string
	Bio      string
	Persona  string
	Public   bool
	ReplyAll bool
}

// BotPatch 是修改机器人时的部分字段，nil 表示不改。
type BotPatch struct {
	Name     *string
	Emoji    *string
	Bio      *string
	Persona  *string
	Public   *bool
	ReplyAll *bool
}

func botUsableBy(b *Bot, userID string) bool { return b.OwnerID == userID || b.Public }

type Member struct {
	UserID      string `json:"user_id"`
	Title       string `json:"title"` // 每个成员给会话自己取的名字
	ProjectID   string `json:"project_id,omitempty"`
	JoinedAt    int64  `json:"joined_at"`
	UnreadCount int    `json:"unread_count,omitempty"`
	ArchivedAt  int64  `json:"archived_at,omitempty"`
	DeletedAt   int64  `json:"deleted_at,omitempty"`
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
	ID          string        `json:"id"`
	SenderID    string        `json:"sender_id"`
	Nickname    string        `json:"nickname"` // 发送时的昵称快照
	Content     string        `json:"content"`
	TS          int64         `json:"ts"`
	ClientMsgID string        `json:"client_msg_id,omitempty"`
	ImageID     string        `json:"image_id,omitempty"`
	ReplyTo     string        `json:"reply_to,omitempty"`  // 引用回复的目标消息 id
	Reactions   []MsgReaction `json:"reactions,omitempty"` // 聚合的表情回应（读取时拼装）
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
}

// UserBrief 群成员搜索结果（仅公开字段）。
type UserBrief struct {
	ID       string `json:"id"`
	Nickname string `json:"nickname"`
	IsBot    bool   `json:"is_bot,omitempty"`
	Emoji    string `json:"emoji,omitempty"`
	Bio      string `json:"bio,omitempty"`
}

type publicMember struct {
	ID       string `json:"id"`
	Nickname string `json:"nickname"`
	JoinedAt int64  `json:"joined_at"`
	IsBot    bool   `json:"is_bot,omitempty"`
}

type convOut struct {
	ID             string         `json:"id"`
	Title          string         `json:"title"`
	Code           string         `json:"code"`
	Kind           int            `json:"kind"`
	CreatorID      string         `json:"creator_id"`
	CreatedAt      int64          `json:"created_at"`
	MemberCount    int            `json:"member_count"`
	PeerID         string         `json:"peer_id,omitempty"`
	PeerNickname   string         `json:"peer_nickname,omitempty"`
	PeerBot        bool           `json:"peer_bot,omitempty"`
	PeerBotDeleted bool           `json:"peer_bot_deleted,omitempty"`
	Members        []publicMember `json:"members"`
}

type modelInfo struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	IsBot bool   `json:"is_bot,omitempty"`
	Emoji string `json:"emoji,omitempty"`
	Bio   string `json:"bio,omitempty"`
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
	AddMessageWithImage(convID, senderID, nickname, content, clientMsgID, imageID, replyTo string) (*Message, error)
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
	// ConversationBots 返回会话里现存的机器人成员。
	ConversationBots(convID string) []Bot
	// ConvMemberJoinMark 返回成员加入会话时，会话里最后一条消息的 id
	// （空串 = 加入时还没有消息；不是现存成员时 ok=false）。
	ConvMemberJoinMark(convID, userID string) (lastMsgID string, ok bool)
	// MessageSender 取某条消息的发送者（用于判断引用回复了谁）。
	MessageSender(convID, msgID string) (senderID string, ok bool)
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
