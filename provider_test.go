package main

// 模型供应商（provider.go）：管理员怎么定、增删改查、密钥不出服务端、机器人选模型、站点默认、
// 每个供应商自己的并发名额、迁移只加不减。
// 两种后端都会跑同一套用例（CHATNOGPT_TEST_DSN 存在时走 DB）。
// 全程只用假的密钥（sk-test-…）和 httptest 起的假网关，不对真的模型服务发请求。

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---- 假的 OpenAI 兼容网关 ----

// fakeGateway 一个假的「OpenAI 兼容网关」：GET …/models 回一份模型名单（原样回，去重排序是服务端的事），
// POST …/chat/completions 回一句带着模型名的回复。只认一把假的密钥。
type fakeGateway struct {
	ts     *httptest.Server
	key    string
	models []string

	mu          sync.Mutex
	reqs        []fakeLLMRequest // 收到的生成请求
	starts      []time.Time      // 每个生成请求到的时候
	modelsHits  int
	modelsAuth  []string // 每次 /models 请求带的 Authorization
	otherHits   int
	latency     time.Duration // 生成回得这么慢
	modelsDelay time.Duration // /models 拖这么久才回
	echoKey     bool          // 回 401，并把请求头里那把密钥原样回显在报错里（/models 和 chat/completions 都是）
	redirect    string        // /models 跳转到这个地址
}

func newFakeGateway(t *testing.T, key string, models ...string) *fakeGateway {
	t.Helper()
	g := &fakeGateway{key: key, models: models}
	g.ts = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 只在记东西的时候上锁：「回得慢」是在锁外面慢的，不然网关自己就把并发的请求串行了
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/models"):
			g.mu.Lock()
			g.modelsHits++
			g.modelsAuth = append(g.modelsAuth, r.Header.Get("Authorization"))
			redirect, echo, delay := g.redirect, g.echoKey, g.modelsDelay
			g.mu.Unlock()
			if redirect != "" {
				w.Header().Set("Location", redirect)
				w.WriteHeader(http.StatusFound)
				return
			}
			if echo {
				// 真的网关有时会这样：把（它认为不对的）密钥原样写回报错
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = fmt.Fprintf(w, `{"error":{"message":"Incorrect API key provided: %s. You can find your API key at https://example.invalid."}}`,
					strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
				return
			}
			if r.Header.Get("Authorization") != "Bearer "+g.key {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"message":"Incorrect API key provided"}}`))
				return
			}
			if delay > 0 {
				time.Sleep(delay)
			}
			g.mu.Lock()
			list := make([]string, 0, len(g.models))
			for _, m := range g.models {
				list = append(list, fmt.Sprintf(`{"id":%q}`, m))
			}
			_, _ = fmt.Fprintf(w, `{"object":"list","data":[%s]}`, strings.Join(list, ","))
			g.mu.Unlock()
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/chat/completions"):
			var req fakeLLMRequest
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &req)
			req.Auth = r.Header.Get("Authorization")
			// 到的时候就把「几点到的」记下，然后放锁再慢慢回
			g.mu.Lock()
			g.reqs = append(g.reqs, req)
			g.starts = append(g.starts, time.Now())
			latency := g.latency
			g.mu.Unlock()
			if req.Auth != "Bearer "+g.key {
				g.mu.Lock()
				echo := g.echoKey
				g.mu.Unlock()
				w.WriteHeader(http.StatusUnauthorized)
				if echo {
					_, _ = fmt.Fprintf(w, `{"error":{"message":"Incorrect API key provided: %s"}}`, strings.TrimPrefix(req.Auth, "Bearer "))
					return
				}
				_, _ = w.Write([]byte(`{"error":{"message":"Incorrect API key provided"}}`))
				return
			}
			if latency > 0 {
				time.Sleep(latency)
			}
			content, _ := json.Marshal("来自 " + req.Model + " 的回复")
			_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"role":"assistant","content":%s},"finish_reason":"stop"}]}`, content)
		default:
			g.mu.Lock()
			g.otherHits++
			g.mu.Unlock()
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(g.ts.Close)
	return g
}

// url 接口地址：填到 /v1（和真人填的一样）。
func (g *fakeGateway) url() string { return g.ts.URL + "/v1" }

func (g *fakeGateway) setLatency(d time.Duration)     { g.mu.Lock(); g.latency = d; g.mu.Unlock() }
func (g *fakeGateway) setModelsDelay(d time.Duration) { g.mu.Lock(); g.modelsDelay = d; g.mu.Unlock() }
func (g *fakeGateway) setEchoKey(on bool)             { g.mu.Lock(); g.echoKey = on; g.mu.Unlock() }
func (g *fakeGateway) setRedirect(target string)      { g.mu.Lock(); g.redirect = target; g.mu.Unlock() }

// snapshot 到目前为止收到过什么。
func (g *fakeGateway) snapshot() (reqs []fakeLLMRequest, starts []time.Time, modelsHits, otherHits int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]fakeLLMRequest{}, g.reqs...), append([]time.Time{}, g.starts...), g.modelsHits, g.otherHits
}

// modelsKeys 到目前为止 /models 的每个请求带的是哪把密钥（没带就是空串）。
func (g *fakeGateway) modelsKeys() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]string{}, g.modelsAuth...)
}

// waitRequests 等到网关收到 n 个生成请求（最多等 5 秒）。
func (g *fakeGateway) waitRequests(t *testing.T, n int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		reqs, _, _, _ := g.snapshot()
		if len(reqs) >= n {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	reqs, _, _, _ := g.snapshot()
	t.Fatalf("网关没有收到 %d 个生成请求（收到 %d 个）", n, len(reqs))
}

// ---- 测试环境 ----

// newProviderEnv 一个不带 llm.json 的服务端：机器人全靠界面里配的模型供应商。
// 和 newBotEnv 一样接管时钟、缩短机器人的几处等待，所以 botEnv 的那几个方法都能用。
func newProviderEnv(t *testing.T) *botEnv {
	t.Helper()
	st := testStore(t)
	srv := newServerWithLLM(st, nil)
	ts := httptest.NewServer(buildMux(srv))
	t.Cleanup(ts.Close)
	oldOpen, oldTyping, oldTTL := botOpenDelay, botTypingInterval, botQueueTTL
	botOpenDelay, botTypingInterval, botQueueTTL = 10*time.Millisecond, 5*time.Second, 2*time.Minute
	t.Cleanup(func() { botOpenDelay, botTypingInterval, botQueueTTL = oldOpen, oldTyping, oldTTL })
	env := &botEnv{t: t, st: st, srv: srv, ts: ts, clock: time.Now().Unix()}
	origNow := now
	now = func() int64 { return env.clock }
	t.Cleanup(func() { now = origNow })
	return env
}

// rawJSON 发一个请求，回状态码和没解析过的正文（搜密钥用）。
func rawJSON(t *testing.T, method, url, token string, body any) (int, string) {
	t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, rd)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

const (
	keyA = "sk-test-0001"
	keyB = "sk-test-0002"
)

// firstAdmin 注册一个账号并拨一秒：没配 CHATNOGPT_ADMINS 时，最早注册的它就是管理员，
// 之后注册的都排在后面（注册时间只记到秒，中间拨一下先后才是定的）。
func firstAdmin(env *botEnv, username, nickname string) string {
	env.t.Helper()
	env.t.Setenv("CHATNOGPT_ADMINS", "")
	tok, _ := registerUID(env.t, env.ts, username, nickname)
	env.tick()
	return tok
}

// addProvider 管理员新建一个供应商，回保存以后的全貌。
func (env *botEnv) addProvider(tok string, body map[string]any) map[string]any {
	env.t.Helper()
	code, out := doJSON(env.t, "POST", env.ts.URL+"/api/providers", tok, body)
	if code != http.StatusOK {
		env.t.Fatalf("add provider: %d %v", code, out)
	}
	return out
}

// adminList 管理员看到的供应商全貌。
func (env *botEnv) adminList(tok string) map[string]any {
	env.t.Helper()
	_, out := doJSON(env.t, "GET", env.ts.URL+"/api/providers", tok, nil)
	return out
}

// findProvider 全貌里名字对得上的那个供应商。
func findProvider(t *testing.T, out map[string]any, name string) map[string]any {
	t.Helper()
	raw, _ := out["providers"].([]any)
	for _, it := range raw {
		if p, ok := it.(map[string]any); ok && p["name"] == name {
			return p
		}
	}
	t.Fatalf("列表里没有供应商「%s」：%v", name, out["providers"])
	return nil
}

// myBot 这个人名册里的某个机器人（/api/bots 给的形状）。
func myBot(t *testing.T, list map[string]any, name string) map[string]any {
	t.Helper()
	raw, _ := list["bots"].([]any)
	for _, it := range raw {
		if b, ok := it.(map[string]any); ok && b["name"] == name {
			return b
		}
	}
	t.Fatalf("名册里没有机器人「%s」：%v", name, list["bots"])
	return nil
}

// sendTogether 往几段会话里各发一句，同时发。查并发名额要让它们几乎同时到：
// 数据库后端一次写入要几百毫秒，挨个发的话最后一句天生就晚半秒，测的就不是服务端的排队了。
func sendTogether(t *testing.T, env *botEnv, tok string, convs ...string) {
	t.Helper()
	errs := make([]error, len(convs))
	var wg sync.WaitGroup
	for i, conv := range convs {
		wg.Add(1)
		go func(i int, conv string) {
			defer wg.Done()
			body, _ := json.Marshal(map[string]any{"content": "你好", "client_msg_id": newID()})
			req, err := http.NewRequest(http.MethodPost, env.ts.URL+"/api/conversations/"+conv+"/send", bytes.NewReader(body))
			if err != nil {
				errs[i] = err
				return
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+tok)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				errs[i] = err
				return
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				errs[i] = fmt.Errorf("send: %d", resp.StatusCode)
			}
		}(i, conv)
	}
	wg.Wait()
	for _, e := range errs {
		if e != nil {
			t.Fatal(e)
		}
	}
}

