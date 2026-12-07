package dixit

import (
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

// HTTP 全链路：把插件挂到一个测试服务上，三个人从建房、开局、讲者出牌、成员出牌、
// 投票，玩到结算和下一轮。请求头 X-User 就是调用者（模拟基座门禁注入的身份）；
// disabled 模拟用户停用了这个插件。

// 测试用的成员目录：模拟基座注入的 Members 回调（会话不存在、不是群聊、调用者不是成员都返回错误）
type dxRoom struct {
	kind    int
	members []Member
}

func dxFakeMembers(convs map[string]dxRoom) func(convID, userID string) ([]Member, error) {
	return func(convID, userID string) ([]Member, error) {
		room, ok := convs[convID]
		if !ok || room.kind != 1 {
			return nil, errors.New("not a group")
		}
		for _, m := range room.members {
			if m.ID == userID {
				return room.members, nil
			}
		}
		return nil, errors.New("not a member")
	}
}

var dxRooms = map[string]dxRoom{
	// cv1：七个真人成员（u4–u7 用来试人数上限）、一个在群里观战的人（s1）、一个机器人
	"cv1": {kind: 1, members: []Member{
		{ID: "u1", Nickname: "甲"}, {ID: "u2", Nickname: "乙"}, {ID: "u3", Nickname: "丙"},
		{ID: "u4", Nickname: "丁"}, {ID: "u5", Nickname: "戊"}, {ID: "u6", Nickname: "己"}, {ID: "u7", Nickname: "庚"},
		{ID: "s1", Nickname: "路人"}, {ID: "bot", Nickname: "小助手", IsBot: true},
	}},
	"cv9": {kind: 1, members: []Member{{ID: "u1", Nickname: "甲"}, {ID: "u2", Nickname: "乙"}}},
	// priv：u1 的一段私聊
	"priv": {kind: 0, members: []Member{{ID: "u1", Nickname: "甲"}}},
}

// dxTestPlugin 一个带成员目录的插件（文件存储，目录 dir）
func dxTestPlugin(dir string) *Plugin {
	return New(Config{Dir: dir, Members: dxFakeMembers(dxRooms)})
}

type dxResp struct {
	status int
	body   map[string]any
	raw    string
}

func newDixitTestServer(t *testing.T, p *Plugin, disabled bool) *httptest.Server {
	t.Helper()
	gate := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			user := r.Header.Get("X-User")
			if user == "" {
				http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
				return
			}
			if disabled {
				http.Error(w, `{"error":"插件未启用"}`, http.StatusForbidden)
				return
			}
			next(w, r.WithContext(WithUser(r.Context(), user)))
		}
	}
	mux := http.NewServeMux()
	p.Mount(mux, gate)
	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	return ts
}

