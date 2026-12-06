package main

// 机器人往「伙伴界面」走的第一批后端改动：一段主对话、谁打开都打招呼、
// 改回「私人」以后不再对别人回话、机器人不回应机器人。
// 用假的 OpenAI 接口，文件/数据库两种后端都会跑同一套用例（CHATNOGPT_TEST_DSN 存在时走 DB）。

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func postOK(t *testing.T, tsURL, path, tok string, body map[string]any) map[string]any {
	t.Helper()
	code, out := doJSON(t, "POST", tsURL+path, tok, body)
	if code != http.StatusOK {
		t.Fatalf("POST %s: %d %v", path, code, out)
	}
	return out
}

// peerConvs 列表里对方是 peerID 的会话。
func peerConvs(t *testing.T, ts *httptest.Server, tok, peerID string) []map[string]any {
	t.Helper()
	out := []map[string]any{}
	for _, c := range listTitles(t, ts, tok) {
		if c["peer_id"] == peerID {
			out = append(out, c)
		}
	}
	return out
}

// ---- 一段主对话 ----

// /api/conversations/new 的对方是机器人时，返回它和我已有的那一段，不再每点一次多一段；真人照旧。
// 从 /with、/new 打开时机器人也会打招呼，不用等会话详情那一步。
func TestBotMainConversation(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, uidA := registerUID(t, ts, "main-a", "甲")
	tokB, uidB := registerUID(t, ts, "main-b", "乙")
	_ = uidA
	_, created := env.createBot(tokA, map[string]any{"name": "老朋友", "public": true})
	botID := botIDOf(created)
	createdWith := convIDOf(created)

	// 对方是真人：每点一次多一段（原来的行为不变）
	h1 := convIDOf(postOK(t, ts.URL, "/api/conversations/new", tokA, map[string]any{"peer_id": uidB}))
	h2 := convIDOf(postOK(t, ts.URL, "/api/conversations/new", tokA, map[string]any{"peer_id": uidB}))
	if h1 == h2 {
		t.Fatalf("picking a human twice should give two conversations, got %s twice", h1)
	}

	// 对方是机器人：和创建时建好的那一段是同一个，之后怎么点都是它
	ids := map[string]bool{createdWith: true}
	for i := 0; i < 3; i++ {
		out := postOK(t, ts.URL, "/api/conversations/new", tokA, map[string]any{"peer_id": botID})
		ids[convIDOf(out)] = true
	}
	ids[convIDOf(postOK(t, ts.URL, "/api/conversations/with", tokA, map[string]any{"peer_id": botID}))] = true
	if len(ids) != 1 {
		t.Fatalf("a bot should have exactly one main conversation per person, got %d: %v", len(ids), ids)
	}
	// 打开时就打招呼（不必再调会话详情），而且只此一次
	env.idle()
	if got := contentsOf(env.history(tokA, createdWith), botID); len(got) != 1 || len(env.llm.requests()) != 1 {
		t.Fatalf("opening the main conversation should greet exactly once: %v, %d calls", got, len(env.llm.requests()))
	}
	postOK(t, ts.URL, "/api/conversations/new", tokA, map[string]any{"peer_id": botID})
	doJSON(t, "GET", ts.URL+"/api/conversations/"+createdWith, tokA, nil)
	env.idle()
	if n := len(env.llm.requests()); n != 1 {
		t.Fatalf("greeting repeated: %d calls", n)
	}
	if got := contentsOf(env.history(tokA, createdWith), botID); len(got) != 1 {
		t.Fatalf("greeting repeated in the history: %v", got)
	}
	if list := peerConvs(t, ts, tokA, botID); len(list) != 1 {
		t.Fatalf("the list should show one conversation with the bot: %v", list)
	}

	// 我把这一段删了：再点会新开一段（新的一段是空的，机器人重新打一次招呼）
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/conversations/"+createdWith, tokA, nil); code != http.StatusOK {
		t.Fatalf("delete main conversation: %d %v", code, out)
	}
	second := convIDOf(postOK(t, ts.URL, "/api/conversations/new", tokA, map[string]any{"peer_id": botID}))
	if second == createdWith {
		t.Fatal("after deleting the main conversation a new one should be created")
	}
	env.idle()
	if got := contentsOf(env.history(tokA, second), botID); len(got) != 1 {
		t.Fatalf("the new main conversation should get its own greeting: %v", got)
	}
	// 归档的那一段对我而言不算：也是新开一段，不动归档里的历史
	if code, out := doJSON(t, "PUT", ts.URL+"/api/conversations/"+second+"/archive", tokA, nil); code != http.StatusOK {
		t.Fatalf("archive: %d %v", code, out)
	}
	third := convIDOf(postOK(t, ts.URL, "/api/conversations/new", tokA, map[string]any{"peer_id": botID}))
	if third == second || third == createdWith {
		t.Fatalf("an archived main conversation should not be reopened: %s", third)
	}
	if got := contentsOf(env.history(tokA, second), botID); len(got) != 1 {
		t.Fatalf("archived history must stay untouched: %v", got)
	}

	// 别人的私人机器人：打不开（和不存在的对方是同一个回答，不暴露它存不存在）
	_, priv := env.createBot(tokB, map[string]any{"name": "别人的"})
	if code, out := doJSON(t, "POST", ts.URL+"/api/conversations/new", tokA, map[string]any{"peer_id": botIDOf(priv)}); code == http.StatusOK || out["conversation"] != nil {
		t.Fatalf("opening someone else's private bot: %d %v", code, out)
	}
	// 和真人不一样的地方只有「对方是机器人」这一条：真人、机器人混合着点也各走各的
	if again := convIDOf(postOK(t, ts.URL, "/api/conversations/new", tokA, map[string]any{"peer_id": uidB})); again == h1 || again == h2 {
		t.Fatalf("picking a human must still create a new conversation, got %s", again)
	}
}

