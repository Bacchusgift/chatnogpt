package main

// 后台管理（v2.9.0）的测试。testStore 按 CHATNOGPT_TEST_DSN 自动选后端，文件、数据库两边跑同一套用例
// （和 plugin_messages_test.go 一个口径）。要点：
//   - 不是管理员每个接口都 403（没登录 401）；
//   - 封禁：登录被拒、旧令牌失效、名册 / 搜索里看不到；解封恢复；
//   - 注销：名册和搜索里没有、别人的私聊只读、消息带「已注销」标记、名字可以让新账号再用；
//   - 管理员：最后一名不能取消；环境变量点名的不能在这里取消；唯一的管理员也不能封禁 / 注销；
//   - 全站停用插件：目录、/api/me、插件接口三处都变；启用恢复；
//   - 设置读写、素材上传（类型和大小不对的拒绝）、列表、替换、排序、删除、导入 zip、导出；
//   - 操作记录确实写进去了；概览的数字对得上。

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"chatnogpt/plugins/pluginbase"
)

// ---- 小工具 ----

// adminEnv 起一个测试服务端，第一个注册的账号就是管理员（不配 CHATNOGPT_ADMINS）。
// 返回服务端和管理员的令牌。
func adminEnv(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	t.Setenv("CHATNOGPT_ADMINS", "")
	ts := newTestServer(t)
	tok := register(t, ts, "admin-account", "后台管理员")
	return ts, tok
}

// login 按模型名称登录；失败时回包里的 error 一并返回。
func loginAs(t *testing.T, ts *httptest.Server, name, password string) (token, errMsg string, status int) {
	t.Helper()
	code, out := doJSON(t, "POST", ts.URL+"/api/login", "", map[string]any{"name": name, "password": password})
	msg, _ := out["error"].(string)
	tok, _ := out["token"].(string)
	return tok, msg, code
}

// meID /api/me 里的用户 id 和 is_admin。
func meID(t *testing.T, ts *httptest.Server, tok string) (string, bool) {
	t.Helper()
	code, out := doJSON(t, "GET", ts.URL+"/api/me", tok, nil)
	if code != http.StatusOK {
		t.Fatalf("/api/me: %d %v", code, out)
	}
	u, _ := out["user"].(map[string]any)
	id, _ := u["id"].(string)
	isAdmin, _ := out["is_admin"].(bool)
	return id, isAdmin
}

// doMultipart 发一份 multipart 表单（fields + 可选的一个文件），回 JSON。
func doMultipart(t *testing.T, method, url, token string, fields map[string]string, fileField, fileName string, fileBytes []byte) (int, map[string]any) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for k, v := range fields {
		_ = mw.WriteField(k, v)
	}
	if fileField != "" {
		part, err := mw.CreateFormFile(fileField, fileName)
		if err != nil {
			t.Fatalf("multipart: %v", err)
		}
		_, _ = part.Write(fileBytes)
	}
	_ = mw.Close()
	req, err := http.NewRequest(method, url, &buf)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

// pngBytes 一张最小的 png（文件头就够服务端认类型了）。
func pngBytes() []byte {
	return append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, bytes.Repeat([]byte{0}, 32)...)
}

