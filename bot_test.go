package main

// 机器人：用 httptest 起一个假的 OpenAI 接口，不依赖真实模型。
// 文件/数据库两种后端都会跑同一套用例（CHATNOGPT_TEST_DSN 存在时走 DB）。

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---- 假的 OpenAI 接口 ----

type fakeLLMRequest struct {
	Model    string         `json:"model"`
	Stream   bool           `json:"stream"`
	Messages []llmMessage   `json:"messages"`
	Body     map[string]any `json:"-"`
	Auth     string
}

type fakeLLM struct {
	ts      *httptest.Server
	mu      sync.Mutex
	reqs    []fakeLLMRequest
	respond func(n int, req *fakeLLMRequest) (status int, content string) // nil = 每次都成功
}

func newFakeLLM(t *testing.T) *fakeLLM {
	f := &fakeLLM{}
	f.ts = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var req fakeLLMRequest
		_ = json.Unmarshal(raw, &req)
		_ = json.Unmarshal(raw, &req.Body)
		req.Auth = r.Header.Get("Authorization")
		f.mu.Lock()
		f.reqs = append(f.reqs, req)
		n := len(f.reqs) - 1
		respond := f.respond
		f.mu.Unlock()
		status, text := http.StatusOK, "这是机器人的回复"
		if respond != nil {
			status, text = respond(n, &req)
		}
		if status != http.StatusOK {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"error":{"message":"something went wrong"}}`))
			return
		}
		content, _ := json.Marshal(text)
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"role":"assistant","content":%s},"finish_reason":"stop"}]}`, content)
	}))
	t.Cleanup(f.ts.Close)
	return f
}

// setRespond 换掉应答方式（没有请求在处理时调用）。
func (f *fakeLLM) setRespond(fn func(n int, req *fakeLLMRequest) (int, string)) {
	f.mu.Lock()
	f.respond = fn
	f.mu.Unlock()
}

func (f *fakeLLM) requests() []fakeLLMRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]fakeLLMRequest{}, f.reqs...)
}

// texts 把一次请求里的消息压成 "role:content" 列表，断言用。
func texts(r fakeLLMRequest) []string {
	out := []string{}
	for _, m := range r.Messages {
		out = append(out, m.Role+":"+m.Content)
	}
	return out
}

func joinedTexts(r fakeLLMRequest) string { return strings.Join(texts(r), "\n") }

// ---- 测试环境 ----

type botEnv struct {
	t     *testing.T
	st    Store
	srv   *server
	ts    *httptest.Server
	llm   *fakeLLM
	clock int64 // 可控时钟（now()）：tick 一次拨快一秒
}

// newBotEnv 起一个接了假模型的服务端，并把机器人的几处等待缩短。
func newBotEnv(t *testing.T, configure func(cfg *llmConfig)) *botEnv {
	t.Helper()
	st := testStore(t)
	fake := newFakeLLM(t)
	cfg := &llmConfig{BaseURL: fake.ts.URL + "/v1", Model: "fake-model", TimeoutSec: 10}
	if configure != nil {
		configure(cfg)
	}
	srv := newServerWithLLM(st, staticLLMSettings(cfg))
	ts := httptest.NewServer(buildMux(srv))
	t.Cleanup(ts.Close)
	oldOpen, oldTyping, oldTTL := botOpenDelay, botTypingInterval, botQueueTTL
	botOpenDelay, botTypingInterval, botQueueTTL = 10*time.Millisecond, 5*time.Second, 2*time.Minute
	t.Cleanup(func() { botOpenDelay, botTypingInterval, botQueueTTL = oldOpen, oldTyping, oldTTL })
	env := &botEnv{t: t, st: st, srv: srv, ts: ts, llm: fake, clock: time.Now().Unix()}
	// 接管时钟：数据库后端里同一秒内的消息先后不确定，需要严格顺序的断言先 tick 一下
	origNow := now
	now = func() int64 { return env.clock }
	t.Cleanup(func() { now = origNow })
	return env
}

// tick 把时钟拨快一秒：之后写下的消息一定排在之前写的后面。
func (env *botEnv) tick() { env.clock++ }

func botIDOf(created map[string]any) string {
	return created["bot"].(map[string]any)["id"].(string)
}

func (env *botEnv) idle() {
	env.t.Helper()
	if !env.srv.bots.waitIdle(8 * time.Second) {
		env.t.Fatal("机器人回复器没有在限定时间内跑完任务")
	}
}

func (env *botEnv) createBot(tok string, body map[string]any) (int, map[string]any) {
	env.t.Helper()
	code, out := doJSON(env.t, "POST", env.ts.URL+"/api/bots", tok, body)
	if code != http.StatusOK {
		env.t.Fatalf("create bot: %d %v", code, out)
	}
	return code, out
}

// send 用 REST 通道发一条消息（和 WS 同一条路：落库 → 广播 → 机器人接话）。
func (env *botEnv) send(tok, convID, content, replyTo string) map[string]any {
	env.t.Helper()
	code, out := doJSON(env.t, "POST", env.ts.URL+"/api/conversations/"+convID+"/send", tok,
		map[string]any{"content": content, "client_msg_id": newID(), "reply_to": replyTo})
	if code != http.StatusOK {
		env.t.Fatalf("send: %d %v", code, out)
	}
	return out["message"].(map[string]any)
}

func (env *botEnv) history(tok, convID string) []map[string]any {
	env.t.Helper()
	_, out := doJSON(env.t, "GET", env.ts.URL+"/api/conversations/"+convID+"/messages?limit=500", tok, nil)
	raw, _ := out["messages"].([]any)
	list := []map[string]any{}
	for _, it := range raw {
		if m, ok := it.(map[string]any); ok {
			list = append(list, m)
		}
	}
	return list
}

func contentsOf(list []map[string]any, senderID string) []string {
	out := []string{}
	for _, m := range list {
		if m["sender_id"] == senderID {
			out = append(out, m["content"].(string))
		}
	}
	return out
}

func convIDOf(out map[string]any) string {
	return out["conversation"].(map[string]any)["id"].(string)
}

func readEventWithin(t *testing.T, c *testWS, d time.Duration) (map[string]any, bool) {
	t.Helper()
	c.conn.SetReadDeadline(time.Now().Add(d))
	defer c.conn.SetReadDeadline(time.Time{})
	for {
		_, op, payload, err := readFrameFrom(c.br)
		if err != nil {
			return nil, false
		}
		switch op {
		case opText:
			var ev map[string]any
			if err := json.Unmarshal(payload, &ev); err != nil {
				t.Fatalf("bad json frame: %v", err)
			}
			return ev, true
		case opPing:
			_ = writeFrameTo(c.conn, opPong, payload, true)
			c.conn.SetReadDeadline(time.Now().Add(d))
		}
	}
}

// ---- 创建、开场白、私聊、可见性 ----

