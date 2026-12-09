package main

// 后台管理系统（v2.9.0）：只有管理员能进的 /api/admin/… 接口。
// 权限在每个接口的服务端判（adminGuard），不是管理员一律 403；界面藏不藏无关紧要。
//
// 六块：
//   - 概览   GET  /api/admin/overview
//   - 账号   GET  /api/admin/users           POST /api/admin/users/<id>/ban|deactivate|admin
//   - 插件   GET  /api/admin/plugins         PUT  /api/admin/plugins/order
//            POST /api/admin/plugins/<name>/enable|disable     GET|PUT /api/admin/plugins/<name>/settings
//   - 素材   GET|POST /api/admin/assets        PUT /api/admin/assets/order
//            PUT|DELETE /api/admin/assets/<id>  POST /api/admin/assets/import  GET /api/admin/assets/export
//   - 设置   GET|PUT /api/admin/site           （公开的只读影子：GET /api/site，登录页和公告条用）
//   - 记录   GET  /api/admin/ops
//
// 每个改动的操作都经 adminLog 记一条（含失败的），后台「操作记录」里能翻到。
// 素材的图片文件在数据目录 assets/<插件>/<素材id>.<扩展名>，清单进两种存储（见 admin_store_*.go）；
// 代码仓库里不放任何图片。

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"chatnogpt/plugins/pluginbase"
)

// appVersion 程序版本，概览里显示；要和 web-next/package.json 的 version 一致（admin_test.go 盯着）。
const appVersion = "2.9.2"

// ---- 站点设置的键名（一个名字一个值，存在 site_settings / data.json 的 settings 里）----

const (
	settingRegisterOpen   = "register_open"    // "0" = 关闭注册；没有这个键 = 开放
	settingAnnouncement   = "announcement"     // {"on":bool,"text":string}
	settingPluginDisabled = "plugin_disabled"  // ["插件名",…] 全站停用的插件
	settingPluginOrder    = "plugin_order"     // ["插件名",…] 目录顺序（没列到的按注册顺序排在后面）
	settingPluginSettings = "plugin_settings:" // 前缀，后面拼插件名：{"键": 值}
)

const (
	assetMaxBytes = 1536 * 1024 // 单个素材 1.5MB（后台页面在浏览器里先把大图缩到长边 1600 再传）
	assetMaxCount = 500         // 一个插件最多多少张素材
	importMaxZip  = 64 << 20    // 素材包（zip）最大 64MB
	exportMaxZip  = 128 << 20   // 导出包超过这个大小就拒绝（素材本来单张 1.5MB，正常到不了）
)

// ---- 站点设置的读取 ----

// registerOpen 注册开放吗。没有设置过 = 开放。
func (s *server) registerOpen() bool {
	if v, ok := s.store.GetSetting(settingRegisterOpen); ok && strings.TrimSpace(v) == "0" {
		return false
	}
	return true
}

// announcement 公告。never 为空的时候整体按「没开」算。
func (s *server) announcement() (on bool, text string) {
	var a struct {
		On   bool   `json:"on"`
		Text string `json:"text"`
	}
	adminSettingJSON(s.store, settingAnnouncement, &a)
	if strings.TrimSpace(a.Text) == "" {
		return false, ""
	}
	return a.On, strings.TrimSpace(a.Text)
}

// pluginSiteDisabledList 全站停用的插件名单。
func (s *server) pluginSiteDisabledList() []string {
	var list []string
	adminSettingJSON(s.store, settingPluginDisabled, &list)
	return list
}

func (s *server) pluginSiteDisabled(name string) bool {
	for _, n := range s.pluginSiteDisabledList() {
		if n == name {
			return true
		}
	}
	return false
}

