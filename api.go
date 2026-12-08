package main

import (
	"encoding/json"
	"errors"

	"chatnogpt/plugins/pluginbase"
	"io"
	"net/http"
	"strconv"
	"strings"
)

type publicUser struct {
	ID       string `json:"id"`
	Username string `json:"username"`
	Nickname string `json:"nickname"`
}

func publicUserOf(u *User) publicUser {
	return publicUser{ID: u.ID, Username: u.Username, Nickname: u.Nickname}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func readJSON(r *http.Request, v any) error {
	defer r.Body.Close()
	return json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(v)
}

func (s *server) authUser(r *http.Request) *User {
	h := r.Header.Get("Authorization")
	if strings.HasPrefix(h, "Bearer ") {
		return s.store.UserByToken(strings.TrimSpace(strings.TrimPrefix(h, "Bearer ")))
	}
	return nil
}

func statusOf(err error) int {
	switch err {
	case ErrNotFound, ErrForbidden:
		// 404 instead of 403 so outsiders cannot probe which conversations exist
		return http.StatusNotFound
	}
	return http.StatusBadRequest
}

func (s *server) handleRegister(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
		return
	}
	// 站点关闭注册时（后台管理设的，v2.9.0）一律拒绝；登录页照实提示（/api/site 的 register_open）
	if !s.registerOpen() {
		writeErr(w, http.StatusForbidden, ErrRegisterClosed)
		return
	}
	var req struct {
		Name     string `json:"name"` // 模型名称（新流程）
		Password string `json:"password"`
		Username string `json:"username"` // 兼容旧字段
		Nickname string `json:"nickname"`
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var u *User
	var token string
	var err error
	if req.Username != "" || req.Nickname != "" {
		u, token, err = s.store.CreateUser(req.Username, req.Nickname, req.Password)
	} else {
		u, token, err = s.store.Register(req.Name, req.Password)
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"token": token, "user": publicUserOf(u)})
}

func (s *server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
		return
	}
	var req struct {
		Name     string `json:"name"` // 模型名称（新流程）
		Password string `json:"password"`
		Username string `json:"username"` // 兼容旧字段
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	name := req.Name
	if name == "" {
		name = req.Username
	}
	u, token, err := s.store.Login(name, req.Password)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"token": token, "user": publicUserOf(u)})
}

func (s *server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
		s.store.DropToken(strings.TrimSpace(strings.TrimPrefix(h, "Bearer ")))
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *server) handleMe(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	enabled := make([]string, 0, len(pluginCatalog()))
	for _, p := range pluginCatalog() {
		// 全站停用的（后台管理设的）不在任何人的插件清单里
		if s.pluginSiteDisabled(p.Name) {
			continue
		}
		disabled := false
		for _, name := range u.DisabledPlugins {
			if name == p.Name {
				disabled = true
				break
			}
		}
		if !disabled {
			enabled = append(enabled, p.Name)
		}
	}
	projects := s.store.ListProjects(u.ID)
	// is_admin：是不是管理员（每次现算，见 provider.go 的 isAdmin）——界面上据此给不给「模型供应商」那一项
	writeJSON(w, http.StatusOK, map[string]any{"user": publicUserOf(u), "plugins": enabled, "projects": projects, "is_admin": s.isAdmin(u)})
}

func (s *server) handleConversations(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	switch r.Method {
	case http.MethodGet:
		convs := s.store.ListConvs(u.ID)
		// 顺带告诉侧栏：哪些会话里有人正在输入（或机器人在生成回答）。不含自己，自己知道自己在输入
		s.typing.prune()
		for i := range convs {
			convs[i].TypingIDs = s.typing.inConv(convs[i].ID, u.ID)
		}
		writeJSON(w, http.StatusOK, map[string]any{"conversations": convs})
	case http.MethodPost:
		var req struct {
			Title string `json:"title"`
		}
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		brief := s.store.CreateConv(u, req.Title)
		writeJSON(w, http.StatusOK, map[string]any{"conversation": brief})
	default:
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
	}
}