func TestBotCreateGreetAndPrivateChat(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, _ := registerUID(t, ts, "bot-owner-a", "bot-owner-a")
	tokB, _ := registerUID(t, ts, "bot-user-b", "bot-user-b")

	// 名字必填、唯一、不带 @
	for _, bad := range []string{"", "  ", strings.Repeat("长", 31), "带@的名字"} {
		code, out := doJSON(t, "POST", ts.URL+"/api/bots", tokA, map[string]any{"name": bad})
		if code == http.StatusOK {
			t.Fatalf("bad name %q accepted: %v", bad, out)
		}
	}
	_, created := env.createBot(tokA, map[string]any{
		"name": "小助手", "emoji": "🤖", "bio": "什么都会一点的助手", "persona": "你说话总是很简短。", "public": false,
	})
	bot := created["bot"].(map[string]any)
	botID := bot["id"].(string)
	dm := convIDOf(created)
	if bot["name"] != "小助手" || bot["mine"] != true || bot["public"] != false {
		t.Fatalf("bot view = %v", bot)
	}
	if _, has := bot["reply_all"]; has {
		t.Fatalf("reply_all is gone (bots answer when mentioned or quoted, no per-bot switch): %v", bot)
	}
	if bot["persona"] != "你说话总是很简短。" {
		t.Fatalf("owner should see the persona: %v", bot)
	}
	// 重名（与机器人、与真人）都被拒绝
	if code, _ := doJSON(t, "POST", ts.URL+"/api/bots", tokA, map[string]any{"name": "小助手"}); code == http.StatusOK {
		t.Fatal("duplicate bot name accepted")
	}
	if code, _ := doJSON(t, "POST", ts.URL+"/api/bots", tokA, map[string]any{"name": "bot-user-b"}); code == http.StatusOK {
		t.Fatal("bot name clashing with a user nickname accepted")
	}

	// A 连上会话后打开它：机器人先“思考中”，再落一条开场白
	wa := wsDial(t, ts, dm, tokA)
	defer wa.conn.Close()
	_, detail := doJSON(t, "GET", ts.URL+"/api/conversations/"+dm, tokA, nil)
	d := detail["conversation"].(map[string]any)
	if d["peer_id"] != botID || d["peer_bot"] != true || d["peer_nickname"] != "小助手" {
		t.Fatalf("conversation detail = %v", d)
	}
	sawTyping := false
	var greet map[string]any
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		ev, ok := readEventWithin(t, wa, 5*time.Second)
		if !ok {
			break
		}
		switch ev["type"] {
		case "typing":
			if ev["sender_id"] == botID {
				sawTyping = true
				if _, has := ev["elapsed_ms"]; !has {
					t.Fatalf("bot typing event should carry elapsed_ms: %v", ev)
				}
			}
		case "msg":
			if ev["sender_id"] == botID {
				greet = ev
			}
		}
		if greet != nil {
			break
		}
	}
	if !sawTyping || greet == nil {
		t.Fatalf("greeting over websocket: typing=%v greet=%v", sawTyping, greet)
	}
	if greet["nickname"] != "小助手" || greet["content"] != "这是机器人的回复" {
		t.Fatalf("greeting event = %v", greet)
	}
	env.idle()
	reqs := env.llm.requests()
	if len(reqs) != 1 {
		t.Fatalf("greeting should call the model exactly once, got %d", len(reqs))
	}
	if sys := reqs[0].Messages[0]; sys.Role != "system" || !strings.Contains(sys.Content, "你说话总是很简短。") || !strings.Contains(sys.Content, "小助手") {
		t.Fatalf("greeting system prompt = %q", sys.Content)
	}
	// 再打开一次空…现在已经有消息了：不会再打招呼
	doJSON(t, "GET", ts.URL+"/api/conversations/"+dm, tokA, nil)
	env.idle()
	if n := len(env.llm.requests()); n != 1 {
		t.Fatalf("greeting repeated: %d model calls", n)
	}

	// A 发消息：机器人必回；A 的话在历史里是 user
	env.tick()
	env.send(tokA, dm, "你好，帮我写个标题", "")
	env.idle()
	reqs = env.llm.requests()
	if len(reqs) != 2 {
		t.Fatalf("private chat should call the model once per message, got %d", len(reqs))
	}
	// 开场白是机器人自己说的、前面没有对应提问：不进历史
	if got := texts(reqs[1])[1:]; len(got) != 1 || got[0] != "user:你好，帮我写个标题" {
		t.Fatalf("private history = %v", got)
	}
	if got := contentsOf(env.history(tokA, dm), botID); len(got) != 2 {
		t.Fatalf("bot messages = %v", got)
	}

	// 私有机器人：B 看不到、选不到、搜不到
	_, botsB := doJSON(t, "GET", ts.URL+"/api/bots", tokB, nil)
	if botsB["enabled"] != true || len(botsB["bots"].([]any)) != 0 {
		t.Fatalf("B should not see A's private bot: %v", botsB)
	}
	_, modelsB := doJSON(t, "GET", ts.URL+"/api/models", tokB, nil)
	for _, m := range modelsB["models"].([]any) {
		if m.(map[string]any)["id"] == botID {
			t.Fatal("private bot leaked into B's model list")
		}
	}
	_, usersB := doJSON(t, "GET", ts.URL+"/api/users?q=小助手", tokB, nil)
	if len(usersB["users"].([]any)) != 0 {
		t.Fatalf("private bot leaked into member search: %v", usersB)
	}
	if code, out := doJSON(t, "POST", ts.URL+"/api/conversations/with", tokB, map[string]any{"peer_id": botID}); code == http.StatusOK || out["conversation"] != nil {
		t.Fatalf("B opening a chat with A's private bot: %d %v", code, out)
	}
	// 群主 B 也拉不进群
	_, roomB := doJSON(t, "POST", ts.URL+"/api/rooms", tokB, map[string]any{"title": "B的群", "invite": []string{"小助手"}})
	if len(roomB["missing"].([]any)) != 1 {
		t.Fatalf("B should not be able to invite A's private bot: %v", roomB)
	}

	// A 改成「所有人」：B 能看到并私聊；人设只给创建者
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/bots/"+botID, tokA, map[string]any{"public": true}); code != http.StatusOK {
		t.Fatalf("patch public: %d %v", code, out)
	}
	_, botsB = doJSON(t, "GET", ts.URL+"/api/bots", tokB, nil)
	list := botsB["bots"].([]any)
	if len(list) != 1 {
		t.Fatalf("B should see the public bot: %v", botsB)
	}
	if seen := list[0].(map[string]any); seen["bio"] != "什么都会一点的助手" || seen["mine"] != false {
		t.Fatalf("public bot view = %v", seen)
	} else if _, has := seen["persona"]; has {
		t.Fatalf("persona must stay with the owner: %v", seen)
	}
	_, modelsB = doJSON(t, "GET", ts.URL+"/api/models", tokB, nil)
	found := false
	for _, m := range modelsB["models"].([]any) {
		if mm := m.(map[string]any); mm["id"] == botID {
			found = true
			if mm["is_bot"] != true || mm["bio"] != "什么都会一点的助手" || mm["emoji"] != "🤖" {
				t.Fatalf("model entry for bot = %v", mm)
			}
		}
	}
	if !found {
		t.Fatal("public bot missing from B's model list")
	}
	_, usersB = doJSON(t, "GET", ts.URL+"/api/users?q=小助手", tokB, nil)
	if u := usersB["users"].([]any); len(u) != 1 || u[0].(map[string]any)["is_bot"] != true {
		t.Fatalf("public bot should be searchable: %v", usersB)
	}
	// A 自己的模型列表里它带着标记
	_, modelsA := doJSON(t, "GET", ts.URL+"/api/models", tokA, nil)
	for _, m := range modelsA["models"].([]any) {
		if mm := m.(map[string]any); mm["id"] == botID && mm["is_bot"] != true {
			t.Fatalf("owner's model list should flag the bot: %v", mm)
		}
	}

	_, withB := doJSON(t, "POST", ts.URL+"/api/conversations/with", tokB, map[string]any{"peer_id": botID})
	dmB := convIDOf(withB)
	// B 第一次打开与别人机器人的私聊：机器人也先开口打招呼（不再只有创建者才有），而且只此一次
	doJSON(t, "GET", ts.URL+"/api/conversations/"+dmB, tokB, nil)
	env.idle()
	if got := contentsOf(env.history(tokB, dmB), botID); len(got) != 1 || len(env.llm.requests()) != 3 {
		t.Fatalf("non-owner's first open should trigger exactly one greeting: messages %v, %d calls", got, len(env.llm.requests()))
	}
	if reqs := env.llm.requests(); !strings.Contains(reqs[2].Messages[0].Content, "这是你和"+"bot-user-b"+"的第一次对话") {
		t.Fatalf("greeting for a non-owner should be addressed to them: %v", texts(reqs[2]))
	}
	doJSON(t, "GET", ts.URL+"/api/conversations/"+dmB, tokB, nil)
	env.idle()
	if n := len(env.llm.requests()); n != 3 {
		t.Fatalf("greeting repeated on reopen: %d model calls", n)
	}
	before := len(env.llm.requests())
	env.tick() // 开场白和这句话各占一秒：数据库后端里同一秒内的先后不确定
	env.send(tokB, dmB, "帮我起个名字", "")
	env.idle()
	if got := contentsOf(env.history(tokB, dmB), botID); len(got) != 2 || len(env.llm.requests()) != before+1 {
		t.Fatalf("public bot should answer B: %v", got)
	}
	// 开场白是机器人自己说的、前面没有对应提问：不进历史
	if got := texts(env.llm.requests()[3])[1:]; len(got) != 1 || got[0] != "user:帮我起个名字" {
		t.Fatalf("private history for a non-owner = %v", got)
	}
}

// ---- 群聊：什么时候回、什么时候不回 ----

