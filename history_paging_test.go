package main

// 翻历史：从最近的一页往前一页一页取，每一条都要取到、而且只取到一次——同一秒里的消息很多的时候也一样。
// 文件后端按存着的先后取游标前面的那一段，数据库后端按（时间、id）；两种后端都会跑这一条。

import (
	"fmt"
	"testing"
)

func TestHistoryPaging(t *testing.T) {
	ts := newTestServer(t)
	tokA, _ := registerUID(t, ts, "page-a", "翻页甲")
	tokB, uidB := registerUID(t, ts, "page-b", "翻页乙")
	conv := convIDOf(postOK(t, ts.URL, "/api/conversations/with", tokA, map[string]any{"peer_id": uidB}))

	// 消息的时间是写进去那一刻的时钟：把时钟拨到指定的一秒，这一批就都落在那一秒里
	real := now
	defer func() { now = real }()
	t0 := real() - 100
	total := 0
	send := func(text string, at int64) {
		now = func() int64 { return at }
		sendTo(t, ts, tokB, conv, map[string]any{"content": text, "client_msg_id": newID()})
		total++
	}
	// 前 30 条分在三个秒里；后面 150 条挤在同一秒里。一共 180 条，比一页（100）多
	for sec := 0; sec < 3; sec++ {
		for i := 0; i < 10; i++ {
			send(fmt.Sprintf("早的 %d", total), t0+int64(sec))
		}
	}
	for i := 0; i < 150; i++ {
		send(fmt.Sprintf("挤在一起的 %d", i), t0+10)
	}
	now = real

	type row = map[string]any
	page := func(query string) []row {
		code, out := doJSON(t, "GET", ts.URL+"/api/conversations/"+conv+"/messages"+query, tokA, nil)
		if code != 200 {
			t.Fatalf("GET messages%s: %d %v", query, code, out)
		}
		list := []row{}
		for _, it := range out["messages"].([]any) {
			list = append(list, it.(map[string]any))
		}
		return list
	}
	seen := map[string]bool{}
	take := func(rows []row) {
		for _, m := range rows {
			id := m["id"].(string)
			if seen[id] {
				t.Fatalf("「%v」取到了两次", m["content"])
			}
			seen[id] = true
		}
	}

	first := page("?limit=100")
	if len(first) != 100 {
		t.Fatalf("第一页 %d 条，应为 100", len(first))
	}
	take(first)
	cursor := first[0]
	for pages := 1; len(seen) < total; pages++ {
		if pages > 10 {
			t.Fatalf("翻了 %d 页还没取完，手里 %d 条（应有 %d）", pages, len(seen), total)
		}
		rows := page(fmt.Sprintf("?before_ts=%d&before_id=%s&limit=100", int64(cursor["ts"].(float64)), cursor["id"]))
		if len(rows) == 0 {
			t.Fatalf("取空了，手里只有 %d 条（应有 %d）", len(seen), total)
		}
		take(rows)
		cursor = rows[0]
	}
}