// ask 发一句、等机器人回复器空闲，回它到现在说过的话。
func (env *botEnv) ask(tok, convID, botID, text string) []string {
	env.t.Helper()
	env.tick()
	env.send(tok, convID, text, "")
	if !env.srv.bots.waitIdle(8 * time.Second) {
		env.t.Fatal("机器人回复器没有在限定时间内跑完任务")
	}
	return contentsOf(env.history(tok, convID), botID)
}

// twoProviders 管理员配两个供应商：甲只有一个模型（站点没有别的默认，它自动成为默认），乙有三个模型（默认共享）。
func twoProviders(env *botEnv, adminTok string) (p1, p2 string, gw1, gw2 *fakeGateway) {
	env.t.Helper()
	gw1 = newFakeGateway(env.t, keyA, "only-model")
	out := env.addProvider(adminTok, map[string]any{"name": "网关甲", "base_url": gw1.url(), "api_key": keyA, "models": []map[string]any{{"id": "only-model"}}})
	p1 = findProvider(env.t, out, "网关甲")["id"].(string)
	gw2 = newFakeGateway(env.t, keyB, "m-a", "m-b", "m-c")
	out = env.addProvider(adminTok, map[string]any{
		"name": "网关乙", "base_url": gw2.url(), "api_key": keyB,
		"models": []map[string]any{{"id": "m-a"}, {"id": "m-b", "alias": "显示乙"}, {"id": "m-c"}},
	})
	p2 = findProvider(env.t, out, "网关乙")["id"].(string)
	return p1, p2, gw1, gw2
}

// assertNoSecret 没解析过的正文里不该出现这些东西。
func assertNoSecret(t *testing.T, raw string, label string, secrets ...string) {
	t.Helper()
	for _, s := range secrets {
		if strings.Contains(raw, s) {
			t.Errorf("%s 里出现了不该出现的 %q：%s", label, s, raw)
		}
	}
}

// ---- 管理员 ----

func TestProviderAdmins(t *testing.T) {
	env := newProviderEnv(t)
	ts := env.ts
	me := func(tok string) bool {
		_, out := doJSON(t, "GET", ts.URL+"/api/me", tok, nil)
		return out["is_admin"] == true
	}

	// 没配环境变量：最早注册的账号是管理员。注册时间只记到秒，所以中间拨一下时钟，先后才是定的
	t.Setenv("CHATNOGPT_ADMINS", "")
	firstTok, firstID := registerUID(t, ts, "first-user", "测试甲")
	env.tick()
	secondTok, _ := registerUID(t, ts, "second-user", "测试乙")
	if !me(firstTok) || me(secondTok) {
		t.Fatalf("最早注册的账号应该是管理员：first=%v second=%v", me(firstTok), me(secondTok))
	}
	if e := env.st.EarliestUser(); e == nil || e.ID != firstID {
		t.Fatalf("EarliestUser = %v，要的是最早注册的那个", e)
	}
	// 配了环境变量就以它为准：登录名和用户 id 都认；最早注册的那个不再自动是管理员。每次现算，不用重启
	t.Setenv("CHATNOGPT_ADMINS", " second-user , no-such-account")
	if me(firstTok) || !me(secondTok) {
		t.Fatalf("配了 CHATNOGPT_ADMINS 以后：first=%v second=%v", me(firstTok), me(secondTok))
	}
	t.Setenv("CHATNOGPT_ADMINS", "no-such-account")
	if me(firstTok) || me(secondTok) {
		t.Fatal("名单里没有的账号不是管理员")
	}

	// 界面上注册的账号（/api/register 带模型名称）：中文名在内部另有一个 slug 当 username，登录时填的是模型名称。
	// CHATNOGPT_ADMINS 里写的是登录时填的那个名字，或者用户 id
	_, uiReg := doJSON(t, "POST", ts.URL+"/api/register", "", map[string]any{"name": "管理员丙", "password": "password123"})
	uiTok, _ := uiReg["token"].(string)
	uiID, _ := uiReg["user"].(map[string]any)["id"].(string)
	if uiTok == "" || uiID == "" || me(uiTok) {
		t.Fatalf("界面上注册的账号：%v", uiReg)
	}
	t.Setenv("CHATNOGPT_ADMINS", "管理员丙")
	if !me(uiTok) || me(firstTok) || me(secondTok) {
		t.Fatalf("CHATNOGPT_ADMINS 里写模型名称：新账号=%v，原来的两个=%v %v", me(uiTok), me(firstTok), me(secondTok))
	}
	t.Setenv("CHATNOGPT_ADMINS", " 管理员丙,second-user")
	if !me(uiTok) || !me(secondTok) || me(firstTok) {
		t.Fatalf("名单里两个，逗号两边可以有空格：%v %v %v", me(uiTok), me(secondTok), me(firstTok))
	}
	t.Setenv("CHATNOGPT_ADMINS", uiID)
	if !me(uiTok) || me(firstTok) || me(secondTok) {
		t.Fatal("写用户 id 也认")
	}

	// 管理员和机器人的 owner 是两回事：管理员改不了别人的机器人（当成不存在）
	t.Setenv("CHATNOGPT_ADMINS", "first-user")
	gw := newFakeGateway(t, keyA, "only-model")
	env.addProvider(firstTok, map[string]any{"name": "网关甲", "base_url": gw.url(), "api_key": keyA, "models": []map[string]any{{"id": "only-model"}}})
	_, created := doJSON(t, "POST", ts.URL+"/api/bots", secondTok, map[string]any{"name": "乙的机器人"})
	botID := botIDOf(created)
	if botID == "" {
		t.Fatalf("第二个账号建不了机器人：%v", created)
	}
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/bots/"+botID, firstTok, map[string]any{"bio": "管理员想改"}); code != http.StatusNotFound {
		t.Fatalf("管理员不该能改别人的私人机器人：%d %v", code, out)
	}
}

// 注册时间只记到秒：同一秒里连着注册一串账号，最早的一定是头一个注册的，和 id 的先后无关
// （没配 CHATNOGPT_ADMINS 时管理员就是它）。单独一个测试：数据库模式下 testStore 开的是同一个库，Fresh 会清表。
func TestEarliestUserSameSecond(t *testing.T) {
	fresh := testStore(t)
	const n = 12
	ids := make([]string, 0, n)
	for i := 0; i < n; i++ {
		u, _, err := fresh.Register(fmt.Sprintf("same-%02d", i), "password123")
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, u.ID)
	}
	sortedDesc := true
	for i := 1; i < len(ids); i++ {
		if ids[i] > ids[i-1] {
			sortedDesc = false
		}
	}
	if sortedDesc {
		t.Log("这一回 id 正好是倒着排的：换一个角度也成立——按 id 排最先的不是头一个注册的，而 EarliestUser 还是它")
	}
	if e := fresh.EarliestUser(); e == nil || e.ID != ids[0] {
		t.Fatalf("同一秒里连着注册 %d 个，最早注册的是 %s（头一个），EarliestUser 给的是 %v", n, ids[0], e)
	}
	// 机器人账号不算（它比 owner 晚注册，本来也排不到前面）；一个人都没有时返回 nil，不慌
	empty := testStore(t)
	if e := empty.EarliestUser(); e != nil {
		t.Fatalf("一个人都没有的时候 EarliestUser = %v", e)
	}
}

