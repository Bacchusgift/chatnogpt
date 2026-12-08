package main

// 插件提供的「对话方」（speaker）：会话里的一个虚拟说话者——不是人、不是大模型，
// 一段一段念的是插件自己的内容（比如「阅读」插件把书里的下一段念出来）。
//
// 骨架复用机器人那一套：对话方是一个 IsBot 的账号（kind=speaker），只有创建者用得到，
// 它的消息走普通的落库 → 广播，播放（排队、思考、打字机、最高档的密文、通知）都是现成的。
// 差别在两处：
//   - 机器人引擎完全不管它（见 bot.go 的三处守卫）：不生成、被 @ 不回、不开场白、不进群；
//     它说什么由插件决定，经下面的 say 接口交进来。
//   - 名册、成员搜索、建群候选里都不出现（两个存储都在源头滤掉了）；它只有和创建者的那段私聊。
//
// 插件存储里的老对象（比如以前的书）没有对话方：插件第一次碰到时经 pluginbase.EnsureSpeaker
// 补建一个（ensureSpeaker 按 plugin+ref 找，找不到才建）。

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"
)

const (
	// speakerMaxSegments 一次 say 最多几段；speakerMaxSegBytes 单段上限（和人发消息一致）。
	speakerMaxSegments = 50
	speakerMaxSegBytes = 6000
)

// speakerView 一个对话方给前端的样子（对话方的资料不由基座维护，名字之外没有别的字段）。
func speakerView(b *Bot) map[string]any {
	return map[string]any{
		"id": b.ID, "name": b.Name, "kind": b.Kind, "plugin": b.Plugin, "ref": b.Ref,
	}
}

// ensureSpeaker 实现 pluginbase.SpeakerBackend：按 plugin+ref 找对话方，没有就建一个
// （私有、不带模型、不归机器人引擎管），顺手把它和创建者的私聊建出来（复用 ConvWith：
// 有了就不再建）。书改名了对话方的名字跟着改。
// 创建者删过的对话方不复活：插件的老数据补建对「已删除」的按原样交还（它不再说话，
// 名字也不改）——删了又建、建了又删的僵尸就是这么来的。
func (s *server) ensureSpeaker(ownerID, plugin, ref, name string) (string, error) {
	if b, ok := s.store.SpeakerByRef(plugin, ref); ok {
		if b.DeletedAt != 0 {
			return b.ID, nil
		}
		if b.OwnerID != ownerID {
			return "", ErrForbidden
		}
		if b.Name != name {
			if _, err := s.store.UpdateBot(b.ID, ownerID, BotPatch{Name: &name}); err != nil {
				return "", err
			}
		}
		return b.ID, nil
	}
	bot, err := s.store.CreateBot(ownerID, name, BotProfile{Kind: BotKindSpeaker, Plugin: plugin, Ref: ref})
	if err != nil {
		return "", err
	}
	if _, err := s.store.ConvWith(ownerID, bot.ID); err != nil {
		return "", err
	}
	return bot.ID, nil
}

// handleSpeakers GET 列出我的对话方；POST 新建（老数据补建走 pluginbase.EnsureSpeaker，
// 走的是同一条 ensureSpeaker）。
func (s *server) handleSpeakers(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	switch r.Method {
	case http.MethodGet:
		list := s.store.ListBots(u.ID)
		out := []map[string]any{}
		for i := range list {
			if isSpeaker(&list[i]) {
				out = append(out, speakerView(&list[i]))
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"speakers": out})
	case http.MethodPost:
		var req struct {
			Name   string `json:"name"`
			Plugin string `json:"plugin"`
			Ref    string `json:"ref"`
		}
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		req.Plugin = strings.TrimSpace(req.Plugin)
		req.Ref = strings.TrimSpace(req.Ref)
		known := false
		for _, p := range pluginCatalog() {
			if p.Name == req.Plugin {
				known = true
				break
			}
		}
		if !known {
			writeErr(w, http.StatusNotFound, errors.New("没有这个插件"))
			return
		}
		// 同一个插件对象只配一个对话方：重复登记就返回已有那个（幂等）
		if req.Ref != "" {
			if b, ok := s.store.SpeakerByRef(req.Plugin, req.Ref); ok {
				if b.OwnerID != u.ID {
					writeErr(w, http.StatusForbidden, ErrNotBotOwner)
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{"speaker": speakerView(b)})
				return
			}
		}
		id, err := s.ensureSpeaker(u.ID, req.Plugin, req.Ref, req.Name)
		if err != nil {
			writeErr(w, botStatusOf(err), err)
			return
		}
		b, _ := s.store.BotByID(id)
		conv, err := s.store.ConvWith(u.ID, id)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"speaker": speakerView(b), "conversation": conv})
	default:
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
	}
}