func TestBotGroupTriggers(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, uidA := registerUID(t, ts, "room-owner-a", "群主甲")
	tokB, uidB := registerUID(t, ts, "room-member-b", "成员乙")
	_, created := env.createBot(tokA, map[string]any{"name": "群助手", "bio": "群里的助手"})
	botID := created["bot"].(map[string]any)["id"].(string)
	// 模型每次回答前时钟走一秒：机器人的回复一定排在触发它的消息后面
	env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) {
		env.tick()
		return 200, "这是机器人的回复"
	})

	// 建群时把机器人拉进来：它会做一句自我介绍
	_, room := doJSON(t, "POST", ts.URL+"/api/rooms", tokA, map[string]any{"title": "测试群", "invite": []string{"成员乙", "群助手"}})
	if len(room["missing"].([]any)) != 0 {
		t.Fatalf("invites went missing: %v", room)
	}
	roomID := convIDOf(room)
	env.idle()
	reqs := env.llm.requests()
	if len(reqs) != 1 || !strings.Contains(reqs[0].Messages[0].Content, "自我介绍") {
		t.Fatalf("bot should introduce itself once when added to a room: %d calls", len(reqs))
	}
	if got := contentsOf(env.history(tokB, roomID), botID); len(got) != 1 {
		t.Fatalf("intro message missing: %v", got)
	}
	// 成员列表里它带着机器人标记
	_, detail := doJSON(t, "GET", ts.URL+"/api/conversations/"+roomID, tokB, nil)
	members := detail["conversation"].(map[string]any)["members"].([]any)
	botFlagged := false
	for _, m := range members {
		if mm := m.(map[string]any); mm["id"] == botID {
			botFlagged = mm["is_bot"] == true
		}
	}
	if !botFlagged || len(members) != 3 {
		t.Fatalf("room members = %v", members)
	}

	calls := func() int { return len(env.llm.requests()) }
	// 普通消息：不回
	env.tick()
	base := calls()
	env.send(tokB, roomID, "大家好", "")
	env.idle()
	if calls() != base {
		t.Fatal("bot replied to a plain group message")
	}
	// @机器人：回；模型看到的是「名字：内容」
	env.tick()
	base = calls()
	env.send(tokB, roomID, "@群助手 今天几号", "")
	env.idle()
	if calls() != base+1 {
		t.Fatalf("@mention should trigger exactly one reply, got %d", calls()-base)
	}
	last := env.llm.requests()[calls()-1]
	if !strings.Contains(joinedTexts(last), "user:成员乙：大家好\n成员乙：@群助手 今天几号") || !strings.Contains(last.Messages[0].Content, "名字：内容") {
		t.Fatalf("group prompt = %v", texts(last))
	}
	// @ 后面紧跟标点也算；机器人自己上一句回复在历史里是 assistant
	env.tick()
	base = calls()
	env.send(tokB, roomID, "谢谢@群助手，辛苦了", "")
	env.idle()
	if calls() != base+1 {
		t.Fatalf("@name followed by punctuation should trigger, got %d", calls()-base)
	}
	last = env.llm.requests()[calls()-1]
	if !strings.Contains(joinedTexts(last), "assistant:这是机器人的回复\nuser:成员乙：谢谢@群助手，辛苦了") {
		t.Fatalf("bot's own earlier reply should be an assistant turn: %v", texts(last))
	}
	// 引用回复机器人的话：回，并注明“回应你的那条消息”
	base = calls()
	msgs := env.history(tokB, roomID)
	var botMsgID string
	for _, m := range msgs {
		if m["sender_id"] == botID {
			botMsgID = m["id"].(string)
		}
	}
	env.send(tokB, roomID, "再说一遍", botMsgID)
	env.idle()
	if calls() != base+1 {
		t.Fatalf("quoting the bot should trigger, got %d", calls()-base)
	}
	last = env.llm.requests()[calls()-1]
	if !strings.Contains(joinedTexts(last), "成员乙：再说一遍（回应你的那条消息）") {
		t.Fatalf("quote annotation missing: %v", texts(last))
	}
	// 引用回复别人的话、且没 @ 它：不回
	base = calls()
	var humanMsgID string
	for _, m := range env.history(tokB, roomID) {
		if m["sender_id"] == uidA || m["sender_id"] == uidB {
			humanMsgID = m["id"].(string)
		}
	}
	env.send(tokA, roomID, "同意", humanMsgID)
	env.idle()
	if calls() != base {
		t.Fatal("bot replied to a quote of someone else's message")
	}
	// 机器人自己的消息不会再触发（一次 @ 只产生一次模型调用，上面每步都已断言）
	// 「每条都回」这个行为已经去掉：旧界面保存设置时还会带一个 reply_all，后端当没看见，普通消息照样不回
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/bots/"+botID, tokA, map[string]any{"bio": "群里的助手", "reply_all": true}); code != http.StatusOK {
		t.Fatalf("patch with a stale reply_all field: %d %v", code, out)
	} else if _, has := out["bot"].(map[string]any)["reply_all"]; has {
		t.Fatalf("reply_all must not come back: %v", out)
	}
	base = calls()
	env.send(tokB, roomID, "随便聊聊", "")
	env.idle()
	if calls() != base {
		t.Fatalf("a plain group message must not be answered, got %d extra calls", calls()-base)
	}
	// 只 @ 另一个不存在的人、或者 @ 的不是它：不回
	env.send(tokB, roomID, "@别人 在吗", "")
	env.idle()
	if calls() != base {
		t.Fatalf("mentioning someone else must not trigger the bot, got %d extra calls", calls()-base)
	}
	// 从群成员管理里移除：之后 @ 它也没反应
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/conversations/"+roomID+"/members/"+botID, tokA, nil); code != http.StatusOK {
		t.Fatalf("remove bot: %d %v", code, out)
	}
	base = calls()
	env.send(tokB, roomID, "@群助手 还在吗", "")
	env.idle()
	if calls() != base {
		t.Fatal("removed bot still answers")
	}
	// 再加回来（按名字）：会回应，但同一个群不再重复自我介绍
	if code, out := doJSON(t, "POST", ts.URL+"/api/conversations/"+roomID+"/members", tokA, map[string]any{"name": "群助手"}); code != http.StatusOK {
		t.Fatalf("re-add bot: %d %v", code, out)
	}
	env.idle()
	if calls() != base {
		t.Fatalf("re-adding must not repeat the intro, got %d extra calls", calls()-base)
	}
	env.send(tokB, roomID, "@群助手 回来了", "")
	env.idle()
	if calls() != base+1 {
		t.Fatal("re-added bot should answer again")
	}
	// 非群主不能把别人的机器人拉进群
	if code, _ := doJSON(t, "POST", ts.URL+"/api/conversations/"+roomID+"/members", tokB, map[string]any{"name": "群助手"}); code == http.StatusOK {
		t.Fatal("non-owner added a member")
	}
}

// 群聊历史只包含机器人加入之后的消息。
func TestBotOnlySeesMessagesAfterJoining(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, _ := registerUID(t, ts, "join-owner-a", "join-owner-a")
	tokB, _ := registerUID(t, ts, "join-member-b", "join-member-b")
	_, room := doJSON(t, "POST", ts.URL+"/api/rooms", tokA, map[string]any{"title": "先有群", "invite": []string{"join-member-b"}})
	roomID := convIDOf(room)
	env.send(tokA, roomID, "机器人来之前的一句悄悄话", "")
	env.send(tokB, roomID, "第二句悄悄话", "")
	env.createBot(tokA, map[string]any{"name": "后来者"})
	if code, out := doJSON(t, "POST", ts.URL+"/api/conversations/"+roomID+"/members", tokA, map[string]any{"name": "后来者"}); code != http.StatusOK {
		t.Fatalf("add bot: %d %v", code, out)
	}
	env.idle()
	// 加入和这条 @ 在同一秒里：触发它的消息一定看得到，之前的不看
	env.send(tokB, roomID, "@后来者 你听到了吗", "")
	env.idle()
	all := strings.Join(texts(env.llm.requests()[len(env.llm.requests())-1]), "\n")
	if strings.Contains(all, "悄悄话") {
		t.Fatalf("bot must not see messages from before it joined: %v", all)
	}
	if !strings.Contains(all, "join-member-b：@后来者 你听到了吗") {
		t.Fatalf("bot should see the new message: %v", all)
	}
	// 过了几秒再加一个：之前的整段对话（包括上一个机器人的自我介绍）它都看不到
	env.tick()
	env.tick()
	env.createBot(tokA, map[string]any{"name": "更后来"})
	if code, out := doJSON(t, "POST", ts.URL+"/api/conversations/"+roomID+"/members", tokA, map[string]any{"name": "更后来"}); code != http.StatusOK {
		t.Fatalf("add second bot: %d %v", code, out)
	}
	env.idle()
	env.tick()
	env.send(tokB, roomID, "@更后来 你好", "")
	env.idle()
	all = strings.Join(texts(env.llm.requests()[len(env.llm.requests())-1]), "\n")
	for _, hidden := range []string{"悄悄话", "你听到了吗", "自我介绍"} {
		if strings.Contains(all, hidden) {
			t.Fatalf("second bot must only see messages after it joined, found %q in %v", hidden, all)
		}
	}
	if !strings.Contains(all, "join-member-b：@更后来 你好") {
		t.Fatalf("second bot should see the new message: %v", all)
	}
}

// ---- 同会话串行、合并；全局并发 ----

func TestBotSerialAndMerge(t *testing.T) {
	env := newBotEnv(t, nil)
	tokA, _ := registerUID(t, env.ts, "serial-a", "serial-a")
	_, created := env.createBot(tokA, map[string]any{"name": "串行"})
	botID := created["bot"].(map[string]any)["id"].(string)
	dm := convIDOf(created)

	// 第一次生成先卡住，期间再发两条：不该有第二个生成开始
	release := make(chan struct{})
	inFlight := make(chan struct{})
	var once sync.Once
	env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) {
		if n == 0 {
			once.Do(func() { close(inFlight) })
			<-release
		}
		env.tick() // 回复落在那三条消息的下一秒
		return 200, "这是机器人的回复"
	})
	env.send(tokA, dm, "第一条", "")
	select {
	case <-inFlight:
	case <-time.After(5 * time.Second):
		t.Fatal("first generation never reached the model")
	}
	env.send(tokA, dm, "第二条", "")
	env.send(tokA, dm, "第三条", "")
	time.Sleep(150 * time.Millisecond)
	if got := len(env.llm.requests()); got != 1 {
		t.Fatalf("one generation at a time per conversation: %d requests", got)
	}
	close(release)
	env.idle()
	reqs := env.llm.requests()
	if len(reqs) != 2 {
		t.Fatalf("triggers during a generation should merge into one extra round: %d requests", len(reqs))
	}
	last := texts(reqs[1])[1:]
	joined := strings.Join(last, "\n")
	for _, want := range []string{"第一条", "assistant:这是机器人的回复", "第二条", "第三条"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("follow-up round should use the latest history, missing %q in %v", want, last)
		}
	}
	// 最后一条是机器人自己的回复、要回应的消息排在它前面：补一条提示让模型接着回
	if last[len(last)-1] != "user:（上面还有我没回复到的消息，请接着回应）" {
		t.Fatalf("follow-up round should end with a user turn: %v", last)
	}
	if _, isFile := env.st.(*fileStore); isFile {
		want := []string{"user:第一条\n第二条\n第三条", "assistant:这是机器人的回复", "user:（上面还有我没回复到的消息，请接着回应）"}
		if strings.Join(last, "|") != strings.Join(want, "|") {
			t.Fatalf("follow-up history = %v", last)
		}
	}
	if got := contentsOf(env.history(tokA, dm), botID); len(got) != 2 {
		t.Fatalf("bot messages = %v", got)
	}
}