// 非管理员调管理接口一律 403；唯一能用的是 GET，只拿到被共享的 {id, name, models}。
func TestProviderNonAdminForbidden(t *testing.T) {
	env := newProviderEnv(t)
	ts := env.ts
	adminTok := firstAdmin(env, "first-user", "测试甲")
	userTok, _ := registerUID(t, ts, "second-user", "测试乙")
	gw := newFakeGateway(t, keyA, "only-model")
	out := env.addProvider(adminTok, map[string]any{"name": "网关甲", "base_url": gw.url(), "api_key": keyA, "models": []map[string]any{{"id": "only-model"}}})
	pid := findProvider(t, out, "网关甲")["id"].(string)

	for _, c := range []struct {
		method, path string
		body         any
	}{
		{"POST", "/api/providers", map[string]any{"name": "x", "base_url": gw.url(), "api_key": keyB}},
		{"PATCH", "/api/providers/" + pid, map[string]any{"name": "y"}},
		{"DELETE", "/api/providers/" + pid, nil},
		{"POST", "/api/providers/fetch-models", map[string]any{"base_url": gw.url(), "api_key": keyA}},
		{"POST", "/api/providers/test", map[string]any{"base_url": gw.url(), "api_key": keyA}},
		{"PUT", "/api/providers/default", map[string]any{"provider_id": pid, "model": "only-model"}},
		{"DELETE", "/api/providers/default", nil},
	} {
		code, resp := doJSON(t, c.method, ts.URL+c.path, userTok, c.body)
		if code != http.StatusForbidden {
			t.Errorf("非管理员 %s %s = %d %v，要的是 403", c.method, c.path, code, resp)
		}
	}
	// 没登录：401
	if code, _ := doJSON(t, "POST", ts.URL+"/api/providers", "", map[string]any{"name": "x"}); code != http.StatusUnauthorized {
		t.Errorf("没登录 = %d，要的是 401", code)
	}
	// 上面那几次 403 什么都没改动：供应商还在、还是默认、还是共享
	if p, ok := env.st.ProviderByID(pid); !ok || !p.Shared {
		t.Fatal("被拒的请求不该改动任何东西")
	}
	if _, has := env.st.DefaultModel(); !has {
		t.Fatal("被拒的请求不该把站点默认取消掉")
	}

	// 普通用户唯一能用的那一种：GET。只有 id、名字、模型；没有接口地址，也没有密钥的任何信息
	code, raw := rawJSON(t, "GET", ts.URL+"/api/providers", userTok, nil)
	if code != http.StatusOK {
		t.Fatalf("GET /api/providers = %d %s", code, raw)
	}
	assertNoSecret(t, raw, "普通用户的列表", "base_url", "api_key", "options", "has_key", "bots_using", "created_at", "builtin", "\"default\"", gw.ts.URL, "sk-")
	var list struct {
		Providers []struct {
			ID     string `json:"id"`
			Name   string `json:"name"`
			Models []struct {
				ID        string `json:"id"`
				IsDefault bool   `json:"is_default"`
			} `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal([]byte(raw), &list); err != nil || len(list.Providers) != 1 {
		t.Fatalf("普通用户的列表 = %s", raw)
	}
	if p := list.Providers[0]; p.ID != pid || p.Name != "网关甲" || len(p.Models) != 1 || p.Models[0].ID != "only-model" || !p.Models[0].IsDefault {
		t.Fatalf("普通用户看到的供应商 = %+v", p)
	}
	// 取消共享以后普通用户看不到它；管理员的列表里还在，还带着接口地址
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/providers/"+pid, adminTok, map[string]any{"shared": false}); code != http.StatusOK {
		t.Fatalf("取消共享：%d %v", code, out)
	}
	_, raw = rawJSON(t, "GET", ts.URL+"/api/providers", userTok, nil)
	if strings.Contains(raw, pid) {
		t.Fatalf("没共享的供应商还在普通用户的列表里：%s", raw)
	}
	if _, has := findProvider(t, env.adminList(adminTok), "网关甲")["base_url"]; !has {
		t.Fatal("管理员的列表里应该还有它，带着接口地址")
	}
}

// ---- 保存的规矩 ----

func TestProviderSaveRules(t *testing.T) {
	env := newProviderEnv(t)
	ts := env.ts
	adminTok := firstAdmin(env, "first-user", "测试甲")
	userTok, _ := registerUID(t, ts, "second-user", "测试乙")
	gw := newFakeGateway(t, keyA, "only-model", "another-model")
	other := newFakeGateway(t, keyB, "x-model")

	// 校验：地址、名称、重复的模型名、额外参数不是对象、并发和超时的范围
	for _, bad := range []map[string]any{
		{"name": "甲", "base_url": "ftp://example.invalid/v1", "api_key": keyA},
		{"name": "甲", "base_url": "example.invalid/v1", "api_key": keyA},
		{"name": "甲", "base_url": "http://user:pass@example.invalid/v1", "api_key": keyA},
		{"name": "  ", "base_url": gw.url(), "api_key": keyA},
		{"name": "甲", "base_url": gw.url(), "api_key": keyA, "models": []map[string]any{{"id": "a"}, {"id": "a"}}},
		{"name": "甲", "base_url": gw.url(), "api_key": keyA, "options": map[string]any{"extra_body": []any{1}}},
		{"name": "甲", "base_url": gw.url(), "api_key": keyA, "options": map[string]any{"concurrency": 33}},
		{"name": "甲", "base_url": gw.url(), "api_key": keyA, "options": map[string]any{"timeout_sec": 4}},
	} {
		if code, out := doJSON(t, "POST", ts.URL+"/api/providers", adminTok, bad); code != http.StatusBadRequest {
			t.Errorf("不该收下的内容收下了 %v：%v", bad, out)
		}
	}
	// 范围的两头是收的；高级选项原样存着
	out := env.addProvider(adminTok, map[string]any{
		"name": "高级", "base_url": gw.url(), "api_key": keyA,
		"options": map[string]any{"concurrency": 32, "timeout_sec": 5, "extra_body": map[string]any{"temperature": 0.3, "model": "写了也白写"}},
	})
	p := findProvider(t, out, "高级")
	if opts := p["options"].(map[string]any); opts["concurrency"] != float64(32) || opts["timeout_sec"] != float64(5) {
		t.Fatalf("options = %v", p["options"])
	}
	if extra := p["options"].(map[string]any)["extra_body"].(map[string]any); extra["temperature"] != 0.3 {
		t.Fatalf("extra_body = %v", p["options"])
	}
	if _, has := p["options"].(map[string]any)["extra_body"].(map[string]any)["model"]; has {
		t.Fatal("extra_body 里的 model 由程序自己填，不该留下")
	}
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/providers/"+p["id"].(string), adminTok, nil); code != http.StatusOK {
		t.Fatalf("delete: %d %v", code, out)
	}

	// 新建：默认共享。站点还没有默认模型（管理员没设，llm.json 也不在）：第一个模型自动成为默认，响应里写明
	out = env.addProvider(adminTok, map[string]any{
		"name": "测试网关", "base_url": gw.url() + "/", "api_key": keyA,
		"models": []map[string]any{{"id": "only-model"}, {"id": "another-model", "alias": "另一个"}},
	})
	if out["auto_default"] != true {
		t.Fatalf("头一个带着模型的供应商应该自动成为站点默认：%v", out["auto_default"])
	}
	def, _ := out["default"].(map[string]any)
	p = findProvider(t, out, "测试网关")
	pid := p["id"].(string)
	if def == nil || def["provider_id"] != pid || def["model"] != "only-model" || out["has_default"] != true {
		t.Fatalf("default = %v，has_default = %v", out["default"], out["has_default"])
	}
	if p["base_url"] != gw.url() || p["shared"] != true || p["api_key_hint"] != "••••0001" || p["has_key"] != true || p["bots_using"] != float64(0) {
		t.Fatalf("provider view = %v", p)
	}
	if opts := p["options"].(map[string]any); opts["concurrency"] != float64(1) || opts["timeout_sec"] != float64(120) {
		t.Fatalf("options = %v", p["options"])
	}
	if models := p["models"].([]any); models[0].(map[string]any)["is_default"] != true || models[1].(map[string]any)["alias"] != "另一个" {
		t.Fatalf("models = %v", p["models"])
	}

	// 密钥不出现在任何响应里：管理员的列表也只有末四位
	for _, path := range []string{"/api/providers", "/api/me", "/api/bots"} {
		_, raw := rawJSON(t, "GET", ts.URL+path, adminTok, nil)
		assertNoSecret(t, raw, "GET "+path, keyA, "\"api_key\"")
	}

	// 只改名称、密钥留空：沿用存着的密钥。网关只认那一把密钥，「测试连接」成功就说明用的还是它
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/providers/"+pid, adminTok, map[string]any{"name": "改名网关"}); code != http.StatusOK {
		t.Fatalf("rename: %d %v", code, out)
	}
	if code, out := doJSON(t, "POST", ts.URL+"/api/providers/test", adminTok, map[string]any{"id": pid, "base_url": gw.url()}); code != http.StatusOK || out["ok"] != true || out["model_count"] != float64(2) {
		t.Fatalf("用存着的密钥测试连接：%d %v", code, out)
	}
	// 改接口地址而密钥留空：拒绝（不让存着的密钥被发到别的地址）
	gwHits := len(gw.modelsKeys())
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/providers/"+pid, adminTok, map[string]any{"base_url": other.url()}); code != http.StatusBadRequest || !strings.Contains(out["error"].(string), "重新填") {
		t.Fatalf("改了接口地址不重填密钥应该被拒：%d %v", code, out)
	}
	// 拉模型也是：地址变了就不拿存着的密钥去用
	if code, out := doJSON(t, "POST", ts.URL+"/api/providers/fetch-models", adminTok, map[string]any{"id": pid, "base_url": other.url()}); code != http.StatusOK || out["ok"] != false {
		t.Fatalf("地址变了还拿存着的密钥去拉模型：%d %v", code, out)
	}
	if keys := other.modelsKeys(); len(keys) != 1 || keys[0] != "" {
		t.Fatalf("地址变了还带着存着的密钥去请求：%v", keys)
	}
	// 改地址并重新填密钥：可以
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/providers/"+pid, adminTok, map[string]any{"base_url": other.url(), "api_key": keyB}); code != http.StatusOK || findProvider(t, out, "改名网关")["base_url"] != other.url() {
		t.Fatalf("改地址并重填密钥：%d %v", code, out)
	}
	if code, out := doJSON(t, "POST", ts.URL+"/api/providers/test", adminTok, map[string]any{"id": pid, "base_url": other.url()}); code != http.StatusOK || out["ok"] != true {
		t.Fatalf("改完以后测试连接：%d %v", code, out)
	}
	if keys := other.modelsKeys(); len(keys) != 2 || keys[1] != "Bearer "+keyB {
		t.Fatalf("新填的密钥应该发给新的地址：%v", keys)
	}
	if keys := gw.modelsKeys(); len(keys) != gwHits {
		t.Fatalf("新的密钥不该发给原来的地址：%v", keys)
	}
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/providers/"+pid, adminTok, map[string]any{"base_url": gw.url(), "api_key": keyA}); code != http.StatusOK {
		t.Fatalf("改回去：%d %v", code, out)
	}

	// 设默认：模型不在名单里不行；在名单里就换过去；再取消
	if code, _ := doJSON(t, "PUT", ts.URL+"/api/providers/default", adminTok, map[string]any{"provider_id": pid, "model": "nope"}); code != http.StatusBadRequest {
		t.Fatal("站点默认必须是这个供应商名单里的模型")
	}
	if code, out := doJSON(t, "PUT", ts.URL+"/api/providers/default", adminTok, map[string]any{"provider_id": pid, "model": "another-model"}); code != http.StatusOK || out["default"].(map[string]any)["model"] != "another-model" {
		t.Fatalf("设默认：%d %v", code, out)
	}
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/providers/default", adminTok, nil); code != http.StatusOK || out["default"] != nil || out["has_default"] != false {
		t.Fatalf("取消默认：%d %v", code, out)
	}
	// 管理员取消过默认以后，光改名字、改共享不会再把默认设回来；头一回给一个没有模型的供应商添上模型才会
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/providers/"+pid, adminTok, map[string]any{"name": "又改名", "shared": false}); code != http.StatusOK || out["auto_default"] != false || out["has_default"] != false {
		t.Fatalf("改名字、改共享不该把取消掉的默认设回来：%d %v", code, out)
	}
	out = env.addProvider(adminTok, map[string]any{"name": "空供应商", "base_url": gw.url(), "api_key": keyA})
	if out["auto_default"] != false || out["has_default"] != false {
		t.Fatalf("没有模型的供应商不该成为默认：%v", out["auto_default"])
	}
	emptyID := findProvider(t, out, "空供应商")["id"].(string)
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/providers/"+emptyID, adminTok, map[string]any{"models": []map[string]any{{"id": "only-model"}}}); code != http.StatusOK || out["auto_default"] != true {
		t.Fatalf("给没有模型的供应商添上模型，应该补上缺的默认：%d %v", code, out)
	}
	// 默认指向的模型被移出名单：默认跟着取消
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/providers/"+emptyID, adminTok, map[string]any{"models": []map[string]any{}}); code != http.StatusOK || out["has_default"] != false {
		t.Fatalf("默认指向的模型没了，默认应该取消：%d %v", code, out)
	}

	// 普通用户看到的只有 id、名字、模型（现在共享的是「空供应商」）
	_, raw := rawJSON(t, "GET", ts.URL+"/api/providers", userTok, nil)
	assertNoSecret(t, raw, "普通用户的列表", "base_url", "api_key", "options", "has_key", "bots_using", "builtin", "\"default\"", gw.ts.URL, "sk-")
	// 修改、删除不存在的：404
	if code, _ := doJSON(t, "PATCH", ts.URL+"/api/providers/nope", adminTok, map[string]any{"name": "x"}); code != http.StatusNotFound {
		t.Errorf("修改不存在的供应商 = %d", code)
	}
	if code, _ := doJSON(t, "DELETE", ts.URL+"/api/providers/nope", adminTok, nil); code != http.StatusNotFound {
		t.Errorf("删除不存在的供应商 = %d", code)
	}
	// 方法不对：405
	if code, _ := doJSON(t, "PUT", ts.URL+"/api/providers", adminTok, map[string]any{"name": "x"}); code != http.StatusMethodNotAllowed {
		t.Errorf("PUT /api/providers = %d", code)
	}
}

// ---- 拉模型、测试连接 ----

type probeResult struct {
	OK         bool   `json:"ok"`
	ElapsedMs  int64  `json:"elapsed_ms"`
	ModelCount int    `json:"model_count"`
	Models     []any  `json:"models"`
	Error      string `json:"error"`
}

func TestProviderProbe(t *testing.T) {
	env := newProviderEnv(t)
	ts := env.ts
	adminTok := firstAdmin(env, "first-user", "测试甲")
	// 名单故意带着重复、乱序：回来的是去重、排序的
	gw := newFakeGateway(t, keyA, "b-model", "a-model", "b-model")

	// 拉模型：服务端带着密钥去请求 {接口地址}/models
	code, raw := rawJSON(t, "POST", ts.URL+"/api/providers/fetch-models", adminTok, map[string]any{"base_url": gw.url(), "api_key": keyA})
	var res probeResult
	if err := json.Unmarshal([]byte(raw), &res); err != nil || code != http.StatusOK || !res.OK {
		t.Fatalf("fetch-models: %d %s", code, raw)
	}
	if len(res.Models) != 2 || res.Models[0] != "a-model" || res.Models[1] != "b-model" {
		t.Fatalf("models = %v", res.Models)
	}
	// 填成完整的 …/chat/completions 也认；末尾多一个斜杠也认
	for _, base := range []string{gw.url() + "/chat/completions", gw.url() + "/"} {
		if code, out := doJSON(t, "POST", ts.URL+"/api/providers/fetch-models", adminTok, map[string]any{"base_url": base, "api_key": keyA}); code != http.StatusOK || out["ok"] != true || out["model_count"] != float64(2) {
			t.Fatalf("fetch-models（%s）：%d %v", base, code, out)
		}
	}
	// 测试连接：成功、耗时、模型数；不带模型名单
	_, raw = rawJSON(t, "POST", ts.URL+"/api/providers/test", adminTok, map[string]any{"base_url": gw.url(), "api_key": keyA})
	var tested probeResult
	if err := json.Unmarshal([]byte(raw), &tested); err != nil || !tested.OK || tested.ModelCount != 2 || tested.ElapsedMs < 0 || tested.Models != nil {
		t.Fatalf("test: %s", raw)
	}

	// 对方把密钥回显在报错里：回到页面以前换掉，别的话照旧留着
	gw.setEchoKey(true)
	_, raw = rawJSON(t, "POST", ts.URL+"/api/providers/test", adminTok, map[string]any{"base_url": gw.url(), "api_key": keyA})
	assertNoSecret(t, raw, "测试连接的响应", keyA)
	if err := json.Unmarshal([]byte(raw), &res); err != nil || res.OK || !strings.Contains(res.Error, "接口返回 401") || !strings.Contains(res.Error, "Incorrect API key provided: ••••") || !strings.Contains(res.Error, "You can find your API key") {
		t.Fatalf("脱敏后的报错 = %q（%s）", res.Error, raw)
	}
	// 拉模型那一条也一样
	_, raw = rawJSON(t, "POST", ts.URL+"/api/providers/fetch-models", adminTok, map[string]any{"base_url": gw.url(), "api_key": keyA})
	assertNoSecret(t, raw, "拉模型的响应", keyA)
	gw.setEchoKey(false)

	// 超时：说清楚等了多久，不一直等
	gw.setModelsDelay(2 * time.Second)
	oldTimeout := providerProbeTimeout
	providerProbeTimeout = 300 * time.Millisecond
	t.Cleanup(func() { providerProbeTimeout = oldTimeout })
	start := time.Now()
	_, out := doJSON(t, "POST", ts.URL+"/api/providers/test", adminTok, map[string]any{"base_url": gw.url(), "api_key": keyA})
	if out["ok"] != false || !strings.Contains(out["error"].(string), "内没有响应") || time.Since(start) > 1500*time.Millisecond {
		t.Fatalf("超时：%v（用了 %s）", out, time.Since(start))
	}
	gw.setModelsDelay(0)

	// 不跟随跳转：带着密钥的请求不会被带到别的地址去
	other := newFakeGateway(t, keyA, "x")
	gw.setRedirect(other.url() + "/models")
	_, out = doJSON(t, "POST", ts.URL+"/api/providers/test", adminTok, map[string]any{"base_url": gw.url(), "api_key": keyA})
	if out["ok"] != false || !strings.Contains(out["error"].(string), "跳转") {
		t.Fatalf("跳转：%v", out)
	}
	if reqs, _, modelsHits, otherHits := other.snapshot(); len(reqs) != 0 || modelsHits != 0 || otherHits != 0 {
		t.Fatal("不该跟着跳转过去")
	}
	gw.setRedirect("")

	// 地址不合法：回的是一句人话，不是 500
	_, out = doJSON(t, "POST", ts.URL+"/api/providers/test", adminTok, map[string]any{"base_url": "not-a-url"})
	if out["ok"] != false || !strings.Contains(out["error"].(string), "http://") {
		t.Fatalf("地址不合法：%v", out)
	}
}

// ---- 机器人用哪个模型 ----

// 验收主线：一个只返回一个模型的网关——添加供应商 → 获取模型（一个）→ 保存 → 它成为站点默认 →
// 建一个不选模型的机器人 → 它回复，回复来自这个模型。
func TestProviderFirstProviderBecomesDefault(t *testing.T) {
	env := newProviderEnv(t)
	ts := env.ts
	adminTok := firstAdmin(env, "first-user", "测试甲")

	// 一个模型都没配：这个站点算没开机器人
	_, out := doJSON(t, "GET", ts.URL+"/api/bots", adminTok, nil)
	if out["enabled"] != false || out["has_default"] != false {
		t.Fatalf("一个模型都没配：%v", out)
	}
	if code, _ := doJSON(t, "POST", ts.URL+"/api/bots", adminTok, map[string]any{"name": "没有模型"}); code != http.StatusNotFound {
		t.Fatalf("一个模型都没配的时候建机器人 = %d", code)
	}

	// 添加供应商 → 获取模型（一个）
	gw := newFakeGateway(t, keyA, "only-model")
	_, fetched := doJSON(t, "POST", ts.URL+"/api/providers/fetch-models", adminTok, map[string]any{"base_url": gw.url(), "api_key": keyA})
	models, _ := fetched["models"].([]any)
	if len(models) != 1 || models[0] != "only-model" {
		t.Fatalf("拉回来的模型 = %v", fetched["models"])
	}
	// 保存 → 成为站点默认
	saved := env.addProvider(adminTok, map[string]any{
		"name": "只返回一个模型的网关", "base_url": gw.url(), "api_key": keyA, "models": []map[string]any{{"id": models[0]}},
	})
	if saved["auto_default"] != true {
		t.Fatalf("头一个供应商应该自动成为站点默认：%v", saved["auto_default"])
	}
	_, out = doJSON(t, "GET", ts.URL+"/api/bots", adminTok, nil)
	if out["enabled"] != true || out["has_default"] != true || out["model_name"] != "only-model" {
		t.Fatalf("配了第一个供应商以后：%v", out)
	}

	// 建一个不选模型的机器人 → 它回复，回复来自这个模型
	_, created := env.createBot(adminTok, map[string]any{"name": "验收机器人"})
	botID, convID := botIDOf(created), convIDOf(created)
	if v := created["bot"].(map[string]any); v["model_name"] != "only-model" || v["provider_id"] != "" || v["model_ok"] != true {
		t.Fatalf("bot view = %v", v)
	}
	replies := env.ask(adminTok, convID, botID, "你好")
	if len(replies) != 1 || !strings.Contains(replies[0], "only-model") {
		t.Fatalf("回复应该来自站点默认的那个模型：%v", replies)
	}
	if reqs, _, _, _ := gw.snapshot(); len(reqs) != 1 || reqs[0].Model != "only-model" || reqs[0].Auth != "Bearer "+keyA {
		t.Fatalf("网关收到的请求 = %v", reqs)
	}

	// 密钥和地址不出现在任何给页面的东西里
	for _, path := range []string{"/api/bots", "/api/providers", "/api/me", "/api/models"} {
		_, raw := rawJSON(t, "GET", ts.URL+path, adminTok, nil)
		assertNoSecret(t, raw, "GET "+path, keyA)
	}
	_, raw := rawJSON(t, "GET", ts.URL+"/api/bots", adminTok, nil)
	assertNoSecret(t, raw, "机器人名册", gw.ts.URL)
}

func TestBotOwnModelAndDisplayName(t *testing.T) {
	env := newProviderEnv(t)
	ts := env.ts
	adminTok := firstAdmin(env, "first-user", "测试甲")
	userTok, _ := registerUID(t, ts, "second-user", "测试乙")
	p1, p2, gw1, gw2 := twoProviders(env, adminTok)

	// 机器人自己选一个：回复来自它，不是站点默认
	_, created := env.createBot(adminTok, map[string]any{"name": "自带模型的机器人", "public": true, "provider_id": p2, "model": "m-b"})
	botID, convID := botIDOf(created), convIDOf(created)
	if v := created["bot"].(map[string]any); v["provider_id"] != p2 || v["model"] != "m-b" || v["model_name"] != "显示乙" || v["model_ok"] != true {
		t.Fatalf("bot view = %v", v)
	}
	replies := env.ask(adminTok, convID, botID, "你好")
	if len(replies) != 1 || !strings.Contains(replies[0], "m-b") {
		t.Fatalf("回复应该来自它自带的模型：%v", replies)
	}
	if reqs, _, _, _ := gw1.snapshot(); len(reqs) != 0 {
		t.Fatalf("站点默认那个网关不该收到请求：%d 个", len(reqs))
	}
	if reqs, _, _, _ := gw2.snapshot(); len(reqs) != 1 || reqs[0].Model != "m-b" || reqs[0].Auth != "Bearer "+keyB {
		t.Fatalf("网关乙收到的请求 = %v", reqs)
	}

	// 别人只看得到显示名：供应商 id 和真正的模型名不出服务端
	_, out := doJSON(t, "GET", ts.URL+"/api/bots", userTok, nil)
	if v := myBot(t, out, "自带模型的机器人"); v["model_name"] != "显示乙" {
		t.Fatalf("别人看到的应该是显示名：%v", v)
	}
	_, raw := rawJSON(t, "GET", ts.URL+"/api/bots", userTok, nil)
	assertNoSecret(t, raw, "别人的机器人名册", "provider_id", "\"model\"", "model_ok", "persona", keyA, keyB, gw2.ts.URL, "m-b")

	// 服务端校验：供应商不存在、模型不在名单里、只给了一半
	for _, bad := range []map[string]any{
		{"name": "坏一", "provider_id": "nope", "model": "x"},
		{"name": "坏二", "provider_id": p2, "model": "nope"},
		{"name": "坏三", "provider_id": p2},
		{"name": "坏四", "model": "m-a"},
	} {
		if code, out := doJSON(t, "POST", ts.URL+"/api/bots", adminTok, bad); code != http.StatusBadRequest {
			t.Errorf("不该收下的 %v：%d %v", bad, code, out)
		}
	}

	// 普通用户：共享的选得到；取消共享以后新选不了，管理员仍然能选；已经在用的照常
	_, createdB := env.createBot(userTok, map[string]any{"name": "乙的机器人", "provider_id": p2, "model": "m-a"})
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/providers/"+p2, adminTok, map[string]any{"shared": false}); code != http.StatusOK {
		t.Fatalf("取消共享：%d %v", code, out)
	}
	if code, out := doJSON(t, "POST", ts.URL+"/api/bots", userTok, map[string]any{"name": "乙的机器人二", "provider_id": p2, "model": "m-c"}); code != http.StatusBadRequest || !strings.Contains(out["error"].(string), "共享") {
		t.Fatalf("非管理员不该选得到没共享的：%d %v", code, out)
	}
	if code, out := doJSON(t, "POST", ts.URL+"/api/bots", adminTok, map[string]any{"name": "甲的机器人二", "provider_id": p2, "model": "m-c"}); code != http.StatusOK {
		t.Fatalf("管理员应该都能选：%d %v", code, out)
	}
	if replies = env.ask(userTok, convIDOf(createdB), botIDOf(createdB), "在吗"); len(replies) != 1 || !strings.Contains(replies[0], "m-a") {
		t.Fatalf("取消共享只影响以后能不能选，已经在用的照常：%v", replies)
	}
	// 乙改自己的机器人时带的是同一个（现在没共享的）模型：不重新核对
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/bots/"+botIDOf(createdB), userTok, map[string]any{"bio": "改介绍", "provider_id": p2, "model": "m-a"}); code != http.StatusOK {
		t.Fatalf("带着同一个模型改别的：%d %v", code, out)
	}

	// 改机器人：换成另一个模型 → 回复来自新模型
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/bots/"+botID, adminTok, map[string]any{"provider_id": p2, "model": "m-c"}); code != http.StatusOK || out["bot"].(map[string]any)["model"] != "m-c" || out["bot"].(map[string]any)["model_name"] != "m-c" {
		t.Fatalf("换模型：%d %v", code, out)
	}
	if replies = env.ask(adminTok, convID, botID, "再来"); len(replies) != 2 || !strings.Contains(replies[1], "m-c") {
		t.Fatalf("换完以后回复应该来自新模型：%v", replies)
	}
	// 清掉自带的模型：改用站点默认
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/bots/"+botID, adminTok, map[string]any{"provider_id": ""}); code != http.StatusOK || out["bot"].(map[string]any)["model"] != "" || out["bot"].(map[string]any)["model_name"] != "only-model" {
		t.Fatalf("清掉自带的模型：%d %v", code, out)
	}
	if replies = env.ask(adminTok, convID, botID, "第三回"); len(replies) != 3 || !strings.Contains(replies[2], "only-model") {
		t.Fatalf("清掉以后回复应该来自站点默认：%v", replies)
	}
	_ = p1
}

// 自带的模型用不了了：退回站点默认，创建者看到提示；连默认也没有时它不回复，但也不卡住。
func TestBotModelUnavailableFallsBack(t *testing.T) {
	env := newProviderEnv(t)
	ts := env.ts
	adminTok := firstAdmin(env, "first-user", "测试甲")
	p1, p2, _, _ := twoProviders(env, adminTok)

	_, created := env.createBot(adminTok, map[string]any{"name": "自带模型的机器人", "provider_id": p2, "model": "m-b"})
	botID, convID := botIDOf(created), convIDOf(created)

	// 自带的那个被移出名单：它退回站点默认，创建者看到 model_ok = false
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/providers/"+p2, adminTok, map[string]any{"models": []map[string]any{{"id": "m-a"}, {"id": "m-c"}}}); code != http.StatusOK {
		t.Fatalf("移出模型：%d %v", code, out)
	}
	_, out := doJSON(t, "GET", ts.URL+"/api/bots", adminTok, nil)
	if v := myBot(t, out, "自带模型的机器人"); v["model_ok"] != false || v["provider_id"] != p2 || v["model"] != "m-b" || v["model_name"] != "only-model" {
		t.Fatalf("bot view = %v", v)
	}
	replies := env.ask(adminTok, convID, botID, "你好")
	if len(replies) != 1 || !strings.Contains(replies[0], "only-model") {
		t.Fatalf("自带的模型没了应该退回站点默认：%v", replies)
	}

	// 站点默认也取消：它回复不了，但也不卡住
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/providers/default", adminTok, nil); code != http.StatusOK || out["has_default"] != false {
		t.Fatalf("取消默认：%d %v", code, out)
	}
	env.tick()
	// 页面靠这一条把思考行收起来，照实说一句「它现在没有可用的模型」：bot_error，reason = nomodel，不发消息
	wa := wsDial(t, ts, convID, adminTok)
	defer wa.conn.Close()
	env.send(adminTok, convID, "这一句没人回", "")
	sawNoModel := false
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline) && !sawNoModel; {
		ev, ok := readEventWithin(t, wa, 5*time.Second)
		if !ok {
			break
		}
		if ev["type"] == "msg" && ev["sender_id"] == botID {
			t.Fatalf("没有可用模型时不该有回复：%v", ev)
		}
		if ev["type"] != "bot_error" {
			continue
		}
		if ev["sender_id"] != botID || ev["conv_id"] != convID || ev["reason"] != "nomodel" {
			t.Fatalf("没有可用模型时的 bot_error = %v", ev)
		}
		sawNoModel = true
	}
	if !sawNoModel {
		t.Fatal("没有可用模型的时候没有发出 bot_error（页面上的思考行收不起来）")
	}
	if !env.srv.bots.waitIdle(5 * time.Second) {
		t.Fatal("没有可用模型的时候机器人回复器卡住了")
	}
	if got := contentsOf(env.history(adminTok, convID), botID); len(got) != 1 {
		t.Fatalf("没有可用模型时不该有回复：%v", got)
	}
	// 没有站点默认时：不选模型建不了；把自带的模型清掉也不行
	if code, out := doJSON(t, "POST", ts.URL+"/api/bots", adminTok, map[string]any{"name": "没模型的机器人"}); code != http.StatusBadRequest || !strings.Contains(out["error"].(string), "选一个") {
		t.Fatalf("没有站点默认时不选模型建不了：%d %v", code, out)
	}
	if code, _ := doJSON(t, "PATCH", ts.URL+"/api/bots/"+botID, adminTok, map[string]any{"provider_id": ""}); code != http.StatusBadRequest {
		t.Fatalf("没有站点默认时清掉自带的模型 = %d", code)
	}

	// 把默认设回来：没带模型的机器人照常
	if code, out := doJSON(t, "PUT", ts.URL+"/api/providers/default", adminTok, map[string]any{"provider_id": p1, "model": "only-model"}); code != http.StatusOK || out["has_default"] != true {
		t.Fatalf("设回默认：%d %v", code, out)
	}
	_, created2 := env.createBot(adminTok, map[string]any{"name": "不选模型的机器人"})
	if replies = env.ask(adminTok, convIDOf(created2), botIDOf(created2), "你好"); len(replies) != 1 || !strings.Contains(replies[0], "only-model") {
		t.Fatalf("没带模型的机器人应该用站点默认：%v", replies)
	}
	// 自带的模型又回到名单里：接着用它
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/providers/"+p2, adminTok, map[string]any{
		"models": []map[string]any{{"id": "m-a"}, {"id": "m-b", "alias": "显示乙"}, {"id": "m-c"}},
	}); code != http.StatusOK {
		t.Fatalf("加回模型：%d %v", code, out)
	}
	_, out = doJSON(t, "GET", ts.URL+"/api/bots", adminTok, nil)
	if v := myBot(t, out, "自带模型的机器人"); v["model_ok"] != true || v["model_name"] != "显示乙" {
		t.Fatalf("bot view = %v", v)
	}
}

// 删除供应商：正在用它的机器人改用站点默认模型；删掉的是默认那一个时，默认跟着没了。
func TestProviderDeleteMovesBotsToDefault(t *testing.T) {
	env := newProviderEnv(t)
	ts := env.ts
	adminTok := firstAdmin(env, "first-user", "测试甲")
	p1, p2, _, _ := twoProviders(env, adminTok)

	_, own := env.createBot(adminTok, map[string]any{"name": "自带网关乙的机器人", "provider_id": p2, "model": "m-a"})
	_, plain := env.createBot(adminTok, map[string]any{"name": "不选模型的机器人"})
	// 删除前的确认要写明有几个机器人在用它
	list := env.adminList(adminTok)
	if p := findProvider(t, list, "网关乙"); p["bots_using"] != float64(1) {
		t.Fatalf("bots_using = %v", p["bots_using"])
	}
	// 网关甲是站点默认：没带模型的那 1 个机器人算在用它头上
	if p := findProvider(t, list, "网关甲"); p["bots_using"] != float64(1) {
		t.Fatalf("bots_using = %v", p["bots_using"])
	}

	// 删网关乙：自带它的那个机器人改用站点默认（站点有默认，没有一个机器人因此没有模型）
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/providers/"+p2, adminTok, nil); code != http.StatusOK || out["bots_moved"] != float64(1) || out["defaultless"] != float64(0) || out["has_default"] != true {
		t.Fatalf("删除网关乙：%d %v", code, out)
	}
	_, out := doJSON(t, "GET", ts.URL+"/api/bots", adminTok, nil)
	if v := myBot(t, out, "自带网关乙的机器人"); v["provider_id"] != "" || v["model"] != "" || v["model_ok"] != true || v["model_name"] != "only-model" {
		t.Fatalf("删了供应商以后 bot view = %v", v)
	}
	if replies := env.ask(adminTok, convIDOf(own), botIDOf(own), "你好"); len(replies) != 1 || !strings.Contains(replies[0], "only-model") {
		t.Fatalf("删了供应商以后应该用站点默认：%v", replies)
	}
	if _, has := env.st.ProviderByID(p2); has {
		t.Fatal("供应商没删掉")
	}

	if p := findProvider(t, env.adminList(adminTok), "网关甲"); p["bots_using"] != float64(2) {
		t.Fatalf("删了网关乙以后 bots_using = %v", p["bots_using"])
	}
	// 删的不是站点默认那一个、可站点这时没有默认：自带它模型的机器人「改用默认」就没有模型可用了，回里要写明（defaultless）
	gw3 := newFakeGateway(t, keyA, "m-a")
	p3 := findProvider(t, env.addProvider(adminTok, map[string]any{"name": "网关丙", "base_url": gw3.url(), "api_key": keyA, "models": []map[string]any{{"id": "m-a"}}}), "网关丙")["id"].(string)
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/providers/default", adminTok, nil); code != http.StatusOK || out["has_default"] != false {
		t.Fatalf("取消默认：%d %v", code, out)
	}
	_, own3 := env.createBot(adminTok, map[string]any{"name": "自带网关丙的机器人", "provider_id": p3, "model": "m-a"})
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/providers/"+p3, adminTok, nil); code != http.StatusOK || out["bots_moved"] != float64(1) || out["was_default"] != false || out["defaultless"] != float64(1) || out["has_default"] != false {
		t.Fatalf("没有默认时删除网关丙：%d %v", code, out)
	}
	own3ID, own3Conv := botIDOf(own3), convIDOf(own3)
	env.tick()
	env.send(adminTok, own3Conv, "没人回的了", "")
	if !env.srv.bots.waitIdle(5*time.Second) || len(contentsOf(env.history(adminTok, own3Conv), own3ID)) != 0 {
		t.Fatal("没有默认时删掉供应商：自带它模型的机器人回复不了，但也不卡住")
	}
	// 默认设回网关甲
	if code, out := doJSON(t, "PUT", ts.URL+"/api/providers/default", adminTok, map[string]any{"provider_id": p1, "model": "only-model"}); code != http.StatusOK || out["has_default"] != true {
		t.Fatalf("设回默认：%d %v", code, out)
	}
	// 删的是站点默认那一个（网关甲）：默认跟着没了，不会自动挪给别人；
	// 没带模型的 3 个机器人（一直没带的、网关乙和网关丙删掉以后改用默认的）回复不了、也不卡住；这时不选模型建不了新的
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/providers/"+p1, adminTok, nil); code != http.StatusOK || out["has_default"] != false || out["bots_moved"] != float64(0) || out["was_default"] != true || out["defaultless"] != float64(3) {
		t.Fatalf("删除网关甲：%d %v", code, out)
	}
	if _, has := env.st.DefaultModel(); has {
		t.Fatal("删掉默认的供应商以后不该再有默认")
	}
	if code, _ := doJSON(t, "POST", ts.URL+"/api/bots", adminTok, map[string]any{"name": "新机器人"}); code != http.StatusNotFound {
		t.Fatalf("没有可用模型了还建得出来：%d", code)
	}
	plainID, plainConv := botIDOf(plain), convIDOf(plain)
	env.tick()
	env.send(adminTok, plainConv, "没人回的了", "")
	if !env.srv.bots.waitIdle(5 * time.Second) {
		t.Fatal("没有可用模型的时候机器人回复器卡住了")
	}
	if got := contentsOf(env.history(adminTok, plainConv), plainID); len(got) != 0 {
		t.Fatalf("不该有回复：%v", got)
	}
	// 一个模型都没有了：站点又算没开机器人；再删一次是 404
	if _, out = doJSON(t, "GET", ts.URL+"/api/bots", adminTok, nil); out["enabled"] != false {
		t.Fatalf("模型都删了以后：%v", out)
	}
	if code, _ := doJSON(t, "DELETE", ts.URL+"/api/providers/"+p1, adminTok, nil); code != http.StatusNotFound {
		t.Fatalf("再删一次 = %d", code)
	}
}

// llm.json 那条老路照常：在，它就是人人可用的内置来源、是默认；界面里配了供应商也不抢它的默认。
// 它那条老规矩不变：界面上的名字是 display_name（没写就是「本地模型」），真正的模型名不出门。
func TestBuiltinLLMCoexistsWithProviders(t *testing.T) {
	env := newBotEnv(t, func(cfg *llmConfig) { cfg.DisplayName = "演示模型" })
	ts := env.ts
	adminTok := firstAdmin(env, "first-user", "测试甲")
	userTok, _ := registerUID(t, ts, "second-user", "测试乙")

	_, raw := rawJSON(t, "GET", ts.URL+"/api/bots", adminTok, nil)
	assertNoSecret(t, raw, "机器人名册", "fake-model")
	_, out := doJSON(t, "GET", ts.URL+"/api/bots", adminTok, nil)
	if out["enabled"] != true || out["has_default"] != true || out["model_name"] != "演示模型" {
		t.Fatalf("有 llm.json：%v", out)
	}
	// 管理员的列表里：llm.json 是只读的「内置」一行；没有另设默认
	list := env.adminList(adminTok)
	if b, _ := list["builtin"].(map[string]any); list["builtin"] == nil || b["name"] != "演示模型" {
		t.Fatalf("builtin = %v", list["builtin"])
	}
	_, raw = rawJSON(t, "GET", ts.URL+"/api/providers", adminTok, nil)
	assertNoSecret(t, raw, "管理员的列表", "fake-model", "fake-test-key")
	if list["default"] != nil {
		t.Fatalf("有 llm.json 时不该另有默认：%v", list["default"])
	}
	// 没登录、非管理员照旧
	if code, _ := doJSON(t, "GET", ts.URL+"/api/providers", userTok, nil); code != http.StatusOK {
		t.Fatalf("普通用户的 GET = %d", code)
	}

	// 加了供应商也不会抢默认
	gw := newFakeGateway(t, keyA, "only-model")
	out = env.addProvider(adminTok, map[string]any{"name": "网关甲", "base_url": gw.url(), "api_key": keyA, "models": []map[string]any{{"id": "only-model"}}})
	if out["auto_default"] != false || out["default"] != nil {
		t.Fatalf("有 llm.json 时新供应商不该成为默认：%v", out["default"])
	}
	gwID := findProvider(t, out, "网关甲")["id"]
	// 不选模型的机器人走 llm.json；选了供应商的走供应商
	_, plain := env.createBot(adminTok, map[string]any{"name": "走内置的机器人"})
	_, own := env.createBot(adminTok, map[string]any{"name": "走网关的机器人", "provider_id": gwID, "model": "only-model"})
	if replies := env.ask(adminTok, convIDOf(plain), botIDOf(plain), "你好"); len(replies) != 1 || !strings.Contains(replies[0], "这是机器人的回复") {
		t.Fatalf("没带模型的机器人应该走 llm.json：%v", replies)
	}
	if replies := env.ask(adminTok, convIDOf(own), botIDOf(own), "你好"); len(replies) != 1 || !strings.Contains(replies[0], "only-model") {
		t.Fatalf("自带模型的机器人应该走供应商：%v", replies)
	}
	_, out = doJSON(t, "GET", ts.URL+"/api/bots", adminTok, nil)
	if v := myBot(t, out, "走内置的机器人"); v["model_name"] != "演示模型" || v["model_ok"] != true {
		t.Fatalf("走 llm.json 的机器人显示的还是 display_name：%v", v)
	}
	// 管理员把供应商设成默认：之后没带模型的机器人改走它；取消后又回到 llm.json
	if code, out := doJSON(t, "PUT", ts.URL+"/api/providers/default", adminTok, map[string]any{"provider_id": gwID, "model": "only-model"}); code != http.StatusOK || out["has_default"] != true {
		t.Fatalf("设默认：%d %v", code, out)
	}
	if replies := env.ask(adminTok, convIDOf(plain), botIDOf(plain), "再问"); len(replies) != 2 || !strings.Contains(replies[1], "only-model") {
		t.Fatalf("管理员设的默认优先于 llm.json：%v", replies)
	}
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/providers/default", adminTok, nil); code != http.StatusOK || out["has_default"] != true {
		t.Fatalf("取消默认以后 llm.json 又是默认：%d %v", code, out)
	}
	if replies := env.ask(adminTok, convIDOf(plain), botIDOf(plain), "第三回"); len(replies) != 3 || !strings.Contains(replies[2], "这是机器人的回复") {
		t.Fatalf("取消默认以后应该回到 llm.json：%v", replies)
	}
	// 删掉这个供应商（它带着一个自带它模型的机器人）：llm.json 接着当默认，没有一个机器人因此没有模型
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/providers/"+gwID.(string), adminTok, nil); code != http.StatusOK || out["bots_moved"] != float64(1) || out["defaultless"] != float64(0) || out["has_default"] != true {
		t.Fatalf("有 llm.json 时删除供应商：%d %v", code, out)
	}
	if replies := env.ask(adminTok, convIDOf(own), botIDOf(own), "你还在吧"); len(replies) != 2 || !strings.Contains(replies[1], "这是机器人的回复") {
		t.Fatalf("删了供应商以后自带它模型的机器人回到 llm.json：%v", replies)
	}
}

// 每个供应商有自己的并发上限：同一个供应商里的机器人共用（换了模型也共用），不同供应商之间互不占用。
func TestProviderConcurrencyPerSource(t *testing.T) {
	env := newProviderEnv(t)
	adminTok := firstAdmin(env, "first-user", "测试甲")
	gw1 := newFakeGateway(t, keyA, "m-a", "m-b")
	gw2 := newFakeGateway(t, keyB, "n-a")
	// 网关故意回得慢：一个请求要 1.2 秒。同一个供应商（并发 1）的第二个请求得等它回完；另一个供应商的请求不用等，两个同时在飞
	const slow = 1200 * time.Millisecond
	gw1.setLatency(slow)
	gw2.setLatency(slow)
	p1 := findProvider(t, env.addProvider(adminTok, map[string]any{
		"name": "网关甲", "base_url": gw1.url(), "api_key": keyA, "models": []map[string]any{{"id": "m-a"}, {"id": "m-b"}},
	}), "网关甲")["id"].(string)
	p2 := findProvider(t, env.addProvider(adminTok, map[string]any{
		"name": "网关乙", "base_url": gw2.url(), "api_key": keyB, "models": []map[string]any{{"id": "n-a"}},
	}), "网关乙")["id"].(string)
	_, botA := env.createBot(adminTok, map[string]any{"name": "甲一", "provider_id": p1, "model": "m-a"})
	_, botB := env.createBot(adminTok, map[string]any{"name": "甲二", "provider_id": p1, "model": "m-b"})
	_, botC := env.createBot(adminTok, map[string]any{"name": "乙一", "provider_id": p2, "model": "n-a"})

	env.tick()
	sendTogether(t, env, adminTok, convIDOf(botA), convIDOf(botB), convIDOf(botC))
	gw1.waitRequests(t, 2)
	gw2.waitRequests(t, 1)
	if !env.srv.bots.waitIdle(8 * time.Second) {
		t.Fatal("机器人回复器没有在限定时间内跑完任务")
	}
	_, starts1, _, _ := gw1.snapshot()
	_, starts2, _, _ := gw2.snapshot()
	if len(starts1) != 2 || len(starts2) != 1 {
		t.Fatalf("网关收到的请求不对：甲 %d 个，乙 %d 个", len(starts1), len(starts2))
	}
	sort.Slice(starts1, func(i, j int) bool { return starts1[i].Before(starts1[j]) })
	// 同一个供应商（并发 1）：第二个请求要等第一个回完（1.2 秒）才发出去
	if gap := starts1[1].Sub(starts1[0]); gap < slow-200*time.Millisecond {
		t.Fatalf("同一个供应商的两个请求应该排队：只隔了 %s", gap)
	}
	// 另一个供应商：不用等——它的请求发出来的时候网关甲的第一个还在飞（谁先谁后都行，差得远小于网关回话要的时间）
	if gap := starts2[0].Sub(starts1[0]); gap > slow-300*time.Millisecond || gap < -(slow-300*time.Millisecond) {
		t.Fatalf("不同供应商之间不该互相等：网关乙的第一个请求和网关甲的第一个隔了 %s（网关要 %s 才回）", gap, slow)
	}
	// 把网关甲的并发调到 2：两个请求一起发（第二个出来的时候第一个还没回）
	if code, out := doJSON(t, "PATCH", env.ts.URL+"/api/providers/"+p1, adminTok, map[string]any{"options": map[string]any{"concurrency": 2}}); code != http.StatusOK {
		t.Fatalf("调并发：%d %v", code, out)
	}
	env.tick()
	sendTogether(t, env, adminTok, convIDOf(botA), convIDOf(botB))
	gw1.waitRequests(t, 4)
	if !env.srv.bots.waitIdle(8 * time.Second) {
		t.Fatal("机器人回复器没有在限定时间内跑完任务")
	}
	_, starts1, _, _ = gw1.snapshot()
	if len(starts1) != 4 {
		t.Fatalf("网关甲收到的请求 = %d", len(starts1))
	}
	sort.Slice(starts1, func(i, j int) bool { return starts1[i].Before(starts1[j]) })
	if gap := starts1[3].Sub(starts1[2]); gap > slow-300*time.Millisecond {
		t.Fatalf("并发调到 2 以后两个请求应该一起发：隔了 %s（网关要 %s 才回）", gap, slow)
	}
}

// ---- 迁移只加不减 ----

func TestProviderMigrationOnlyAdds(t *testing.T) {
	// 升级语句只往已有的表上加列：没有 DROP、MODIFY、CHANGE、RENAME；新表都带 IF NOT EXISTS
	for _, m := range dbMigrations {
		up := strings.ToUpper(m.sql)
		if !strings.HasPrefix(up, "ALTER TABLE ") || !strings.Contains(up, " ADD COLUMN ") {
			t.Errorf("升级语句只能加列：%s", m.sql)
		}
		for _, bad := range []string{" DROP ", " MODIFY ", " CHANGE ", " RENAME ", "ALTER COLUMN"} {
			if strings.Contains(up, bad) {
				t.Errorf("升级语句里有减、改：%s", m.sql)
			}
		}
	}
	for _, stmt := range strings.Split(storeSchema, ";") {
		if s := strings.TrimSpace(stmt); s != "" && !strings.Contains(s, "CREATE TABLE IF NOT EXISTS") {
			t.Errorf("建表语句要带上 IF NOT EXISTS：%s", s)
		}
	}

	// 文件模式：v2.7.0 留下的 data.json（机器人档案里没有模型那两项）照样读得出来；
	// 新程序写出来的 data.json，旧的程序（只认得老字段）也读得出来
	dir := t.TempDir()
	old := `{"users":{"u1":{"id":"u1","username":"bot-old","nickname":"旧机器人","salt":"s","hash":"h","created_at":100,"is_bot":true},` +
		`"owner":{"id":"owner","username":"owner","nickname":"测试甲","salt":"s","hash":"h","created_at":1}},` +
		`"users_by_name":{},"users_by_nick":{},"tokens":{},"conv_by_code":{},"convs":{},"images":{},` +
		`"bots":{"u1":{"id":"u1","owner_id":"owner","name":"旧机器人","public":false,"created_at":100}}}`
	if err := os.WriteFile(filepath.Join(dir, "data.json"), []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	fs, err := OpenFileStore(dir)
	if err != nil {
		t.Fatalf("读 v2.7.0 的 data.json：%v", err)
	}
	b, ok := fs.BotByID("u1")
	if !ok || b.ProviderID != "" || b.Model != "" {
		t.Fatalf("旧机器人档案 = %v", b)
	}
	p := &Provider{ID: "prov1", Name: "测试网关", BaseURL: "http://127.0.0.1:1/v1", APIKey: keyA, Shared: true, Models: []ProviderModel{{ID: "only-model"}}}
	if err := fs.SaveProvider(p); err != nil {
		t.Fatal(err)
	}
	if err := fs.SetDefaultModel(&DefaultModel{ProviderID: "prov1", Model: "only-model"}); err != nil {
		t.Fatal(err)
	}
	// 重新打开：供应商、默认模型都还在；密钥原样存在文件里
	fs2, err := OpenFileStore(dir)
	if err != nil {
		t.Fatalf("重新打开：%v", err)
	}
	if got, ok := fs2.ProviderByID("prov1"); !ok || got.APIKey != keyA || got.BaseURL != p.BaseURL || !got.Shared || len(got.Models) != 1 {
		t.Fatalf("重开以后供应商 = %v", got)
	}
	if d, ok := fs2.DefaultModel(); !ok || d.ProviderID != "prov1" || d.Model != "only-model" {
		t.Fatalf("重开以后默认模型 = %v", d)
	}
	if runtime.GOOS != "windows" {
		if st, err := os.Stat(filepath.Join(dir, "providers.json")); err != nil || st.Mode().Perm() != 0o600 {
			t.Fatalf("providers.json 的权限应该是 0600：%v %v", st, err)
		}
	}
	// 新程序写出来的 data.json 里，机器人档案多出来的两项不碍着旧程序：老的形状照样解得开
	raw, err := os.ReadFile(filepath.Join(dir, "data.json"))
	if err != nil {
		t.Fatal(err)
	}
	var oldShape struct {
		Bots map[string]struct {
			ID        string `json:"id"`
			OwnerID   string `json:"owner_id"`
			Public    bool   `json:"public"`
			CreatedAt int64  `json:"created_at"`
		} `json:"bots"`
	}
	if err := json.Unmarshal(raw, &oldShape); err != nil || oldShape.Bots["u1"].ID != "u1" {
		t.Fatalf("旧程序读不了新的 data.json：%v", err)
	}

	// 数据库模式：v2.7.0 写机器人、读机器人的那些语句（点名列，没有新的两列）照样能执行
	st := testStore(t)
	dbs, ok := st.(*dbStore)
	if !ok {
		t.Log("文件模式：数据库那一半在带 CHATNOGPT_TEST_DSN 的时候跑")
		return
	}
	db := dbs.DB()
	res, err := db.Exec(`INSERT INTO bots (id, owner_id, emoji, bio, persona, is_public, avatar_preset, avatar_image, created_at)
		VALUES ('oldbot000001', 'owner-id', '', '', NULL, 0, 0, '', 100)`)
	if err != nil {
		t.Fatalf("v2.7.0 写机器人的语句：%v", err)
	}
	if n, _ := res.RowsAffected(); n != 1 {
		t.Fatalf("INSERT 影响 %d 行", n)
	}
	// v2.7.0 读机器人的那条语句（也是点名列）照样跑得起来
	rows, err := db.Query(`SELECT b.id, b.owner_id, COALESCE(u.nickname,''), COALESCE(b.bio,''), b.is_public, b.created_at FROM bots b JOIN users u ON u.id=b.id`)
	if err != nil {
		t.Fatalf("v2.7.0 读机器人的语句：%v", err)
	}
	rows.Close()
	var providerID, model string
	if err := db.QueryRow(`SELECT b.provider_id, b.model FROM bots b WHERE b.id='oldbot000001'`).Scan(&providerID, &model); err != nil || providerID != "" || model != "" {
		t.Fatalf("新的两列默认该是空：%q %q %v", providerID, model, err)
	}
	if _, err := db.Exec(`DELETE FROM bots WHERE id='oldbot000001'`); err != nil {
		t.Fatal(err)
	}
	// Fresh 会把两张新表也清掉（测试之间互不相干）
	if _, err := db.Exec("INSERT INTO model_providers (id, name, base_url, api_key, is_shared, models, options, created_at, updated_at) VALUES ('p1', 'n', 'http://x', '', 0, '[]', '{}', 1, 1)"); err != nil {
		t.Fatal(err)
	}
	if err := st.Fresh(); err != nil {
		t.Fatal(err)
	}
	var count int
	_ = db.QueryRow("SELECT COUNT(*) FROM model_providers").Scan(&count)
	if count != 0 {
		t.Fatalf("Fresh 以后 model_providers 里还有 %d 行", count)
	}
}

// ---- redactKey ----

func TestRedactKey(t *testing.T) {
	cases := []struct{ text, key, want string }{
		{"Incorrect API key provided: sk-test-0001.", "sk-test-0001", "Incorrect API key provided: ••••."},
		{"key is abc def and abc%20def", "abc def", "key is •••• and ••••"},
		{"escaped \"q\\x\" here", `"q\x"`, "escaped •••• here"},
		{"nothing to do", "", "nothing to do"},
		{"no key given", "zzz", "no key given"},
	}
	for _, c := range cases {
		if got := redactKey(c.text, c.key); got != c.want {
			t.Errorf("redactKey(%q, %q) = %q，要的是 %q", c.text, c.key, got, c.want)
		}
	}
}

// ---- 日志 ----

// 日志里不能出现密钥，也不写接口地址：拉模型、测试连接、保存、机器人回复（失败和成功）、设默认、删除各走一遍，
// 把这一段的日志原文接出来找。对方故意把密钥回显在报错里。日志里只有供应商的名称和模型个数。
func TestProviderLogsNoKey(t *testing.T) {
	env := newProviderEnv(t)
	ts := env.ts
	adminTok := firstAdmin(env, "first-user", "测试甲")
	const wrong = "sk-test-wrong-0009"
	gw := newFakeGateway(t, keyB, "only-model")
	var buf bytes.Buffer
	prev := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(prev)

	gw.setEchoKey(true)
	for _, path := range []string{"fetch-models", "test"} {
		if code, out := doJSON(t, "POST", ts.URL+"/api/providers/"+path, adminTok, map[string]any{"base_url": gw.url(), "api_key": wrong}); code != http.StatusOK || out["ok"] != false {
			t.Fatalf("%s：%d %v", path, code, out)
		}
	}
	// 先存一把错的密钥：机器人回复时网关回 401（报错里带着这把密钥），这一条失败会写日志
	out := env.addProvider(adminTok, map[string]any{"name": "网关甲", "base_url": gw.url(), "api_key": wrong, "models": []map[string]any{{"id": "only-model"}}})
	p1 := findProvider(t, out, "网关甲")["id"].(string)
	_, created := env.createBot(adminTok, map[string]any{"name": "用错密钥的机器人"})
	botID, convID := botIDOf(created), convIDOf(created)
	env.ask(adminTok, convID, botID, "密钥是错的")
	gw.setEchoKey(false)
	if code, out := doJSON(t, "POST", ts.URL+"/api/providers/test", adminTok, map[string]any{"base_url": gw.url(), "api_key": keyB}); code != http.StatusOK || out["ok"] != true {
		t.Fatalf("用对的密钥测试连接：%d %v", code, out)
	}
	// 改对密钥以后照常回复；设默认、取消默认、删除也都写日志
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/providers/"+p1, adminTok, map[string]any{"api_key": keyB}); code != http.StatusOK {
		t.Fatalf("改密钥：%d %v", code, out)
	}
	if replies := env.ask(adminTok, convID, botID, "密钥改对了"); len(replies) != 1 || !strings.Contains(replies[0], "only-model") {
		t.Fatalf("改对密钥以后应该回复：%v", replies)
	}
	if code, out := doJSON(t, "PUT", ts.URL+"/api/providers/default", adminTok, map[string]any{"provider_id": p1, "model": "only-model"}); code != http.StatusOK {
		t.Fatalf("设默认：%d %v", code, out)
	}
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/providers/default", adminTok, nil); code != http.StatusOK {
		t.Fatalf("取消默认：%d %v", code, out)
	}
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/providers/"+p1, adminTok, nil); code != http.StatusOK {
		t.Fatalf("删除供应商：%d %v", code, out)
	}
	raw := buf.String()
	assertNoSecret(t, raw, "这一段的日志", keyA, keyB, wrong, gw.ts.URL)
	for _, want := range []string{"model provider 网关甲: 1 model(s) saved", "default model: 网关甲 / only-model", "model provider 网关甲 removed", "default model cleared", "model provider probe ok"} {
		if !strings.Contains(raw, want) {
			t.Errorf("日志里应当有 %q。日志：\n%s", want, raw)
		}
	}
	// 机器人回复失败的那一条也在（只写最后一段原因，没有地址、没有那边的原文）
	if !strings.Contains(raw, "bot "+botID+" in "+convID+": ") {
		t.Errorf("日志里应当有机器人回复失败的那一条。日志：\n%s", raw)
	}
}