// pluginOrder 目录顺序：排序表里点到的按表里顺序在前，没点到的按注册顺序跟在后面。
func (s *server) pluginOrder() []pluginMeta {
	var order []string
	adminSettingJSON(s.store, settingPluginOrder, &order)
	pos := map[string]int{}
	for i, n := range order {
		pos[n] = i
	}
	all := pluginCatalog()
	sort.SliceStable(all, func(i, j int) bool {
		pi, oki := pos[all[i].Name]
		pj, okj := pos[all[j].Name]
		switch {
		case oki && okj:
			return pi < pj
		case oki != okj:
			return oki
		default:
			return false // 都没点到：保持注册顺序（sort.SliceStable）
		}
	})
	return all
}

// pluginSettingsValues 一个插件当前生效的设置值：存过的用存着的，没存的用声明的默认值。
func (s *server) pluginSettingsValues(meta pluginbase.Meta) map[string]any {
	var stored map[string]any
	adminSettingJSON(s.store, settingPluginSettings+meta.Name, &stored)
	out := map[string]any{}
	for _, item := range meta.Settings {
		if v, ok := stored[item.Key]; ok {
			out[item.Key] = v
			continue
		}
		if item.Default != nil {
			out[item.Key] = item.Default
		}
	}
	return out
}

// ---- 门禁与操作记录 ----

// adminGuard 后台接口的门禁：登录 + 管理员。不过就写好响应并返回 nil，调用方直接 return。
func (s *server) adminGuard(w http.ResponseWriter, r *http.Request) *User {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return nil
	}
	if !s.isAdmin(u) {
		writeErr(w, http.StatusForbidden, ErrNotAdmin)
		return nil
	}
	return u
}

// adminLog 记一条操作记录（成功失败都记）。记录失败只在日志里说一声，不拖累原操作。
func (s *server) adminLog(u *User, action, target, detail string, ok bool) {
	op := AdminOp{AdminID: u.ID, AdminName: u.Nickname, Action: action, Target: target, Detail: detail, OK: ok}
	if err := s.store.AddAdminOp(op); err != nil {
		log.Printf("admin op log %s: %v", action, err)
	}
}

// ---- 管理员集合与最后一名保护 ----

// adminIDs 现在算管理员的账号 id 集合：环境变量点名的、users.is_admin 标了的；
// 环境变量没配时，最早注册的账号也一直是管理员（和 provider.go 的 isAdmin 完全同一套口径）。
// 封禁、注销的也算在内——「最后一名」要数的是全部管理员，免得封禁一个就把后台锁死。
func (s *server) adminIDs() map[string]bool {
	names, ids := adminList()
	out := map[string]bool{}
	for _, u := range s.store.AdminListUsers("", 500) {
		admin := u.IsAdmin
		if len(names) > 0 {
			admin = admin || ids[u.ID] || names[strings.ToLower(u.Username)] || names[strings.ToLower(u.Nickname)]
		}
		if admin {
			out[u.ID] = true
		}
	}
	if len(names) == 0 {
		if first := s.store.EarliestUser(); first != nil {
			out[first.ID] = true
		}
	}
	return out
}

// envAdmin 环境变量 CHATNOGPT_ADMINS 点了名的账号：不能在后台里取消管理员（改环境变量去）。
func envAdmin(u *User) bool {
	if u == nil {
		return false
	}
	names, ids := adminList()
	if len(names) == 0 {
		return false
	}
	return ids[u.ID] || names[strings.ToLower(u.Username)] || names[strings.ToLower(u.Nickname)]
}

// ---- 路由 ----

// buildAdminRoutes 把后台接口挂到 mux 上（测试可直接调用）。/api/site 是公开的影子，不设门禁。
func (s *server) buildAdminRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/api/site", s.handleSitePublic)
	mux.HandleFunc("/api/admin", s.handleAdmin)
	mux.HandleFunc("/api/admin/", s.handleAdmin)
}

