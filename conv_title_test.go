package main

// 会话列表里的 title_custom：这个人给会话改过标题。
// 新界面靠它决定一段私聊显示对方的名字，还是显示改过的标题（私聊刚建好时，标题是服务端随机起的）。
// 文件/数据库两种后端都会跑同一套用例（CHATNOGPT_TEST_DSN 存在时走 DB）。

import (
	"net/http"
	"testing"
)

func TestConvTitleCustom(t *testing.T) {
	ts := newTestServer(t)
	tokA, _ := registerUID(t, ts, "title-a", "甲")
	tokB, uidB := registerUID(t, ts, "title-b", "乙")

	rename := func(convID, tok, title string) {
		t.Helper()
		code, out := doJSON(t, "PATCH", ts.URL+"/api/conversations/"+convID, tok, map[string]any{"title": title})
		if code != http.StatusOK {
			t.Fatalf("rename: %d %v", code, out)
		}
	}
	hasFlag := func(row map[string]any) bool {
		custom, _ := row["title_custom"].(bool)
		return custom
	}

	// 私聊：刚建好时两头都是服务端起的默认标题，谁都没改过
	dm := postOK(t, ts.URL, "/api/conversations/with", tokA, map[string]any{"peer_id": uidB})["conversation"].(map[string]any)["id"].(string)
	if hasFlag(findConv(t, listTitles(t, ts, tokA), dm)) || hasFlag(findConv(t, listTitles(t, ts, tokB), dm)) {
		t.Fatalf("a fresh conversation should not be marked title_custom")
	}
	// 甲改了自己手里的标题：只有甲的列表里带这一项
	rename(dm, tokA, "上线检查")
	a := findConv(t, listTitles(t, ts, tokA), dm)
	if a["title"] != "上线检查" || !hasFlag(a) {
		t.Fatalf("after A renames: A's row = %v", a)
	}
	if b := findConv(t, listTitles(t, ts, tokB), dm); b["title"] == "上线检查" || hasFlag(b) {
		t.Fatalf("B's row should keep the default title without the flag: %v", b)
	}
	// 乙把标题改成和默认的一模一样：等于没改
	defaultTitle := findConv(t, listTitles(t, ts, tokB), dm)["title"].(string)
	rename(dm, tokA, defaultTitle)
	if hasFlag(findConv(t, listTitles(t, ts, tokA), dm)) {
		t.Fatalf("setting the title back to the default clears the flag")
	}

	// 群聊：创建时群主起的名字就是原来的标题；群主改了才带这一项
	room := postOK(t, ts.URL, "/api/rooms", tokA, map[string]any{"title": "验收群", "invite": []string{"乙"}})["conversation"].(map[string]any)["id"].(string)
	if hasFlag(findConv(t, listTitles(t, ts, tokA), room)) {
		t.Fatalf("a fresh room should not be marked title_custom")
	}
	rename(room, tokB, "乙自己叫的名字")
	if row := findConv(t, listTitles(t, ts, tokB), room); row["title"] != "乙自己叫的名字" || !hasFlag(row) {
		t.Fatalf("after B renames the room: B's row = %v", row)
	}
	if hasFlag(findConv(t, listTitles(t, ts, tokA), room)) {
		t.Fatalf("A's own title of the room is untouched")
	}
}