// 两个会话同时需要回复、并发数是 1：后到的排队等前一个做完，不会并行。
func TestBotGlobalConcurrency(t *testing.T) {
	env := newBotEnv(t, func(cfg *llmConfig) { cfg.Concurrency = 1 })
	tokA, _ := registerUID(t, env.ts, "conc-a", "conc-a")
	_, c1 := env.createBot(tokA, map[string]any{"name": "并发一"})
	_, c2 := env.createBot(tokA, map[string]any{"name": "并发二"})
	dm1, dm2 := convIDOf(c1), convIDOf(c2)

	release := make(chan struct{})
	var mu sync.Mutex
	inFlight, peak := 0, 0
	env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) {
		mu.Lock()
		inFlight++
		if inFlight > peak {
			peak = inFlight
		}
		mu.Unlock()
		<-release
		mu.Lock()
		inFlight--
		mu.Unlock()
		return 200, "好的"
	})
	env.send(tokA, dm1, "一", "")
	env.send(tokA, dm2, "二", "")
	deadline := time.Now().Add(5 * time.Second)
	for len(env.llm.requests()) < 1 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	// 第一个占着名额不放：另一个会话只能排队
	time.Sleep(150 * time.Millisecond)
	if got := len(env.llm.requests()); got != 1 {
		t.Fatalf("concurrency 1 must serialize generations across conversations: %d requests", got)
	}
	close(release)
	env.idle()
	mu.Lock()
	defer mu.Unlock()
	if peak != 1 || len(env.llm.requests()) != 2 {
		t.Fatalf("peak in-flight = %d, requests = %d; want 1 and 2", peak, len(env.llm.requests()))
	}
	if a, b := len(contentsOf(env.history(tokA, dm1), botIDOf(c1))), len(contentsOf(env.history(tokA, dm2), botIDOf(c2))); a != 1 || b != 1 {
		t.Fatalf("each conversation should get exactly one reply: %d and %d", a, b)
	}
}

// 排队超过 TTL 的触发直接丢弃。
func TestBotQueueExpiry(t *testing.T) {
	env := newBotEnv(t, nil)
	botQueueTTL = 400 * time.Millisecond
	tokA, _ := registerUID(t, env.ts, "ttl-a", "ttl-a")
	_, created := env.createBot(tokA, map[string]any{"name": "会过期"})
	botID := created["bot"].(map[string]any)["id"].(string)
	dm := convIDOf(created)
	release := make(chan struct{})
	env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) {
		<-release
		return 200, "好的"
	})
	env.send(tokA, dm, "第一条", "")
	deadline := time.Now().Add(5 * time.Second)
	for len(env.llm.requests()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	env.send(tokA, dm, "第二条", "")
	time.Sleep(600 * time.Millisecond) // 第二条在队列里超过 TTL
	close(release)
	env.idle()
	if n := len(env.llm.requests()); n != 1 {
		t.Fatalf("expired trigger should be dropped, got %d model calls", n)
	}
	if got := contentsOf(env.history(tokA, dm), botID); len(got) != 1 {
		t.Fatalf("bot messages = %v", got)
	}
}

// ---- 400 缩历史重试；失败 ----

func TestBotRetriesWithHalfHistoryOn400(t *testing.T) {
	env := newBotEnv(t, nil)
	tokA, uidA := registerUID(t, env.ts, "retry-a", "retry-a")
	_, created := env.createBot(tokA, map[string]any{"name": "重试"})
	botID := created["bot"].(map[string]any)["id"].(string)
	dm := convIDOf(created)
	// 先铺一段历史（直接写库，不经过回复器）：问 / 答 / 问 / 答 / 问 / 答，各隔一秒
	for i := 0; i < 3; i++ {
		env.tick()
		if _, err := env.st.AddMessage(dm, uidA, "retry-a", fmt.Sprintf("问%d", i), ""); err != nil {
			t.Fatal(err)
		}
		env.tick()
		if _, err := env.st.AddMessage(dm, botID, "重试", fmt.Sprintf("答%d", i), ""); err != nil {
			t.Fatal(err)
		}
	}
	env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) {
		if n < 2 {
			return 400, ""
		}
		return 200, "第三次成功"
	})
	env.tick()
	env.send(tokA, dm, "最后一问", "")
	env.idle()
	reqs := env.llm.requests()
	if len(reqs) != 3 {
		t.Fatalf("want 3 attempts (400, 400, ok), got %d", len(reqs))
	}
	// 每次请求 = system + 历史：8 → 4 → 2 条（历史减半，开头的机器人旧发言去掉）
	sizes := []int{}
	for _, r := range reqs {
		sizes = append(sizes, len(r.Messages))
	}
	if sizes[0] != 8 || sizes[1] != 4 || sizes[2] != 2 {
		t.Fatalf("history should be halved on 400: message counts = %v", sizes)
	}
	if got := contentsOf(env.history(tokA, dm), botID); strings.Count(strings.Join(got, "|"), "第三次成功") != 1 {
		t.Fatalf("bot messages = %v", got)
	}
}

func TestBotFailureBroadcastsErrorAndSendsNothing(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, _ := registerUID(t, ts, "fail-a", "fail-a")
	_, created := env.createBot(tokA, map[string]any{"name": "会失败"})
	botID := created["bot"].(map[string]any)["id"].(string)
	dm := convIDOf(created)

	wa := wsDial(t, ts, dm, tokA)
	defer wa.conn.Close()
	for _, tc := range []struct {
		label  string
		status int
		reply  string
	}{
		{"服务端 500", http.StatusInternalServerError, ""},
		{"400 且没有历史可缩", http.StatusBadRequest, ""},
		{"空内容", http.StatusOK, "   "},
	} {
		status, reply := tc.status, tc.reply
		env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) { return status, reply })
		env.send(tokA, dm, "在吗", "")
		var sawTyping, sawErr bool
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) && !sawErr {
			ev, ok := readEventWithin(t, wa, 5*time.Second)
			if !ok {
				break
			}
			switch ev["type"] {
			case "typing":
				sawTyping = sawTyping || ev["sender_id"] == botID
			case "msg":
				if ev["sender_id"] == botID { // 发送者自己的回显是正常的
					t.Fatalf("%s: a failed generation must not send a message: %v", tc.label, ev)
				}
			case "bot_error":
				sawErr = true
				if ev["sender_id"] != botID || ev["conv_id"] != dm || ev["reason"] != "unavailable" || ev["nickname"] != "会失败" {
					t.Fatalf("%s: bot_error event = %v", tc.label, ev)
				}
			}
		}
		env.idle()
		if !sawTyping || !sawErr {
			t.Fatalf("%s: typing=%v error=%v", tc.label, sawTyping, sawErr)
		}
	}
	if got := contentsOf(env.history(tokA, dm), botID); len(got) != 0 {
		t.Fatalf("failed generations left messages: %v", got)
	}
}

// 模型连不上：同样是 bot_error，不发消息。
func TestBotUnreachableModel(t *testing.T) {
	var deadURL string
	env := newBotEnv(t, func(cfg *llmConfig) {
		// 先占一个端口再放掉：得到一个没人监听的地址
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("pick a port: %v", err)
		}
		deadURL = "http://" + l.Addr().String() + "/v1"
		l.Close()
		cfg.BaseURL = deadURL
	})
	tokA, _ := registerUID(t, env.ts, "unreach-a", "unreach-a")
	_, created := env.createBot(tokA, map[string]any{"name": "连不上"})
	botID := created["bot"].(map[string]any)["id"].(string)
	dm := convIDOf(created)
	wa := wsDial(t, env.ts, dm, tokA)
	defer wa.conn.Close()
	env.send(tokA, dm, "在吗", "")
	sawErr := false
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && !sawErr {
		ev, ok := readEventWithin(t, wa, 5*time.Second)
		if !ok {
			break
		}
		if ev["type"] == "bot_error" && ev["sender_id"] == botID {
			sawErr = true
		}
		if ev["type"] == "msg" && ev["sender_id"] == botID {
			t.Fatalf("unexpected bot message: %v", ev)
		}
	}
	if !sawErr {
		t.Fatal("unreachable model should surface as bot_error")
	}
	env.idle()
	if got := contentsOf(env.history(tokA, dm), botID); len(got) != 0 {
		t.Fatalf("bot messages = %v", got)
	}
}