// handleAdmin 全部后台接口的入口：先过门禁，再按路径分发。
func (s *server) handleAdmin(w http.ResponseWriter, r *http.Request) {
	u := s.adminGuard(w, r)
	if u == nil {
		return
	}
	rest := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/admin"), "/")
	parts := []string{}
	if rest != "" {
		parts = strings.Split(rest, "/")
	}
	switch {
	case len(parts) == 1 && parts[0] == "overview" && r.Method == http.MethodGet:
		s.handleAdminOverview(w, r, u)
	case len(parts) == 1 && parts[0] == "users" && r.Method == http.MethodGet:
		s.handleAdminUsers(w, r, u)
	case len(parts) == 3 && parts[0] == "users" && r.Method == http.MethodPost:
		switch parts[2] {
		case "ban":
			s.handleAdminBan(w, r, u, parts[1])
		case "deactivate":
			s.handleAdminDeactivate(w, r, u, parts[1])
		case "admin":
			s.handleAdminSetAdmin(w, r, u, parts[1])
		default:
			http.NotFound(w, r)
		}
	case len(parts) == 1 && parts[0] == "plugins" && r.Method == http.MethodGet:
		s.handleAdminPlugins(w, r, u)
	case len(parts) == 2 && parts[0] == "plugins" && parts[1] == "order" && r.Method == http.MethodPut:
		s.handleAdminPluginOrder(w, r, u)
	case len(parts) == 3 && parts[0] == "plugins" && (parts[2] == "enable" || parts[2] == "disable") && r.Method == http.MethodPost:
		s.handleAdminPluginEnable(w, r, u, parts[1], parts[2] == "enable")
	case len(parts) == 3 && parts[0] == "plugins" && parts[2] == "settings" && (r.Method == http.MethodGet || r.Method == http.MethodPut):
		s.handleAdminPluginSettings(w, r, u, parts[1])
	case len(parts) == 1 && parts[0] == "assets" && (r.Method == http.MethodGet || r.Method == http.MethodPost):
		s.handleAdminAssets(w, r, u)
	case len(parts) == 2 && parts[0] == "assets" && parts[1] == "order" && r.Method == http.MethodPut:
		s.handleAdminAssetsOrder(w, r, u)
	case len(parts) == 2 && parts[0] == "assets" && parts[1] == "import" && r.Method == http.MethodPost:
		s.handleAdminAssetsImport(w, r, u)
	case len(parts) == 2 && parts[0] == "assets" && parts[1] == "export" && r.Method == http.MethodGet:
		s.handleAdminAssetsExport(w, r, u)
	case len(parts) == 2 && parts[0] == "assets" && (r.Method == http.MethodPut || r.Method == http.MethodDelete):
		s.handleAdminAssetOne(w, r, u, parts[1])
	case len(parts) == 3 && parts[0] == "assets" && parts[2] == "file" && r.Method == http.MethodGet:
		s.handleAdminAssetFile(w, r, u, parts[1])
	case len(parts) == 1 && parts[0] == "site" && (r.Method == http.MethodGet || r.Method == http.MethodPut):
		s.handleAdminSite(w, r, u)
	case len(parts) == 1 && parts[0] == "ops" && r.Method == http.MethodGet:
		s.handleAdminOps(w, r, u)
	default:
		http.NotFound(w, r)
	}
}

// ---- 概览 ----

func (s *server) handleAdminOverview(w http.ResponseWriter, r *http.Request, u *User) {
	day := time.Now().Format("2006-01-02")
	midnight := time.Now().Truncate(24 * time.Hour)
	accounts, bots := s.store.CountAccounts()
	msgs, actives := s.store.MessagesSince(midnight.Unix())
	plays := s.store.PluginPlaysOnDay(day)
	out := []map[string]any{}
	for _, p := range pluginCatalog() {
		out = append(out, map[string]any{"name": p.Name, "title": p.Title, "plays": plays[p.Name]})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"accounts":       accounts,
		"bots":           bots,
		"messages_today": msgs,
		"active_today":   actives,
		"plugin_plays":   out,
		"version":        appVersion,
		"started_at":     s.startedAt.Unix(),
	})
}