func (s *server) handleJoinConv(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
		return
	}
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	var req struct {
		Code  string `json:"code"`
		Title string `json:"title"`
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	brief, err := s.store.JoinConv(u, req.Code, req.Title)
	if err != nil {
		writeErr(w, statusOf(err), err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversation": brief})
}

// handleModels lists the other users — they appear as "models" in the picker.
// 机器人也在里面（带 is_bot 标记），前端单独分成一组；机器人功能关闭时不出现。
func (s *server) handleModels(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	models := s.store.ListModels(u.ID)
	if !s.botsAvailable() {
		kept := models[:0]
		for _, m := range models {
			if !m.IsBot {
				kept = append(kept, m)
			}
		}
		models = kept
	}
	writeJSON(w, http.StatusOK, map[string]any{"models": models})
}

func (s *server) handleModelSuggest(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"name": s.store.SuggestModelName()})
}

// handleUsers searches display names for group invites (auth required).
func (s *server) handleUsers(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
		return
	}
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	users := s.store.SearchUsers(r.URL.Query().Get("q"), u.ID)
	if !s.botsAvailable() {
		kept := users[:0]
		for _, x := range users {
			if !x.IsBot {
				kept = append(kept, x)
			}
		}
		users = kept
	}
	writeJSON(w, http.StatusOK, map[string]any{"users": users})
}

// handleCoverLines returns the thinking-disguise cover pool (auth required).
func (s *server) handleCoverLines(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
		return
	}
	if s.authUser(r) == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	lines := s.cover.Lines()
	writeJSON(w, http.StatusOK, map[string]any{"lines": lines, "count": len(lines)})
}

// handleConvWith returns (creating if needed) the 1:1 conversation between
// the caller and the picked "model", so sending a message is enough to start
// a chat — no manual conversation creation anywhere in the UI.
func (s *server) handleConvWith(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
		return
	}
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	var req struct {
		PeerID string `json:"peer_id"`
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if s.botFeatureOff(req.PeerID) {
		writeErr(w, http.StatusNotFound, ErrBotDisabled)
		return
	}
	brief, err := s.store.ConvWith(u.ID, req.PeerID)
	if err != nil {
		writeErr(w, statusOf(err), err)
		return
	}
	s.greetOnOpen(u.ID, req.PeerID, brief)
	writeJSON(w, http.StatusOK, map[string]any{"conversation": brief})
}

// greetOnOpen 刚打开（或者刚建好）一段和机器人的私聊：让它先开口打个招呼。
// 只对一对一的会话生效；会话里已经有消息、或者这个会话打过招呼了，就什么都不做。
func (s *server) greetOnOpen(userID, peerID string, c convBrief) {
	if c.Kind != 0 {
		return
	}
	s.bots.greet(c.ID, userID, peerID)
}

func (s *server) handleConvNew(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
		return
	}
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	var req struct {
		PeerID string `json:"peer_id"`
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if s.botFeatureOff(req.PeerID) {
		writeErr(w, http.StatusNotFound, ErrBotDisabled)
		return
	}
	var brief convBrief
	var err error
	if _, isBot := s.store.BotByID(req.PeerID); isBot {
		// 和一个机器人只有一段主对话：已经有就打开它，不再多开一段（真人照旧每点一次多一段）
		brief, err = s.store.ConvWith(u.ID, req.PeerID)
	} else {
		brief, err = s.store.NewConvWith(u.ID, req.PeerID)
	}
	if err != nil {
		writeErr(w, statusOf(err), err)
		return
	}
	s.greetOnOpen(u.ID, req.PeerID, brief)
	writeJSON(w, http.StatusOK, map[string]any{"conversation": brief})
}