func dxDo(t *testing.T, ts *httptest.Server, method, path, user, body string) dxResp {
	t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, ts.URL+path, rd)
	if err != nil {
		t.Fatal(err)
	}
	if user != "" {
		req.Header.Set("X-User", user)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("%s %s: 请求没拿到响应（处理里 panic 会把连接断掉）: %v", method, path, err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	out := dxResp{status: res.StatusCode, raw: string(b)}
	_ = json.Unmarshal(b, &out.body)
	return out
}

// dxGame 取返回里的 game；不是 200 或者没有 game 时直接判失败。
func dxGame(t *testing.T, r dxResp) map[string]any {
	t.Helper()
	if r.status != 200 {
		t.Fatalf("status = %d body=%s", r.status, r.raw)
	}
	g, _ := r.body["game"].(map[string]any)
	if g == nil {
		t.Fatalf("返回里没有 game: %s", r.raw)
	}
	return g
}

// dxWantErr 断言这是一条按基座约定回的错误：状态码对、正文是 JSON 的 {"error": 原因}。
func dxWantErr(t *testing.T, r dxResp, status int, reason string) {
	t.Helper()
	if r.status != status {
		t.Fatalf("status = %d, want %d body=%s", r.status, status, r.raw)
	}
	if got, _ := r.body["error"].(string); got != reason {
		t.Fatalf("error = %q, want %q body=%s", got, reason, r.raw)
	}
}

// dxStartBody 开局的请求体，按给出的顺序列玩家
func dxStartBody(conv string, ids ...string) string {
	type pl struct {
		ID       string `json:"id"`
		Nickname string `json:"nickname"`
	}
	nick := map[string]string{"u1": "甲", "u2": "乙", "u3": "丙", "u4": "丁", "u5": "戊", "u6": "己", "u7": "庚"}
	players := []pl{}
	for _, id := range ids {
		players = append(players, pl{ID: id, Nickname: nick[id]})
	}
	b, _ := json.Marshal(map[string]any{"conv_id": conv, "players": players})
	return string(b)
}

func dxBody(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// dxHand 视图里我自己的手牌
func dxHand(t *testing.T, g map[string]any) []int {
	t.Helper()
	me, _ := g["me"].(map[string]any)
	raw, _ := me["hand"].([]any)
	out := []int{}
	for _, x := range raw {
		n, _ := x.(float64)
		out = append(out, int(n))
	}
	return out
}

// dxMinePos 桌面上被标成「我出的」那一张的位置（0 表示没有）
func dxMinePos(t *testing.T, g map[string]any) int {
	t.Helper()
	pos := 0
	for _, x := range g["table"].([]any) {
		entry := x.(map[string]any)
		if entry["mine"] == true {
			p, _ := entry["pos"].(float64)
			pos = int(p)
		}
	}
	return pos
}

var dxIDs = []string{"u1", "u2", "u3"}

func TestHTTPRoundFlow(t *testing.T) {
	p := dxTestPlugin(t.TempDir())
	ts := newDixitTestServer(t, p, false)
	const root = Prefix
	view := func(who string) map[string]any {
		return dxGame(t, dxDo(t, ts, http.MethodGet, root+"?conv=cv1", who, ""))
	}
	storyPos := func() int {
		t.Helper()
		st, err := p.loadState("cv1")
		if err != nil {
			t.Fatalf("load: %v", err)
		}
		for i, tc := range st.Table {
			if tc.PlayerIdx == st.StoryIdx {
				return i + 1
			}
		}
		t.Fatal("桌上没有讲者的牌")
		return 0
	}

	// 没登记的房间：面板不出来
	if r := dxDo(t, ts, http.MethodGet, root+"?conv=cv1", "u1", ""); r.status != 200 || r.body["dixit"] != false {
		t.Fatalf("没登记的房间 = %d %s，应为 dixit=false", r.status, r.raw)
	}
	if r := dxDo(t, ts, http.MethodPost, root+"/rooms", "u1", `{"conv_id":"cv1"}`); r.status != 200 {
		t.Fatalf("POST rooms = %d %s", r.status, r.raw)
	}
	// 登记了、还没开局：面板显示「还没有对局」
	r := dxDo(t, ts, http.MethodGet, root+"?conv=cv1", "u2", "")
	if r.status != 200 || r.body["dixit"] != true {
		t.Fatalf("登记过的房间 = %d %s，应为 dixit=true", r.status, r.raw)
	}
	if g, ok := r.body["game"]; !ok || g != nil {
		t.Fatalf("登记过但没开局：game = %v，应为 null（%s）", g, r.raw)
	}

	// 人数不合规：400，原因写得出来；超过 6 人原来会 panic
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games", "u1", dxStartBody("cv1", "u1", "u2")),
		http.StatusBadRequest, "需要 conv_id 与至少 3 名玩家")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games", "u1", dxStartBody("cv1", "u1", "u2", "u3", "u4", "u5", "u6", "u7")),
		http.StatusBadRequest, "需要 3–6 名玩家")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root, "nobody", dxStartBody("cv1", dxIDs...)), http.StatusForbidden, "无权访问该群聊")
	// 开局的人是群成员但不在名单里：他当不了讲者
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root, "s1", dxStartBody("cv1", dxIDs...)), http.StatusForbidden, "你不是本局玩家")
	if r := dxDo(t, ts, http.MethodGet, root+"?conv=cv1", "u1", ""); r.body["game"] != nil {
		t.Fatalf("被拒的开局留下了对局: %s", r.raw)
	}

	// 开局：点「开始游戏」的人（u1）是讲者，每人 10 张手牌
	g := dxGame(t, dxDo(t, ts, http.MethodPost, root, "u1", dxStartBody("cv1", dxIDs...)))
	if g["phase"] != phaseStory || g["round"] != float64(1) || g["story_nickname"] != "甲" {
		t.Fatalf("开局后 phase=%v round=%v story=%v", g["phase"], g["round"], g["story_nickname"])
	}
	if me := g["me"].(map[string]any); me["is_story"] != true || me["idx"] != float64(0) || len(dxHand(t, g)) != HandSize {
		t.Fatalf("讲者的视图不对: %v", me)
	}
	// 每个人只看得到自己的手牌；玩家列表里不带手牌
	st, _ := p.loadState("cv1")
	for i, id := range dxIDs {
		v := view(id)
		hand := dxHand(t, v)
		if len(hand) != HandSize {
			t.Fatalf("%s 的手牌 = %d 张", id, len(hand))
		}
		for k, c := range hand {
			if c != st.Players[i].Hand[k] {
				t.Fatalf("%s 看到的手牌不对: %v（应为 %v）", id, hand, st.Players[i].Hand)
			}
		}
		if v["me"].(map[string]any)["is_story"] != (id == "u1") {
			t.Fatalf("%s 的 is_story 不对", id)
		}
		for _, x := range v["players"].([]any) {
			if _, has := x.(map[string]any)["hand"]; has {
				t.Fatalf("玩家列表里带了自己的手牌: %v", x)
			}
		}
	}
	// 旁观的人：没有手牌
	if g := view("s1"); len(g["me"].(map[string]any)) != 0 || len(g["table"].([]any)) != 0 {
		t.Fatalf("旁观的人的视图不对: %v", g["me"])
	}

	// 讲者出牌：不是讲者不行，手里没有这张牌不行
	u2Hand := dxHand(t, view("u2"))
	storyCard := dxHand(t, view("u1"))[3]
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/story", "u2", dxBody(map[string]int{"card": u2Hand[0]})),
		http.StatusForbidden, "还没轮到你出牌")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/story", "u1", dxBody(map[string]int{"card": 999})),
		http.StatusNotFound, "没有这张牌")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/story", "nobody", dxBody(map[string]int{"card": storyCard})),
		http.StatusForbidden, "无权访问该群聊")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/story", "s1", dxBody(map[string]int{"card": storyCard})),
		http.StatusForbidden, "还没轮到你出牌")
	g = dxGame(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/story", "u1", dxBody(map[string]int{"card": storyCard})))
	if g["phase"] != phasePick || g["pick_progress"] != "1/3" || len(dxHand(t, g)) != HandSize-1 {
		t.Fatalf("讲者出牌后 phase=%v pick_progress=%v hand=%d", g["phase"], g["pick_progress"], len(dxHand(t, g)))
	}
	if table := g["table"].([]any); len(table) != 1 || table[0].(map[string]any)["card"] != float64(0) {
		t.Fatalf("出牌阶段桌面上下发了牌面: %v", table)
	}

	// 描述词：讲者才能写，1–60 字
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/clue", "u2", dxBody(map[string]string{"clue": "偷来的"})),
		http.StatusForbidden, "还没轮到你出牌")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/clue", "u1", dxBody(map[string]string{"clue": strings.Repeat("长", 61)})),
		http.StatusForbidden, "描述词需为 1–60 字")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/clue", "u1", dxBody(map[string]string{"clue": ""})),
		http.StatusForbidden, "描述词需为 1–60 字")
	g = dxGame(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/clue", "u1", dxBody(map[string]string{"clue": "一轮明月"})))
	if g["clue"] != "一轮明月" || g["phase"] != phasePick {
		t.Fatalf("描述词没存上: clue=%q phase=%v", g["clue"], g["phase"])
	}

	// 成员出牌：讲者不出，每人只能出一张，旁观的人不能出
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/pick", "u1", dxBody(map[string]int{"card": storyCard})),
		http.StatusForbidden, "还没轮到你出牌")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/pick", "s1", dxBody(map[string]int{"card": u2Hand[0]})),
		http.StatusForbidden, "还没轮到你出牌")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/pick", "u2", dxBody(map[string]int{"card": storyCard})),
		http.StatusNotFound, "没有这张牌")
	g = dxGame(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/pick", "u2", dxBody(map[string]int{"card": u2Hand[0]})))
	if g["phase"] != phasePick || g["pick_progress"] != "2/3" || g["me"].(map[string]any)["played"] != true {
		t.Fatalf("u2 出牌后 phase=%v pick_progress=%v me=%v", g["phase"], g["pick_progress"], g["me"])
	}
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/pick", "u2", dxBody(map[string]int{"card": u2Hand[1]})),
		http.StatusForbidden, "你已经出过牌了")
	// 最后一张上桌 → 投票阶段：亮牌，出过牌的人看得到自己那张在哪
	u3Hand := dxHand(t, view("u3"))
	g = dxGame(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/pick", "u3", dxBody(map[string]int{"card": u3Hand[0]})))
	if g["phase"] != phaseVote || g["vote_progress"] != "0/2" || len(g["table"].([]any)) != 3 {
		t.Fatalf("全员出牌后 phase=%v vote_progress=%v table=%d", g["phase"], g["vote_progress"], len(g["table"].([]any)))
	}
	if dxMinePos(t, g) == 0 || dxMinePos(t, view("u2")) == 0 || dxMinePos(t, view("u1")) == 0 {
		t.Fatal("投票阶段没标出自己出的那张")
	}
	if dxMinePos(t, view("s1")) != 0 {
		t.Fatal("旁观的人也被标了一张「自己出的」")
	}
	for _, x := range g["table"].([]any) {
		if x.(map[string]any)["player_idx"] != float64(-1) {
			t.Fatalf("投票阶段就看得出牌是谁出的: %v", x)
		}
	}

	// 投票：讲者和旁观的人不投，不能投自己出的，位置要落在桌面上
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/vote", "u1", dxBody(map[string]int{"pos": 1})),
		http.StatusForbidden, "还没轮到你出牌")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/vote", "s1", dxBody(map[string]int{"pos": 1})),
		http.StatusForbidden, "还没轮到你出牌")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/vote", "u2", dxBody(map[string]int{"pos": dxMinePos(t, view("u2"))})),
		http.StatusForbidden, "不能投自己出的牌")
	for _, pos := range []int{0, 4} {
		dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/vote", "u2", dxBody(map[string]int{"pos": pos})),
			http.StatusForbidden, "投票位置无效")
	}
	if g := view("u2"); g["vote_progress"] != "0/2" {
		t.Fatalf("被拒的票被记进去了: %v", g["vote_progress"])
	}
	g = dxGame(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/vote", "u2", dxBody(map[string]int{"pos": storyPos()})))
	if g["phase"] != phaseVote || g["vote_progress"] != "1/2" || g["me"].(map[string]any)["voted"] != true {
		t.Fatalf("第一票后 phase=%v vote_progress=%v", g["phase"], g["vote_progress"])
	}
	g = dxGame(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/vote", "u3", dxBody(map[string]int{"pos": storyPos()})))
	if g["phase"] != phaseReveal || !strings.Contains(g["last_result"].(string), "全员猜中") {
		t.Fatalf("全员投完 phase=%v last_result=%v", g["phase"], g["last_result"])
	}
	for _, x := range g["table"].([]any) {
		if x.(map[string]any)["nickname"] == "" {
			t.Fatalf("结算后看不出牌是谁出的: %v", x)
		}
	}
	// 结算以后这一轮不能再出牌 / 投票
	for _, c := range []struct{ action, body string }{{"story", dxBody(map[string]int{"card": 1})}, {"pick", dxBody(map[string]int{"card": 1})}, {"vote", dxBody(map[string]int{"pos": 1})}, {"clue", dxBody(map[string]string{"clue": "晚了"})}} {
		dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/"+c.action, "u1", c.body), http.StatusForbidden, "当前阶段不能执行该操作")
	}

	// 下一轮：讲者轮到乙，手牌补回 10 张
	g = dxGame(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/next", "u3", "{}"))
	if g["phase"] != phaseStory || g["round"] != float64(2) || g["story_nickname"] != "乙" || len(g["table"].([]any)) != 0 {
		t.Fatalf("下一轮 phase=%v round=%v story=%v", g["phase"], g["round"], g["story_nickname"])
	}
	for _, id := range dxIDs {
		if hand := dxHand(t, view(id)); len(hand) != HandSize {
			t.Fatalf("下一轮 %s 的手牌 = %d 张", id, len(hand))
		}
	}
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/next", "u3", "{}"), http.StatusForbidden, "当前阶段不能执行该操作")

	// 重新开局：换丙当讲者
	g = dxGame(t, dxDo(t, ts, http.MethodPost, root+"/games", "u3", dxStartBody("cv1", dxIDs...)))
	if g["phase"] != phaseStory || g["round"] != float64(1) || g["story_nickname"] != "丙" {
		t.Fatalf("重新开局 phase=%v round=%v story=%v", g["phase"], g["round"], g["story_nickname"])
	}

	// 重新加载实例（模拟重启）：房间登记和对局都还在
	p2 := dxTestPlugin(p.cfg.Dir)
	if !p2.IsDixitRoom("cv1") {
		t.Fatal("重新加载后房间登记丢了")
	}
	ts2 := newDixitTestServer(t, p2, false)
	g = dxGame(t, dxDo(t, ts2, http.MethodGet, root+"?conv=cv1", "u3", ""))
	if g["phase"] != phaseStory || g["story_nickname"] != "丙" || len(dxHand(t, g)) != HandSize {
		t.Fatalf("重新加载后对局不对: phase=%v story=%v", g["phase"], g["story_nickname"])
	}
	if _, err := os.Stat(filepath.Join(p.cfg.Dir, "plugins", "dixit.json")); err != nil {
		t.Fatalf("插件自己的存储文件没落盘: %v", err)
	}
}

// 门禁：所有路由都套着 gate（未登录 401、停用 403）；请求本身有问题时 400 / 405
func TestHTTPGateAndBadRequests(t *testing.T) {
	const root = Prefix
	calls := []struct {
		m, p, body string
	}{
		{http.MethodGet, root + "?conv=cv1", ""},
		{http.MethodGet, root + "/games?conv=cv1", ""},
		{http.MethodPost, root + "/rooms", `{"conv_id":"cv1"}`},
		{http.MethodPost, root + "/games", dxStartBody("cv1", dxIDs...)},
		{http.MethodPost, root, dxStartBody("cv1", dxIDs...)},
		{http.MethodPost, root + "/games/cv1/story", `{"card":1}`},
		{http.MethodPost, root + "/games/cv1/clue", `{"clue":"x"}`},
		{http.MethodPost, root + "/games/cv1/pick", `{"card":1}`},
		{http.MethodPost, root + "/games/cv1/vote", `{"pos":1}`},
		{http.MethodPost, root + "/games/cv1/next", `{}`},
	}
	// 停用：一条都进不来，也不留下任何数据
	dir := t.TempDir()
	disabled := newDixitTestServer(t, New(Config{Dir: dir}), true)
	for _, c := range calls {
		dxWantErr(t, dxDo(t, disabled, c.m, c.p, "u1", c.body), http.StatusForbidden, "插件未启用")
	}
	if entries, _ := os.ReadDir(filepath.Join(dir, "plugins")); len(entries) > 0 {
		t.Fatalf("停用时不应写存储，却有 %v", entries)
	}
	// 未登录
	for _, c := range calls {
		dxWantErr(t, dxDo(t, disabled, c.m, c.p, "", c.body), http.StatusUnauthorized, "unauthorized")
	}

	// 启用：请求本身有问题
	p := dxTestPlugin(dir)
	ts := newDixitTestServer(t, p, false)
	dxWantErr(t, dxDo(t, ts, http.MethodDelete, root, "u1", ""), http.StatusMethodNotAllowed, "method not allowed")
	dxWantErr(t, dxDo(t, ts, http.MethodPut, root, "u1", ""), http.StatusMethodNotAllowed, "method not allowed")
	for _, c := range []struct{ m, p, body, reason string }{
		{http.MethodPost, root + "/rooms", "不是 JSON", "请求无效"},
		{http.MethodPost, root + "/rooms", `{"conv_id":"  "}`, "conv_id 不能为空"},
		{http.MethodPost, root + "/games", "不是 JSON", "请求无效"},
		{http.MethodPost, root, "不是 JSON", "请求无效"},
		{http.MethodPost, root + "/games/cv1/story", "不是 JSON", "请求无效"},
		{http.MethodPost, root + "/games/cv1/clue", "不是 JSON", "请求无效"},
		{http.MethodPost, root + "/games/cv1/pick", "不是 JSON", "请求无效"},
		{http.MethodPost, root + "/games/cv1/vote", "不是 JSON", "请求无效"},
		{http.MethodPost, root + "/games/cv1/next", "不是 JSON", "请求无效"},
	} {
		dxWantErr(t, dxDo(t, ts, c.m, c.p, "u1", c.body), http.StatusBadRequest, c.reason)
	}
	if r := dxDo(t, ts, http.MethodPost, root+"/games/cv1/bogus", "u1", "{}"); r.status != http.StatusNotFound {
		t.Fatalf("不认识的操作 = %d, want 404", r.status)
	}
	// 群成员看一个还没有对局的房间：视图是 game=null，操作是 404
	if r := dxDo(t, ts, http.MethodGet, root+"/games?conv_id=cv9", "u1", ""); r.status != 200 || r.body["game"] != nil {
		t.Fatalf("没有对局 = %d %s，应为 game=null", r.status, r.raw)
	}
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv9/story", "u1", `{"card":1}`), http.StatusNotFound, "本房间还没有开始只言片语")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv9/next", "u1", "{}"), http.StatusNotFound, "本房间还没有开始只言片语")
	if p.IsDixitRoom("cv1") || p.IsDixitRoom("") {
		t.Fatal("被拒的请求不该登记房间")
	}
}

