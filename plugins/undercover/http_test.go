package undercover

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

// 这些用例都走 HTTP：把插件挂到一个测试服务上，像页面里的脚本那样发请求。
// 请求头 X-User 就是调用者，模拟基座门禁注入的身份；disabled 模拟用户停用了这个插件。

// 测试用的成员目录：模拟基座注入的 Members 回调（会话不存在、不是群聊、调用者不是成员都返回错误）
type ucRoom struct {
	kind    int
	members []Member
}

func ucFakeMembers(convs map[string]ucRoom) func(convID, userID string) ([]Member, error) {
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

var ucRooms = map[string]ucRoom{
	// cv1：四个在局里的人、一个只在群里的人（u5）、一个在群里观战的人（s1）、一个机器人
	"cv1": {kind: 1, members: []Member{
		{ID: "u1", Nickname: "甲"}, {ID: "u2", Nickname: "乙"}, {ID: "u3", Nickname: "丙"},
		{ID: "u4", Nickname: "丁"}, {ID: "u5", Nickname: "戊"}, {ID: "s1", Nickname: "路人"},
		{ID: "bot", Nickname: "小助手", IsBot: true},
	}},
	"cv2": {kind: 1, members: []Member{{ID: "u1", Nickname: "甲"}, {ID: "u2", Nickname: "乙"}}},
	"cv9": {kind: 1, members: []Member{{ID: "u1", Nickname: "甲"}, {ID: "u2", Nickname: "乙"}}},
	// priv：u1 的一段私聊
	"priv": {kind: 0, members: []Member{{ID: "u1", Nickname: "甲"}}},
}

// ucTestPlugin 一个带成员目录的插件（文件存储，目录 dir）
func ucTestPlugin(dir string) *Plugin {
	return New(Config{Dir: dir, Members: ucFakeMembers(ucRooms)})
}

type ucResp struct {
	status int
	body   map[string]any
	raw    string
}

func newUCTestServer(t *testing.T, p *Plugin, disabled bool) *httptest.Server {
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

func ucDo(t *testing.T, ts *httptest.Server, method, path, user, body string) ucResp {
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
	out := ucResp{status: res.StatusCode, raw: string(b)}
	_ = json.Unmarshal(b, &out.body)
	return out
}

// ucGame 取返回里的 game；不是 200 或者没有 game 时直接判失败。
func ucGame(t *testing.T, r ucResp) map[string]any {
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

// ucWantErr 断言这是一条按基座约定回的错误：状态码对、正文是 JSON 的 {"error": 原因}。
func ucWantErr(t *testing.T, r ucResp, status int, reason string) {
	t.Helper()
	if r.status != status {
		t.Fatalf("status = %d, want %d body=%s", r.status, status, r.raw)
	}
	if got, _ := r.body["error"].(string); got != reason {
		t.Fatalf("error = %q, want %q body=%s", got, reason, r.raw)
	}
}

func ucNum(t *testing.T, g map[string]any, key string) int {
	t.Helper()
	v, ok := g[key].(float64)
	if !ok {
		t.Fatalf("视图里没有数字字段 %s: %v", key, g[key])
	}
	return int(v)
}

// ucStartBody 开局的请求体，按给出的顺序列玩家
func ucStartBody(conv string, nick map[string]string, ids ...string) string {
	type pl struct {
		ID       string `json:"id"`
		Nickname string `json:"nickname"`
	}
	players := []pl{}
	for _, id := range ids {
		players = append(players, pl{ID: id, Nickname: nick[id]})
	}
	b, _ := json.Marshal(map[string]any{"conv_id": conv, "players": players})
	return string(b)
}

func ucPlayerRow(t *testing.T, g map[string]any, id string) map[string]any {
	t.Helper()
	for _, raw := range g["players"].([]any) {
		if pl := raw.(map[string]any); pl["id"] == id {
			return pl
		}
	}
	t.Fatalf("视图里没有玩家 %s", id)
	return nil
}

// ucFindUnder 找出卧底：只有他自己的词跟别人不一样
func ucFindUnder(words map[string]string, ids []string) string {
	for _, id := range ids {
		same := 0
		for _, other := range ids {
			if other != id && words[other] == words[id] {
				same++
			}
		}
		if same == 0 {
			return id
		}
	}
	return ""
}

var ucNick = map[string]string{"u1": "甲", "u2": "乙", "u3": "丙", "u4": "丁"}

// 建房登记 → 还没对局 → 开局：面板要的返回形状，词语只发给本人，落盘后重新加载还在
func TestHTTPStartAndViewPrivacy(t *testing.T) {
	p := ucTestPlugin(t.TempDir())
	ts := newUCTestServer(t, p, false)
	const root = Prefix

	// 没登记的房间：uc=false，面板不出来
	if r := ucDo(t, ts, http.MethodGet, root+"?conv=cv1", "u1", ""); r.status != 200 || r.body["uc"] != false {
		t.Fatalf("没登记的房间 = %d %s，应为 uc=false", r.status, r.raw)
	}
	// 建房时脚本登记房间（POST 和 PUT 都认）
	for i, method := range []string{http.MethodPost, http.MethodPut} {
		conv := []string{"cv1", "cv2"}[i]
		if r := ucDo(t, ts, method, root+"/rooms", "u1", `{"conv_id":"`+conv+`"}`); r.status != 200 {
			t.Fatalf("%s rooms = %d %s", method, r.status, r.raw)
		}
	}

	// 登记了、还没开局：uc=true、game=null，面板显示「还没有对局」
	r := ucDo(t, ts, http.MethodGet, root+"?conv=cv1", "u2", "")
	if r.status != 200 || r.body["uc"] != true {
		t.Fatalf("登记过的房间 = %d %s，应为 uc=true", r.status, r.raw)
	}
	if g, ok := r.body["game"]; !ok || g != nil {
		t.Fatalf("登记过但没开局：game = %v，应为 null（%s）", g, r.raw)
	}
	if r := ucDo(t, ts, http.MethodGet, root+"?conv=cv9", "u2", ""); r.body["uc"] != false {
		t.Fatalf("别的房间不该被当成谁是卧底房间: %s", r.raw)
	}

	// 人不够：400，原因写得出来（页面才提示得出来）
	ucWantErr(t, ucDo(t, ts, http.MethodPost, root+"/games", "u1", ucStartBody("cv1", ucNick, "u1", "u2")),
		http.StatusBadRequest, "需要 conv_id 与至少 3 名玩家")
	ucWantErr(t, ucDo(t, ts, http.MethodPost, root, "u1", ucStartBody("", ucNick, "u1", "u2", "u3")),
		http.StatusBadRequest, "需要 conv_id 与至少 3 名玩家")
	if r := ucDo(t, ts, http.MethodGet, root+"?conv=cv1", "u1", ""); r.body["game"] != nil {
		t.Fatalf("被拒的开局不该留下对局: %s", r.raw)
	}

	// 开局：三个人。请求里夹带的词语 / 出局状态不生效（身份是不是卧底由服务端随机定，这里不断言）
	g := ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games", "u1",
		`{"conv_id":"cv1","players":[{"id":"u1","nickname":"甲","word":"假词","is_under":true,"alive":false},{"id":"u2","nickname":"乙"},{"id":"u3","nickname":"丙"}]}`))
	if g["phase"] != phaseDescribe || ucNum(t, g, "round") != 1 || ucNum(t, g, "alive") != 3 || ucNum(t, g, "described") != 0 {
		t.Fatalf("开局后: phase=%v round=%v alive=%v described=%v", g["phase"], g["round"], g["alive"], g["described"])
	}
	if ucNum(t, g, "voted_count") != 0 || ucNum(t, g, "voted") != 0 {
		t.Fatalf("开局后不该有票: voted=%v voted_count=%v", g["voted"], g["voted_count"])
	}
	if row := ucPlayerRow(t, g, "u1"); row["alive"] != true || g["me"] == "假词" {
		t.Fatalf("请求里的 alive=false / word 生效了: %v me=%v", row, g["me"])
	}

	// 每个人只看得到自己的词；卧底词只出现在卧底自己的返回里，别人的身份不外泄
	ids := []string{"u1", "u2", "u3"}
	words, views := map[string]string{}, map[string]string{}
	for _, id := range ids {
		v := ucDo(t, ts, http.MethodGet, root+"?conv=cv1", id, "")
		g := ucGame(t, v)
		views[id] = v.raw
		words[id], _ = g["me"].(string)
		if words[id] == "" {
			t.Fatalf("%s 的视图里没有自己的词: %s", id, v.raw)
		}
		for _, other := range ids {
			row := ucPlayerRow(t, g, other)
			if other == id {
				if row["my_word"] != words[id] {
					t.Fatalf("%s 自己那一行的 my_word = %v", id, row["my_word"])
				}
				continue
			}
			if _, has := row["my_word"]; has {
				t.Fatalf("%s 看到了 %s 的词: %s", id, other, v.raw)
			}
		}
	}
	under := ucFindUnder(words, ids)
	if under == "" {
		t.Fatalf("没找到卧底，词是 %v", words)
	}
	for _, id := range ids {
		if id != under && strings.Contains(views[id], words[under]) {
			t.Fatalf("平民 %s 的返回里出现了卧底词 %q", id, words[under])
		}
	}
	// 谁是卧底只留在服务端：三个人的返回里都没有 is_under 这个字段（本人也一样）
	for _, id := range ids {
		if strings.Contains(views[id], "is_under") {
			t.Fatalf("%s 的返回里出现了 is_under: %s", id, views[id])
		}
	}

	// 老的查询方式（conv_id 参数、按路径）还认，返回形状不变（只有 game，没有 uc）
	for _, path := range []string{root + "/games?conv_id=cv1", root + "/games/cv1"} {
		r := ucDo(t, ts, http.MethodGet, path, "u1", "")
		if ucGame(t, r)["me"] != words["u1"] {
			t.Fatalf("GET %s 返回不对: %s", path, r.raw)
		}
		if _, has := r.body["uc"]; has {
			t.Fatalf("GET %s 不该带 uc: %s", path, r.raw)
		}
		if strings.Contains(r.raw, "is_under") {
			t.Fatalf("GET %s 的返回里出现了 is_under: %s", path, r.raw)
		}
	}
	// 操作接口的返回里同样没有
	if r := ucDo(t, ts, http.MethodPost, root+"/games/cv1/described", under, "{}"); strings.Contains(r.raw, "is_under") {
		t.Fatalf("操作的返回里出现了 is_under: %s", r.raw)
	}

	// 重新加载实例（模拟重启）：房间登记和对局都还在
	p2 := ucTestPlugin(p.cfg.Dir)
	if !p2.IsUCRoom("cv1") || !p2.IsUCRoom("cv2") {
		t.Fatal("重新加载后房间登记丢了")
	}
	ts2 := newUCTestServer(t, p2, false)
	g = ucGame(t, ucDo(t, ts2, http.MethodGet, root+"?conv=cv1", "u2", ""))
	if g["phase"] != phaseDescribe || g["me"] != words["u2"] || len(g["players"].([]any)) != 3 {
		t.Fatalf("重新加载后对局不对: phase=%v players=%d", g["phase"], len(g["players"].([]any)))
	}
	if _, err := os.Stat(filepath.Join(p.cfg.Dir, "plugins", "undercover.json")); err != nil {
		t.Fatalf("插件自己的存储文件没落盘: %v", err)
	}
}

// 四个人从开局、描述、投票（放逐一个平民）、下一轮，到找出卧底分出胜负，再来一局
func TestHTTPGameFlow(t *testing.T) {
	p := ucTestPlugin(t.TempDir())
	ts := newUCTestServer(t, p, false)
	const root = Prefix
	ids := []string{"u1", "u2", "u3", "u4"}
	view := func(who string) map[string]any {
		return ucGame(t, ucDo(t, ts, http.MethodGet, root+"?conv=cv1", who, ""))
	}
	describe := func(who string) map[string]any {
		return ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games/cv1/described", who, "{}"))
	}
	vote := func(who, target string) map[string]any {
		b, _ := json.Marshal(map[string]string{"target": target})
		return ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games/cv1/vote", who, string(b)))
	}

	if r := ucDo(t, ts, http.MethodPost, root+"/rooms", "u1", `{"conv_id":"cv1"}`); r.status != 200 {
		t.Fatalf("POST rooms = %d %s", r.status, r.raw)
	}
	// 点「开始游戏」的人是群成员但不在名单里也行（名单是群里的真人成员）；他拿不到词
	g := ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games", "u5", ucStartBody("cv1", ucNick, ids...)))
	if ucNum(t, g, "alive") != 4 || g["me"] != "" {
		t.Fatalf("开局后 alive=%v me=%v", g["alive"], g["me"])
	}

	words := map[string]string{}
	for _, id := range ids {
		words[id], _ = view(id)["me"].(string)
	}
	under := ucFindUnder(words, ids)
	if under == "" {
		t.Fatalf("没找到卧底，词是 %v", words)
	}

	// 第一轮描述：四个人都说完才进入投票
	for i, id := range ids {
		g := describe(id)
		if ucNum(t, g, "described") != i+1 || ucNum(t, g, "alive") != 4 {
			t.Fatalf("%s 描述后 described=%v（应为 %d）alive=%v", id, g["described"], i+1, g["alive"])
		}
		if ucPlayerRow(t, g, id)["described"] != true {
			t.Fatalf("%s 描述后自己那一行没标已描述", id)
		}
		if i < len(ids)-1 && g["phase"] != phaseDescribe {
			t.Fatalf("还没全员描述完就进入 %v", g["phase"])
		}
	}
	if g := view("u4"); g["phase"] != phaseVote || ucNum(t, g, "voted_count") != 0 || ucNum(t, g, "voted") != 0 {
		t.Fatalf("全员描述后 phase=%v voted_count=%v voted=%v", g["phase"], g["voted_count"], g["voted"])
	}

	// 第一轮投票：放逐一个平民。除了他以外都投他，他投别人 → 进入第二轮
	target := ""
	for _, id := range ids {
		if id != under {
			target = id
			break
		}
	}
	for n, id := range ids {
		to := target
		if id == target {
			to = under
		}
		g = vote(id, to)
		if n == len(ids)-1 {
			continue // 最后一张票投完就结算，票数清零，下面单独看结算结果
		}
		if g["phase"] != phaseVote || ucNum(t, g, "voted") != 1 || ucNum(t, g, "voted_count") != n+1 {
			t.Fatalf("第 %d 票后（%s 投 %s）phase=%v voted=%v voted_count=%v", n+1, id, to, g["phase"], g["voted"], g["voted_count"])
		}
	}
	if g["phase"] != phaseDescribe || ucNum(t, g, "round") != 2 || g["winner"] != "" {
		t.Fatalf("放逐平民后 phase=%v round=%v winner=%v", g["phase"], g["round"], g["winner"])
	}
	if ucNum(t, g, "voted_count") != 0 || ucNum(t, g, "alive") != 3 || ucNum(t, g, "described") != 0 {
		t.Fatalf("下一轮开始时 voted_count=%v alive=%v described=%v", g["voted_count"], g["alive"], g["described"])
	}
	if ucPlayerRow(t, g, target)["alive"] != false {
		t.Fatalf("被放逐的 %s 没标成出局", target)
	}
	if ev, _ := g["last_event"].(string); !strings.Contains(ev, "被放逐") {
		t.Fatalf("放逐平民的文案不对: %q", ev)
	}

	// 第二轮：出局的人不能再描述；三个存活的人描述完进入投票
	ucWantErr(t, ucDo(t, ts, http.MethodPost, root+"/games/cv1/described", target, "{}"), http.StatusForbidden, "玩家已出局")
	done := 0
	for _, id := range ids {
		if id == target {
			continue
		}
		done++
		if g := describe(id); ucNum(t, g, "described") != done || ucNum(t, g, "alive") != 3 {
			t.Fatalf("%s 描述后 described=%v（应为 %d）alive=%v", id, g["described"], done, g["alive"])
		}
	}
	if g := view(target); g["phase"] != phaseVote || ucNum(t, g, "alive") != 3 {
		t.Fatalf("第二轮描述完 phase=%v alive=%v", g["phase"], g["alive"])
	}
	// 两个平民投卧底，卧底投一个平民 → 卧底出局，平民胜
	for _, id := range ids {
		if id == target {
			continue
		}
		to := under
		if id == under {
			for _, cand := range ids {
				if cand != under && cand != target {
					to = cand
				}
			}
		}
		g = vote(id, to)
	}
	if g["phase"] != phaseResult || g["winner"] != "civ" || ucNum(t, g, "round") != 2 {
		t.Fatalf("找出卧底后 phase=%v winner=%v round=%v", g["phase"], g["winner"], g["round"])
	}
	if ucPlayerRow(t, g, under)["alive"] != false {
		t.Fatalf("被找出的卧底 %s 没标成出局", under)
	}
	if ev, _ := g["last_event"].(string); !strings.Contains(ev, "平民胜利") {
		t.Fatalf("结算文案不对: %q", ev)
	}
	// 结束以后不能再描述 / 投票
	ucWantErr(t, ucDo(t, ts, http.MethodPost, root+"/games/cv1/described", "u1", "{}"), http.StatusForbidden, "当前阶段不能执行该操作")
	ucWantErr(t, ucDo(t, ts, http.MethodPost, root+"/games/cv1/vote", "u1", `{"target":"u2"}`), http.StatusForbidden, "当前阶段不能执行该操作")

	// 再来一局：回到第 1 轮描述，全员存活
	g = ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games", "u2", ucStartBody("cv1", ucNick, ids...)))
	if g["phase"] != phaseDescribe || ucNum(t, g, "round") != 1 || ucNum(t, g, "alive") != 4 || g["winner"] != "" {
		t.Fatalf("再来一局后 phase=%v round=%v alive=%v winner=%v", g["phase"], g["round"], g["alive"], g["winner"])
	}
	for _, id := range ids {
		if ucPlayerRow(t, g, id)["alive"] != true {
			t.Fatalf("再来一局后 %s 没有复活", id)
		}
	}
}

// 越权路径：旁观的人、投自己、阶段不对、没有对局
func TestHTTPRejectedActions(t *testing.T) {
	ts := newUCTestServer(t, ucTestPlugin(t.TempDir()), false)
	const root = Prefix
	ids := []string{"u1", "u2", "u3"}
	ucDo(t, ts, http.MethodPost, root+"/rooms", "u1", `{"conv_id":"cv1"}`)
	ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games", "u1", ucStartBody("cv1", ucNick, ids...)))
	view := func(who string) map[string]any {
		return ucGame(t, ucDo(t, ts, http.MethodGet, root+"?conv=cv1", who, ""))
	}
	describe := func(who string) ucResp {
		return ucDo(t, ts, http.MethodPost, root+"/games/cv1/described", who, "{}")
	}
	vote := func(who, target string) ucResp {
		b, _ := json.Marshal(map[string]string{"target": target})
		return ucDo(t, ts, http.MethodPost, root+"/games/cv1/vote", who, string(b))
	}

	// 群成员看一个还没有对局的房间
	if r := ucDo(t, ts, http.MethodGet, root+"/games?conv_id=cv2", "u1", ""); r.status != 200 || r.body["game"] != nil {
		t.Fatalf("没有对局 = %d %s，应为 game=null", r.status, r.raw)
	}
	ucWantErr(t, ucDo(t, ts, http.MethodPost, root+"/games/cv2/described", "u1", "{}"), http.StatusNotFound, "本房间还没有开始谁是卧底")
	if r := ucDo(t, ts, http.MethodPost, root+"/games/cv1/bogus", "u1", "{}"); r.status != http.StatusNotFound {
		t.Fatalf("不认识的操作 = %d, want 404", r.status)
	}

	// 旁观的人（不在这一局里）点了「我说完了」：拒绝，也不算进度
	ucWantErr(t, describe("s1"), http.StatusForbidden, "你不是本局玩家")
	if g := view("u1"); g["phase"] != phaseDescribe || ucNum(t, g, "described") != 0 {
		t.Fatalf("旁观的人点了「我说完了」以后进度变了: phase=%v described=%v", g["phase"], g["described"])
	}
	if g := view("s1"); g["me"] != "" {
		t.Fatalf("旁观的人不该拿到词: me=%v", g["me"])
	}

	// 重复操作、阶段不对
	ucGame(t, describe("u1"))
	ucWantErr(t, describe("u1"), http.StatusForbidden, "你已经操作过了")
	ucWantErr(t, vote("u2", "u3"), http.StatusForbidden, "当前阶段不能执行该操作")
	ucGame(t, describe("u2"))
	ucGame(t, describe("u3"))
	if g := view("u1"); g["phase"] != phaseVote {
		t.Fatalf("phase = %v, want vote", g["phase"])
	}
	ucWantErr(t, describe("u1"), http.StatusForbidden, "当前阶段不能执行该操作")

	// 投票阶段：旁观的人不能投，不能投自己，被拒的票不记
	ucWantErr(t, vote("s1", "u2"), http.StatusForbidden, "你不是本局玩家")
	ucWantErr(t, vote("u1", "u1"), http.StatusBadRequest, "不能投自己")
	ucWantErr(t, vote("u1", "nobody"), http.StatusForbidden, "玩家已出局")
	if g := view("u1"); ucNum(t, g, "voted_count") != 0 || ucNum(t, g, "voted") != 0 {
		t.Fatalf("被拒的票被记进去了: voted=%v voted_count=%v", g["voted"], g["voted_count"])
	}
	// 改票是允许的（全员投完才结算），票数不重复记
	if g := ucGame(t, vote("u1", "u2")); ucNum(t, g, "voted") != 1 || ucNum(t, g, "voted_count") != 1 {
		t.Fatalf("第一票后 voted=%v voted_count=%v", g["voted"], g["voted_count"])
	}
	if g := ucGame(t, vote("u1", "u3")); ucNum(t, g, "voted_count") != 1 {
		t.Fatalf("改票后 voted_count=%v, want 1", g["voted_count"])
	}
	ucGame(t, vote("u2", "u3"))
	if g := ucGame(t, vote("u3", "u2")); g["phase"] != phaseResult || g["winner"] == "" {
		t.Fatalf("全员投完 phase=%v winner=%v", g["phase"], g["winner"])
	}
	ucWantErr(t, describe("u1"), http.StatusForbidden, "当前阶段不能执行该操作")
	ucWantErr(t, vote("u1", "u2"), http.StatusForbidden, "当前阶段不能执行该操作")
}

// 门禁：所有路由都套着 gate（未登录 401、停用 403）；请求本身有问题时 400 / 405 / 404
func TestHTTPGateAndBadRequests(t *testing.T) {
	const root = Prefix
	calls := []struct{ m, p, body string }{
		{http.MethodGet, root + "?conv=cv1", ""},
		{http.MethodGet, root + "/games?conv_id=cv1", ""},
		{http.MethodPost, root + "/rooms", `{"conv_id":"cv1"}`},
		{http.MethodPost, root + "/games", ucStartBody("cv1", ucNick, "u1", "u2", "u3")},
		{http.MethodPost, root, ucStartBody("cv1", ucNick, "u1", "u2", "u3")},
		{http.MethodPost, root + "/games/cv1/described", "{}"},
		{http.MethodPost, root + "/games/cv1/vote", `{"target":"u2"}`},
	}
	// 停用：一条都进不来，也不留下任何数据
	dir := t.TempDir()
	disabled := newUCTestServer(t, New(Config{Dir: dir}), true)
	for _, c := range calls {
		ucWantErr(t, ucDo(t, disabled, c.m, c.p, "u1", c.body), http.StatusForbidden, "插件未启用")
	}
	if entries, _ := os.ReadDir(filepath.Join(dir, "plugins")); len(entries) > 0 {
		t.Fatalf("停用时不应写存储，却有 %v", entries)
	}
	// 未登录
	for _, c := range calls {
		ucWantErr(t, ucDo(t, disabled, c.m, c.p, "", c.body), http.StatusUnauthorized, "unauthorized")
	}

	// 启用：请求本身有问题
	p := ucTestPlugin(dir)
	ts := newUCTestServer(t, p, false)
	ucWantErr(t, ucDo(t, ts, http.MethodDelete, root, "u1", ""), http.StatusMethodNotAllowed, "method not allowed")
	ucWantErr(t, ucDo(t, ts, http.MethodPut, root, "u1", ""), http.StatusMethodNotAllowed, "method not allowed")
	for _, c := range []struct{ m, p, body, reason string }{
		{http.MethodPost, root + "/rooms", "不是 JSON", "请求无效"},
		{http.MethodPost, root + "/rooms", `{"conv_id":"  "}`, "conv_id 不能为空"},
		{http.MethodPost, root + "/games", "不是 JSON", "请求无效"},
		{http.MethodPost, root, "不是 JSON", "请求无效"},
		{http.MethodPost, root + "/games/cv1/described", "不是 JSON", "请求无效"},
		{http.MethodPost, root + "/games/cv1/vote", "不是 JSON", "请求无效"},
	} {
		ucWantErr(t, ucDo(t, ts, c.m, c.p, "u1", c.body), http.StatusBadRequest, c.reason)
	}
	if r := ucDo(t, ts, http.MethodGet, root+"/bogus", "u1", ""); r.status != http.StatusNotFound {
		t.Fatalf("不认识的路径 = %d, want 404", r.status)
	}
	if p.IsUCRoom("cv1") || p.IsUCRoom("") {
		t.Fatal("被拒的请求不该登记房间")
	}
}

type ucCall struct{ m, p, body string }

// 成员校验：不是这个群成员的人调用任何带会话的接口都是 403（别的群的成员、私聊、会话不存在都一样）；
// 开局名单只能由群里现在的真人成员组成
func TestHTTPMembership(t *testing.T) {
	p := ucTestPlugin(t.TempDir())
	ts := newUCTestServer(t, p, false)
	const root = Prefix
	// 针对 conv 的全部接口
	allCallsOn := func(conv string) []ucCall {
		return []ucCall{
			{http.MethodGet, root + "?conv=" + conv, ""},
			{http.MethodGet, root + "/games?conv_id=" + conv, ""},
			{http.MethodGet, root + "/games?conv=" + conv, ""},
			{http.MethodGet, root + "/games/" + conv, ""},
			{http.MethodPost, root + "/rooms", `{"conv_id":"` + conv + `"}`},
			{http.MethodPut, root + "/rooms", `{"conv_id":"` + conv + `"}`},
			{http.MethodPost, root, ucStartBody(conv, ucNick, "u1", "u2", "u3")},
			{http.MethodPost, root + "/games", ucStartBody(conv, ucNick, "u1", "u2", "u3")},
			{http.MethodPost, root + "/games/" + conv + "/described", "{}"},
			{http.MethodPost, root + "/games/" + conv + "/vote", `{"target":"u2"}`},
		}
	}
	rejected := func(who, conv, what string) {
		t.Helper()
		for _, c := range allCallsOn(conv) {
			r := ucDo(t, ts, c.m, c.p, who, c.body)
			if r.status != http.StatusForbidden {
				t.Fatalf("%s：%s %s = %d %s，应为 403", what, c.m, c.p, r.status, r.raw)
			}
			if got, _ := r.body["error"].(string); got != "无权访问该群聊" {
				t.Fatalf("%s：%s %s 的原因 = %q, want 无权访问该群聊", what, c.m, c.p, got)
			}
		}
	}
	rejected("x1", "cv1", "不在任何群里的人")      // 陌生人
	rejected("u3", "cv2", "别的群的成员")        // u3 在 cv1，不在 cv2
	rejected("u1", "priv", "私聊的成员对私聊调用接口") // 私聊不是群聊
	rejected("u1", "nope", "会话不存在")
	for _, conv := range []string{"cv1", "cv2", "priv", "nope"} {
		if p.IsUCRoom(conv) {
			t.Fatalf("被拒的请求把 %s 登记成了房间", conv)
		}
	}

	// 群成员照常可用；面板刷新的返回里带着群现在的成员（面板按它列开局玩家）
	if r := ucDo(t, ts, http.MethodPost, root+"/rooms", "u1", `{"conv_id":"cv1"}`); r.status != 200 {
		t.Fatalf("成员登记房间 = %d %s", r.status, r.raw)
	}
	if r := ucDo(t, ts, http.MethodGet, root+"?conv=cv1", "s1", ""); r.status != 200 || r.body["uc"] != true || r.body["game"] != nil {
		t.Fatalf("群成员看开局面板 = %d %s", r.status, r.raw)
	}
	if r := ucDo(t, ts, http.MethodGet, root+"?conv=cv1", "s1", ""); r.body["members"] == nil || len(r.body["members"].([]any)) != len(ucRooms["cv1"].members) ||
		!strings.Contains(r.raw, `"is_bot":true`) || !strings.Contains(r.raw, `"id":"bot"`) {
		t.Fatalf("面板刷新没有带全群成员: %s", r.raw)
	}

	// 开局名单里有群外的人、机器人、重复的人：拒掉，也不留下对局
	for _, bad := range []struct {
		ids  []string
		want string
	}{
		{[]string{"u1", "u2", "x1"}, "玩家名单里有不是这个群成员的人"},
		{[]string{"u1", "x1", "u3"}, "玩家名单里有不是这个群成员的人"},
		{[]string{"u1", "u2", "bot"}, "机器人不参与：玩家名单里有机器人"},
		{[]string{"u1", "u2", "u1"}, "玩家名单里有重复的人"},
		{[]string{"u1", "u2", ""}, "玩家名单里有不是这个群成员的人"},
	} {
		ucWantErr(t, ucDo(t, ts, http.MethodPost, root+"/games", "u1", ucStartBody("cv1", ucNick, bad.ids...)),
			http.StatusBadRequest, bad.want)
	}
	if r := ucDo(t, ts, http.MethodGet, root+"?conv=cv1", "u1", ""); r.body["game"] != nil {
		t.Fatalf("被拒的开局留下了对局: %s", r.raw)
	}

	// 昵称以群成员为准，不用请求里给的
	g := ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games", "u1",
		`{"conv_id":"cv1","players":[{"id":"u1","nickname":"冒名顶替"},{"id":"u2","nickname":""},{"id":"u3"}]}`))
	for i, want := range []string{"甲", "乙", "丙"} {
		if got := ucPlayerRow(t, g, []string{"u1", "u2", "u3"}[i])["nickname"]; got != want {
			t.Fatalf("玩家 %d 的昵称 = %v, want %s", i, got, want)
		}
	}

	// 基座没有注入 Members：带会话的接口一律拒绝
	bare := newUCTestServer(t, New(Config{Dir: t.TempDir()}), false)
	ucWantErr(t, ucDo(t, bare, http.MethodGet, root+"?conv=cv1", "u1", ""), http.StatusForbidden, "无权访问该群聊")
	ucWantErr(t, ucDo(t, bare, http.MethodPost, root+"/rooms", "u1", `{"conv_id":"cv1"}`), http.StatusForbidden, "无权访问该群聊")
}