// handleSpeakerSub POST /{id}/say 替对话方发消息；DELETE /{id} 删除。都只有创建者可以。
func (s *server) handleSpeakerSub(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	rest := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/speakers/"), "/")
	parts := strings.Split(rest, "/")
	if len(parts) == 0 || parts[0] == "" {
		http.NotFound(w, r)
		return
	}
	id := parts[0]
	b, ok := s.store.BotByID(id)
	if !ok || !isSpeaker(b) {
		// 普通机器人不走这个接口（它有自己的 /api/bots），对话方不存在就当找不到
		writeErr(w, http.StatusNotFound, ErrBadSpeaker)
		return
	}
	if b.OwnerID != u.ID {
		writeErr(w, http.StatusForbidden, ErrNotBotOwner)
		return
	}
	switch {
	case len(parts) == 1 && r.Method == http.MethodDelete:
		if err := s.store.DeleteBot(id, u.ID); err != nil {
			writeErr(w, botStatusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case len(parts) == 2 && parts[1] == "say" && r.Method == http.MethodPost:
		s.sayAsSpeaker(w, r, b)
	default:
		http.NotFound(w, r)
	}
}

// validFontURL 对话方消息带的网络字体：https 的 woff2 文件，不带用户信息。
// 通用能力只做这几条硬校验；字体的来源（哪个站）由插件自己管。
func validFontURL(raw string) bool {
	if raw == "" {
		return true
	}
	if len(raw) > 512 {
		return false
	}
	parsed, err := url.Parse(raw)
	return err == nil && parsed.Scheme == "https" && parsed.Host != "" && parsed.User == nil &&
		strings.HasSuffix(parsed.Path, ".woff2")
}

// sayAsSpeaker 按顺序替对话方把每一段发出去（每段一条消息，发到它和创建者的私聊，
// 没有就先建）。fontURL 是这些段共用的正文字体（CNGP.textFont 先登记），随消息存档。
func (s *server) sayAsSpeaker(w http.ResponseWriter, r *http.Request, b *Bot) {
	var req struct {
		Segments []string `json:"segments"`
		FontURL  string   `json:"font_url"`
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	req.FontURL = strings.TrimSpace(req.FontURL)
	if !validFontURL(req.FontURL) {
		writeErr(w, http.StatusBadRequest, errors.New("字体地址无效（只接受 https 的 .woff2 文件）"))
		return
	}
	if len(req.Segments) == 0 || len(req.Segments) > speakerMaxSegments {
		writeErr(w, http.StatusBadRequest, errors.New("segments 需为 1-50 段"))
		return
	}
	segments := make([]string, 0, len(req.Segments))
	for _, seg := range req.Segments {
		seg = strings.TrimSpace(seg)
		if seg == "" {
			continue
		}
		if !utf8.ValidString(seg) || len(seg) > speakerMaxSegBytes {
			writeErr(w, http.StatusBadRequest, errors.New("单段内容不能为空或超过 6000 字节"))
			return
		}
		segments = append(segments, seg)
	}
	if len(segments) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("segments 里没有可发送的内容"))
		return
	}
	conv, err := s.store.ConvWith(b.OwnerID, b.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	ids := make([]string, 0, len(segments))
	for _, seg := range segments {
		m, err := s.deliverMessage(conv.ID, b.ID, b.Name, seg, "", "", "", req.FontURL)
		if err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		ids = append(ids, m.ID)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "conversation_id": conv.ID, "messages": ids})
}

// speakerBackend 把对话方登记交给 pluginbase（插件经 pluginbase.EnsureSpeaker 调进来）。
type speakerBackend struct{ srv *server }

func (sb speakerBackend) EnsureSpeaker(ownerID, plugin, ref, name string) (string, error) {
	return sb.srv.ensureSpeaker(ownerID, plugin, ref, name)
}