type dxCall struct{ m, p, body string }

// 成员校验：不是这个群成员的人调用任何带会话的接口都是 403（别的群的成员、私聊、会话不存在都一样）；
// 开局名单只能由群里现在的真人成员组成，开局的人自己得在名单里
func TestHTTPMembership(t *testing.T) {
	p := dxTestPlugin(t.TempDir())
	ts := newDixitTestServer(t, p, false)
	const root = Prefix
	// 针对 conv 的全部接口
	allCallsOn := func(conv string) []dxCall {
		return []dxCall{
			{http.MethodGet, root + "?conv=" + conv, ""},
			{http.MethodGet, root + "/games?conv_id=" + conv, ""},
			{http.MethodGet, root + "/games?conv=" + conv, ""},
			{http.MethodGet, root + "/games/" + conv, ""},
			{http.MethodPost, root + "/rooms", `{"conv_id":"` + conv + `"}`},
			{http.MethodPut, root + "/rooms", `{"conv_id":"` + conv + `"}`},
			{http.MethodPost, root, dxStartBody(conv, dxIDs...)},
			{http.MethodPost, root + "/games", dxStartBody(conv, dxIDs...)},
			{http.MethodPost, root + "/games/" + conv + "/story", `{"card":1}`},
			{http.MethodPost, root + "/games/" + conv + "/clue", `{"clue":"x"}`},
			{http.MethodPost, root + "/games/" + conv + "/pick", `{"card":1}`},
			{http.MethodPost, root + "/games/" + conv + "/vote", `{"pos":1}`},
			{http.MethodPost, root + "/games/" + conv + "/next", `{}`},
		}
	}
	rejected := func(who, conv, what string) {
		t.Helper()
		for _, c := range allCallsOn(conv) {
			r := dxDo(t, ts, c.m, c.p, who, c.body)
			if r.status != http.StatusForbidden {
				t.Fatalf("%s：%s %s = %d %s，应为 403", what, c.m, c.p, r.status, r.raw)
			}
			if got, _ := r.body["error"].(string); got != "无权访问该群聊" {
				t.Fatalf("%s：%s %s 的原因 = %q, want 无权访问该群聊", what, c.m, c.p, got)
			}
		}
	}
	rejected("x1", "cv1", "不在任何群里的人")
	rejected("u3", "cv9", "别的群的成员")        // u3 在 cv1，不在 cv9
	rejected("u1", "priv", "私聊的成员对私聊调用接口") // 私聊不是群聊
	rejected("u1", "nope", "会话不存在")
	for _, conv := range []string{"cv1", "cv9", "priv", "nope"} {
		if p.IsDixitRoom(conv) {
			t.Fatalf("被拒的请求把 %s 登记成了房间", conv)
		}
	}

	// 群成员照常可用；面板刷新的返回里带着群现在的成员（面板按它列开局玩家）
	if r := dxDo(t, ts, http.MethodPost, root+"/rooms", "u1", `{"conv_id":"cv1"}`); r.status != 200 {
		t.Fatalf("成员登记房间 = %d %s", r.status, r.raw)
	}
	if r := dxDo(t, ts, http.MethodGet, root+"?conv=cv1", "s1", ""); r.status != 200 || r.body["dixit"] != true || r.body["game"] != nil {
		t.Fatalf("群成员看开局面板 = %d %s", r.status, r.raw)
	}
	if r := dxDo(t, ts, http.MethodGet, root+"?conv=cv1", "s1", ""); r.body["members"] == nil || len(r.body["members"].([]any)) != len(dxRooms["cv1"].members) ||
		!strings.Contains(r.raw, `"is_bot":true`) || !strings.Contains(r.raw, `"id":"bot"`) {
		t.Fatalf("面板刷新没有带全群成员: %s", r.raw)
	}

	// 开局名单里有群外的人、机器人、重复的人：拒掉，也不留下对局
	for _, bad := range []struct {
		ids  []string
		want string
	}{
		{[]string{"u1", "u2", "x1"}, "玩家名单里有不是这个群成员的人"},
		{[]string{"u1", "u2", "bot"}, "机器人不参与：玩家名单里有机器人"},
		{[]string{"u1", "u2", "u1"}, "玩家名单里有重复的人"},
		{[]string{"u1", "u2", ""}, "玩家名单里有不是这个群成员的人"},
	} {
		dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games", "u1", dxStartBody("cv1", bad.ids...)), http.StatusBadRequest, bad.want)
	}
	// 名单合规，但开局的人不在名单里：他当不了讲者
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games", "s1", dxStartBody("cv1", dxIDs...)), http.StatusForbidden, "你不是本局玩家")
	if r := dxDo(t, ts, http.MethodGet, root+"?conv=cv1", "u1", ""); r.body["game"] != nil {
		t.Fatalf("被拒的开局留下了对局: %s", r.raw)
	}

	// 昵称以群成员为准，不用请求里给的
	g := dxGame(t, dxDo(t, ts, http.MethodPost, root+"/games", "u1",
		`{"conv_id":"cv1","players":[{"id":"u1","nickname":"冒名顶替"},{"id":"u2","nickname":""},{"id":"u3"}]}`))
	for i, want := range []string{"甲", "乙", "丙"} {
		if got := g["players"].([]any)[i].(map[string]any)["nickname"]; got != want {
			t.Fatalf("玩家 %d 的昵称 = %v, want %s", i, got, want)
		}
	}

	// 基座没有注入 Members：带会话的接口一律拒绝
	bare := newDixitTestServer(t, New(Config{Dir: t.TempDir()}), false)
	dxWantErr(t, dxDo(t, bare, http.MethodGet, root+"?conv=cv1", "u1", ""), http.StatusForbidden, "无权访问该群聊")
	dxWantErr(t, dxDo(t, bare, http.MethodPost, root+"/rooms", "u1", `{"conv_id":"cv1"}`), http.StatusForbidden, "无权访问该群聊")
}

