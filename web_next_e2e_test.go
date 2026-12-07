package main

// 主站的验收，由 Go 测试带着跑：服务端和假模型都在这个测试里起（httptest，不连真实的模型和数据库），
// 浏览器那一头是 web-next/scripts/verify/web-next-e2e.mjs——几个账号注册登录、互发消息、断网再连、图片、
// 机器人、群聊、伪装播放、思考伪装·最高档、插件门面、通知、个人设置；旧界面下线以后的收尾（根路径直接是新界面、
// 装过旧界面的浏览器怎么升级上来）；五套皮肤；模型供应商（在没有 llm.json 的第二个服务端上，假网关由脚本自己起）。
// 桌面和手机都截图。
//
// 默认不跑：要本机有 Chrome 或 Edge、装了 web-next 的依赖，一跑就是十七八分钟——比 go test 默认的超时（10 分钟）长，
// 所以要带上 -timeout 30m。剩下的时间不够跑完的话，这个测试会直接跳过并说明原因，不白等。
//
//	CHATNOGPT_E2E_NEXT=1 go test -timeout 30m -run TestWebNextEndToEnd .
//
// 截图和脚本的输出默认放系统临时目录下的 chatnogpt-e2e-next/；想放到别处：CHATNOGPT_E2E_SHOTS=某个目录。

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// e2eFakeReply 是假模型怎么回，和脚本里的 fakeReply 是同一套规矩（改一边要改另一边）：
// 开场白、进群的自我介绍各说一句固定的，其余的把它收到的最后一句原样带回来。
// 服务端把连着几句真人消息并成一段（换行隔开），群里每句前面还带着说话人的名字，所以只认最后一行。
// 最后一行里有几个暗号：「请失败一次」回 500；「慢慢想」想 12 秒、「久想」想 32 秒（看思考行）；
// 「长文」回一千字（量打字速度）；「连发N」回一句长的、只想 0.2 秒（几条回复挤到一起，看排队）。
func e2eFakeReply(messages []llmMessage) (status int, text string, delay time.Duration) {
	line := e2eLastSpokenLine(messages)
	switch {
	case strings.Contains(line, "请失败一次"):
		return http.StatusInternalServerError, "", 1500 * time.Millisecond
	case strings.Contains(line, "久想"):
		return http.StatusOK, "想了很久，总算想完了。", 32 * time.Second
	case strings.Contains(line, "长文"):
		return http.StatusOK, cutRunes(strings.Repeat("这是一段用来测试打字速度的句子。", 63), 1000), 1500 * time.Millisecond
	case strings.Contains(line, "连发"):
		r := []rune(line)
		return http.StatusOK, "第" + string(r[len(r)-1]) + "条回复：这一条写得长一些，好让打字机多打一会儿，等下一条回复到的时候它还在打字。", 200 * time.Millisecond
	}
	slowTail := strings.Repeat("这一条后面还有几句，好让打字机多打一会儿，看得清逐字输出的样子。", 2)
	switch {
	case strings.Contains(line, "开场白"):
		text = "你好，我是开场白。"
	case strings.Contains(line, "自我介绍"):
		text = "大家好，我是自我介绍。"
	case strings.Contains(line, "慢慢想"):
		text = "回复：" + line + "。" + slowTail
	default:
		text = "回复：" + cutRunes(line, 40)
	}
	if strings.Contains(line, "慢慢想") {
		return http.StatusOK, text, 12 * time.Second
	}
	return http.StatusOK, text, 1500 * time.Millisecond
}