// handleRooms creates a multi-person group room (kind=1 conversation).
func (s *server) handleRooms(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
		return
	}
	var req struct {
		Title  string   `json:"title"`
		Invite []string `json:"invite"`
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	// 机器人功能关闭时，名单里的机器人当作“未找到”，不会被拉进新群
	invite, droppedBots := s.splitDisabledBots(req.Invite)
	brief, missing, err := s.store.CreateRoom(u.ID, req.Title, invite)
	if err != nil {
		writeErr(w, statusOf(err), err)
		return
	}
	missing = append(missing, droppedBots...)
	// 被拉进群的机器人各说一句自我介绍
	for _, b := range s.store.ConversationBots(brief.ID) {
		s.bots.intro(brief.ID, b.ID)
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversation": brief, "missing": missing})
}

// handleSearch finds messages across the user's conversations (database mode).
func (s *server) handleSearch(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q == "" {
		writeJSON(w, http.StatusOK, map[string]any{"hits": []SearchHit{}})
		return
	}
	hits, err := s.store.SearchMessages(u.ID, q, 50)
	if err != nil {
		writeErr(w, statusOf(err), err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"hits": hits})
}

// ---- 项目分组 ----

func (s *server) handleProjects(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"projects": s.store.ListProjects(u.ID)})
	case http.MethodPost:
		var req struct {
			Name string `json:"name"`
		}
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		p, err := s.store.CreateProject(u.ID, req.Name)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"project": p})
	default:
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
	}
}

func (s *server) handleProjectSub(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	parts := strings.Split(strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/projects/"), "/"), "/")
	if len(parts) != 1 {
		http.NotFound(w, r)
		return
	}
	switch r.Method {
	case http.MethodPatch:
		var req struct {
			Name string `json:"name"`
		}
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		p, err := s.store.RenameProject(u.ID, parts[0], req.Name)
		if err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"project": p})
	case http.MethodDelete:
		if err := s.store.DeleteProject(u.ID, parts[0]); err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
	}
}

// pluginMeta 目录条目从注册表 Meta 派生（基座不再手写插件清单）。
type pluginMeta struct {
	Name        string                  `json:"name"`
	Title       string                  `json:"title"`
	Desc        string                  `json:"desc"`
	Icon        string                  `json:"icon,omitempty"`
	Download    string                  `json:"download,omitempty"`
	Script      string                  `json:"script,omitempty"`
	Detail      []pluginbase.DetailItem `json:"detail,omitempty"`
	RoomModes   []pluginbase.RoomMode   `json:"room_modes,omitempty"`
	Action      *pluginbase.MetaAction  `json:"action,omitempty"`
	SpeakerTag  string                  `json:"speaker_tag,omitempty"`
	BrowserOnly bool                    `json:"browser_only,omitempty"`
}

// pluginCatalog 已登记插件目录，全部由注册表 Meta 派生。
func pluginCatalog() []pluginMeta {
	out := []pluginMeta{}
	for _, p := range pluginbase.All() {
		m := p.Meta()
		out = append(out, pluginMeta{
			Name: m.Name, Title: m.Title, Desc: m.Desc,
			Icon: m.Icon, Download: m.Download, Script: m.Script,
			Detail: m.Detail, RoomModes: m.RoomModes,
			Action: m.Action, SpeakerTag: m.SpeakerTag, BrowserOnly: m.BrowserOnly,
		})
	}
	return out
}