// ---- 账号 ----

func (s *server) handleAdminUsers(w http.ResponseWriter, r *http.Request, u *User) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	list := s.store.AdminListUsers(r.URL.Query().Get("q"), limit)
	writeJSON(w, http.StatusOK, map[string]any{"users": list})
}

// adminTarget 取出要操作的那个真人账号（机器人和不存在的都是 404）。
func (s *server) adminTarget(w http.ResponseWriter, id string) *AdminUserRow {
	for _, row := range s.store.AdminListUsers("", 500) {
		if row.ID == id {
			return &row
		}
	}
	writeErr(w, http.StatusNotFound, ErrUserNotFound)
	return nil
}

// guardAdminTarget 封禁、注销、取消管理员共用的保护：不存在的 404；
// 不能操作自己；操作最后一个管理员（封禁、注销、取消都一样）会锁死后台，拒绝。
// 「是不是管理员」按现在生效的管理员集合算（含环境变量点名的），不只看标记。
// 返回空串 = 通过，否则已经写好响应。
func (s *server) guardAdminTarget(w http.ResponseWriter, actor *User, target *AdminUserRow) string {
	if target == nil {
		return "missing"
	}
	if target.ID == actor.ID {
		writeErr(w, http.StatusBadRequest, errors.New("不能对自己做这个操作"))
		return "self"
	}
	if s.adminIDs()[target.ID] && len(s.adminIDs()) <= 1 {
		writeErr(w, http.StatusBadRequest, errors.New("这是最后一名管理员，不能封禁、注销或取消管理员：先设好别的管理员"))
		return "last-admin"
	}
	return ""
}

func (s *server) handleAdminBan(w http.ResponseWriter, r *http.Request, u *User, id string) {
	var req struct {
		Banned *bool `json:"banned"`
	}
	if err := readJSON(r, &req); err != nil || req.Banned == nil {
		writeErr(w, http.StatusBadRequest, errors.New("要给出 banned 是真还是假"))
		return
	}
	target := s.adminTarget(w, id)
	if target == nil {
		s.adminLog(u, "ban", id, "失败：账号不存在", false)
		return
	}
	if reason := s.guardAdminTarget(w, u, target); reason != "" {
		s.adminLog(u, "ban", target.Nickname, "失败："+reason, false)
		return
	}
	if err := s.store.SetUserBanned(id, *req.Banned); err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("没有操作成功，请稍后再试"))
		s.adminLog(u, "ban", target.Nickname, "失败："+err.Error(), false)
		return
	}
	if *req.Banned {
		s.hub.kickUser(id) // 已登录的立刻掉线（令牌也已经作废）
	}
	verb := "解封"
	if *req.Banned {
		verb = "封禁"
	}
	s.adminLog(u, "ban", target.Nickname, verb, true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "banned": *req.Banned})
}

