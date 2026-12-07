// Package pluginbase 本文件是 v2.9.0 后台管理加进来的插件约定：
// 设置项（SettingItem）和素材槽位（AssetSlot）写进插件自己的 Meta 声明，
// 后台照着声明自动生成界面；基座经 Hooks 给插件三个回调——读设置、列素材、记一局的用量。
// 约定的完整说明在 plugins/README.md。
package pluginbase

import "sync"

// SettingItem 插件声明的一个设置项。Type 取：
//   - "switch"   开关（布尔）
//   - "number"   数字
//   - "text"     单行文字
//   - "textarea" 多行文字
//   - "select"   单选，选项在 Options 里
type SettingItem struct {
	Key     string         `json:"key"`
	Label   string         `json:"label"`
	Type    string         `json:"type"`
	Default any            `json:"default,omitempty"` // switch=bool，number=数字，其余=字符串
	Options []SelectOption `json:"options,omitempty"` // select 专用
	Desc    string         `json:"desc,omitempty"`    // 界面上的一句说明
}

// SelectOption 单选的一项：Value 是存进设置里的值，Label 是界面上显示的。
type SelectOption struct {
	Value string `json:"value"`
	Label string `json:"label"`
}

// AssetSlot 插件声明的一个素材槽位。Kind 第一版只有 "image"（png/jpg/webp/gif）。
// Max 是最多几张，0 = 不限；有顺序时后台按列表顺序排。
type AssetSlot struct {
	Key   string `json:"key"`
	Label string `json:"label"`
	Kind  string `json:"kind"`
	Max   int    `json:"max,omitempty"`
	Desc  string `json:"desc,omitempty"`
}

// AssetBrief 给插件的素材概要：id 加扩展名（拼文件名用）、备注、出处/授权、顺序。
// 图片的字节不在这里：登录以后经插件自己挂的门面接口取成 blob 再显示（令牌不出现在地址里）。
type AssetBrief struct {
	ID     string `json:"id"`
	Ext    string `json:"ext"`
	Note   string `json:"note,omitempty"`
	Source string `json:"source,omitempty"`
	Sort   int64  `json:"sort"`
}

// Hooks 基座给插件的三个回调。经 Hooks() 取到的永远可用（没接时是空实现），
// 插件不用判空。全部按插件名分开：插件只拿得到自己的设置和素材。
type Hooks struct {
	// GetSetting 读本插件的一个设置值。没设置过返回 ok=false，插件用自己声明的默认值。
	GetSetting func(plugin, key string) (value string, ok bool)
	// ListAssets 列本插件某个槽位里的素材，按后台排好的顺序。
	ListAssets func(plugin, slot string) []AssetBrief
	// ReadAsset 读本插件一个素材的字节。素材不存在时返回错误。
	ReadAsset func(plugin, id string) ([]byte, error)
	// RecordPlay 一局开始时记一次用量：概览里「各插件今天被玩了几局」就是它。同一局多叫几次算几局，插件自己掐好。
	RecordPlay func(plugin, userID, convID string)
}

var (
	hooksMu sync.Mutex
	hooks   = Hooks{
		GetSetting: func(string, string) (string, bool) { return "", false },
		ListAssets: func(string, string) []AssetBrief { return nil },
		ReadAsset:  func(string, string) ([]byte, error) { return nil, ErrNoHooks },
		RecordPlay: func(string, string, string) {},
	}
)

// ErrNoHooks 基座还没有接上 Hooks 时 ReadAsset 的返回值：只有测试里会出现。
var ErrNoHooks = hookError("基座没有接好素材回调")

type hookError string

func (e hookError) Error() string { return string(e) }

// SetHooks 由服务端启动时接上三个回调（见 admin.go）。重复设置以最后一次为准。
func SetHooks(h Hooks) {
	hooksMu.Lock()
	defer hooksMu.Unlock()
	if h.GetSetting != nil {
		hooks.GetSetting = h.GetSetting
	}
	if h.ListAssets != nil {
		hooks.ListAssets = h.ListAssets
	}
	if h.ReadAsset != nil {
		hooks.ReadAsset = h.ReadAsset
	}
	if h.RecordPlay != nil {
		hooks.RecordPlay = h.RecordPlay
	}
}

// CurrentHooks 取当前的回调。返回值永远可用：没接的回调是空实现，插件不用判空。
func CurrentHooks() Hooks {
	hooksMu.Lock()
	defer hooksMu.Unlock()
	return hooks
}