// 中途结束本局：只有在局的人能结束（已出局的也算）；结束后回到开局面板（对局删掉、落盘），
// 可以按群里现在的成员重新开局
func TestHTTPEndGame(t *testing.T) {
	p := ucTestPlugin(t.TempDir())
	ts := newUCTestServer(t, p, false)
	const root = Prefix
	lobby := func(who string) {
		t.Helper()
		if r := ucDo(t, ts, http.MethodGet, root+"?conv=cv1", who, ""); r.status != 200 || r.body["uc"] != true || r.body["game"] != nil {
			t.Fatalf("%s 看到的不是开局面板: %d %s", who, r.status, r.raw)
		}
	}
	ids := []string{"u1", "u2", "u3", "u4"}
	ucDo(t, ts, http.MethodPost, root+"/rooms", "u1", `{"conv_id":"cv1"}`)

	// 还没有对局
	ucWantErr(t, ucDo(t, ts, http.MethodPost, root+"/games/cv1/end", "u1", "{}"), http.StatusNotFound, "本房间还没有开始谁是卧底")
	ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games", "u1", ucStartBody("cv1", ucNick, ids...)))
	ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games/cv1/described", "u1", "{}"))

	// 不在局里的人不能结束：在群里观战的 s1、不在群里的 x1；被拒时进度不变
	ucWantErr(t, ucDo(t, ts, http.MethodPost, root+"/games/cv1/end", "s1", "{}"), http.StatusForbidden, "你不是本局玩家")
	ucWantErr(t, ucDo(t, ts, http.MethodPost, root+"/games/cv1/end", "x1", "{}"), http.StatusForbidden, "无权访问该群聊")
	if g := ucGame(t, ucDo(t, ts, http.MethodGet, root+"?conv=cv1", "u2", "")); g["phase"] != phaseDescribe || ucNum(t, g, "described") != 1 {
		t.Fatalf("被拒的结束改动了进度: phase=%v described=%v", g["phase"], g["described"])
	}

	// 在局的人结束：返回 game=null；大家都回到开局面板，房间登记还在
	if r := ucDo(t, ts, http.MethodPost, root+"/games/cv1/end", "u4", "{}"); r.status != 200 || r.body["game"] != nil {
		t.Fatalf("结束本局 = %d %s，应为 200、game=null", r.status, r.raw)
	}
	for _, who := range []string{"u1", "u4", "s1"} {
		lobby(who)
	}
	ucWantErr(t, ucDo(t, ts, http.MethodPost, root+"/games/cv1/described", "u2", "{}"), http.StatusNotFound, "本房间还没有开始谁是卧底")
	// 重新加载实例（模拟重启）：对局确实删掉了
	if r := ucDo(t, newUCTestServer(t, ucTestPlugin(p.cfg.Dir), false), http.MethodGet, root+"?conv=cv1", "u1", ""); r.body["uc"] != true || r.body["game"] != nil {
		t.Fatalf("重新加载后: %s", r.raw)
	}

	// 已出局的人也能结束：开一局，第一轮放逐一个平民（对局继续），由他来结束
	ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games", "u2", ucStartBody("cv1", ucNick, ids...)))
	for _, id := range ids {
		ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games/cv1/described", id, "{}"))
	}
	st, _ := p.loadState("cv1")
	under, target := "", ""
	for i := range st.Players {
		if st.Players[i].IsUnder {
			under = st.Players[i].ID
		}
	}
	for _, id := range ids {
		if id != under {
			target = id
			break
		}
	}
	for _, id := range ids {
		to := target
		if id == target {
			to = under
		}
		ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games/cv1/vote", id, `{"target":"`+to+`"}`))
	}
	st, _ = p.loadState("cv1")
	evicted := false
	for i := range st.Players {
		if st.Players[i].ID == target {
			evicted = !st.Players[i].Alive
		}
	}
	if st.Phase != phaseDescribe || st.Round != 2 || !evicted {
		t.Fatalf("第一轮放逐平民后 phase=%s round=%d 出局=%v", st.Phase, st.Round, evicted)
	}
	if r := ucDo(t, ts, http.MethodPost, root+"/games/cv1/end", target, "{}"); r.status != 200 || r.body["game"] != nil {
		t.Fatalf("已出局的人结束本局 = %d %s，应为 200、game=null", r.status, r.raw)
	}
	lobby(target)

	// 按群里现在的成员重新开局（这次三个人玩）
	g := ucGame(t, ucDo(t, ts, http.MethodPost, root+"/games", "u3", ucStartBody("cv1", ucNick, "u1", "u2", "u3")))
	if g["phase"] != phaseDescribe || ucNum(t, g, "round") != 1 || ucNum(t, g, "alive") != 3 || len(g["players"].([]any)) != 3 {
		t.Fatalf("重新开局后 phase=%v round=%v alive=%v players=%d", g["phase"], g["round"], g["alive"], len(g["players"].([]any)))
	}
}