func (s *server) handleAdminDeactivate(w http.ResponseWriter, r *http.Request, u *User, id string) {
	var req struct {
		Name string `json:"name"` // 手动输入的账号名字：和昵称一字不差才放行
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	target := s.adminTarget(w, id)
	if target == nil {
		s.adminLog(u, "deactivate", id, "失败：账号不存在", false)
		return
	}
	if reason := s.guardAdminTarget(w, u, target); reason != "" {
		s.adminLog(u, "deactivate", target.Nickname, "失败："+reason, false)
		return
	}
	if req.Name != target.Nickname {
		writeErr(w, http.StatusBadRequest, errors.New("输入的名字和这个账号的模型名称不一致，没有注销"))
		s.adminLog(u, "deactivate", target.Nickname, "失败：确认输入的名字不一致", false)
		return
	}
	if err := s.store.DeactivateUser(id); err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("没有操作成功，请稍后再试"))
		s.adminLog(u, "deactivate", target.Nickname, "失败："+err.Error(), false)
		return
	}
	s.hub.kickUser(id)
	s.adminLog(u, "deactivate", target.Nickname, "注销（消息保留，私聊只读）", true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *server) handleAdminSetAdmin(w http.ResponseWriter, r *http.Request, u *User, id string) {
	var req struct {
		Admin *bool `json:"admin"`
	}
	if err := readJSON(r, &req); err != nil || req.Admin == nil {
		writeErr(w, http.StatusBadRequest, errors.New("要给出 admin 是真还是假"))
		return
	}
	target := s.adminTarget(w, id)
	if target == nil {
		s.adminLog(u, "set_admin", id, "失败：账号不存在", false)
		return
	}
	if !*req.Admin {
		// 取消管理员的保护：环境变量点名的不能在这取消；最后一名不能取消（按现在生效的集合算，含兜底的最早账号）
		if envAdmin(&User{ID: target.ID, Username: target.Username, Nickname: target.Nickname}) {
			writeErr(w, http.StatusBadRequest, errors.New("这个账号是环境变量 CHATNOGPT_ADMINS 指定的管理员，要改就改环境变量"))
			s.adminLog(u, "set_admin", target.Nickname, "失败：环境变量指定的管理员", false)
			return
		}
		if reason := s.guardAdminTarget(w, u, target); reason != "" {
			s.adminLog(u, "set_admin", target.Nickname, "失败："+reason, false)
			return
		}
	}
	if err := s.store.SetUserAdmin(id, *req.Admin); err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("没有操作成功，请稍后再试"))
		s.adminLog(u, "set_admin", target.Nickname, "失败："+err.Error(), false)
		return
	}
	verb := "取消管理员"
	if *req.Admin {
		verb = "设为管理员"
	}
	s.adminLog(u, "set_admin", target.Nickname, verb, true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "is_admin": *req.Admin})
}

// ---- 插件 ----