// 开场白 / 进群介绍在模型不可用时用固定文案。
func TestBotGreetingFallback(t *testing.T) {
	env := newBotEnv(t, nil)
	tokA, _ := registerUID(t, env.ts, "fallback-a", "fallback-a")
	_, created := env.createBot(tokA, map[string]any{"name": "备用"})
	botID := created["bot"].(map[string]any)["id"].(string)
	dm := convIDOf(created)
	env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) { return 503, "" })
	doJSON(t, "GET", env.ts.URL+"/api/conversations/"+dm, tokA, nil)
	env.idle()
	if got := contentsOf(env.history(tokA, dm), botID); len(got) != 1 || got[0] != "你好，我是备用。" {
		t.Fatalf("greeting fallback = %v", got)
	}
	_, room := doJSON(t, "POST", env.ts.URL+"/api/rooms", tokA, map[string]any{"title": "备用群", "invite": []string{"备用"}})
	env.idle()
	if got := contentsOf(env.history(tokA, convIDOf(room)), botID); len(got) != 1 || got[0] != "你好，我是备用。" {
		t.Fatalf("intro fallback = %v", got)
	}
}

// 生成期间打字提示会定时重发。
func TestBotTypingHeartbeat(t *testing.T) {
	env := newBotEnv(t, nil)
	botTypingInterval = 30 * time.Millisecond
	tokA, _ := registerUID(t, env.ts, "beat-a", "beat-a")
	_, created := env.createBot(tokA, map[string]any{"name": "心跳"})
	botID := created["bot"].(map[string]any)["id"].(string)
	dm := convIDOf(created)
	release := make(chan struct{})
	env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) {
		<-release
		return 200, "好了"
	})
	wa := wsDial(t, env.ts, dm, tokA)
	defer wa.conn.Close()
	env.send(tokA, dm, "在吗", "")
	typings := 0
	var lastElapsed float64
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		ev, ok := readEventWithin(t, wa, 5*time.Second)
		if !ok {
			break
		}
		if ev["type"] == "typing" && ev["sender_id"] == botID {
			typings++
			lastElapsed = ev["elapsed_ms"].(float64)
		}
		if typings >= 3 {
			break
		}
	}
	close(release)
	if typings < 3 {
		t.Fatalf("typing should be re-broadcast while generating, got %d", typings)
	}
	if lastElapsed < 40 {
		t.Fatalf("elapsed_ms should grow between heartbeats: %v", lastElapsed)
	}
	// 收尾：最终收到 msg；回复落下之后不再有这个机器人的 typing
	sawMsg := false
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && !sawMsg {
		ev, ok := readEventWithin(t, wa, 5*time.Second)
		if !ok {
			break
		}
		if ev["type"] == "msg" && ev["sender_id"] == botID {
			sawMsg = true
		}
	}
	if !sawMsg {
		t.Fatal("reply missing after heartbeat test")
	}
	// 再等过几个心跳周期：这段时间里到达的任何事件都不能是它的 typing
	for until := time.Now().Add(6 * botTypingInterval); time.Now().Before(until); {
		ev, ok := readEventWithin(t, wa, time.Until(until))
		if !ok {
			break
		}
		if ev["type"] == "typing" && ev["sender_id"] == botID {
			t.Fatal("typing arrived after the reply")
		}
	}
}

// ---- 权限 ----

func TestBotPermissions(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, _ := registerUID(t, ts, "perm-owner-a", "perm-owner-a")
	tokB, _ := registerUID(t, ts, "perm-other-b", "perm-other-b")
	_, pub := env.createBot(tokA, map[string]any{"name": "公开", "public": true})
	_, priv := env.createBot(tokA, map[string]any{"name": "私有"})
	pubID := pub["bot"].(map[string]any)["id"].(string)
	privID := priv["bot"].(map[string]any)["id"].(string)

	// 别人不能改、不能删公开机器人；私有机器人对别人干脆不存在
	if code, _ := doJSON(t, "PATCH", ts.URL+"/api/bots/"+pubID, tokB, map[string]any{"bio": "被改了"}); code != http.StatusForbidden {
		t.Fatalf("non-owner patch: %d", code)
	}
	if code, _ := doJSON(t, "DELETE", ts.URL+"/api/bots/"+pubID, tokB, nil); code != http.StatusForbidden {
		t.Fatalf("non-owner delete: %d", code)
	}
	if code, _ := doJSON(t, "PATCH", ts.URL+"/api/bots/"+privID, tokB, map[string]any{"bio": "被改了"}); code != http.StatusNotFound {
		t.Fatalf("patching someone else's private bot: %d", code)
	}
	if code, _ := doJSON(t, "DELETE", ts.URL+"/api/bots/"+privID, tokB, nil); code != http.StatusNotFound {
		t.Fatalf("deleting someone else's private bot: %d", code)
	}
	if code, _ := doJSON(t, "PATCH", ts.URL+"/api/bots/"+pubID, "", map[string]any{"bio": "x"}); code != http.StatusUnauthorized {
		t.Fatalf("anonymous patch: %d", code)
	}
	_, still := doJSON(t, "GET", ts.URL+"/api/bots", tokA, nil)
	for _, b := range still["bots"].([]any) {
		if b.(map[string]any)["bio"] == "被改了" {
			t.Fatal("non-owner managed to change the bot")
		}
	}

	// 创建者可以改全部字段
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/bots/"+privID, tokA, map[string]any{
		"name": "新名字", "emoji": "🦊", "bio": "新介绍", "persona": "新人设", "public": true,
	}); code != http.StatusOK {
		t.Fatalf("owner patch: %d %v", code, out)
	} else if b := out["bot"].(map[string]any); b["name"] != "新名字" || b["emoji"] != "🦊" || b["bio"] != "新介绍" || b["persona"] != "新人设" || b["public"] != true {
		t.Fatalf("patched bot = %v", b)
	}
	// 改名后旧名字释放、会话标题跟着走
	_, listA := doJSON(t, "GET", ts.URL+"/api/conversations", tokA, nil)
	for _, c := range listA["conversations"].([]any) {
		if cc := c.(map[string]any); cc["peer_id"] == privID && cc["peer_nickname"] != "新名字" {
			t.Fatalf("renamed bot still shown under its old name: %v", cc)
		}
	}
	// 改成已有的名字不行
	if code, _ := doJSON(t, "PATCH", ts.URL+"/api/bots/"+privID, tokA, map[string]any{"name": "公开"}); code == http.StatusOK {
		t.Fatal("renaming to a taken name accepted")
	}
	if code, _ := doJSON(t, "PATCH", ts.URL+"/api/bots/"+privID, tokA, map[string]any{}); code != http.StatusBadRequest {
		t.Fatalf("empty patch: %d", code)
	}

	// 创建者不会因为创建了机器人就能看到它在别的会话里的内容
	_, withB := doJSON(t, "POST", ts.URL+"/api/conversations/with", tokB, map[string]any{"peer_id": pubID})
	dmB := convIDOf(withB)
	env.send(tokB, dmB, "只给机器人看的悄悄话", "")
	env.idle()
	if code, _ := doJSON(t, "GET", ts.URL+"/api/conversations/"+dmB, tokA, nil); code != http.StatusNotFound {
		t.Fatalf("owner reading someone else's chat with the bot: %d", code)
	}
	if code, _ := doJSON(t, "GET", ts.URL+"/api/conversations/"+dmB+"/messages", tokA, nil); code != http.StatusNotFound {
		t.Fatalf("owner reading messages of someone else's chat with the bot: %d", code)
	}
	if code, _ := doJSON(t, "POST", ts.URL+"/api/conversations/"+dmB+"/send", tokA, map[string]any{"content": "偷看"}); code == http.StatusOK {
		t.Fatal("owner posted into someone else's chat with the bot")
	}
	_, listA2 := doJSON(t, "GET", ts.URL+"/api/conversations", tokA, nil)
	for _, c := range listA2["conversations"].([]any) {
		if c.(map[string]any)["id"] == dmB {
			t.Fatal("B's chat with the bot shows up in the owner's list")
		}
	}
}

// 机器人不能登录，也不占注册建议名。
func TestBotCannotLogin(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, _ := registerUID(t, ts, "login-owner-a", "login-owner-a")
	_, created := env.createBot(tokA, map[string]any{"name": "不能登录"})
	botID := created["bot"].(map[string]any)["id"].(string)
	// 用名字登录（任意密码）被拒绝；用 id 冒充 token 也不行
	if code, out := doJSON(t, "POST", ts.URL+"/api/login", "", map[string]any{"name": "不能登录", "password": "whatever-pass"}); code == http.StatusOK || out["token"] != nil {
		t.Fatalf("bot logged in: %d %v", code, out)
	}
	if code, _ := doJSON(t, "GET", ts.URL+"/api/me", botID, nil); code != http.StatusUnauthorized {
		t.Fatalf("bot id accepted as token: %d", code)
	}
	if u := env.st.UserByToken(botID); u != nil {
		t.Fatal("bot id resolved to a user")
	}
	// 建议的模型名不会撞上机器人：把整个名字池都建成机器人之后，建议名必须带后缀
	for _, name := range modelNames {
		env.createBot(tokA, map[string]any{"name": name})
	}
	_, sg := doJSON(t, "GET", ts.URL+"/api/model-suggest", "", nil)
	suggested := sg["name"].(string)
	if suggested == "" {
		t.Fatalf("empty suggestion: %v", sg)
	}
	for _, name := range modelNames {
		if suggested == name {
			t.Fatalf("suggested name %q is taken by a bot", suggested)
		}
	}
	// 真人注册一个已被机器人占用的名字：自动换名，不会顶掉机器人的登录入口
	_, dup := doJSON(t, "POST", ts.URL+"/api/register", "", map[string]any{"name": "不能登录", "password": "password123"})
	if nick := dup["user"].(map[string]any)["nickname"]; nick == "不能登录" || dup["token"] == nil {
		t.Fatalf("registering a bot's name should be auto-renamed: %v", dup)
	}
	// 旧接口（显式用户名）也不能拿机器人的名字当登录名，否则按名字登录会先撞上机器人
	if code, _ := doJSON(t, "POST", ts.URL+"/api/register", "", map[string]any{
		"username": "不能登录", "nickname": "另一个昵称", "password": "password123",
	}); code == http.StatusOK {
		t.Fatal("a human took a bot's name as a login name")
	}
	_, lo := doJSON(t, "POST", ts.URL+"/api/login", "", map[string]any{"name": "login-owner-a", "password": "password123"})
	if lo["token"] == nil {
		t.Fatalf("the owner can still log in: %v", lo)
	}
}

