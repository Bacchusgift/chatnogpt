package main

// 表情回应的接口：/api/conversations/{会话}/messages/{消息}/react。
// 以前这里把路径里的「messages」当成了消息 id，所以一直回 404，界面上点表情没有反应。
// 文件/数据库两种后端都会跑同一套用例（CHATNOGPT_TEST_DSN 存在时走 DB）。

import (
	"net/http"
	"testing"
)

func TestMessageReactionAPI(t *testing.T) {
	ts := newTestServer(t)
	tokA, _ := registerUID(t, ts, "react-a", "甲")
	tokB, uidB := registerUID(t, ts, "react-b", "乙")
	conv := postOK(t, ts.URL, "/api/conversations/with", tokA, map[string]any{"peer_id": uidB})["conversation"].(map[string]any)["id"].(string)
	msg := sendTo(t, ts, tokA, conv, map[string]any{"content": "给这句点个赞"})
	msgID := msg["id"].(string)

	// 乙连在这个会话上：回应会实时广播给它
	ws := wsDial(t, ts, conv, tokB)
	defer ws.conn.Close()
	react := func(tok, id, emoji string) (int, map[string]any) {
		t.Helper()
		return doJSON(t, "POST", ts.URL+"/api/conversations/"+conv+"/messages/"+id+"/react", tok, map[string]any{"emoji": emoji})
	}

	// 乙给甲那句点了个 👍
	code, out := react(tokB, msgID, "👍")
	if code != http.StatusOK || out["added"] != true {
		t.Fatalf("react: %d %v", code, out)
	}
	ev := ws.readEvent(t)
	if ev["type"] != "reaction" || ev["msg_id"] != msgID || ev["emoji"] != "👍" || ev["nickname"] != "乙" || ev["added"] != true {
		t.Fatalf("reaction event = %v", ev)
	}

	// 历史里带着汇总好的回应
	code, out = doJSON(t, "GET", ts.URL+"/api/conversations/"+conv+"/messages", tokA, nil)
	msgs, _ := out["messages"].([]any)
	if code != http.StatusOK || len(msgs) != 1 {
		t.Fatalf("history: %d %v", code, out)
	}
	reactions, _ := msgs[0].(map[string]any)["reactions"].([]any)
	if len(reactions) != 1 {
		t.Fatalf("history should carry the reaction: %v", msgs[0])
	}
	if r := reactions[0].(map[string]any); r["emoji"] != "👍" || r["nickname"] != "乙" {
		t.Fatalf("reaction = %v", r)
	}

	// 不在名单里的表情被拒绝；回复不了的（不存在的消息）是 404
	if code, _ := react(tokB, msgID, "🎉"); code != http.StatusBadRequest {
		t.Fatalf("unsupported emoji: %d", code)
	}
	if code, _ := react(tokB, "no-such-message", "👍"); code != http.StatusNotFound {
		t.Fatalf("unknown message: %d", code)
	}

	// 再点一次是取消
	code, out = react(tokB, msgID, "👍")
	if code != http.StatusOK || out["added"] != false {
		t.Fatalf("un-react: %d %v", code, out)
	}
	ev = ws.readEvent(t)
	if ev["added"] != false {
		t.Fatalf("un-react event = %v", ev)
	}
	// 别人点同一个表情，互不影响
	if code, out = react(tokA, msgID, "👍"); code != http.StatusOK || out["added"] != true {
		t.Fatalf("A reacts: %d %v", code, out)
	}
	_, out = doJSON(t, "GET", ts.URL+"/api/conversations/"+conv+"/messages", tokA, nil)
	msgs, _ = out["messages"].([]any)
	reactions, _ = msgs[0].(map[string]any)["reactions"].([]any)
	if len(reactions) != 1 || reactions[0].(map[string]any)["nickname"] != "甲" {
		t.Fatalf("after B removed theirs and A added theirs: %v", reactions)
	}
}
