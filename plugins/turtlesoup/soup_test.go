package turtlesoup

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// newTestPlugin 文件模式的插件。hostU 是测试里用到的两个群（convH、convR）的成员（模拟基座注入的成员查询）。
func newTestPlugin(t *testing.T) (*Plugin, string) {
	t.Helper()
	dir := t.TempDir()
	return New(Config{Dir: dir, Members: func(convID, userID string) error {
		if (convID == "convH" || convID == "convR") && userID == "hostU" {
			return nil
		}
		return errors.New("不是这个群的成员")
	}}), dir
}

// newTestServer 把插件挂到测试服务上：请求头 X-User 就是调用者（模拟基座门禁注入的身份）
func newTestServer(t *testing.T, p *Plugin) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	gate := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			next(w, r.WithContext(WithUser(r.Context(), r.Header.Get("X-User"))))
		}
	}
	p.Mount(mux, gate)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

// soupDo 发一个请求，返回状态码和正文
func soupDo(t *testing.T, srv *httptest.Server, method, path, user, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-User", user)
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: 请求没拿到响应（处理里 panic 会把连接断掉）: %v", method, path, err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

// 成员校验：不是这个群成员的人登记不了房间，也看不了、开不了、结束不了这个房间的对局；
// 故事本库不带会话，照常可用
func TestHTTPRoomMembership(t *testing.T) {
	p, _ := newTestPlugin(t)
	srv := newTestServer(t, p)
	story := seedStories()[0].ID

	// 故事本库不带会话：谁都能读
	if s, body := soupDo(t, srv, http.MethodGet, Prefix+"/stories", "guest", ""); s != 200 || !strings.Contains(body, `"system":true`) {
		t.Fatalf("群外的人读故事本列表 = %d %s", s, body)
	}
	// 针对一个房间的全部接口
	callsOn := func(conv string) []struct{ m, p, body string } {
		return []struct{ m, p, body string }{
			{http.MethodPost, Prefix + "/rooms", `{"conv_id":"` + conv + `"}`},
			{http.MethodPut, Prefix + "/rooms", `{"conv_id":"` + conv + `"}`},
			{http.MethodGet, Prefix + "/games?conv_id=" + conv, ""},
			{http.MethodPost, Prefix + "/games", `{"conv_id":"` + conv + `","story_id":"` + story + `"}`},
			{http.MethodPost, Prefix + "/games/" + conv + "/end", "{}"},
		}
	}
	rejected := func(who, conv, what string) {
		t.Helper()
		for _, c := range callsOn(conv) {
			if s, body := soupDo(t, srv, c.m, c.p, who, c.body); s != http.StatusForbidden || !strings.Contains(body, "无权访问该群聊") {
				t.Fatalf("%s：%s %s = %d %s，应为 403", what, c.m, c.p, s, body)
			}
		}
	}
	rejected("guest", "convH", "不在群里的人")
	rejected("hostU", "nope", "会话不存在")
	if p.IsSoupRoom("convH") {
		t.Fatal("被拒的请求把 convH 登记成了海龟汤房间")
	}

	// 群成员照常可用
	if s, body := soupDo(t, srv, http.MethodPost, Prefix+"/rooms", "hostU", `{"conv_id":"convH"}`); s != 200 {
		t.Fatalf("成员登记房间 = %d %s", s, body)
	}
	if s, body := soupDo(t, srv, http.MethodGet, Prefix+"/games?conv_id=convH", "hostU", ""); s != 200 || !strings.Contains(body, `"soup":true`) || !strings.Contains(body, `"game":null`) {
		t.Fatalf("成员看房间 = %d %s", s, body)
	}
	if s, body := soupDo(t, srv, http.MethodPost, Prefix+"/games", "hostU", `{"conv_id":"convH","story_id":"`+story+`"}`); s != 200 {
		t.Fatalf("成员开局 = %d %s", s, body)
	}
	if s, body := soupDo(t, srv, http.MethodPost, Prefix+"/games/convH/end", "hostU", "{}"); s != 200 {
		t.Fatalf("成员结束 = %d %s", s, body)
	}

	// 基座没有注入 Members：带会话的接口一律拒绝
	bare := newTestServer(t, New(Config{Dir: t.TempDir()}))
	if s, _ := soupDo(t, bare, http.MethodGet, Prefix+"/games?conv_id=convH", "hostU", ""); s != http.StatusForbidden {
		t.Fatalf("没有注入 Members 时的查看 = %d, want 403", s)
	}
	if s, _ := soupDo(t, bare, http.MethodPost, Prefix+"/rooms", "hostU", `{"conv_id":"convH"}`); s != http.StatusForbidden {
		t.Fatalf("没有注入 Members 时的登记 = %d, want 403", s)
	}
}

// 文件模式：内置故事播种 + 谜面列表永不含谜底
func TestFileSeedsAndNoAnswerLeak(t *testing.T) {
	p, dir := newTestPlugin(t)
	stories, err := p.listStories("userA")
	if err != nil {
		t.Fatalf("listStories: %v", err)
	}
	if len(stories) < 6 {
		t.Fatalf("seed stories = %d, want >= 6", len(stories))
	}
	for _, s := range stories {
		if s.Answer != "" {
			t.Fatalf("listStories leaked answer for %s", s.ID)
		}
		if s.OwnerID != "" {
			t.Fatalf("seed story owner = %q, want system", s.OwnerID)
		}
	}
	// 首次写入（上传故事本）后，种子随文件落盘
	if _, err := p.createStory("userA", "落盘测试谜面，长度足够通过校验。", "落盘测试谜底"); err != nil {
		t.Fatalf("createStory: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "plugins", "turtle-soup.json")); err != nil {
		t.Fatalf("plugin json missing: %v", err)
	}
	// 重新加载实例（模拟重启），种子仍在
	p2 := New(Config{Dir: dir})
	stories2, err := p2.listStories("userB")
	if err != nil {
		t.Fatalf("reload listStories: %v", err)
	}
	if len(stories2) < 6 {
		t.Fatalf("after reload seeds = %d, want >= 6", len(stories2))
	}
}

// 上传/删除故事本与归属校验
func TestUploadAndDeleteStory(t *testing.T) {
	p, _ := newTestPlugin(t)
	s, err := p.createStory("userA", "一个测试谜面，足够长来通过校验。", "一个测试谜底")
	if err != nil {
		t.Fatalf("createStory: %v", err)
	}
	// 非所有者删除 → errStoryNotFound
	if err := p.deleteStory(s.ID, "userB"); err != errStoryNotFound {
		t.Fatalf("delete by non-owner = %v, want errStoryNotFound", err)
	}
	// 所有者删除成功
	if err := p.deleteStory(s.ID, "userA"); err != nil {
		t.Fatalf("delete by owner: %v", err)
	}
}

// 游戏生命周期：开局→非主持人不可见谜底→主持人可见→结束后全员可见
func TestGameLifecycleAnswerVisibility(t *testing.T) {
	p, _ := newTestPlugin(t)
	stories, _ := p.listStories("userA")
	host, player := "hostU", "playerU"

	g, err := p.createGame("convX", stories[0].ID, host)
	if err != nil {
		t.Fatalf("createGame: %v", err)
	}
	if g.Phase != phasePlaying || !g.IsHost || g.Answer == "" {
		t.Fatalf("createGame view wrong: %+v", g)
	}
	// 非主持人视图：谜底隐藏
	v, err := p.gameFor("convX", player)
	if err != nil {
		t.Fatalf("gameFor player: %v", err)
	}
	if v.Answer != "" || v.IsHost {
		t.Fatalf("player view must hide answer: %+v", v)
	}
	// 非主持人结束游戏 → 拒绝
	if _, err := p.endGame("convX", player); err != errNotHost {
		t.Fatalf("player endGame = %v, want errNotHost", err)
	}
	// 主持人结束 → 全员可见
	e, err := p.endGame("convX", host)
	if err != nil {
		t.Fatalf("endGame: %v", err)
	}
	if e.Phase != phaseEnded {
		t.Fatalf("phase = %d, want ended", e.Phase)
	}
	v2, err := p.gameFor("convX", player)
	if err != nil {
		t.Fatalf("gameFor after end: %v", err)
	}
	if v2.Answer == "" || v2.Phase != phaseEnded {
		t.Fatalf("answer must be public after end: %+v", v2)
	}
	// 未开局房间 → errGameNotFound
	if _, err := p.gameFor("convNone", player); err != errGameNotFound {
		t.Fatalf("empty room = %v, want errGameNotFound", err)
	}
}

// 重复开局覆盖为进行中（换故事本重开）
func TestRecreateGameResetsPhase(t *testing.T) {
	p, _ := newTestPlugin(t)
	stories, _ := p.listStories("hostU")
	if _, err := p.createGame("convY", stories[0].ID, "hostU"); err != nil {
		t.Fatalf("createGame1: %v", err)
	}
	if _, err := p.endGame("convY", "hostU"); err != nil {
		t.Fatalf("endGame: %v", err)
	}
	g2, err := p.createGame("convY", stories[1].ID, "hostU")
	if err != nil {
		t.Fatalf("createGame2: %v", err)
	}
	if g2.Phase != phasePlaying || g2.StoryID != stories[1].ID {
		t.Fatalf("recreate wrong: %+v", g2)
	}
}

// HTTP 全链路：门禁透传 + 谜底不泄露 + 端点行为
func TestHTTPFlow(t *testing.T) {
	p, _ := newTestPlugin(t)
	mux := http.NewServeMux()
	gate := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			next(w, r.WithContext(WithUser(r.Context(), "hostU")))
		}
	}
	p.Register(mux, Prefix, gate)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	// stories 列表 JSON 不得包含 answer 字段值
	resp, err := http.Get(srv.URL + Prefix + "/stories")
	if err != nil {
		t.Fatalf("GET stories: %v", err)
	}
	defer resp.Body.Close()
	var listResp struct {
		Stories []struct {
			ID     string `json:"id"`
			Riddle string `json:"riddle"`
			System bool   `json:"system"`
			Mine   bool   `json:"mine"`
		} `json:"stories"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&listResp); err != nil {
		t.Fatalf("decode stories: %v", err)
	}
	if len(listResp.Stories) == 0 {
		t.Fatal("no seeded stories via HTTP")
	}
	for _, s := range listResp.Stories {
		if !s.System {
			t.Fatalf("seed story not marked system: %+v", s)
		}
	}

	// 上传故事本
	body := `{"riddle":"HTTP 测试谜面，长度足够通过校验。","answer":"HTTP 测试谜底"}`
	r2, err := http.Post(srv.URL+Prefix+"/stories", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatalf("POST stories: %v", err)
	}
	r2.Body.Close()
	if r2.StatusCode != 200 {
		t.Fatalf("POST stories status = %d", r2.StatusCode)
	}

	// 开局
	gbody := `{"conv_id":"convH","story_id":"` + listResp.Stories[0].ID + `"}`
	r3, err := http.Post(srv.URL+Prefix+"/games", "application/json", strings.NewReader(gbody))
	if err != nil {
		t.Fatalf("POST games: %v", err)
	}
	defer r3.Body.Close()
	if r3.StatusCode != 200 {
		t.Fatalf("POST games status = %d", r3.StatusCode)
	}
	var gameResp struct {
		Game Game `json:"game"`
	}
	if err := json.NewDecoder(r3.Body).Decode(&gameResp); err != nil {
		t.Fatalf("decode game: %v", err)
	}
	if gameResp.Game.Answer == "" || !gameResp.Game.IsHost {
		t.Fatalf("host game view wrong: %+v", gameResp.Game)
	}

	// 结束
	r4, err := http.Post(srv.URL+Prefix+"/games/convH/end", "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("POST end: %v", err)
	}
	defer r4.Body.Close()
	if r4.StatusCode != 200 {
		t.Fatalf("POST end status = %d", r4.StatusCode)
	}

	// 成员看一个还没有对局的房间：返回 game:null（不是成员的房间是 403，见 TestHTTPRoomMembership）
	r5, err := http.Get(srv.URL + Prefix + "/games?conv_id=convR")
	if err != nil {
		t.Fatalf("GET games: %v", err)
	}
	defer r5.Body.Close()
	var nullResp struct {
		Game *Game `json:"game"`
	}
	if err := json.NewDecoder(r5.Body).Decode(&nullResp); err != nil {
		t.Fatalf("decode null game: %v", err)
	}
	if nullResp.Game != nil {
		t.Fatalf("empty room should return null game: %+v", nullResp.Game)
	}
}

// 文件模式、全新的数据目录（插件 JSON 还没落盘）：建群时登记房间不能崩，
// 登记结果要落盘，重新加载实例后还在
func TestFileRegisterRoomOnFreshDir(t *testing.T) {
	p, dir := newTestPlugin(t)
	if _, err := os.Stat(filepath.Join(dir, "plugins", "turtle-soup.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("fresh dir should have no plugin json yet, err = %v", err)
	}
	mux := http.NewServeMux()
	gate := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			next(w, r.WithContext(WithUser(r.Context(), "hostU")))
		}
	}
	p.Mount(mux, gate)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	for _, method := range []string{http.MethodPost, http.MethodPut} {
		req, _ := http.NewRequest(method, srv.URL+Prefix+"/rooms", strings.NewReader(`{"conv_id":"convR"}`))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s rooms: request failed (handler crashed?): %v", method, err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Fatalf("%s rooms status = %d body=%s", method, resp.StatusCode, body)
		}
	}
	if !p.IsSoupRoom("convR") {
		t.Fatal("room not registered after POST /rooms")
	}
	if _, err := os.Stat(filepath.Join(dir, "plugins", "turtle-soup.json")); err != nil {
		t.Fatalf("plugin json missing after registering: %v", err)
	}
	// 重新加载实例（模拟重启）：登记还在，未登记的房间仍然不是海龟汤房间
	p2 := New(Config{Dir: dir})
	if !p2.IsSoupRoom("convR") {
		t.Fatal("room registration lost after reload")
	}
	if p2.IsSoupRoom("convOther") {
		t.Fatal("unregistered room reported as soup room")
	}
	// 落盘时另外两张表还在，之后上传故事本 / 开局不受影响
	if _, err := p2.createStory("userA", "登记房间之后上传的谜面，长度足够。", "登记房间之后的谜底"); err != nil {
		t.Fatalf("createStory after room registration: %v", err)
	}
	if _, err := p2.createGame("convR", seedStories()[0].ID, "hostU"); err != nil {
		t.Fatalf("createGame after room registration: %v", err)
	}
	if !p2.IsSoupRoom("convR") {
		t.Fatal("room registration lost after writing stories / games")
	}
}

// 空的 conv_id 不能登记
func TestRegisterRoomRejectsEmptyConv(t *testing.T) {
	p, _ := newTestPlugin(t)
	mux := http.NewServeMux()
	gate := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			next(w, r.WithContext(WithUser(r.Context(), "hostU")))
		}
	}
	p.Mount(mux, gate)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	resp, err := http.Post(srv.URL+Prefix+"/rooms", "application/json", strings.NewReader(`{"conv_id":"  "}`))
	if err != nil {
		t.Fatalf("POST rooms: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("blank conv_id status = %d, want 400", resp.StatusCode)
	}
	if p.IsSoupRoom("") {
		t.Fatal("blank conv_id must not be registered")
	}
}

// context 身份注入检查
func TestWithUser(t *testing.T) {
	ctx := WithUser(context.Background(), "u1")
	if got := userIDFrom(ctx); got != "u1" {
		t.Fatalf("userIDFrom = %q", got)
	}
	if userIDFrom(context.Background()) != "" {
		t.Fatal("empty ctx should yield empty user")
	}
}