// ---- 删除 ----

func TestBotDelete(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, _ := registerUID(t, ts, "del-owner-a", "del-owner-a")
	tokB, _ := registerUID(t, ts, "del-other-b", "del-other-b")
	_, created := env.createBot(tokA, map[string]any{"name": "会被删", "public": true})
	botID := created["bot"].(map[string]any)["id"].(string)
	dm := convIDOf(created)
	doJSON(t, "GET", ts.URL+"/api/conversations/"+dm, tokA, nil) // 开场白
	env.idle()
	env.send(tokA, dm, "留下一句话", "")
	env.idle()
	_, room := doJSON(t, "POST", ts.URL+"/api/rooms", tokA, map[string]any{"title": "有机器人的群", "invite": []string{"del-other-b", "会被删"}})
	roomID := convIDOf(room)
	env.idle()
	before := contentsOf(env.history(tokA, dm), botID)
	if len(before) != 2 {
		t.Fatalf("setup: bot messages = %v", before)
	}

	if code, out := doJSON(t, "DELETE", ts.URL+"/api/bots/"+botID, tokA, nil); code != http.StatusOK {
		t.Fatalf("delete: %d %v", code, out)
	}
	// 各处消失
	_, listA := doJSON(t, "GET", ts.URL+"/api/bots", tokA, nil)
	if len(listA["bots"].([]any)) != 0 {
		t.Fatalf("deleted bot still listed: %v", listA)
	}
	for _, tok := range []string{tokA, tokB} {
		_, models := doJSON(t, "GET", ts.URL+"/api/models", tok, nil)
		for _, m := range models["models"].([]any) {
			if m.(map[string]any)["id"] == botID {
				t.Fatal("deleted bot still in model list")
			}
		}
		_, users := doJSON(t, "GET", ts.URL+"/api/users?q=会被删", tok, nil)
		if len(users["users"].([]any)) != 0 {
			t.Fatalf("deleted bot still searchable: %v", users)
		}
	}
	if code, _ := doJSON(t, "POST", ts.URL+"/api/conversations/with", tokB, map[string]any{"peer_id": botID}); code == http.StatusOK {
		t.Fatal("deleted bot can still be picked for a new chat")
	}
	_, roomAfter := doJSON(t, "GET", ts.URL+"/api/conversations/"+roomID, tokB, nil)
	rd := roomAfter["conversation"].(map[string]any)
	if rd["member_count"].(float64) != 2 {
		t.Fatalf("deleted bot should leave its rooms: %v", rd)
	}
	// 群里的历史消息还在
	if got := contentsOf(env.history(tokB, roomID), botID); len(got) != 1 {
		t.Fatalf("room history should survive deletion: %v", got)
	}
	// 私聊保留（只读）：名字旁标已删除，历史消息都在
	_, listA = doJSON(t, "GET", ts.URL+"/api/conversations", tokA, nil)
	var dmRow map[string]any
	for _, c := range listA["conversations"].([]any) {
		if cc := c.(map[string]any); cc["id"] == dm {
			dmRow = cc
		}
	}
	if dmRow == nil || dmRow["peer_bot_deleted"] != true || dmRow["peer_nickname"] != "会被删" {
		t.Fatalf("conversation with the deleted bot = %v", dmRow)
	}
	_, detail := doJSON(t, "GET", ts.URL+"/api/conversations/"+dm, tokA, nil)
	if d := detail["conversation"].(map[string]any); d["peer_bot_deleted"] != true {
		t.Fatalf("detail of conversation with deleted bot = %v", d)
	}
	if got := contentsOf(env.history(tokA, dm), botID); len(got) != 2 {
		t.Fatalf("private history should survive deletion: %v", got)
	}
	// 不再回应
	base := len(env.llm.requests())
	env.send(tokA, dm, "还在吗", "")
	env.idle()
	if len(env.llm.requests()) != base {
		t.Fatal("deleted bot still answers in private chat")
	}
	// 已删除的不能再改/删；名字可以重新使用
	if code, _ := doJSON(t, "PATCH", ts.URL+"/api/bots/"+botID, tokA, map[string]any{"bio": "x"}); code != http.StatusNotFound {
		t.Fatalf("patching a deleted bot: %d", code)
	}
	if code, _ := doJSON(t, "DELETE", ts.URL+"/api/bots/"+botID, tokA, nil); code != http.StatusNotFound {
		t.Fatalf("deleting a deleted bot: %d", code)
	}
	env.createBot(tokA, map[string]any{"name": "会被删"})
}

// 生成期间机器人被移出群聊：这条回复丢掉，不会出现在群里。
func TestBotRemovedMidGeneration(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, _ := registerUID(t, ts, "mid-a", "mid-a")
	_, created := env.createBot(tokA, map[string]any{"name": "半途"})
	botID := created["bot"].(map[string]any)["id"].(string)
	_, room := doJSON(t, "POST", ts.URL+"/api/rooms", tokA, map[string]any{"title": "半途群", "invite": []string{"半途"}})
	roomID := convIDOf(room)
	env.idle()
	started := make(chan struct{})
	release := make(chan struct{})
	env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) {
		close(started)
		<-release
		return 200, "迟到的回复"
	})
	env.send(tokA, roomID, "@半途 在吗", "")
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("generation never started")
	}
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/conversations/"+roomID+"/members/"+botID, tokA, nil); code != http.StatusOK {
		t.Fatalf("remove bot: %d %v", code, out)
	}
	close(release)
	env.idle()
	for _, m := range env.history(tokA, roomID) {
		if m["content"] == "迟到的回复" {
			t.Fatal("reply landed after the bot was removed")
		}
	}
}

// ---- 功能关闭 ----