// ---- 改回「私人」 ----

// 可见范围从「团队」改回「私人」：机器人退出它所在的群聊，别人的私聊里不再回话；创建者自己的不受影响。
// 生成做到一半被改回去，那条回复也不发。
func TestBotBackToPrivate(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, _ := registerUID(t, ts, "vis-owner-a", "甲")
	tokB, _ := registerUID(t, ts, "vis-other-b", "乙")
	_, created := env.createBot(tokA, map[string]any{"name": "临时公开", "public": true})
	botID := botIDOf(created)
	dmA := convIDOf(created)

	// 乙和它私聊过；它也在甲乙的群里
	dmB := convIDOf(postOK(t, ts.URL, "/api/conversations/with", tokB, map[string]any{"peer_id": botID}))
	room := postOK(t, ts.URL, "/api/rooms", tokA, map[string]any{"title": "三人行", "invite": []string{"乙", "临时公开"}})
	if len(room["missing"].([]any)) != 0 {
		t.Fatalf("invites went missing: %v", room)
	}
	roomID := convIDOf(room)
	env.idle() // 乙那一段的开场白 + 群里的自我介绍
	env.send(tokB, dmB, "你好", "")
	env.send(tokB, roomID, "@临时公开 群里也好", "")
	env.idle()
	calls := func() int { return len(env.llm.requests()) }
	base := calls()
	dmBBefore := contentsOf(env.history(tokB, dmB), botID)
	roomBefore := contentsOf(env.history(tokB, roomID), botID)
	if len(dmBBefore) != 2 || len(roomBefore) != 2 {
		t.Fatalf("setup: bot said %v in the private chat and %v in the room", dmBBefore, roomBefore)
	}

	// 甲把它改回「仅自己」
	code, out := doJSON(t, "PATCH", ts.URL+"/api/bots/"+botID, tokA, map[string]any{"public": false})
	if code != http.StatusOK || out["bot"].(map[string]any)["public"] != false {
		t.Fatalf("patch back to private: %d %v", code, out)
	}
	// 群：它退出了（人数变回两个），说过的话还在
	_, detail := doJSON(t, "GET", ts.URL+"/api/conversations/"+roomID, tokB, nil)
	if n := detail["conversation"].(map[string]any)["member_count"].(float64); n != 2 {
		t.Fatalf("the bot should have left its rooms, member_count = %v", n)
	}
	if got := contentsOf(env.history(tokB, roomID), botID); len(got) != 2 {
		t.Fatalf("room history should survive: %v", got)
	}
	// 别人的私聊：对话和历史都在，但它不再回话
	env.send(tokB, dmB, "还在吗", "")
	env.idle()
	if calls() != base {
		t.Fatalf("a private-again bot must not answer other people's private chats, %d extra calls", calls()-base)
	}
	if got := contentsOf(env.history(tokB, dmB), botID); len(got) != 2 {
		t.Fatalf("private history should survive: %v", got)
	}
	if list := peerConvs(t, ts, tokB, botID); len(list) != 1 || list[0]["peer_bot_deleted"] == true {
		t.Fatalf("the old private chat should still be there (and the bot is not deleted): %v", list)
	}
	// 群里 @ 它：没有反应（它已经不在群里了）
	env.send(tokB, roomID, "@临时公开 还在吗", "")
	env.idle()
	if calls() != base {
		t.Fatalf("a bot that left the room must not answer there, %d extra calls", calls()-base)
	}
	// 乙再也打不开它：/with、/new 都不行；拉不进新群；各处列表里也没有它
	for _, path := range []string{"/api/conversations/with", "/api/conversations/new"} {
		if code, out := doJSON(t, "POST", ts.URL+path, tokB, map[string]any{"peer_id": botID}); code == http.StatusOK || out["conversation"] != nil {
			t.Fatalf("B opening a private-again bot via %s: %d %v", path, code, out)
		}
	}
	if _, r := doJSON(t, "POST", ts.URL+"/api/rooms", tokB, map[string]any{"title": "乙的群", "invite": []string{"临时公开"}}); len(r["missing"].([]any)) != 1 {
		t.Fatalf("B should not be able to invite a private-again bot: %v", r)
	}
	_, botsB := doJSON(t, "GET", ts.URL+"/api/bots", tokB, nil)
	if len(botsB["bots"].([]any)) != 0 {
		t.Fatalf("B should no longer see the bot: %v", botsB)
	}
	_, modelsB := doJSON(t, "GET", ts.URL+"/api/models", tokB, nil)
	for _, m := range modelsB["models"].([]any) {
		if m.(map[string]any)["id"] == botID {
			t.Fatal("private-again bot still in B's model list")
		}
	}
	// 创建者自己的不受影响：照常回话
	env.send(tokA, dmA, "你还在吧", "")
	env.idle()
	if calls() != base+1 {
		t.Fatalf("the owner's own chat must keep working, %d extra calls", calls()-base)
	}

	// 生成做到一半被改回「私人」：那条回复不发
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/bots/"+botID, tokA, map[string]any{"public": true}); code != http.StatusOK {
		t.Fatalf("patch back to public: %d %v", code, out)
	}
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) {
		once.Do(func() { close(started) })
		<-release
		return 200, "迟到的回复"
	})
	env.send(tokB, dmB, "再说一句悄悄话", "")
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("generation never started")
	}
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/bots/"+botID, tokA, map[string]any{"public": false}); code != http.StatusOK {
		t.Fatalf("patch back to private mid-generation: %d %v", code, out)
	}
	close(release)
	env.idle()
	env.llm.setRespond(nil)
	for _, m := range env.history(tokB, dmB) {
		if m["content"] == "迟到的回复" {
			t.Fatal("a reply generated for someone who lost access must not be delivered")
		}
	}

	// 再改回公开：乙又能用了，接着原来那段聊
	if code, out := doJSON(t, "PATCH", ts.URL+"/api/bots/"+botID, tokA, map[string]any{"public": true}); code != http.StatusOK {
		t.Fatalf("patch to public again: %d %v", code, out)
	}
	if got := convIDOf(postOK(t, ts.URL, "/api/conversations/with", tokB, map[string]any{"peer_id": botID})); got != dmB {
		t.Fatalf("B should get the same conversation back, got %s", got)
	}
	env.send(tokB, dmB, "又见面了", "")
	env.idle()
	if got := contentsOf(env.history(tokB, dmB), botID); len(got) != 3 || !strings.Contains(strings.Join(got, "|"), "这是机器人的回复") {
		t.Fatalf("the bot should answer B again after becoming public: %v", got)
	}
	// 群不会自动回去：想让它进群得重新拉
	if _, detail := doJSON(t, "GET", ts.URL+"/api/conversations/"+roomID, tokB, nil); detail["conversation"].(map[string]any)["member_count"].(float64) != 2 {
		t.Fatalf("becoming public again must not put the bot back into rooms: %v", detail)
	}
}