func (s *server) handlePlugins(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	if r.Method == http.MethodPost {
		var req struct {
			Action string `json:"action"`
			Name   string `json:"name"`
		}
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if req.Action != "enable" && req.Action != "disable" {
			writeErr(w, http.StatusBadRequest, errors.New("action 需为 enable 或 disable"))
			return
		}
		known := false
		for _, p := range pluginCatalog() {
			if p.Name == req.Name {
				known = true
				break
			}
		}
		if !known {
			http.NotFound(w, r)
			return
		}
		s.togglePlugin(w, r, req.Name, req.Action == "disable")
		return
	}
	disabled := map[string]bool{}
	for _, name := range u.DisabledPlugins {
		disabled[name] = true
	}
	out := []map[string]any{}
	// 目录顺序：后台管理排的（plugin_order 设置）在前，没排到的按注册顺序；全站停用的不出现
	for _, p := range s.pluginOrder() {
		if s.pluginSiteDisabled(p.Name) {
			continue
		}
		script := p.Script
		if disabled[p.Name] {
			script = ""
		}
		out = append(out, map[string]any{
			"name": p.Name, "title": p.Title, "desc": p.Desc, "icon": p.Icon,
			"enabled": !disabled[p.Name], "download": p.Download,
			"script": script, "detail": p.Detail, "room_modes": p.RoomModes,
			"action": p.Action, "speaker_tag": p.SpeakerTag, "browser_only": p.BrowserOnly,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"plugins": out})
}

// togglePlugin 启用/停用插件（个人设置）。
func (s *server) togglePlugin(w http.ResponseWriter, r *http.Request, name string, disabled bool) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	if err := s.store.SetPluginDisabled(u.ID, name, disabled); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "name": name, "enabled": !disabled})
}