func TestBotFeatureDisabled(t *testing.T) {
	st := testStore(t)
	srv := newServer(st) // 没有配置 llm.json
	ts := httptest.NewServer(buildMux(srv))
	t.Cleanup(ts.Close)
	tokA, uidA := registerUID(t, ts, "off-a", "off-a")
	tokB, _ := registerUID(t, ts, "off-b", "off-b")

	// 接口层面整体关闭
	if code, out := doJSON(t, "GET", ts.URL+"/api/bots", tokA, nil); code != http.StatusOK || out["enabled"] != false || len(out["bots"].([]any)) != 0 {
		t.Fatalf("bots endpoint when disabled: %d %v", code, out)
	}
	if code, _ := doJSON(t, "POST", ts.URL+"/api/bots", tokA, map[string]any{"name": "建不了"}); code != http.StatusNotFound {
		t.Fatalf("creating a bot while disabled: %d", code)
	}
	if code, _ := doJSON(t, "PATCH", ts.URL+"/api/bots/abc", tokA, map[string]any{"bio": "x"}); code != http.StatusNotFound {
		t.Fatalf("patching while disabled: %d", code)
	}
	if code, _ := doJSON(t, "DELETE", ts.URL+"/api/bots/abc", tokA, nil); code != http.StatusNotFound {
		t.Fatalf("deleting while disabled: %d", code)
	}

	// 之前建好的机器人：功能关掉后不出现、不回应
	bot, err := st.CreateBot(uidA, "以前建的", BotProfile{Public: true})
	if err != nil {
		t.Fatal(err)
	}
	dm, err := st.NewConvWith(uidA, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	room, _, err := st.CreateRoom(uidA, "旧群", []string{"off-b", "以前建的"})
	if err != nil {
		t.Fatal(err)
	}
	_, models := doJSON(t, "GET", ts.URL+"/api/models", tokB, nil)
	for _, m := range models["models"].([]any) {
		if m.(map[string]any)["id"] == bot.ID {
			t.Fatal("bot listed while the feature is disabled")
		}
	}
	_, users := doJSON(t, "GET", ts.URL+"/api/users?q=以前", tokB, nil)
	if len(users["users"].([]any)) != 0 {
		t.Fatalf("bot searchable while disabled: %v", users)
	}
	if code, _ := doJSON(t, "POST", ts.URL+"/api/conversations/with", tokB, map[string]any{"peer_id": bot.ID}); code != http.StatusNotFound {
		t.Fatalf("picking a bot while disabled: %d", code)
	}
	_, roomB := doJSON(t, "POST", ts.URL+"/api/rooms", tokB, map[string]any{"title": "新群", "invite": []string{"以前建的"}})
	if len(roomB["missing"].([]any)) != 1 {
		t.Fatalf("bot invited into a new room while disabled: %v", roomB)
	}
	_, roomOnlyB := doJSON(t, "POST", ts.URL+"/api/rooms", tokB, map[string]any{"title": "没有机器人的群", "invite": []string{}})
	if code, _ := doJSON(t, "POST", ts.URL+"/api/conversations/"+convIDOf(roomOnlyB)+"/members", tokB, map[string]any{"name": "以前建的"}); code != http.StatusNotFound {
		t.Fatalf("bot added to a room by name while disabled: %d", code)
	}
	if code, out := doJSON(t, "POST", ts.URL+"/api/conversations/"+dm.ID+"/send", tokA, map[string]any{"content": "在吗", "client_msg_id": "off-1"}); code != http.StatusOK {
		t.Fatalf("send: %d %v", code, out)
	}
	// 它还在旧群里：群里的消息同样不会触发
	if code, out := doJSON(t, "POST", ts.URL+"/api/conversations/"+room.ID+"/send", tokA, map[string]any{"content": "@以前建的 在吗", "client_msg_id": "off-2"}); code != http.StatusOK {
		t.Fatalf("send in room: %d %v", code, out)
	}
	if !srv.bots.idle() {
		t.Fatal("disabled feature should not queue anything")
	}
	for _, m := range listMsgs(t, st, dm.ID, uidA) {
		if m.SenderID == bot.ID {
			t.Fatal("bot answered while the feature is disabled")
		}
	}
	// 打开旧的私聊也不会打招呼
	doJSON(t, "GET", ts.URL+"/api/conversations/"+dm.ID, tokA, nil)
	if !srv.bots.idle() {
		t.Fatal("greeting queued while the feature is disabled")
	}
}

func listMsgs(t *testing.T, st Store, convID, userID string) []*Message {
	t.Helper()
	msgs, err := st.HistoryMessages(convID, userID, 0, 0, "", 500)
	if err != nil {
		t.Fatal(err)
	}
	return msgs
}

// llm.json：读取、文件改动后自动重读、删除后关闭。
func TestLLMSettingsReload(t *testing.T) {
	old := llmSettingsCheckEvery
	llmSettingsCheckEvery = 20 * time.Millisecond
	t.Cleanup(func() { llmSettingsCheckEvery = old })
	dir := t.TempDir()
	path := filepath.Join(dir, "llm.json")

	// 文件是否被改动最多每 llmSettingsCheckEvery 看一次：每次改完等它看过再断言
	settle := func() { time.Sleep(3 * llmSettingsCheckEvery) }
	off := loadLLMSettings(path)
	if off.Enabled() {
		t.Fatal("missing llm.json must keep bots disabled")
	}
	good := `{"base_url":"http://127.0.0.1:8091/v1","model":"model-a","concurrency":2}`
	if err := os.WriteFile(path, []byte(good), 0o600); err != nil {
		t.Fatal(err)
	}
	settle()
	if !off.Enabled() {
		t.Fatal("writing llm.json should enable bots")
	}
	cfg, _ := off.Get()
	if cfg.Model != "model-a" || cfg.concurrency() != 2 || cfg.endpoint() != "http://127.0.0.1:8091/v1/chat/completions" {
		t.Fatalf("loaded config = %+v", cfg)
	}
	// 写坏了：沿用上一份
	if err := os.WriteFile(path, []byte(`{"base_url":`), 0o600); err != nil {
		t.Fatal(err)
	}
	settle()
	if cfg2, ok := off.Get(); !ok || cfg2.Model != "model-a" {
		t.Fatal("a half-written config must not disable bots")
	}
	// 改了模型：自动生效
	if err := os.WriteFile(path, []byte(`{"base_url":"http://127.0.0.1:8091/v1","model":"model-b"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	settle()
	cfg3, ok := off.Get()
	if !ok || cfg3.Model != "model-b" {
		t.Fatalf("changed config not reloaded: %+v", cfg3)
	}
	// 没写 display_name：界面上叫「本地模型」；写了就用写的（两边的空白去掉），改了也自动生效
	if cfg3.displayName() != "本地模型" {
		t.Fatalf("default display name = %q", cfg3.displayName())
	}
	if err := os.WriteFile(path, []byte(`{"base_url":"http://127.0.0.1:8091/v1","model":"model-b","display_name":" GLM-5.3 "}`), 0o600); err != nil {
		t.Fatal(err)
	}
	settle()
	cfg4, ok := off.Get()
	if !ok || cfg4.displayName() != "GLM-5.3" {
		t.Fatalf("display_name not reloaded: %q", cfg4.displayName())
	}
	// 删除文件：功能关闭
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	settle()
	if off.Enabled() {
		t.Fatal("removing llm.json should disable bots")
	}
	for _, bad := range []string{`{"model":"m"}`, `{"base_url":"ftp://x","model":"m"}`, `{"base_url":"http://x"}`, `not json`} {
		if _, err := parseLLMConfig([]byte(bad)); err == nil {
			t.Fatalf("invalid config accepted: %s", bad)
		}
	}
	c, err := parseLLMConfig([]byte(`{"base_url":"http://x/v1/chat/completions/","model":"m"}`))
	if err != nil || c.endpoint() != "http://x/v1/chat/completions" {
		t.Fatalf("full endpoint url: %v %v", c, err)
	}
	if c.concurrency() != 1 || c.timeout() != 120*time.Second || c.historyChars() != 6000 || c.maxMessages() != 100 {
		t.Fatal("defaults changed")
	}
}

// 仓库里的 llm.example.json 要一直是一份能用的配置。它现在已经不是开启机器人的唯一办法（管理员可以在界面里添加模型供应商），
// 文件开头那一项是给人看的说明，程序不读。
func TestLLMExampleIsValid(t *testing.T) {
	data, err := os.ReadFile("llm.example.json")
	if err != nil {
		t.Fatal(err)
	}
	c, err := parseLLMConfig(data)
	if err != nil {
		t.Fatalf("llm.example.json 解析不了：%v", err)
	}
	if c.APIKey != "" || c.displayName() != "本地模型" || c.concurrency() != 1 || c.timeout() != 120*time.Second {
		t.Fatalf("llm.example.json = %+v", c)
	}
}

// 模型客户端：请求体、鉴权头、extra_body、各种返回形态。
func TestLLMClient(t *testing.T) {
	var got map[string]any
	var auth string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth = r.Header.Get("Authorization")
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &got)
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		// 正文里故意混进 <think> 推理段和 \r\n 换行，看客户端会不会清理
		var content any = "<think>内部推理</think>  正文\n\r\n第二行 "
		switch got["model"] {
		case "parts":
			content = []map[string]string{{"type": "text", "text": "分段"}}
		case "empty":
			content = "  "
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{
			"message": map[string]any{"role": "assistant", "content": content}, "finish_reason": "stop",
		}}})
	}))
	defer ts.Close()
	temp := 0.7
	cfg, err := parseLLMConfig([]byte(`{"base_url":"` + ts.URL + `/v1/","model":"m","api_key":"k-123","max_tokens":50,"temperature":0.7,
		"extra_body":{"chat_template_kwargs":{"reasoning_effort":"low"},"stream":true,"model":"evil"}}`))
	if err != nil {
		t.Fatal(err)
	}
	out, err := cfg.complete(context.Background(), []llmMessage{{Role: "user", Content: "你好"}})
	if err != nil || out != "<think>内部推理</think>  正文\n\r\n第二行 " {
		t.Fatalf("complete = %q, %v", out, err)
	}
	if auth != "Bearer k-123" {
		t.Fatalf("auth header = %q", auth)
	}
	if got["model"] != "m" || got["stream"] != false || got["max_tokens"] != float64(50) || got["temperature"] != temp {
		t.Fatalf("request body = %v", got)
	}
	extra := got["chat_template_kwargs"].(map[string]any)
	if extra["reasoning_effort"] != "low" {
		t.Fatalf("extra_body not merged: %v", got)
	}
	if cleanBotReply(out) != "正文\n\n第二行" {
		t.Fatalf("cleanBotReply = %q", cleanBotReply(out))
	}
	long := strings.Repeat("字", botMaxReplyRunes+50)
	if n := len([]rune(cleanBotReply(long))); n != botMaxReplyRunes+1 {
		t.Fatalf("reply not capped: %d runes", n)
	}
	if cleanBotReply("<think>只有推理") != "" {
		t.Fatal("unfinished reasoning should leave nothing to send")
	}

	cfg.Model = "parts"
	if out, err := cfg.complete(context.Background(), nil); err != nil || out != "分段" {
		t.Fatalf("array content = %q %v", out, err)
	}
	cfg.Model = "empty"
	if _, err := cfg.complete(context.Background(), nil); err == nil {
		t.Fatal("empty content accepted")
	}
	// 状态码分类：400 算上下文超长（可以缩历史重试），502 不算
	statusServer := func(status int) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(status)
		}))
	}
	bad := statusServer(http.StatusBadRequest)
	defer bad.Close()
	cfg.BaseURL = bad.URL
	if _, err := cfg.complete(context.Background(), nil); !isContextOverflow(err) {
		t.Fatalf("400 should count as context overflow: %v", err)
	}
	bad2 := statusServer(http.StatusBadGateway)
	defer bad2.Close()
	cfg.BaseURL = bad2.URL
	if _, err := cfg.complete(context.Background(), nil); isContextOverflow(err) {
		t.Fatalf("502 must not be treated as context overflow: %v", err)
	}
	// 超时 / 取消：请求失败而不是一直挂着
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(400 * time.Millisecond)
	}))
	defer slow.Close()
	cfg.BaseURL = slow.URL
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := cfg.complete(ctx, nil); err == nil {
		t.Fatal("a request past its deadline should fail")
	}
}

// ---- 纯函数 ----

func TestMentionsName(t *testing.T) {
	cases := []struct {
		text, name string
		want       bool
	}{
		{"@小助手 你好", "小助手", true},
		{"你好@小助手", "小助手", true},
		{"＠小助手，在吗", "小助手", true},
		{"@小助手2 你好", "小助手", false},
		{"@小助手们", "小助手", false},
		{"小助手 你好", "小助手", false},
		{"邮箱 someone@example.com", "example", false},
		{"@小助手 @小助手", "小助手", true},
		{"@@小助手", "小助手", true},
		{"@小助手：在吗", "小助手", true},
		{"@小助手\n在吗", "小助手", true},
		{"随便说点什么", "小助手", false},
		{"@", "", false},
	}
	for _, c := range cases {
		if got := mentionsName(c.text, c.name); got != c.want {
			t.Errorf("mentionsName(%q, %q) = %v, want %v", c.text, c.name, got, c.want)
		}
	}
}

func TestRenderHistory(t *testing.T) {
	bot := &Bot{ID: "b", Name: "机器人"}
	msg := func(id, sender, nick, content, replyTo string, ts int64) *Message {
		return &Message{ID: id, SenderID: sender, Nickname: nick, Content: content, ReplyTo: replyTo, TS: ts}
	}
	msgs := []*Message{
		msg("1", "a", "甲", "加入前", "", 10),
		msg("2", "a", "甲", "第一问", "", 20),
		msg("3", "b", "机器人", "第一答", "", 21),
		msg("4", "c", "乙", "第二问", "3", 22),
		msg("5", "c", "乙", "消息已撤回", "", 23),
		msg("6", "a", "甲", "", "", 24), // 空消息
		msg("7", "c", "乙", "补充一句", "2", 25),
	}
	// 加入标记是「加入前」那条：它和更早的消息都不看
	h := renderHistory(msgs, "1", "", bot, false, 10000)
	if len(h) != 3 || h[0].Content != "第一问" || h[1].Role != "assistant" || h[1].Content != "第一答" {
		t.Fatalf("private history = %+v", h)
	}
	if h[2].Content != "第二问（回应你的那条消息）\n补充一句（回应甲的那条消息）" {
		t.Fatalf("quote annotations = %q", h[2].Content)
	}
	// 从一开始就在会话里：看得到全部
	// （开头的两条 user 会合并成一条）
	if h = renderHistory(msgs, "", "", bot, false, 10000); len(h) != 3 || h[0].Content != "加入前\n第一问" {
		t.Fatalf("history without a join mark = %+v", h)
	}
	// 加入标记不在取回的范围里（更早的消息没取回来）：取回来的都算加入之后
	if h = renderHistory(msgs[1:], "not-there", "", bot, false, 10000); len(h) != 3 {
		t.Fatalf("history with an out-of-window join mark = %+v", h)
	}
	// “加入之后”按时间算：标记那一秒及更早的消息都不看，只认触发它的那条
	if h = renderHistory(msgs, "6", "", bot, false, 10000); len(h) != 1 || h[0].Content != "补充一句（回应甲的那条消息）" {
		t.Fatalf("same-second messages before the join must stay hidden: %+v", h)
	}
	if h = renderHistory(msgs, "6", "4", bot, false, 10000); len(h) != 1 || h[0].Content != "第二问（回应你的那条消息）\n补充一句（回应甲的那条消息）" {
		t.Fatalf("the triggering message is always visible: %+v", h)
	}
	// 群聊：名字：内容
	h = renderHistory(msgs, "1", "", bot, true, 10000)
	if len(h) != 3 || h[0].Content != "甲：第一问" || h[2].Content != "乙：第二问（回应你的那条消息）\n乙：补充一句（回应甲的那条消息）" {
		t.Fatalf("group history = %+v", h)
	}
	// 图片在历史里是 [图片]
	withImg := append(append([]*Message{}, msgs[1:4]...), &Message{ID: "7", SenderID: "a", Nickname: "甲", ImageID: "img1", Content: "看这个", TS: 25})
	h = renderHistory(withImg, "1", "", bot, false, 10000)
	if !strings.HasSuffix(h[len(h)-1].Content, "\n[图片] 看这个") {
		t.Fatalf("image rendering = %+v", h)
	}
	// 最新一条是机器人自己的回复（排队时合并进来的人的消息排在它前面）：照样交得出历史
	if h = renderHistory([]*Message{msgs[1], msgs[3], msgs[2]}, "1", "", bot, false, 10000); len(h) != 2 || h[1].Role != "assistant" {
		t.Fatalf("history ending with the bot's own reply = %+v", h)
	}
	// 预算：从最新往前截，最新一条一定保留
	many := []*Message{}
	for i := 0; i < 12; i++ {
		many = append(many, msg(fmt.Sprintf("m%d", i), "a", "甲", strings.Repeat("长", 60), "", int64(30+i)))
	}
	// 每条成本 68（60 字 + 8），预算 200：最新一条必带，再往前放得下一条
	h = renderHistory(many, "", "", bot, false, 200)
	if len(h) != 1 || len([]rune(h[0].Content)) != 60*2+1 {
		t.Fatalf("budget trimming = %d messages, %d runes", len(h), len([]rune(h[0].Content)))
	}
	if h = renderHistory(many, "", "", bot, false, 1); len(h) != 1 {
		t.Fatal("the newest message must always be kept")
	}
	// 全是机器人自己的话：没有可回应的内容
	if h = renderHistory([]*Message{msgs[2]}, "", "", bot, false, 10000); h != nil {
		t.Fatalf("nothing to answer should yield nil, got %+v", h)
	}
}

// 提示词里“现在”这一行：服务器本地时区，日期、星期、时间都要对。
func TestBotClockLine(t *testing.T) {
	at := time.Date(2026, 12, 4, 18, 54, 0, 0, time.Local)
	if got := botClockLine(at); got != "现在是 2026年12月4日 星期五 18:54。" {
		t.Fatalf("botClockLine = %q", got)
	}
	// 月和日不补零，时分补零；星期日
	at = time.Date(2027, 1, 3, 9, 5, 0, 0, time.Local)
	if got := botClockLine(at); got != "现在是 2027年1月3日 星期日 09:05。" {
		t.Fatalf("botClockLine = %q", got)
	}
}

// 模型自己不知道现在几点：每次请求的 system 提示里都带着当天日期和时间（服务器本地时区），
// 开场白、回复、进群自我介绍都一样。
func TestBotToldCurrentTime(t *testing.T) {
	env := newBotEnv(t, nil)
	tokA, _ := registerUID(t, env.ts, "clock-a", "clock-a")
	// 把时钟定在“今天”中午：断言的是真实的当天日期，又不受测试在几点运行影响
	today := time.Now()
	env.clock = time.Date(today.Year(), today.Month(), today.Day(), 12, 0, 0, 0, time.Local).Unix()
	want := "现在是 " + today.Format("2006年1月2日") + " " +
		[...]string{"星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"}[today.Weekday()] + " 12:00"

	_, created := env.createBot(tokA, map[string]any{"name": "报时"})
	dm := convIDOf(created)
	doJSON(t, "GET", env.ts.URL+"/api/conversations/"+dm, tokA, nil) // 开场白
	env.idle()
	env.send(tokA, dm, "今天几号", "")
	env.idle()
	doJSON(t, "POST", env.ts.URL+"/api/rooms", tokA, map[string]any{"title": "报时群", "invite": []string{"报时"}})
	env.idle()

	reqs := env.llm.requests()
	if len(reqs) != 3 {
		t.Fatalf("want a greeting, a reply and an intro request, got %d", len(reqs))
	}
	for i, r := range reqs {
		if len(r.Messages) == 0 || r.Messages[0].Role != "system" {
			t.Fatalf("request %d: the first message should be the system prompt: %v", i, texts(r))
		}
		if !strings.Contains(r.Messages[0].Content, want) {
			t.Fatalf("request %d: system prompt should tell the model the current time %q:\n%s", i, want, r.Messages[0].Content)
		}
	}
}

func TestHalveHistory(t *testing.T) {
	h := []llmMessage{{"user", "1"}, {"assistant", "2"}, {"user", "3"}, {"assistant", "4"}, {"user", "5"}}
	got := halveHistory(h)
	if len(got) != 3 || got[0].Content != "3" || got[2].Content != "5" {
		t.Fatalf("halveHistory = %+v", got)
	}
	if got = halveHistory(got); len(got) != 1 || got[0].Content != "5" {
		t.Fatalf("second halving = %+v", got)
	}
	if got = halveHistory([]llmMessage{{"user", "1"}, {"assistant", "2"}}); len(got) != 0 {
		t.Fatalf("halveHistory = %+v", got)
	}
}