func (s *server) handleAdminPlugins(w http.ResponseWriter, r *http.Request, u *User) {
	plays := s.store.PluginPlaysOnDay(time.Now().Format("2006-01-02"))
	out := []map[string]any{}
	for _, p := range pluginCatalog() {
		meta := pluginbase.Meta{}
		for _, pl := range pluginbase.All() {
			if pl.Meta().Name == p.Name {
				meta = pl.Meta()
				break
			}
		}
		// 没声明的插件给空列表不给 null：nil 切片 JSON 出来是 null，页面要再防一层
		settings := meta.Settings
		if settings == nil {
			settings = []pluginbase.SettingItem{}
		}
		slots := []map[string]any{}
		for _, slot := range meta.AssetSlots {
			count := 0
			for _, a := range s.store.ListAssets(p.Name) {
				if a.Slot == slot.Key {
					count++
				}
			}
			slots = append(slots, map[string]any{
				"key": slot.Key, "label": slot.Label, "kind": slot.Kind, "max": slot.Max,
				"desc": slot.Desc, "count": count,
			})
		}
		out = append(out, map[string]any{
			"name": p.Name, "title": p.Title, "desc": p.Desc, "icon": p.Icon,
			"enabled": !s.pluginSiteDisabled(p.Name), "plays_today": plays[p.Name],
			"settings": settings, "values": s.pluginSettingsValues(meta), "asset_slots": slots,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"plugins": out})
}

func (s *server) handleAdminPluginOrder(w http.ResponseWriter, r *http.Request, u *User) {
	var req struct {
		Names []string `json:"names"`
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	known := map[string]bool{}
	for _, p := range pluginCatalog() {
		known[p.Name] = true
	}
	seen := map[string]bool{}
	for _, n := range req.Names {
		if !known[n] || seen[n] {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("顺序表里有不是已注册插件的名字，或者重复：%s", n))
			return
		}
		seen[n] = true
	}
	if len(seen) != len(known) {
		writeErr(w, http.StatusBadRequest, errors.New("顺序表要把全部插件各列一次"))
		return
	}
	raw, _ := json.Marshal(req.Names)
	if err := s.store.SetSetting(settingPluginOrder, string(raw)); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.adminLog(u, "plugin_order", "", "目录排序："+strings.Join(req.Names, "、"), true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *server) handleAdminPluginEnable(w http.ResponseWriter, r *http.Request, u *User, name string, enable bool) {
	known := false
	for _, p := range pluginCatalog() {
		if p.Name == name {
			known = true
			break
		}
	}
	if !known {
		http.NotFound(w, r)
		return
	}
	list := s.pluginSiteDisabledList()
	out := make([]string, 0, len(list))
	contains := false
	for _, n := range list {
		if n == name {
			contains = true
			if enable {
				continue // 启用：把它从停用名单里拿掉
			}
		}
		out = append(out, n)
	}
	if !enable && !contains {
		out = append(out, name)
	}
	raw, _ := json.Marshal(out)
	if err := s.store.SetSetting(settingPluginDisabled, string(raw)); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	verb := "全站启用"
	if !enable {
		verb = "全站停用"
	}
	s.adminLog(u, "plugin_toggle", name, verb, true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "enabled": enable})
}

// validatePluginSettings 照插件自己的声明核对设置值：键必须是声明过的，值得对得上类型。
func validatePluginSettings(meta pluginbase.Meta, in map[string]any) (map[string]any, error) {
	declared := map[string]pluginbase.SettingItem{}
	for _, item := range meta.Settings {
		declared[item.Key] = item
	}
	out := map[string]any{}
	for k, v := range in {
		item, ok := declared[k]
		if !ok {
			return nil, fmt.Errorf("设置项 %s 不是这个插件声明的", k)
		}
		switch item.Type {
		case "switch":
			b, ok := v.(bool)
			if !ok {
				return nil, fmt.Errorf("设置项 %s 要的是开关（真 / 假）", k)
			}
			out[k] = b
		case "number":
			f, ok := v.(float64)
			if !ok {
				return nil, fmt.Errorf("设置项 %s 要的是数字", k)
			}
			out[k] = f
		case "text", "textarea":
			str, ok := v.(string)
			if !ok {
				return nil, fmt.Errorf("设置项 %s 要的是文字", k)
			}
			if len([]rune(str)) > 5000 {
				return nil, fmt.Errorf("设置项 %s 太长了（最多 5000 字）", k)
			}
			out[k] = str
		case "select":
			str, ok := v.(string)
			if !ok {
				return nil, fmt.Errorf("设置项 %s 要的是选项里的一个值", k)
			}
			valid := false
			for _, o := range item.Options {
				if o.Value == str {
					valid = true
					break
				}
			}
			if !valid {
				return nil, fmt.Errorf("设置项 %s 的值不在选项里", k)
			}
			out[k] = str
		default:
			return nil, fmt.Errorf("设置项 %s 的类型不对（%s）", k, item.Type)
		}
	}
	return out, nil
}

func (s *server) handleAdminPluginSettings(w http.ResponseWriter, r *http.Request, u *User, name string) {
	var meta pluginbase.Meta
	known := false
	for _, pl := range pluginbase.All() {
		if pl.Meta().Name == name {
			meta = pl.Meta()
			known = true
			break
		}
	}
	if !known {
		http.NotFound(w, r)
		return
	}
	if r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, map[string]any{"settings": meta.Settings, "values": s.pluginSettingsValues(meta)})
		return
	}
	var req struct {
		Values map[string]any `json:"values"`
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	values, err := validatePluginSettings(meta, req.Values)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		s.adminLog(u, "plugin_settings", name, "失败："+err.Error(), false)
		return
	}
	raw, _ := json.Marshal(values)
	if err := s.store.SetSetting(settingPluginSettings+name, string(raw)); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.adminLog(u, "plugin_settings", name, "保存设置", true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "values": values})
}

// ---- 站点设置 ----