// zipBytes 把一份「名字 → 内容」打成 zip。
func zipBytes(t *testing.T, files map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, name := range sortedZipNames(files) {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("zip create %s: %v", name, err)
		}
		if _, err := w.Write(files[name]); err != nil {
			t.Fatalf("zip write %s: %v", name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

func sortedZipNames(files map[string][]byte) []string {
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	for i := 0; i < len(names); i++ {
		for j := i + 1; j < len(names); j++ {
			if names[j] < names[i] {
				names[i], names[j] = names[j], names[i]
			}
		}
	}
	return names
}

// fakeSlotPlugin 带设置和素材槽位声明的假插件：声明接口（Meta.Settings / AssetSlots）和
// 三个回调的读写都靠它过一遍。注册是幂等的（同名替换），不会越积越多。
type fakeSlotPlugin struct{}

const fakeSlotPluginName = "admin-fake-slot"

func (p *fakeSlotPlugin) Meta() pluginbase.Meta {
	return pluginbase.Meta{
		Name: fakeSlotPluginName, Title: "后台测试插件", Desc: "只为后台管理的测试存在", Icon: "🧪",
		Script: "/plugins/admin-fake-slot.js?v=1",
		Settings: []pluginbase.SettingItem{
			{Key: "switch_on", Label: "开关项", Type: "switch", Default: false, Desc: "一个开关"},
			{Key: "number_cap", Label: "数字项", Type: "number", Default: float64(3)},
			{Key: "text_name", Label: "文字项", Type: "text", Default: "默认文字"},
			{Key: "pick_one", Label: "单选项", Type: "select", Default: "a", Options: []pluginbase.SelectOption{{Value: "a", Label: "甲"}, {Value: "b", Label: "乙"}}},
		},
		AssetSlots: []pluginbase.AssetSlot{
			{Key: "deck", Label: "牌库", Kind: "image", Max: 2, Desc: "最多两张"},
		},
	}
}

func (p *fakeSlotPlugin) Mount(mux *http.ServeMux, gate pluginbase.Gate) {
	mux.HandleFunc("/api/plugins/"+fakeSlotPluginName, gate(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	}))
}

func registerFakeSlotPlugin() { pluginbase.Register(&fakeSlotPlugin{}) }

// findUser 在后台账号列表里找昵称对得上的那一行。
func findAdminUser(t *testing.T, ts *httptest.Server, adminTok, nickname string) map[string]any {
	t.Helper()
	code, out := doJSON(t, "GET", ts.URL+"/api/admin/users", adminTok, nil)
	if code != http.StatusOK {
		t.Fatalf("admin users: %d %v", code, out)
	}
	list, _ := out["users"].([]any)
	for _, it := range list {
		if u, ok := it.(map[string]any); ok && u["nickname"] == nickname {
			return u
		}
	}
	t.Fatalf("后台账号列表里没有「%s」：%v", nickname, out["users"])
	return nil
}

func adminPost(t *testing.T, ts *httptest.Server, tok, path string, body any) (int, map[string]any) {
	t.Helper()
	return doJSON(t, "POST", ts.URL+path, tok, body)
}

// ---- 1. 门禁：不是管理员一律 403，没登录 401 ----

func TestAdminForbiddenEverywhere(t *testing.T) {
	registerFakeSlotPlugin()
	ts, adminTok := adminEnv(t)
	tok := register(t, ts, "normal-user", "测试甲") // 第二个注册的：不是管理员

	// 管理员自己的 /api/me 是 admin；普通人不是
	if _, ok := meID(t, ts, adminTok); !ok {
		t.Fatal("最早注册的账号应当是管理员（CHATNOGPT_ADMINS 未配置）")
	}
	if _, ok := meID(t, ts, tok); ok {
		t.Fatal("第二个注册的账号不应当是管理员")
	}

	paths := []struct{ method, path string }{
		{"GET", "/api/admin/overview"},
		{"GET", "/api/admin/users"},
		{"GET", "/api/admin/plugins"},
		{"GET", "/api/admin/assets?plugin=" + fakeSlotPluginName},
		{"GET", "/api/admin/assets/export?plugin=" + fakeSlotPluginName},
		{"GET", "/api/admin/site"},
		{"GET", "/api/admin/ops"},
		{"GET", "/api/admin/plugins/" + fakeSlotPluginName + "/settings"},
		{"POST", "/api/admin/users/whatever/ban"},
		{"POST", "/api/admin/users/whatever/deactivate"},
		{"POST", "/api/admin/users/whatever/admin"},
		{"PUT", "/api/admin/plugins/order"},
		{"POST", "/api/admin/plugins/" + fakeSlotPluginName + "/disable"},
		{"POST", "/api/admin/plugins/" + fakeSlotPluginName + "/enable"},
		{"PUT", "/api/admin/plugins/" + fakeSlotPluginName + "/settings"},
		{"POST", "/api/admin/assets"},
		{"PUT", "/api/admin/assets/order"},
		{"POST", "/api/admin/assets/import"},
		{"PUT", "/api/admin/assets/whatever"},
		{"DELETE", "/api/admin/assets/whatever"},
		{"PUT", "/api/admin/site"},
	}
	for _, p := range paths {
		if code, out := doJSON(t, p.method, ts.URL+p.path, tok, map[string]any{}); code != http.StatusForbidden {
			t.Errorf("%s %s 用普通账号 = %d，want 403（%v）", p.method, p.path, code, out)
		}
		if code, _ := doJSON(t, p.method, ts.URL+p.path, "", map[string]any{}); code != http.StatusUnauthorized {
			t.Errorf("%s %s 不带令牌 = %d，want 401", p.method, p.path, code)
		}
		// 管理员访问非法路径照旧 404，不会因为带了管理员令牌就放行
	}
	// 机身上的校验不设防：管理员挂一个不存在的路径，还是 404
	if code, _ := doJSON(t, "GET", ts.URL+"/api/admin/no-such-thing", adminTok, nil); code != http.StatusNotFound {
		t.Errorf("GET /api/admin/no-such-thing 用管理员 = %d，want 404", code)
	}
}

// ---- 2. 封禁 / 解封 ----

func TestAdminBanLifecycle(t *testing.T) {
	ts, adminTok := adminEnv(t)
	victimTok := register(t, ts, "victim-account", "测试乙")
	victimID, _ := meID(t, ts, victimTok)

	// 封禁
	code, out := adminPost(t, ts, adminTok, "/api/admin/users/"+victimID+"/ban", map[string]any{"banned": true})
	if code != http.StatusOK {
		t.Fatalf("ban: %d %v", code, out)
	}
	// 后台列表里带上封禁时刻
	row := findAdminUser(t, ts, adminTok, "测试乙")
	if row["banned_at"].(float64) <= 0 {
		t.Fatalf("后台列表里没有封禁时刻：%v", row)
	}
	// 登录被拒，说明是封禁
	if _, msg, code := loginAs(t, ts, "测试乙", "password123"); code == http.StatusOK || !strings.Contains(msg, "封禁") {
		t.Fatalf("封禁后的登录 = %d %q，want 一句带「封禁」的拒绝", code, msg)
	}
	// 旧令牌立刻失效
	if code, _ := doJSON(t, "GET", ts.URL+"/api/me", victimTok, nil); code != http.StatusUnauthorized {
		t.Fatalf("封禁后旧令牌 /api/me = %d，want 401", code)
	}
	// 名册和搜索里看不到
	code, out = doJSON(t, "GET", ts.URL+"/api/models", adminTok, nil)
	if code != http.StatusOK {
		t.Fatalf("models: %d", code)
	}
	for _, it := range out["models"].([]any) {
		if m := it.(map[string]any); m["name"] == "测试乙" {
			t.Fatal("封禁的账号还在名册里")
		}
	}
	code, out = doJSON(t, "GET", ts.URL+"/api/users?q=测试乙", adminTok, nil)
	for _, it := range out["users"].([]any) {
		if u := it.(map[string]any); u["nickname"] == "测试乙" {
			t.Fatal("封禁的账号还能搜到")
		}
	}
	// 解封：恢复登录
	if code, out := adminPost(t, ts, adminTok, "/api/admin/users/"+victimID+"/ban", map[string]any{"banned": false}); code != http.StatusOK {
		t.Fatalf("unban: %d %v", code, out)
	}
	if tok, _, code := loginAs(t, ts, "测试乙", "password123"); code != http.StatusOK || tok == "" {
		t.Fatalf("解封后的登录 = %d，want 成功", code)
	}
	// 名字回到名册
	_, out = doJSON(t, "GET", ts.URL+"/api/models", adminTok, nil)
	found := false
	for _, it := range out["models"].([]any) {
		if m := it.(map[string]any); m["name"] == "测试乙" {
			found = true
		}
	}
	if !found {
		t.Fatal("解封后名册里没有测试乙")
	}
}

// ---- 3. 注销 ----

func TestAdminDeactivate(t *testing.T) {
	ts, adminTok := adminEnv(t)
	goneTok := register(t, ts, "gone-account", "测试丙")
	peerTok := register(t, ts, "peer-account", "测试丁")
	goneID, _ := meID(t, ts, goneTok)
	peerID, _ := meID(t, ts, peerTok)

	// 丙和丁的私聊，丙发一句
	code, out := doJSON(t, "POST", ts.URL+"/api/conversations/with", peerTok, map[string]any{"peer_id": goneID})
	if code != http.StatusOK {
		t.Fatalf("conv with: %d %v", code, out)
	}
	conv := out["conversation"].(map[string]any)["id"].(string)
	if code, out := doJSON(t, "POST", ts.URL+"/api/conversations/"+conv+"/send", goneTok, map[string]any{"content": "注销前的一句话"}); code != http.StatusOK {
		t.Fatalf("丙发消息: %d %v", code, out)
	}

	// 名字不对不放行
	code, out = adminPost(t, ts, adminTok, "/api/admin/users/"+goneID+"/deactivate", map[string]any{"name": "测试丙写错了"})
	if code != http.StatusBadRequest {
		t.Fatalf("名字不对的注销 = %d %v，want 400", code, out)
	}
	if _, msg, code := loginAs(t, ts, "测试丙", "password123"); code != http.StatusOK {
		t.Fatalf("名字不对时不应当注销成功（登录 = %d %q）", code, msg)
	}
	// 名字对了才注销
	code, out = adminPost(t, ts, adminTok, "/api/admin/users/"+goneID+"/deactivate", map[string]any{"name": "测试丙"})
	if code != http.StatusOK {
		t.Fatalf("deactivate: %d %v", code, out)
	}
	// 登录被拒、旧令牌失效
	if _, msg, code := loginAs(t, ts, "测试丙", "password123"); code == http.StatusOK || !strings.Contains(msg, "注销") {
		t.Fatalf("注销后的登录 = %d %q，want 一句带「注销」的拒绝", code, msg)
	}
	if code, _ := doJSON(t, "GET", ts.URL+"/api/me", goneTok, nil); code != http.StatusUnauthorized {
		t.Fatalf("注销后旧令牌 /api/me = %d，want 401", code)
	}
	// 名册和搜索里没有
	_, out = doJSON(t, "GET", ts.URL+"/api/models", peerTok, nil)
	for _, it := range out["models"].([]any) {
		if m := it.(map[string]any); m["name"] == "测试丙" {
			t.Fatal("注销的账号还在名册里")
		}
	}
	_, out = doJSON(t, "GET", ts.URL+"/api/users?q=测试丙", peerTok, nil)
	for _, it := range out["users"].([]any) {
		if u := it.(map[string]any); u["nickname"] == "测试丙" {
			t.Fatal("注销的账号还能搜到")
		}
	}
	// 建群候选里没有（CreateRoom 的邀请名单进 missing）
	code, out = doJSON(t, "POST", ts.URL+"/api/rooms", peerTok, map[string]any{"title": "群", "invite": []string{"测试丙"}})
	if code != http.StatusOK {
		t.Fatalf("rooms: %d %v", code, out)
	}
	if missing, _ := out["missing"].([]any); len(missing) != 1 || missing[0] != "测试丙" {
		t.Fatalf("注销的账号还能被拉进群：missing=%v", out["missing"])
	}
	// 丁的会话列表：对方注销了（peer_deactivated），消息保留
	code, out = doJSON(t, "GET", ts.URL+"/api/conversations", peerTok, nil)
	var summary map[string]any
	for _, it := range out["conversations"].([]any) {
		if c := it.(map[string]any); c["id"] == conv {
			summary = c
		}
	}
	if summary == nil {
		t.Fatal("丁的会话列表里没有和丙的那段")
	}
	if summary["peer_deactivated"] != true {
		t.Fatalf("会话摘要没有 peer_deactivated：%v", summary)
	}
	// 会话详情同样带着标记
	code, out = doJSON(t, "GET", ts.URL+"/api/conversations/"+conv, peerTok, nil)
	if d := out["conversation"].(map[string]any); d["peer_deactivated"] != true {
		t.Fatalf("会话详情没有 peer_deactivated：%v", d)
	}
	// 丁发消息：只读
	code, out = doJSON(t, "POST", ts.URL+"/api/conversations/"+conv+"/send", peerTok, map[string]any{"content": "还想说一句"})
	if code != http.StatusBadRequest || !strings.Contains(out["error"].(string), "只读") {
		t.Fatalf("给注销账号的私聊发消息 = %d %v，want 带只读的拒绝", code, out)
	}
	// 跟它开不了新对话
	code, _ = doJSON(t, "POST", ts.URL+"/api/conversations/new", peerTok, map[string]any{"peer_id": goneID})
	if code != http.StatusBadRequest {
		t.Fatalf("和注销账号开新对话 = %d，want 400", code)
	}
	// 历史里消息还在，带「已注销」标记
	code, out = doJSON(t, "GET", ts.URL+"/api/conversations/"+conv+"/messages", peerTok, nil)
	msgs, _ := out["messages"].([]any)
	if len(msgs) != 1 {
		t.Fatalf("历史里应当还有那一条消息：%v", out["messages"])
	}
	if m := msgs[0].(map[string]any); m["sender_deactivated"] != true || m["content"] != "注销前的一句话" {
		t.Fatalf("历史消息没有 sender_deactivated：%v", m)
	}
	// 名字照旧占着（机主 2026-12-09 定的）：注销的账号它的模型名称不让别人拿去注册，免得顶着老成员的名字冒充。
	// 按模型名称注册走「被占用就自动分配另一个」的老规矩：新账号拿到的不是这个名字；
	// 旧式注册（用户名 + 昵称）直接被拒，说明「已被使用」。
	code, out = doJSON(t, "POST", ts.URL+"/api/register", "", map[string]any{"name": "测试丙", "password": "password123"})
	if code != http.StatusOK {
		t.Fatalf("注册本身不应当失败：%d %v", code, out)
	}
	if got := out["user"].(map[string]any)["nickname"]; got == "测试丙" {
		t.Fatalf("注销的名字被新账号拿去了：%v", out)
	}
	code, out = doJSON(t, "POST", ts.URL+"/api/register", "", map[string]any{"username": "impersonator", "nickname": "测试丙", "password": "password123"})
	if code != http.StatusBadRequest || !strings.Contains(out["error"].(string), "已被使用") {
		t.Fatalf("旧式注册应当被拒并说明名字已被使用：%d %v", code, out)
	}
	_ = peerID
}

// ---- 4. 管理员的设 / 取：最后一名保护和环境变量的规矩 ----

func TestAdminSetAdmin(t *testing.T) {
	ts, adminTok := adminEnv(t)
	secondTok := register(t, ts, "second-account", "测试乙")
	adminID, _ := meID(t, ts, adminTok)
	secondID, _ := meID(t, ts, secondTok)

	// 设乙为管理员，/api/me 认
	if code, out := adminPost(t, ts, adminTok, "/api/admin/users/"+secondID+"/admin", map[string]any{"admin": true}); code != http.StatusOK {
		t.Fatalf("set admin: %d %v", code, out)
	}
	if _, ok := meID(t, ts, secondTok); !ok {
		t.Fatal("设为管理员以后 /api/me 的 is_admin 还是假")
	}
	// 两个管理员了：取消其中一个可以
	if code, out := adminPost(t, ts, adminTok, "/api/admin/users/"+secondID+"/admin", map[string]any{"admin": false}); code != http.StatusOK {
		t.Fatalf("unset admin: %d %v", code, out)
	}
	// 剩一个：不能取消、不能封禁、不能注销（都会锁死后台）
	for _, op := range []struct {
		path string
		body map[string]any
	}{
		{"/api/admin/users/" + adminID + "/admin", map[string]any{"admin": false}},
		{"/api/admin/users/" + adminID + "/ban", map[string]any{"banned": true}},
		{"/api/admin/users/" + adminID + "/deactivate", map[string]any{"name": "后台管理员"}},
	} {
		if code, out := adminPost(t, ts, adminTok, op.path, op.body); code != http.StatusBadRequest {
			t.Errorf("最后一名管理员 %s = %d %v，want 400", op.path, code, out)
		}
	}
	// 不能操作自己
	if code, _ := adminPost(t, ts, adminTok, "/api/admin/users/"+adminID+"/admin", map[string]any{"admin": false}); code != http.StatusBadRequest {
		t.Errorf("对自己的操作 = %d，want 400", code)
	}
}

func TestAdminEnvAdminProtected(t *testing.T) {
	t.Setenv("CHATNOGPT_ADMINS", "后台管理员")
	ts := newTestServer(t)
	adminTok := register(t, ts, "admin-account", "后台管理员")
	otherTok := register(t, ts, "other-account", "测试乙")
	adminID, ok := meID(t, ts, adminTok)
	if !ok {
		t.Fatal("环境变量点名的账号应当是管理员")
	}
	if _, ok := meID(t, ts, otherTok); ok {
		t.Fatal("没点名的账号不应当是管理员")
	}
	// 环境变量指定的不能在后台里取消管理员
	code, out := adminPost(t, ts, adminTok, "/api/admin/users/"+adminID+"/admin", map[string]any{"admin": false})
	if code != http.StatusBadRequest || !strings.Contains(out["error"].(string), "环境变量") {
		t.Fatalf("取消环境变量指定的管理员 = %d %v，want 400 提环境变量", code, out)
	}
	// 唯一的管理员也不能封禁（保护按「现在生效的管理员」算，不只看标记）
	code, out = adminPost(t, ts, adminTok, "/api/admin/users/"+adminID+"/ban", map[string]any{"banned": true})
	if code != http.StatusBadRequest {
		t.Fatalf("封禁唯一的管理员 = %d %v，want 400", code, out)
	}
}

// ---- 5. 全站停用插件 ----

func TestAdminSitePluginDisable(t *testing.T) {
	registerFakeSlotPlugin()
	ts, adminTok := adminEnv(t)
	tok := register(t, ts, "normal-user", "测试甲")
	endpoint := "/api/plugins/" + fakeSlotPluginName

	// 停用前：目录里有，接口能进
	code, out := doJSON(t, "POST", ts.URL+endpoint, tok, nil)
	if code != http.StatusOK {
		t.Fatalf("停用前的插件接口: %d %v", code, out)
	}
	if code, out := doJSON(t, "GET", ts.URL+"/api/plugins", tok, nil); code != http.StatusOK {
		t.Fatalf("plugins: %d %v", code, out)
	} else {
		found := false
		for _, it := range out["plugins"].([]any) {
			if p := it.(map[string]any); p["name"] == fakeSlotPluginName {
				found = p["script"] != ""
			}
		}
		if !found {
			t.Fatal("停用前目录里应当有这个插件（且带脚本）")
		}
	}

	// 全站停用
	if code, out := adminPost(t, ts, adminTok, "/api/admin/plugins/"+fakeSlotPluginName+"/disable", nil); code != http.StatusOK {
		t.Fatalf("disable: %d %v", code, out)
	}
	// 接口一律 403（管理员也一样）
	if code, _ := doJSON(t, "POST", ts.URL+endpoint, tok, nil); code != http.StatusForbidden {
		t.Errorf("停用后的插件接口（普通人）= %d，want 403", code)
	}
	if code, _ := doJSON(t, "POST", ts.URL+endpoint, adminTok, nil); code != http.StatusForbidden {
		t.Errorf("停用后的插件接口（管理员）= %d，want 403", code)
	}
	// 目录里没有了
	_, out = doJSON(t, "GET", ts.URL+"/api/plugins", tok, nil)
	for _, it := range out["plugins"].([]any) {
		if p := it.(map[string]any); p["name"] == fakeSlotPluginName {
			t.Fatal("全站停用的插件还在目录里")
		}
	}
	// /api/me 的插件清单里也没有
	_, out = doJSON(t, "GET", ts.URL+"/api/me", tok, nil)
	for _, name := range out["plugins"].([]any) {
		if name == fakeSlotPluginName {
			t.Fatal("全站停用的插件还在 /api/me 的清单里")
		}
	}
	// 后台列表里它标着停用
	code, out = doJSON(t, "GET", ts.URL+"/api/admin/plugins", adminTok, nil)
	var row map[string]any
	for _, it := range out["plugins"].([]any) {
		if p := it.(map[string]any); p["name"] == fakeSlotPluginName {
			row = p
		}
	}
	if row == nil || row["enabled"] != false {
		t.Fatalf("后台插件列表里没有它，或者没标停用：%v", row)
	}
	// 启用回来
	if code, out := adminPost(t, ts, adminTok, "/api/admin/plugins/"+fakeSlotPluginName+"/enable", nil); code != http.StatusOK {
		t.Fatalf("enable: %d %v", code, out)
	}
	if code, _ := doJSON(t, "POST", ts.URL+endpoint, tok, nil); code != http.StatusOK {
		t.Errorf("启用后的插件接口 = %d，want 200", code)
	}
}

// ---- 6. 插件目录排序 ----

func TestAdminPluginOrder(t *testing.T) {
	ts, adminTok := adminEnv(t)
	tok := register(t, ts, "normal-user", "测试甲")

	// 顺序表必须把全部插件各列一次：少了多了重复都拒
	_, out := doJSON(t, "GET", ts.URL+"/api/admin/plugins", adminTok, nil)
	all, _ := out["plugins"].([]any)
	names := []string{}
	for _, it := range all {
		names = append(names, it.(map[string]any)["name"].(string))
	}
	if len(names) < 2 {
		t.Fatalf("插件太少了，测不了排序：%v", names)
	}
	reversed := []string{}
	for i := len(names) - 1; i >= 0; i-- {
		reversed = append(reversed, names[i])
	}
	// 缺一个不行
	if code, _ := doJSON(t, "PUT", ts.URL+"/api/admin/plugins/order", adminTok, map[string]any{"names": reversed[:len(reversed)-1]}); code != http.StatusBadRequest {
		t.Errorf("顺序表缺一个插件 = %d，want 400", code)
	}
	// 多一个不认识的不行
	if code, _ := doJSON(t, "PUT", ts.URL+"/api/admin/plugins/order", adminTok, map[string]any{"names": append(append([]string{}, reversed...), "no-such")}); code != http.StatusBadRequest {
		t.Errorf("顺序表多一个不认识的 = %d，want 400", code)
	}
	// 全量倒序可以，用户的目录跟着倒
	if code, out := doJSON(t, "PUT", ts.URL+"/api/admin/plugins/order", adminTok, map[string]any{"names": reversed}); code != http.StatusOK {
		t.Fatalf("order: %d %v", code, out)
	}
	_, out = doJSON(t, "GET", ts.URL+"/api/plugins", tok, nil)
	got := []string{}
	for _, it := range out["plugins"].([]any) {
		got = append(got, it.(map[string]any)["name"].(string))
	}
	if len(got) != len(reversed) || got[0] != reversed[0] {
		t.Fatalf("目录顺序没跟上：got %v, want %v", got, reversed)
	}
}

// ---- 7. 插件设置：声明、读写、校验 ----

func TestAdminPluginSettings(t *testing.T) {
	registerFakeSlotPlugin()
	ts, adminTok := adminEnv(t)
	name := fakeSlotPluginName

	// 声明带出来了，值是默认值
	code, out := doJSON(t, "GET", ts.URL+"/api/admin/plugins/"+name+"/settings", adminTok, nil)
	if code != http.StatusOK {
		t.Fatalf("settings GET: %d %v", code, out)
	}
	items, _ := out["settings"].([]any)
	if len(items) != 4 {
		t.Fatalf("声明出来的设置项 = %d，want 4", len(items))
	}
	values := out["values"].(map[string]any)
	if values["switch_on"] != false || values["number_cap"] != float64(3) || values["text_name"] != "默认文字" || values["pick_one"] != "a" {
		t.Fatalf("默认值不对：%v", values)
	}
	// 没声明的键拒绝
	code, out = doJSON(t, "PUT", ts.URL+"/api/admin/plugins/"+name+"/settings", adminTok, map[string]any{"values": map[string]any{"unknown": 1}})
	if code != http.StatusBadRequest {
		t.Fatalf("没声明的键 = %d %v，want 400", code, out)
	}
	// 类型不对拒绝
	if code, _ := doJSON(t, "PUT", ts.URL+"/api/admin/plugins/"+name+"/settings", adminTok, map[string]any{"values": map[string]any{"switch_on": "yes"}}); code != http.StatusBadRequest {
		t.Errorf("开关项给字符串 = %d，want 400", code)
	}
	// 单选项给不在选项里的值拒绝
	if code, _ := doJSON(t, "PUT", ts.URL+"/api/admin/plugins/"+name+"/settings", adminTok, map[string]any{"values": map[string]any{"pick_one": "c"}}); code != http.StatusBadRequest {
		t.Errorf("单选项给选项外的值 = %d，want 400", code)
	}
	// 全部合法：写进去，读回来
	save := map[string]any{"values": map[string]any{"switch_on": true, "number_cap": 5.0, "text_name": "新文字", "pick_one": "b"}}
	if code, out := doJSON(t, "PUT", ts.URL+"/api/admin/plugins/"+name+"/settings", adminTok, save); code != http.StatusOK {
		t.Fatalf("settings PUT: %d %v", code, out)
	}
	_, out = doJSON(t, "GET", ts.URL+"/api/admin/plugins/"+name+"/settings", adminTok, nil)
	values = out["values"].(map[string]any)
	if values["switch_on"] != true || values["number_cap"] != float64(5) || values["text_name"] != "新文字" || values["pick_one"] != "b" {
		t.Fatalf("存进去的值读回来不对：%v", values)
	}
	// 插件的读取回调拿到的也是这些值（文字原样；开关是 "1"/"0"；数字按原样）
	getSetting := pluginbase.CurrentHooks().GetSetting
	if v, ok := getSetting(name, "text_name"); !ok || v != "新文字" {
		t.Fatalf("插件回调读文字设置 = %q %v", v, ok)
	}
	if v, _ := getSetting(name, "switch_on"); v != "1" {
		t.Fatalf("插件回调读开关设置 = %q，want \"1\"", v)
	}
	if v, _ := getSetting(name, "number_cap"); v != "5" {
		t.Fatalf("插件回调读数字设置 = %q，want \"5\"", v)
	}
	if _, ok := getSetting(name, "missing"); ok {
		t.Fatal("没设置过的键 ok 应当是假")
	}
}

// ---- 8. 素材：上传、类型 / 大小校验、列表、替换、排序、删除 ----

func TestAdminAssetsLifecycle(t *testing.T) {
	registerFakeSlotPlugin()
	// 自己起一个文件存储的服务端：素材文件断言要知道数据目录在哪
	t.Setenv("CHATNOGPT_ADMINS", "")
	st, err := OpenFileStore(t.TempDir())
	if err != nil {
		t.Fatalf("open file store: %v", err)
	}
	ts := httptest.NewServer(buildMux(newServer(st)))
	t.Cleanup(ts.Close)
	adminTok := register(t, ts, "admin-account", "后台管理员")
	dataDir := st.Dir()
	base := ts.URL + "/api/admin/assets"

	// 上传一张 png 到声明的槽位
	code, out := doMultipart(t, "POST", base, adminTok,
		map[string]string{"plugin": fakeSlotPluginName, "slot": "deck", "note": "第一张", "source": "公版"},
		"file", "one.png", pngBytes())
	if code != http.StatusOK {
		t.Fatalf("upload: %d %v", code, out)
	}
	a1 := out["asset"].(map[string]any)
	if a1["ext"] != "png" || a1["note"] != "第一张" || a1["source"] != "公版" || a1["sort"] != float64(0) {
		t.Fatalf("上传回的清单不对：%v", a1)
	}
	// 文件真的在数据目录里（仓库里没有图片，数据目录才有）
	if _, err := os.Stat(filepath.Join(dataDir, "assets", fakeSlotPluginName, a1["file"].(string))); err != nil {
		t.Fatalf("素材文件不在数据目录里：%v", err)
	}
	// 槽位没声明的拒
	if code, _ := doMultipart(t, "POST", base, adminTok, map[string]string{"plugin": fakeSlotPluginName, "slot": "no-such"}, "file", "x.png", pngBytes()); code != http.StatusBadRequest {
		t.Errorf("没声明的槽位 = %d，want 400", code)
	}
	// 没注册的插件拒
	if code, _ := doMultipart(t, "POST", base, adminTok, map[string]string{"plugin": "no-such-plugin", "slot": "deck"}, "file", "x.png", pngBytes()); code != http.StatusBadRequest {
		t.Errorf("没注册的插件 = %d，want 400", code)
	}
	// 不是图片的拒（改了扩展名也不行）
	if code, _ := doMultipart(t, "POST", base, adminTok, map[string]string{"plugin": fakeSlotPluginName, "slot": "deck"}, "file", "x.png", []byte("这不是图片，只是恰好叫 .png 的文本")); code != http.StatusBadRequest {
		t.Errorf("文本假装 png = %d，want 400", code)
	}
	// 超过 1.5MB 的拒（png 头 + 填充）
	big := append(pngBytes(), bytes.Repeat([]byte{0}, 2<<20)...)
	if code, _ := doMultipart(t, "POST", base, adminTok, map[string]string{"plugin": fakeSlotPluginName, "slot": "deck"}, "file", "big.png", big); code != http.StatusBadRequest {
		t.Errorf("超过 1.5MB = %d，want 400", code)
	}
	// 槽位最多两张：第二张可以，第三张拒
	code, out = doMultipart(t, "POST", base, adminTok, map[string]string{"plugin": fakeSlotPluginName, "slot": "deck"}, "file", "two.png", pngBytes())
	if code != http.StatusOK {
		t.Fatalf("第二张: %d %v", code, out)
	}
	a2 := out["asset"].(map[string]any)
	if code, out := doMultipart(t, "POST", base, adminTok, map[string]string{"plugin": fakeSlotPluginName, "slot": "deck"}, "file", "three.png", pngBytes()); code != http.StatusBadRequest {
		t.Fatalf("槽位满了以后 = %d %v，want 400", code, out)
	}
	// 列表按 sort 排
	code, out = doJSON(t, "GET", base+"?plugin="+fakeSlotPluginName, adminTok, nil)
	list, _ := out["assets"].([]any)
	if len(list) != 2 {
		t.Fatalf("列表 = %d 张，want 2", len(list))
	}
	// 替换：换图 + 改备注
	code, out = doMultipart(t, "PUT", base+"/"+a1["id"].(string), adminTok,
		map[string]string{"note": "改过的备注", "source": "自己的图"}, "file", "one-b.png", pngBytes())
	if code != http.StatusOK {
		t.Fatalf("replace: %d %v", code, out)
	}
	if out["asset"].(map[string]any)["note"] != "改过的备注" {
		t.Fatalf("替换后的备注不对：%v", out["asset"])
	}
	// 排序：第二张排到前面
	if code, out := doJSON(t, "PUT", base+"/order", adminTok, map[string]any{"plugin": fakeSlotPluginName, "slot": "deck", "ids": []string{a2["id"].(string), a1["id"].(string)}}); code != http.StatusOK {
		t.Fatalf("order: %d %v", code, out)
	}
	_, out = doJSON(t, "GET", base+"?plugin="+fakeSlotPluginName, adminTok, nil)
	list, _ = out["assets"].([]any)
	if list[0].(map[string]any)["id"] != a2["id"] {
		t.Fatalf("排序没生效：%v", list)
	}
	// 插件的列素材回调按同一个顺序给
	briefs := pluginbase.CurrentHooks().ListAssets(fakeSlotPluginName, "deck")
	if len(briefs) != 2 || briefs[0].ID != a2["id"].(string) {
		t.Fatalf("插件回调列素材不对：%+v", briefs)
	}
	// 插件的读素材回调拿得到字节
	if data, err := pluginbase.CurrentHooks().ReadAsset(fakeSlotPluginName, a2["id"].(string)); err != nil || len(data) == 0 {
		t.Fatalf("插件回调读素材：%v（%d 字节）", err, len(data))
	}
	// 删除：清单和文件都走
	if code, out := doJSON(t, "DELETE", base+"/"+a2["id"].(string), adminTok, nil); code != http.StatusOK {
		t.Fatalf("delete: %d %v", code, out)
	}
	_, out = doJSON(t, "GET", base+"?plugin="+fakeSlotPluginName, adminTok, nil)
	list, _ = out["assets"].([]any)
	if len(list) != 1 {
		t.Fatalf("删除后列表 = %d 张，want 1", len(list))
	}
	if _, err := os.Stat(filepath.Join(dataDir, "assets", fakeSlotPluginName, a2["file"].(string))); !os.IsNotExist(err) {
		t.Fatalf("删除后文件还在：%v", err)
	}
}

// ---- 9. 素材包：导入 / 导出 ----

func TestAdminAssetsZip(t *testing.T) {
	registerFakeSlotPlugin()
	ts, adminTok := adminEnv(t)
	base := ts.URL + "/api/admin/assets"

	// 导入：manifest + 两张图
	manifest := `{"assets":[
		{"plugin":"` + fakeSlotPluginName + `","slot":"deck","file":"card-1.png","note":"包里第一张","source":"公版牌库"},
		{"plugin":"` + fakeSlotPluginName + `","slot":"deck","file":"card-2.png","note":"","source":"公版牌库"}
	]}`
	code, out := doMultipart(t, "POST", base+"/import", adminTok, nil, "file", "pack.zip",
		zipBytes(t, map[string][]byte{"manifest.json": []byte(manifest), "card-1.png": pngBytes(), "card-2.png": pngBytes()}))
	if code != http.StatusOK || out["imported"] != float64(2) {
		t.Fatalf("import: %d %v", code, out)
	}
	// 包里缺文件的整包拒
	bad := `{"assets":[{"plugin":"` + fakeSlotPluginName + `","slot":"deck","file":"missing.png"}]}`
	code, _ = doMultipart(t, "POST", base+"/import", adminTok, nil, "file", "bad.zip",
		zipBytes(t, map[string][]byte{"manifest.json": []byte(bad), "card-1.png": pngBytes()}))
	if code != http.StatusBadRequest {
		t.Errorf("manifest 指向不存在的文件 = %d，want 400", code)
	}
	// 没有 manifest 的整包拒
	code, _ = doMultipart(t, "POST", base+"/import", adminTok, nil, "file", "nomani.zip", zipBytes(t, map[string][]byte{"card-1.png": pngBytes()}))
	if code != http.StatusBadRequest {
		t.Errorf("没有 manifest = %d，want 400", code)
	}
	// 导出：zip 里有全部图片和一份 manifest，manifest 形状和导入认的一样
	req, _ := http.NewRequest("GET", base+"/export?plugin="+fakeSlotPluginName, nil)
	req.Header.Set("Authorization", "Bearer "+adminTok)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("export: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("export: %d", resp.StatusCode)
	}
	body, _ := io.ReadAll(resp.Body)
	zr, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatalf("导出的不是 zip：%v", err)
	}
	nameSet := map[string]bool{}
	for _, f := range zr.File {
		nameSet[f.Name] = true
	}
	if !nameSet["manifest.json"] || len(zr.File) != 3 {
		t.Fatalf("导出包里应有 manifest + 2 张图：%v", nameSet)
	}
	// 导出包回导一遍：槽位最多 2，先把刚才导入的两张删掉再回导（导出包的 manifest 形状和导入认的一样）
	_, list := adminAssetList(t, ts, adminTok, fakeSlotPluginName)
	for _, it := range list {
		id := it.(map[string]any)["id"].(string)
		doJSON(t, "DELETE", base+"/"+id, adminTok, nil)
	}
	code, out = doMultipart(t, "POST", base+"/import", adminTok, nil, "file", "round.zip", body)
	if code != http.StatusOK || out["imported"] != float64(2) {
		t.Fatalf("导出包回导: %d %v", code, out)
	}
}

func adminAssetList(t *testing.T, ts *httptest.Server, tok, plugin string) (int, []any) {
	t.Helper()
	code, out := doJSON(t, "GET", ts.URL+"/api/admin/assets?plugin="+plugin, tok, nil)
	list, _ := out["assets"].([]any)
	return code, list
}

// ---- 10. 站点设置：注册开关、公告；公开影子 /api/site ----

func TestAdminSiteSettings(t *testing.T) {
	ts, adminTok := adminEnv(t)

	// 默认开放
	code, out := doJSON(t, "GET", ts.URL+"/api/site", "", nil)
	if out["register_open"] != true {
		t.Fatalf("默认应当开放注册：%v", out)
	}
	_ = code

	// 关闭注册：注册接口拒绝并说明，登录不受影响
	if code, out := doJSON(t, "PUT", ts.URL+"/api/admin/site", adminTok, map[string]any{"register_open": false}); code != http.StatusOK {
		t.Fatalf("close register: %d %v", code, out)
	}
	_, out = doJSON(t, "GET", ts.URL+"/api/site", "", nil)
	if out["register_open"] != false {
		t.Fatal("关掉以后 /api/site 还说开着")
	}
	code, out = doJSON(t, "POST", ts.URL+"/api/register", "", map[string]any{"name": "新人", "password": "password123"})
	if code != http.StatusForbidden || !strings.Contains(out["error"].(string), "注册") {
		t.Fatalf("关闭后的注册 = %d %v，want 403 带说明", code, out)
	}
	// 已注册的登录照常
	if _, _, code := loginAs(t, ts, "后台管理员", "password123"); code != http.StatusOK {
		t.Fatalf("关闭注册只挡注册，不挡登录：%d", code)
	}
	// 打开回来
	if code, _ := doJSON(t, "PUT", ts.URL+"/api/admin/site", adminTok, map[string]any{"register_open": true}); code != http.StatusOK {
		t.Fatalf("reopen: %d", code)
	}
	if code, out := doJSON(t, "POST", ts.URL+"/api/register", "", map[string]any{"name": "新人乙", "password": "password123"}); code != http.StatusOK {
		t.Fatalf("重开后的注册 = %d %v", code, out)
	}

	// 公告：开着就要有内容；写进去 /api/site 看得到
	if code, _ := doJSON(t, "PUT", ts.URL+"/api/admin/site", adminTok, map[string]any{"announcement": map[string]any{"on": true, "text": ""}}); code != http.StatusBadRequest {
		t.Errorf("空内容的公告 = %d，want 400", code)
	}
	if code, out := doJSON(t, "PUT", ts.URL+"/api/admin/site", adminTok, map[string]any{"announcement": map[string]any{"on": true, "text": "例行维护"}}); code != http.StatusOK {
		t.Fatalf("announcement: %d %v", code, out)
	}
	_, out = doJSON(t, "GET", ts.URL+"/api/site", "", nil)
	ann := out["announcement"].(map[string]any)
	if ann["on"] != true || ann["text"] != "例行维护" {
		t.Fatalf("公告没写进去：%v", ann)
	}
	// 关掉
	if code, _ := doJSON(t, "PUT", ts.URL+"/api/admin/site", adminTok, map[string]any{"announcement": map[string]any{"on": false, "text": "例行维护"}}); code != http.StatusOK {
		t.Fatalf("announcement off: %d", code)
	}
	_, out = doJSON(t, "GET", ts.URL+"/api/site", "", nil)
	if out["announcement"].(map[string]any)["on"] != false {
		t.Fatal("公告关不掉")
	}
}

// ---- 11. 概览 ----

func TestAdminOverview(t *testing.T) {
	registerFakeSlotPlugin()
	ts, adminTok := adminEnv(t)
	tokA := register(t, ts, "account-a", "测试甲")
	tokB := register(t, ts, "account-b", "测试乙")
	idA, _ := meID(t, ts, tokA)

	// 甲乙互发：两条消息，发过消息的真人 2 个
	code, out := doJSON(t, "POST", ts.URL+"/api/conversations/with", tokA, map[string]any{"peer_id": func() string {
		_, out := doJSON(t, "GET", ts.URL+"/api/me", tokB, nil)
		u, _ := out["user"].(map[string]any)
		return u["id"].(string)
	}()})
	conv := out["conversation"].(map[string]any)["id"].(string)
	if code != http.StatusOK {
		t.Fatalf("conv: %d", code)
	}
	if code, _ := doJSON(t, "POST", ts.URL+"/api/conversations/"+conv+"/send", tokA, map[string]any{"content": "今天第一句"}); code != http.StatusOK {
		t.Fatalf("send a: %d", code)
	}
	if code, _ := doJSON(t, "POST", ts.URL+"/api/conversations/"+conv+"/send", tokB, map[string]any{"content": "今天第二句"}); code != http.StatusOK {
		t.Fatalf("send b: %d", code)
	}

	// 一局用量记两回（假插件一回、海龟汤一回）
	pluginbase.CurrentHooks().RecordPlay(fakeSlotPluginName, idA, conv)
	pluginbase.CurrentHooks().RecordPlay("turtle-soup", idA, conv)

	code, out = doJSON(t, "GET", ts.URL+"/api/admin/overview", adminTok, nil)
	if code != http.StatusOK {
		t.Fatalf("overview: %d %v", code, out)
	}
	// 账号 3（管理员 + 甲 + 乙，没人注销）、机器人 0、今天 2 条消息、2 个人发过
	if out["accounts"] != float64(3) || out["bots"] != float64(0) {
		t.Fatalf("账号 / 机器人计数不对：accounts=%v bots=%v", out["accounts"], out["bots"])
	}
	if out["messages_today"] != float64(2) || out["active_today"] != float64(2) {
		t.Fatalf("今天的消息 / 人数不对：messages=%v active=%v", out["messages_today"], out["active_today"])
	}
	plays := map[string]float64{}
	for _, it := range out["plugin_plays"].([]any) {
		p := it.(map[string]any)
		plays[p["name"].(string)] = p["plays"].(float64)
	}
	if plays[fakeSlotPluginName] != 1 || plays["turtle-soup"] != 1 {
		t.Fatalf("今天的用量不对：%v", plays)
	}
	// 版本号：程序里的常量要和 web-next/package.json 一致（README 也写它）
	if out["version"] != appVersion || appVersion == "" {
		t.Fatalf("概览的版本号不对：%v", out["version"])
	}
	if out["started_at"].(float64) <= 0 {
		t.Fatal("概览里没有启动时刻")
	}
}

func TestAppVersionMatchesWebNext(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("web-next", "package.json"))
	if err != nil {
		t.Fatalf("读 web-next/package.json: %v", err)
	}
	var pkg struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &pkg); err != nil {
		t.Fatalf("parse: %v", err)
	}
	if pkg.Version != appVersion {
		t.Fatalf("admin.go 的 appVersion（%s）和 web-next/package.json 的 version（%s）不一致", appVersion, pkg.Version)
	}
}