// cutRunes 取前 n 个字。
func cutRunes(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

// e2eLastSpokenLine 要回的那一句：最后一句真人说的话（和脚本里的 lastSpokenLine 是同一个规矩）。
// 服务端有个规矩：拼出来的对话里最后一条是机器人自己的回复时（它排着的那一轮开始前又有人发了消息，或者它上一条回复
// 和新来的那句落在同一秒、数据库后端把先后排反了），在最后垫一句「（上面还有我没回复到的消息，请接着回应）」。
// 那不是谁说的话，跳过它往前找。不然假模型会去回那句垫话，「慢慢想」「连发」这些暗号就都不认了。
func e2eLastSpokenLine(messages []llmMessage) string {
	const filler = "上面还有我没回复到的消息"
	for i := len(messages) - 1; i >= 0; i-- {
		if messages[i].Role != "user" {
			continue
		}
		line := ""
		for _, l := range strings.Split(messages[i].Content, "\n") {
			if !strings.Contains(l, filler) {
				line = l
			}
		}
		if line != "" {
			return line
		}
	}
	return ""
}

// newE2EFakeLLM 起一个假的 OpenAI 接口：OpenAI 兼容的 chat/completions，每次「生成」要 1.5 秒。
func newE2EFakeLLM(t *testing.T) *httptest.Server {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var req fakeLLMRequest
		_ = json.Unmarshal(raw, &req)
		status, text, delay := e2eFakeReply(req.Messages)
		time.Sleep(delay)
		w.Header().Set("Content-Type", "application/json")
		if status != http.StatusOK {
			w.WriteHeader(status)
			_, _ = io.WriteString(w, `{"error":{"message":"fake model failed on purpose"}}`)
			return
		}
		content, _ := json.Marshal(text)
		_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"role":"assistant","content":%s},"finish_reason":"stop"}]}`, content)
	}))
	t.Cleanup(ts.Close)
	return ts
}

// seedSidebarSample 铺一个「样例」账号：九段私聊，最后一条分别落在今天、昨天、前两天……前六天、上周、三周前。
// 侧栏的相对天数按日历天算（今天、昨天、这一周里的写周几、再往前写几天前或几周前），所以铺这几天，
// 不管星期几跑，能出现的几种都在同一个侧栏里。消息的时间是写进去那一刻的时钟：铺的时候把它拨到那一天的中午。
func seedSidebarSample(t *testing.T, ts *httptest.Server) string {
	t.Helper()
	sample, _ := registerUID(t, ts, "e2e-sample", "样例甲")
	real := now
	defer func() { now = real }()
	today := time.Now().In(time.Local)
	for _, days := range []int{0, 1, 2, 3, 4, 5, 6, 8, 21} {
		peer, peerID := registerUID(t, ts, fmt.Sprintf("e2e-peer-%d", days), fmt.Sprintf("样例%d天前", days))
		conv := convIDOf(postOK(t, ts.URL, "/api/conversations/with", sample, map[string]any{"peer_id": peerID}))
		// 今天的那条就是现在，其余是那一天的中午
		at := time.Date(today.Year(), today.Month(), today.Day()-days, 12, 0, 0, 0, today.Location()).Unix()
		if days == 0 {
			at = real()
		}
		now = func() int64 { return at }
		sendTo(t, ts, peer, conv, map[string]any{"content": fmt.Sprintf("这是 %d 天前的最后一条", days), "client_msg_id": fmt.Sprintf("e2e-seed-%d", days)})
	}
	return sample
}

func TestWebNextEndToEnd(t *testing.T) {
	if os.Getenv("CHATNOGPT_E2E_NEXT") == "" {
		t.Skip("默认不跑：设了 CHATNOGPT_E2E_NEXT=1 才跑（要本机有无头浏览器，要十七八分钟）")
	}
	// 脚本整套要十七八分钟。go test 默认 10 分钟就超时，超时是整个测试进程崩掉（一大篇协程现场），看不出是超时。
	// 剩下的时间不够的话直接跳过，让人带上 -timeout
	if dl, ok := t.Deadline(); ok && time.Until(dl) < 25*time.Minute {
		t.Skipf("离 go test 的超时只剩 %s，不够跑完这个脚本（要十七八分钟）：加上 -timeout 30m", time.Until(dl).Round(time.Minute))
	}
	script := filepath.Join(webNextSrcDir, "scripts", "verify", "web-next-e2e.mjs")
	if _, err := os.Stat(script); err != nil {
		t.Skipf("没有验收脚本（%v）", err)
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("本机没有 node")
	}

	quietLogs(t)
	registerMimeTypes()
	fake := newE2EFakeLLM(t)
	st := testStore(t)
	srv := newServerWithLLM(st, staticLLMSettings(&llmConfig{BaseURL: fake.URL + "/v1", Model: "fake-model-id", DisplayName: "GLM-5.3（演示）"}))
	ts := httptest.NewServer(buildMux(srv))
	t.Cleanup(ts.Close)
	seed := seedSidebarSample(t, ts)
	// 「模型供应商」那一段要在一个没有 llm.json 的站点上走（线上现在就是那样）：再起一个服务端，和上面那个共用同一份数据。
	// 这个测试先铺了一个样例账号，最早注册的不是脚本里的甲：管理员按 CHATNOGPT_ADMINS 来定（见 provider.go）。
	// 脚本自己跑的时候（不由测试带着）那个站点是空的，甲最早注册，自然就是管理员——两种定法各验一遍
	t.Setenv("CHATNOGPT_ADMINS", "测试甲")
	srvNoLLM := newServerWithLLM(st, nil)
	tsNoLLM := httptest.NewServer(buildMux(srvNoLLM))
	t.Cleanup(tsNoLLM.Close)

	// 截图和脚本的输出放在一起：没指定就放系统临时目录下的 chatnogpt-e2e-next/（不自动清理，没通过时好回来看截图）
	shots := os.Getenv("CHATNOGPT_E2E_SHOTS")
	if shots == "" {
		shots = filepath.Join(os.TempDir(), "chatnogpt-e2e-next")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, script)
	cmd.Env = append(os.Environ(), "BASE="+ts.URL, "BASE_NO_LLM="+tsNoLLM.URL, "SEED_TOKEN="+seed, "SHOTS="+shots, "LOG="+filepath.Join(shots, "e2e.log"))
	out, err := cmd.CombinedOutput()
	report := string(out)
	if strings.Contains(report, "没有找到 Chrome 或 Edge") {
		t.Skip("本机没有 Chrome 或 Edge（可以用环境变量 CHROME 指定）")
	}
	if err != nil {
		// 只留没通过的那几行和各个窗口的报错；全都在上面那个目录的 e2e.log 里
		lines := []string{}
		for _, line := range strings.Split(report, "\n") {
			if strings.Contains(line, "✗") || strings.Contains(line, "出错") || strings.Contains(line, "错误") || strings.Contains(line, "HTTP ") || strings.HasPrefix(line, "====") {
				lines = append(lines, line)
			}
		}
		t.Fatalf("主站的验收没通过：%v\n%s\n（截图和完整的输出在 %s）", err, strings.Join(lines, "\n"), shots)
	}
	if i := strings.LastIndex(report, "\n==== "); i >= 0 {
		t.Logf("验收通过：%s", strings.TrimSpace(report[i:]))
	}
	t.Logf("截图在 %s", shots)
}

// 假模型认得出要回的那一句：机器人自己的回复排在后面、服务端垫了那句话的时候，跳过垫话往前找。
// 数据库后端里同一秒内的先后不确定，「慢慢想」紧跟在机器人上一句回复后面发出去，十次里有几次会被排到它前面。
func TestE2EFakeReplySkipsFiller(t *testing.T) {
	const filler = "（上面还有我没回复到的消息，请接着回应）"
	user := func(s string) llmMessage { return llmMessage{Role: "user", Content: s} }
	bot := llmMessage{Role: "assistant", Content: "回复：你还在吧"}
	cases := []struct {
		name string
		in   []llmMessage
		want string
	}{
		{"最后一句就是它说的", []llmMessage{user("慢慢想：看播放")}, "慢慢想：看播放"},
		{"同一秒里排反了：要回的那句排在机器人上一句回复前面", []llmMessage{user("你还在吧"), user("慢慢想：看播放"), bot, user(filler)}, "慢慢想：看播放"},
		{"它忙着的时候又来了两句（并成一段）", []llmMessage{user("连发1\n连发2"), bot, user(filler)}, "连发2"},
		{"群里每句前面带着名字", []llmMessage{user("测试乙：@验收助手 几点了"), bot, user(filler)}, "测试乙：@验收助手 几点了"},
	}
	for _, c := range cases {
		if got := e2eLastSpokenLine(c.in); got != c.want {
			t.Errorf("%s：要回的那一句 = %q，要的是 %q", c.name, got, c.want)
		}
	}
	status, text, delay := e2eFakeReply([]llmMessage{user("你还在吧"), user("慢慢想：看播放"), bot, user(filler)})
	if status != http.StatusOK || !strings.HasPrefix(text, "回复：慢慢想：看播放。") || delay != 12*time.Second {
		t.Errorf("排反了的那一轮：状态 %d、回的是 %q、想了 %s", status, text, delay)
	}
}
