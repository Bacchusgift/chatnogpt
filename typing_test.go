package main

// 「谁正在输入」：内存里的登记用假时钟测过期；再经 WebSocket 和机器人接进去，看会话列表里是什么样。
// 文件/数据库两种后端都会跑同一套用例（CHATNOGPT_TEST_DSN 存在时走 DB）。

import (
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestTypingRegistry(t *testing.T) {
	r := newTypingRegistry()
	at := time.Unix(1_700_000_000, 0)
	r.now = func() time.Time { return at }
	entries := func() int {
		r.mu.Lock()
		defer r.mu.Unlock()
		n := 0
		for _, m := range r.byConv {
			n += len(m)
		}
		return n
	}
	if got := r.inConv("c1", ""); got != nil {
		t.Fatalf("empty registry returned %v", got)
	}

	// 登记了就算正在输入；按 user id 排好；可以不含某个人（请求者自己）
	r.touch("c1", "b", typingTTL)
	r.touch("c1", "a", typingTTL)
	if got := r.inConv("c1", ""); strings.Join(got, ",") != "a,b" {
		t.Fatalf("inConv = %v, want [a b]", got)
	}
	if got := r.inConv("c1", "a"); strings.Join(got, ",") != "b" {
		t.Fatalf("inConv except a = %v, want [b]", got)
	}
	if got := r.inConv("c2", ""); got != nil {
		t.Fatalf("another conversation must not be affected: %v", got)
	}

	// 到期前续上的还在，没续的过期
	at = at.Add(typingTTL - time.Second)
	r.touch("c1", "a", typingTTL)
	at = at.Add(2 * time.Second)
	if got := r.inConv("c1", ""); strings.Join(got, ",") != "a" {
		t.Fatalf("refreshed entry should survive, stale one should expire: %v", got)
	}
	// 都过期了：又是空的
	at = at.Add(typingTTL)
	if got := r.inConv("c1", ""); got != nil {
		t.Fatalf("expired entries still listed: %v", got)
	}
	if entries() != 0 {
		t.Fatalf("expired entries should be dropped, %d left", entries())
	}

	// clear：发出消息或者这一轮结束
	r.touch("c1", "a", typingTTL)
	r.clear("c1", "a")
	if got := r.inConv("c1", ""); got != nil {
		t.Fatalf("cleared entry still listed: %v", got)
	}
	r.clear("nope", "a") // 没登记过的会话、没登记过的人：什么都不发生
	r.clear("c1", "nobody")

	// prune 把过期的真正删掉（没人再去读这个会话也能收掉）；隔一个 typingTTL 才扫一次
	r.touch("c9", "z", typingTTL)
	at = at.Add(typingTTL + time.Second)
	r.prune()
	if entries() != 0 {
		t.Fatalf("prune should remove expired entries, %d left", entries())
	}
	r.touch("c9", "z", time.Second) // 这条 1 秒后就过期
	at = at.Add(2 * time.Second)
	r.prune()
	if entries() != 1 {
		t.Fatalf("prune runs at most once per typingTTL, entries = %d", entries())
	}
	at = at.Add(typingTTL)
	r.prune()
	if entries() != 0 {
		t.Fatalf("second prune should remove it, %d left", entries())
	}
}

func typingOf(t *testing.T, ts *httptest.Server, tok, convID string) string {
	t.Helper()
	raw, _ := lastField(t, listTitles(t, ts, tok), convID, "typing_ids").([]any)
	ids := []string{}
	for _, it := range raw {
		ids = append(ids, it.(string))
	}
	return strings.Join(ids, ",")
}

// waitTyping 等会话列表里这个会话的「正在输入」变成 want（逗号隔开的 user id，空串 = 没有）。
func waitTyping(t *testing.T, ts *httptest.Server, tok, convID, want string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		got := typingOf(t, ts, tok, convID)
		if got == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("typing_ids of %s = %q, want %q", convID, got, want)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestConvListTyping(t *testing.T) {
	ts := newTestServer(t)
	tokA, uidA := registerUID(t, ts, "typing-a", "甲")
	tokB, uidB := registerUID(t, ts, "typing-b", "乙")
	_, out := doJSON(t, "POST", ts.URL+"/api/conversations/with", tokA, map[string]any{"peer_id": uidB})
	convID := convIDOf(out)
	if got := typingOf(t, ts, tokA, convID); got != "" {
		t.Fatalf("nobody is typing yet: %q", got)
	}

	wa := wsDial(t, ts, convID, tokA)
	defer wa.conn.Close()
	wa.sendText(t, `{"type":"typing"}`)
	// 乙的列表里：这个会话有人在输入；甲自己的列表里没有甲自己
	waitTyping(t, ts, tokB, convID, uidA)
	if got := typingOf(t, ts, tokA, convID); got != "" {
		t.Fatalf("the requester's own typing must not be listed: %q", got)
	}

	// 乙也连上来输入：甲看到乙，乙只看到甲
	wb := wsDial(t, ts, convID, tokB)
	defer wb.conn.Close()
	wb.sendText(t, `{"type":"typing"}`)
	waitTyping(t, ts, tokA, convID, uidB)
	waitTyping(t, ts, tokB, convID, uidA)

	// 甲把消息发出去：甲不再算输入，乙还在输入
	wa.sendText(t, `{"type":"msg","content":"你好","client_msg_id":"typing-1"}`)
	waitTyping(t, ts, tokB, convID, "")
	waitTyping(t, ts, tokA, convID, uidB)

	// 不是成员的人看不到这个会话，更看不到谁在输入
	tokC, _ := registerUID(t, ts, "typing-c", "丙")
	if list := listTitles(t, ts, tokC); len(list) != 0 {
		t.Fatalf("an outsider listed the conversation: %v", list)
	}
	_ = wa.readEvent(t) // 把甲自己的回显读掉，连接干净地关上
}

// 机器人生成回答的这段时间，会话列表里它是「处理中」；回复发出或者这一轮失败之后就不是了。
func TestConvListTypingBot(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, _ := registerUID(t, ts, "tbot-a", "tbot-a")
	_, created := env.createBot(tokA, map[string]any{"name": "打字机"})
	botID := botIDOf(created)
	dm := convIDOf(created)
	doJSON(t, "GET", ts.URL+"/api/conversations/"+dm, tokA, nil) // 先把开场白用掉
	env.idle()
	if got := typingOf(t, ts, tokA, dm); got != "" {
		t.Fatalf("nobody is generating: %q", got)
	}

	// 生成卡住不放：这段时间里它在「处理中」
	release := make(chan struct{})
	started := make(chan struct{})
	var once sync.Once
	env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) {
		once.Do(func() { close(started) })
		<-release
		return 200, "好了"
	})
	env.send(tokA, dm, "在吗", "")
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("generation never started")
	}
	if got := typingOf(t, ts, tokA, dm); got != botID {
		t.Fatalf("while generating the bot should be listed as typing, got %q", got)
	}
	close(release)
	env.idle()
	waitTyping(t, ts, tokA, dm, "")

	// 这一轮失败（模型 500）：同样不留着
	env.llm.setRespond(func(n int, req *fakeLLMRequest) (int, string) { return 500, "" })
	env.send(tokA, dm, "再试一次", "")
	env.idle()
	if got := typingOf(t, ts, tokA, dm); got != "" {
		t.Fatalf("a failed generation must not leave the bot listed as typing: %q", got)
	}
}
