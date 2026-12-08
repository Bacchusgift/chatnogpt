// Package pluginbase 定义基座与插件之间的契约：插件自描述（Meta）+ 自挂载（Mount），
// 经 Register 进入注册表。基座不感知任何具体插件：目录、脚本注入、详情页、对话模式
// 全部由 Meta 派生。新增插件 = 实现接口 + 在 main.go 调用一次 Register。
package pluginbase

import (
	"context"
	"errors"
	"net/http"
	"sync"
)

// DetailItem 插件详情页内容项。Type: "step"（编号步骤）| "note"（浅色说明）。
type DetailItem struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

// RoomMode 插件贡献的群聊对话模式（创建房间时可选）。
type RoomMode struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

// MetaAction 插件详情页上的一个动作按钮（比如「添加书目」）。基座只负责渲染按钮，
// 点击时发 cngp:plugin-action 事件（detail 带插件名），做什么由插件的脚本决定。
type MetaAction struct {
	Label string `json:"label"`
}

// PluginMsg 基座交给插件的会话消息摘录，通用回调（如 Config.Messages）的载荷。
// 内容是聊天原文：插件按自己的契约决定它能不能以明文出现在面板上（秘密要用基座的伪装块）。
type PluginMsg struct {
	ID       string `json:"id"`                 // 消息 id（引用回复的目标）
	SenderID string `json:"sender_id"`          // 发送者
	Nickname string `json:"nickname"`           // 发送时的昵称快照
	Content  string `json:"content"`            // 文字内容
	ReplyTo  string `json:"reply_to,omitempty"` // 引用回复的目标消息 id
	ImageID  string `json:"image_id,omitempty"` // 带图时非空
	TS       int64  `json:"ts"`                 // 发送时间（秒）
	IsBot    bool   `json:"is_bot,omitempty"`   // 发送者是不是这个群里的机器人
}

// Meta 插件自描述清单，驱动基座的目录页、脚本注入与对话模式选择。
type Meta struct {
	Name      string       `json:"name"`                 // 全局唯一，用于启停与门禁
	Title     string       `json:"title"`                // 展示名
	Desc      string       `json:"desc"`                 // 一句话描述
	Icon      string       `json:"icon,omitempty"`       // emoji 图标
	Script    string       `json:"script,omitempty"`     // 前端脚本 URL（含 ?v= 版本号，由插件自行维护）
	Download  string       `json:"download,omitempty"`   // 可选附件下载 URL（如浏览器扩展包）
	Detail    []DetailItem `json:"detail,omitempty"`     // 插件详情页内容（服务端下发）
	RoomModes []RoomMode   `json:"room_modes,omitempty"` // 贡献的对话模式（文档性；前端以运行时注册为准）
	// Settings、AssetSlots 声明本插件在后台管理里的设置项和素材槽位（v2.9.0 起，
	// 类型见 sitedef.go）。后台照声明自动生成界面；不声明的插件在后台只有启用 / 停用。
	Settings   []SettingItem `json:"settings,omitempty"`
	AssetSlots []AssetSlot   `json:"assets,omitempty"`
	// Action 可选：详情页上的一个动作按钮。基座渲染按钮，点击发 cngp:plugin-action 事件。
	Action *MetaAction `json:"action,omitempty"`
	// SpeakerTag 可选：这个插件提供的对话方（见下方 EnsureSpeaker）在界面上带的中性小标签文案，比如「阅读」。
	SpeakerTag string `json:"speaker_tag,omitempty"`
	// BrowserOnly 可选：要装浏览器扩展才能用。桌面端里目录不显示这个插件、脚本也不注入。
	BrowserOnly bool `json:"browser_only,omitempty"`
}

// Gate 基座门禁：已完成鉴权与按用户启用检查的处理器包装。
type Gate func(http.HandlerFunc) http.HandlerFunc

// Plugin 插件契约。Mount 内自行挂载 API 路由与前端脚本路由（均可套 gate）。
type Plugin interface {
	Meta() Meta
	Mount(mux *http.ServeMux, gate Gate)
}

var (
	mu  sync.Mutex
	all []Plugin
)

// Register 登记插件（同名替换：实例绑定各自配置，重复 Register 以最新为准）。
func Register(p Plugin) {
	mu.Lock()
	defer mu.Unlock()
	for i, existing := range all {
		if existing.Meta().Name == p.Meta().Name {
			all[i] = p
			return
		}
	}
	all = append(all, p)
}

// All 返回全部已登记插件（切片副本）。
func All() []Plugin {
	mu.Lock()
	defer mu.Unlock()
	out := make([]Plugin, len(all))
	copy(out, all)
	return out
}

// ---- 统一身份上下文：门禁注入调用者，插件经 UserIDFrom 读取 ----

type ctxKey struct{}

// WithUser 由基座门禁注入调用者身份（各插件包的同名函数均为本函数的薄封装）。
func WithUser(ctx context.Context, userID string) context.Context {
	return context.WithValue(ctx, ctxKey{}, userID)
}

// UserIDFrom 读取门禁注入的调用者身份。
func UserIDFrom(ctx context.Context) string {
	v, _ := ctx.Value(ctxKey{}).(string)
	return v
}

// ---- 对话方：插件提供的虚拟说话者（见 web-next/MIGRATION.md 4.1 的「虚拟对话方」）----

// SpeakerBackend 基座实现的对话方登记能力。基座不认识任何具体插件：它只知道
// 「一个对话方属于哪个插件、对应插件存储里的哪个对象」。
type SpeakerBackend interface {
	// EnsureSpeaker 找到（没有就建）一个对话方：属于 plugin、对应插件存储里的 ref、
	// 显示名 name，只有 owner 用得到。返回它的账号 id。
	EnsureSpeaker(ownerID, plugin, ref, name string) (string, error)
}

var (
	speakerMu      sync.Mutex
	speakerBackend SpeakerBackend
)

// RegisterSpeakerBackend 基座启动时登记一次（实现方是服务端）。
func RegisterSpeakerBackend(b SpeakerBackend) {
	speakerMu.Lock()
	defer speakerMu.Unlock()
	speakerBackend = b
}

// EnsureSpeaker 插件侧的入口：给插件存储里的对象 ref 找（建）一个对话方。
// 老数据里没有对话方的对象，插件第一次碰到时调这一下补建。
func EnsureSpeaker(ownerID, plugin, ref, name string) (string, error) {
	speakerMu.Lock()
	b := speakerBackend
	speakerMu.Unlock()
	if b == nil {
		return "", errors.New("对话方登记还没就绪")
	}
	return b.EnsureSpeaker(ownerID, plugin, ref, name)
}