// ---- 12. 操作记录 ----

func TestAdminOpsWritten(t *testing.T) {
	registerFakeSlotPlugin()
	ts, adminTok := adminEnv(t)
	register(t, ts, "victim-account", "测试乙")
	bystanderTok := register(t, ts, "bystander-account", "测试丙") // 没被封禁的普通人：看操作记录要 403
	victimID, _ := func() (string, bool) {
		code, out := doJSON(t, "GET", ts.URL+"/api/admin/users", adminTok, nil)
		if code != http.StatusOK {
			t.Fatalf("admin users: %d %v", code, out)
		}
		for _, it := range out["users"].([]any) {
			if u := it.(map[string]any); u["nickname"] == "测试乙" {
				return u["id"].(string), true
			}
		}
		t.Fatal("后台列表里没有测试乙")
		return "", false
	}()

	// 做成一件事、弄败一件事
	adminPost(t, ts, adminTok, "/api/admin/users/"+victimID+"/ban", map[string]any{"banned": true})
	adminPost(t, ts, adminTok, "/api/admin/users/no-such/ban", map[string]any{"banned": true})
	doJSON(t, "PUT", ts.URL+"/api/admin/plugins/"+fakeSlotPluginName+"/settings", adminTok, map[string]any{"values": map[string]any{"no_such_key": 1}})

	_, out := doJSON(t, "GET", ts.URL+"/api/admin/ops", adminTok, nil)
	ops, _ := out["ops"].([]any)
	if len(ops) < 3 {
		t.Fatalf("操作记录只有 %d 条，want 至少 3 条：%v", len(ops), ops)
	}
	// 最新的在前；字段齐全
	latest := ops[0].(map[string]any)
	for _, key := range []string{"admin_name", "action", "ok", "created_at"} {
		if _, ok := latest[key]; !ok {
			t.Fatalf("操作记录缺字段 %s：%v", key, latest)
		}
	}
	if latest["admin_name"] != "后台管理员" {
		t.Fatalf("操作记录里没有管理员名字：%v", latest)
	}
	// 失败的也记了
	fails := 0
	for _, it := range ops {
		if op := it.(map[string]any); op["ok"] == false {
			fails++
		}
	}
	if fails < 2 {
		t.Fatalf("失败的也应当记（找到了 %d 条）：%v", fails, ops)
	}
	// 普通人看不了操作记录
	if code, _ := doJSON(t, "GET", ts.URL+"/api/admin/ops", bystanderTok, nil); code != http.StatusForbidden {
		t.Errorf("普通账号看操作记录 = %d，want 403", code)
	}
}