func (s *server) handleAdminSite(w http.ResponseWriter, r *http.Request, u *User) {
	if r.Method == http.MethodGet {
		s.writeSiteSettings(w)
		return
	}
	var req struct {
		RegisterOpen *bool `json:"register_open"`
		Announcement *struct {
			On   bool   `json:"on"`
			Text string `json:"text"`
		} `json:"announcement"`
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	changed := []string{}
	if req.RegisterOpen != nil {
		v := "1"
		if !*req.RegisterOpen {
			v = "0"
		}
		if err := s.store.SetSetting(settingRegisterOpen, v); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		if *req.RegisterOpen {
			changed = append(changed, "开放注册")
		} else {
			changed = append(changed, "关闭注册")
		}
	}
	if req.Announcement != nil {
		text := strings.TrimSpace(req.Announcement.Text)
		if req.Announcement.On && text == "" {
			writeErr(w, http.StatusBadRequest, errors.New("公告开着就要有内容"))
			return
		}
		if len([]rune(text)) > 2000 {
			writeErr(w, http.StatusBadRequest, errors.New("公告最多 2000 字"))
			return
		}
		raw, _ := json.Marshal(map[string]any{"on": req.Announcement.On && text != "", "text": text})
		if err := s.store.SetSetting(settingAnnouncement, string(raw)); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		if req.Announcement.On && text != "" {
			changed = append(changed, "开启公告")
		} else {
			changed = append(changed, "关闭公告")
		}
	}
	if len(changed) > 0 {
		s.adminLog(u, "site_settings", "", strings.Join(changed, "、"), true)
	}
	s.writeSiteSettings(w)
}

func (s *server) writeSiteSettings(w http.ResponseWriter) {
	on, text := s.announcement()
	writeJSON(w, http.StatusOK, map[string]any{
		"register_open": s.registerOpen(),
		"announcement":  map[string]any{"on": on, "text": text},
	})
}

// handleSitePublic /api/site：登录页和聊天界面的公告条用的公开影子，只出这两样，没有别的东西。
func (s *server) handleSitePublic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
		return
	}
	s.writeSiteSettings(w)
}

// ---- 操作记录 ----

func (s *server) handleAdminOps(w http.ResponseWriter, r *http.Request, u *User) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	writeJSON(w, http.StatusOK, map[string]any{"ops": s.store.ListAdminOps(limit)})
}

// ---- 插件回调的接线（基座给插件的三个回调，见 plugins/pluginbase/sitedef.go）----

// wirePluginHooks 把三个回调接到这家服务端的存储上。值转成字符串给插件：开关是 "1"/"0"，
// 数字按原样，文字原样。
func (s *server) wirePluginHooks() {
	pluginbase.SetHooks(pluginbase.Hooks{
		GetSetting: func(plugin, key string) (string, bool) {
			var stored map[string]any
			adminSettingJSON(s.store, settingPluginSettings+plugin, &stored)
			v, ok := stored[key]
			if !ok {
				return "", false
			}
			switch t := v.(type) {
			case bool:
				if t {
					return "1", true
				}
				return "0", true
			case float64:
				return strconv.FormatFloat(t, 'f', -1, 64), true
			case string:
				return t, true
			default:
				b, _ := json.Marshal(v)
				return string(b), true
			}
		},
		ListAssets: func(plugin, slot string) []pluginbase.AssetBrief {
			out := []pluginbase.AssetBrief{}
			for _, a := range s.store.ListAssets(plugin) {
				if a.Slot == slot {
					out = append(out, pluginbase.AssetBrief{ID: a.ID, Ext: a.Ext, Note: a.Note, Source: a.Source, Sort: a.Sort})
				}
			}
			return out
		},
		ReadAsset: func(plugin, id string) ([]byte, error) {
			return os.ReadFile(s.assetPath(plugin, id))
		},
		RecordPlay: func(plugin, userID, convID string) {
			_ = s.store.AddPluginPlay(plugin, userID, convID)
		},
	})
}