// ---- 机器人不回应机器人 ----

func TestBotsDoNotAnswerBots(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, _ := registerUID(t, ts, "duo-a", "甲")
	_, c1 := env.createBot(tokA, map[string]any{"name": "甲机器人"})
	_, c2 := env.createBot(tokA, map[string]any{"name": "乙机器人"})
	b1, b2 := botIDOf(c1), botIDOf(c2)
	room := postOK(t, ts.URL, "/api/rooms", tokA, map[string]any{"title": "机器人会议室", "invite": []string{"甲机器人", "乙机器人"}})
	roomID := convIDOf(room)
	env.idle() // 群里的两句自我介绍
	calls := func() int { return len(env.llm.requests()) }
	base := calls()

	// 有人 @ 甲：只有甲回。甲的回复里 @ 了乙，乙也不接——机器人不回应机器人。
	env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) {
		if strings.Contains(req.Messages[0].Content, "你叫「甲机器人」") {
			return 200, "@乙机器人 你也来说说"
		}
		return 200, "这是机器人的回复"
	})
	env.send(tokA, roomID, "@甲机器人 在吗", "")
	env.idle()
	if calls() != base+1 {
		t.Fatalf("only the mentioned bot should answer (and its reply must not trigger the other): %d extra calls", calls()-base)
	}
	// （自我介绍和这句回复在同一秒里，数据库后端不分先后，所以只数不比顺序）
	if got := contentsOf(env.history(tokA, roomID), b1); len(got) != 2 || strings.Count(strings.Join(got, "|"), "@乙机器人 你也来说说") != 1 {
		t.Fatalf("the mentioned bot should have answered once (after its intro): %v", got)
	}
	if got := contentsOf(env.history(tokA, roomID), b2); len(got) != 1 {
		t.Fatalf("the second bot must stay out of it: %v", got)
	}
	// 把一条「机器人发的、@ 了对方」的消息直接交给回复器：同样什么都不发生
	env.srv.bots.onMessage(roomID, &Message{ID: newID(), SenderID: b2, Nickname: "乙机器人", Content: "@甲机器人 该你了"})
	env.idle()
	if calls() != base+1 {
		t.Fatalf("a bot's own message must never trigger another bot, %d extra calls", calls()-base)
	}
	// 私聊里有问必答：没 @ 也回
	env.send(tokA, convIDOf(c2), "在吗", "")
	env.idle()
	if calls() != base+2 {
		t.Fatalf("a private chat should answer every message, %d extra calls", calls()-base)
	}
}