func (s *server) handleConvSub(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	rest := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/conversations/"), "/")
	parts := strings.Split(rest, "/")
	convID := parts[0]
	if len(parts) == 2 && parts[1] == "archive" && (r.Method == http.MethodPut || r.Method == http.MethodDelete) {
		if err := s.store.SetConvArchived(convID, u.ID, r.Method == http.MethodPut); err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	// 置顶 / 取消置顶：只影响自己眼里的列表
	if len(parts) == 2 && parts[1] == "pin" && (r.Method == http.MethodPut || r.Method == http.MethodDelete) {
		if err := s.store.SetConvPinned(convID, u.ID, r.Method == http.MethodPut); err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	if len(parts) == 1 && r.Method == http.MethodDelete {
		if err := s.store.SetConvDeleted(convID, u.ID, true); err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	if _, err := s.store.GetConv(convID, u.ID); err != nil {
		writeErr(w, statusOf(err), err)
		return
	}
	switch {
	case len(parts) == 2 && parts[1] == "members" && r.Method == http.MethodPost:
		var req struct {
			Name string `json:"name"`
		}
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if s.botFeatureOffByName(req.Name) {
			writeErr(w, http.StatusNotFound, ErrBotDisabled)
			return
		}
		if err := s.store.AddRoomMember(convID, u.ID, req.Name); err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		// 加进来的如果是机器人，让它在群里说一句自我介绍
		if bot, ok := s.store.BotByName(req.Name); ok {
			s.bots.intro(convID, bot.ID)
		}
		detail, err := s.store.ConvDetail(convID, u.ID)
		if err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"conversation": detail})
	case len(parts) == 3 && parts[1] == "members" && r.Method == http.MethodDelete:
		if err := s.store.RemoveRoomMember(convID, u.ID, parts[2]); err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		s.hub.removeUser(convID, parts[2])
		s.typing.clear(convID, parts[2]) // 被移出的人不再出现在「正在输入」里
		detail, err := s.store.ConvDetail(convID, u.ID)
		if err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"conversation": detail})
	case len(parts) == 2 && parts[1] == "search" && r.Method == http.MethodGet:
		q := strings.TrimSpace(r.URL.Query().Get("q"))
		if len([]rune(q)) > 200 {
			writeErr(w, http.StatusBadRequest, errors.New("关键词过长"))
			return
		}
		if q == "" {
			writeJSON(w, http.StatusOK, map[string]any{"hits": []SearchHit{}})
			return
		}
		hits, err := s.store.SearchConversation(convID, u.ID, q, 100)
		if err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"hits": hits})
	case len(parts) == 1 && r.Method == http.MethodGet:
		detail, err := s.store.ConvDetail(convID, u.ID)
		if err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		// 有人打开与机器人的私聊、会话里还没有消息：让机器人先开口打招呼（谁打开都算，只此一次）
		s.bots.maybeGreet(convID, u.ID, detail)
		writeJSON(w, http.StatusOK, map[string]any{"conversation": detail})
	case len(parts) == 1 && r.Method == http.MethodPatch:
		var req struct {
			Title string `json:"title"`
		}
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		detail, err := s.store.RenameConv(convID, u.ID, req.Title)
		if err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"conversation": detail})
	case len(parts) == 2 && parts[1] == "send" && r.Method == http.MethodPost:
		// REST 发送：视图不在目标会话时（如发送中途切换）也能可靠投递，与 WS 通道同源落库广播
		var req struct {
			Content     string `json:"content"`
			ImageID     string `json:"image_id"`
			ClientMsgID string `json:"client_msg_id"`
			ReplyTo     string `json:"reply_to"`
		}
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		content := strings.TrimSpace(req.Content)
		if (content == "" && req.ImageID == "") || len(content) > 6000 {
			writeErr(w, http.StatusBadRequest, errors.New("消息内容为空或超过 6000 字"))
			return
		}
		// 与 WS 通道同源：落库 → 广播 → 机器人接话
		m, err := s.deliverMessage(convID, u.ID, u.Nickname, content, req.ClientMsgID, req.ImageID, req.ReplyTo, "")
		if err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"message": m})
	case len(parts) == 2 && parts[1] == "project" && r.Method == http.MethodPut:
		var req struct {
			ProjectID string `json:"project_id"`
		}
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if err := s.store.SetConvProject(convID, u.ID, req.ProjectID); err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case len(parts) == 2 && parts[1] == "messages" && r.Method == http.MethodGet:
		afterTS, _ := strconv.ParseInt(r.URL.Query().Get("after_ts"), 10, 64)
		beforeTS, _ := strconv.ParseInt(r.URL.Query().Get("before_ts"), 10, 64)
		beforeID := r.URL.Query().Get("before_id")
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		msgs, err := s.store.HistoryMessages(convID, u.ID, afterTS, beforeTS, beforeID, limit)
		if err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"messages": msgs, "has_more": beforeTS > 0 && len(msgs) == limit})
	case len(parts) == 4 && parts[1] == "messages" && parts[3] == "react" && r.Method == http.MethodPost:
		var req struct {
			Emoji string `json:"emoji"`
		}
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		valid := false
		for _, e := range []string{"👍", "👎", "❤️", "😄", "😮", "😢"} {
			if req.Emoji == e {
				valid = true
				break
			}
		}
		if !valid {
			writeErr(w, http.StatusBadRequest, errors.New("不支持的表情"))
			return
		}
		// 消息 id 是路径里的第三段（原来写成了 parts[2-1]，把「messages」当成了消息 id，所以一直是 404）
		added, err := s.store.ToggleReaction(convID, parts[2], u.ID, req.Emoji)
		if err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		payload, _ := json.Marshal(map[string]any{
			"type": "reaction", "conv_id": convID, "msg_id": parts[2],
			"emoji": req.Emoji, "nickname": u.Nickname, "user_id": u.ID, "added": added,
		})
		s.hub.broadcast(convID, payload, nil)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "added": added})
	case len(parts) == 3 && parts[1] == "messages" && (r.Method == http.MethodPatch || r.Method == http.MethodDelete):
		content := ""
		recall := r.Method == http.MethodDelete
		if !recall {
			var req struct {
				Content string `json:"content"`
			}
			if err := readJSON(r, &req); err != nil {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
			content = strings.TrimSpace(req.Content)
			if content == "" || len([]rune(content)) > 6000 {
				writeErr(w, http.StatusBadRequest, errors.New("消息内容须为 1 到 6000 字"))
				return
			}
		}
		msg, err := s.store.UpdateOwnMessage(convID, u.ID, parts[2], content, recall)
		if err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"message": msg})
		payload, _ := json.Marshal(map[string]any{"type": "message_update", "conv_id": convID, "message": msg})
		s.hub.broadcast(convID, payload, nil)
	case len(parts) == 2 && parts[1] == "read" && r.Method == http.MethodPost:
		if err := s.store.MarkConvRead(convID, u.ID); err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		http.NotFound(w, r)
	}
}
