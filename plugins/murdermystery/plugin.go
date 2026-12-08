// Package murdermystery 提供剧本杀组局的基础入口。
package murdermystery

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"chatnogpt/plugins/pluginbase"
	_ "embed"
)

const (
	Name       = "murder-mystery"
	FrontendJS = "/plugins/murder-mystery/murder-mystery.js?v=1.0.1"
	Prefix     = "/api/plugins/murder-mystery"
)

type Config struct {
	// Members 由基座注入：userID 是 convID 这个群的成员时返回 nil；不是成员或不是群聊时报错。
	// 没有配置时组局接口一律拒绝。
	Members func(convID, userID string) error
}

type Plugin struct{ cfg Config }

func New(cfg Config) *Plugin { return &Plugin{cfg: cfg} }

func (p *Plugin) Meta() pluginbase.Meta {
	return pluginbase.Meta{
		Name: Name, Title: "剧本杀组局", Icon: "🎭",
		Desc:      "创建剧本杀群聊并邀请成员组局",
		Script:    FrontendJS,
		RoomModes: []pluginbase.RoomMode{{ID: Name, Label: "剧本杀组局"}},
		Detail: []pluginbase.DetailItem{
			{Type: "step", Text: "在插件页启用剧本杀组局。"},
			{Type: "step", Text: "新增会话并创建群聊，邀请成员并选择剧本杀组局模式。"},
			{Type: "step", Text: "创建后群聊中会发送组局消息，成员可继续在群内商量剧本和时间。"},
			{Type: "note", Text: "当前支持发起组局；剧本、角色和游戏流程将在后续完善。"},
		},
	}
}

//go:embed web/murder-mystery.js
var frontendJS string

func (p *Plugin) Mount(mux *http.ServeMux, gate pluginbase.Gate) {
	mux.HandleFunc("/plugins/murder-mystery/murder-mystery.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=300")
		_, _ = w.Write([]byte(frontendJS))
	})
	// 组局登记（v2.9.0）：一局开始记一次用量，概览里「各插件今天被玩了几局」就是它。
	// 走 gate（已完成登录 + 启用检查）；是不是这个群的成员由 Members 回调判。
	mux.HandleFunc(Prefix+"/rooms", gate(p.handleRoom))
}

// handleRoom 组局登记：POST {conv_id}。登记成功 = 一局开始。
func (p *Plugin) handleRoom(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	user := pluginbase.UserIDFrom(r.Context())
	var req struct {
		ConvID string `json:"conv_id"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		http.Error(w, "请求无效", http.StatusBadRequest)
		return
	}
	req.ConvID = strings.TrimSpace(req.ConvID)
	if req.ConvID == "" {
		http.Error(w, "conv_id 不能为空", http.StatusBadRequest)
		return
	}
	if p.cfg.Members == nil {
		http.Error(w, "组局没有接好成员校验", http.StatusForbidden)
		return
	}
	if err := p.cfg.Members(req.ConvID, user); err != nil {
		http.Error(w, "无权访问该群聊", http.StatusForbidden)
		return
	}
	pluginbase.CurrentHooks().RecordPlay(Name, user, req.ConvID)
	writeOK(w)
}

func writeOK(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = w.Write([]byte(`{"ok":true}`))
}