// 中途结束这一局：只有在局的人能结束；结束后回到开局面板（对局删掉、落盘），可以按群里现在的成员重新开局
func TestHTTPEndGame(t *testing.T) {
	p := dxTestPlugin(t.TempDir())
	ts := newDixitTestServer(t, p, false)
	const root = Prefix
	lobby := func(who string) {
		t.Helper()
		if r := dxDo(t, ts, http.MethodGet, root+"?conv=cv1", who, ""); r.status != 200 || r.body["dixit"] != true || r.body["game"] != nil {
			t.Fatalf("%s 看到的不是开局面板: %d %s", who, r.status, r.raw)
		}
	}
	dxDo(t, ts, http.MethodPost, root+"/rooms", "u1", `{"conv_id":"cv1"}`)

	// 还没有对局
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/end", "u1", "{}"), http.StatusNotFound, "本房间还没有开始只言片语")
	dxGame(t, dxDo(t, ts, http.MethodPost, root+"/games", "u1", dxStartBody("cv1", dxIDs...)))

	// 不在局里的人不能结束：在群里观战的 s1、不在群里的 x1；被拒时对局不变
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/end", "s1", "{}"), http.StatusForbidden, "你不是本局玩家")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/end", "x1", "{}"), http.StatusForbidden, "无权访问该群聊")
	if g := dxGame(t, dxDo(t, ts, http.MethodGet, root+"?conv=cv1", "u2", "")); g["phase"] != phaseStory || g["story_nickname"] != "甲" {
		t.Fatalf("被拒的结束改动了对局: phase=%v story=%v", g["phase"], g["story_nickname"])
	}

	// 在局的人结束：返回 game=null；大家都回到开局面板，房间登记还在
	if r := dxDo(t, ts, http.MethodPost, root+"/games/cv1/end", "u3", "{}"); r.status != 200 || r.body["game"] != nil {
		t.Fatalf("结束本局 = %d %s，应为 200、game=null", r.status, r.raw)
	}
	for _, who := range []string{"u1", "u3", "s1"} {
		lobby(who)
	}
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/story", "u1", `{"card":1}`), http.StatusNotFound, "本房间还没有开始只言片语")
	dxWantErr(t, dxDo(t, ts, http.MethodPost, root+"/games/cv1/next", "u1", "{}"), http.StatusNotFound, "本房间还没有开始只言片语")
	// 重新加载实例（模拟重启）：对局确实删掉了
	if r := dxDo(t, newDixitTestServer(t, dxTestPlugin(p.cfg.Dir), false), http.MethodGet, root+"?conv=cv1", "u1", ""); r.body["dixit"] != true || r.body["game"] != nil {
		t.Fatalf("重新加载后: %s", r.raw)
	}

	// 按群里现在的成员重新开局：换乙当讲者，手牌重新发
	g := dxGame(t, dxDo(t, ts, http.MethodPost, root+"/games", "u2", dxStartBody("cv1", dxIDs...)))
	if g["phase"] != phaseStory || g["story_nickname"] != "乙" || len(dxHand(t, g)) != HandSize {
		t.Fatalf("重新开局后 phase=%v story=%v hand=%d", g["phase"], g["story_nickname"], len(dxHand(t, g)))
	}
}
