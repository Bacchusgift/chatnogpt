package main

// 会话列表新带的三样东西：最后一条消息的摘要、置顶、「谁正在输入」。
// 文件/数据库两种后端都会跑同一套用例（CHATNOGPT_TEST_DSN 存在时走 DB）。

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// stepClock 接管 now()：每调一次返回的 tick，时间往前走一秒。
// 数据库后端里同一秒内的消息先后不确定，要断言「最后一条是哪条」就得让每条消息各占一秒。
func stepClock(t *testing.T) (tick func()) {
	t.Helper()
	clock := &atomic.Int64{}
	clock.Store(time.Now().Unix())
	old := now
	now = func() int64 { return clock.Load() }
	t.Cleanup(func() { now = old })
	return func() { clock.Add(1) }
}

func sendTo(t *testing.T, ts *httptest.Server, tok, convID string, body map[string]any) map[string]any {
	t.Helper()
	if body == nil {
		body = map[string]any{}
	}
	if _, ok := body["client_msg_id"]; !ok {
		body["client_msg_id"] = newID()
	}
	code, out := doJSON(t, "POST", ts.URL+"/api/conversations/"+convID+"/send", tok, body)
	if code != http.StatusOK {
		t.Fatalf("send: %d %v", code, out)
	}
	return out["message"].(map[string]any)
}

// lastField 取某个会话在列表里的一个字段；会话不在列表里时让测试失败。
func lastField(t *testing.T, list []map[string]any, convID, key string) any {
	t.Helper()
	row := findConv(t, list, convID)
	if row == nil {
		t.Fatalf("conversation %s missing from the list: %v", convID, list)
	}
	return row[key]
}

func TestMessagePreview(t *testing.T) {
	cases := []struct {
		name, content, image, want string
	}{
		{"普通文字", "在吗", "", "在吗"},
		{"换行和连续空白压成一个空格", "  第一行\n第二行\t\t有   空格  ", "", "第一行 第二行 有 空格"},
		{"只有图片", "", "img1", "[图片]"},
		{"图片带文字", "看这个", "img1", "[图片] 看这个"},
		{"撤回", recalledMessageText, "", "消息已撤回"},
		{"太长的截到 80 个字", strings.Repeat("长", 200), "", strings.Repeat("长", previewMaxRunes) + "…"},
		{"刚好 80 个字不截", strings.Repeat("字", previewMaxRunes), "", strings.Repeat("字", previewMaxRunes)},
		{"带图片的长文字连前缀一起算", strings.Repeat("长", 200), "img1", "[图片] " + strings.Repeat("长", previewMaxRunes-5) + "…"},
	}
	for _, c := range cases {
		m := &Message{Content: c.content, ImageID: c.image}
		if got := messagePreview(m); got != c.want {
			t.Errorf("%s: messagePreview = %q, want %q", c.name, got, c.want)
		}
	}
}

func TestConvListLastMessage(t *testing.T) {
	ts := newTestServer(t)
	tick := stepClock(t)
	tokA, uidA := registerUID(t, ts, "last-a", "甲")
	tokB, uidB := registerUID(t, ts, "last-b", "乙")
	tokC, uidC := registerUID(t, ts, "last-c", "丙")
	_, out := doJSON(t, "POST", ts.URL+"/api/conversations/with", tokA, map[string]any{"peer_id": uidB})
	ab := convIDOf(out)

	// 还没有消息：没有 last_* 这几项
	for _, key := range []string{"last_msg_id", "last_sender_id", "last_preview", "last_image_id"} {
		if got := lastField(t, listTitles(t, ts, tokA), ab, key); got != nil {
			t.Fatalf("empty conversation should have no %s, got %v", key, got)
		}
	}

	// 文字消息：两个人看到的是同一条，发送者指向发的人
	tick()
	first := sendTo(t, ts, tokA, ab, map[string]any{"content": "  第一行\n第二行\t\t有   空格  "})
	for _, tok := range []string{tokA, tokB} {
		list := listTitles(t, ts, tok)
		if id := lastField(t, list, ab, "last_msg_id"); id != first["id"] {
			t.Fatalf("last_msg_id = %v, want %v", id, first["id"])
		}
		if got := lastField(t, list, ab, "last_sender_id"); got != uidA {
			t.Fatalf("last_sender_id = %v, want %v", got, uidA)
		}
		if got := lastField(t, list, ab, "last_preview"); got != "第一行 第二行 有 空格" {
			t.Fatalf("last_preview = %v", got)
		}
		if got := lastField(t, list, ab, "last_image_id"); got != nil {
			t.Fatalf("a text message should have no last_image_id, got %v", got)
		}
	}

	// 图片：只有图片是「[图片]」，带文字是「[图片] 文字」
	tick()
	code, up := imageRequest(t, ts.URL, tokB, tinyWebP())
	if code != http.StatusOK {
		t.Fatalf("upload: %d %v", code, up)
	}
	imgID := up["id"].(string)
	sendTo(t, ts, tokB, ab, map[string]any{"image_id": imgID})
	if got := lastField(t, listTitles(t, ts, tokA), ab, "last_preview"); got != "[图片]" {
		t.Fatalf("image-only preview = %v", got)
	}
	if got := lastField(t, listTitles(t, ts, tokA), ab, "last_image_id"); got != imgID {
		t.Fatalf("last_image_id = %v, want %v", got, imgID)
	}
	tick()
	pictured := sendTo(t, ts, tokB, ab, map[string]any{"image_id": imgID, "content": "看这个"})
	if got := lastField(t, listTitles(t, ts, tokA), ab, "last_preview"); got != "[图片] 看这个" {
		t.Fatalf("image + caption preview = %v", got)
	}

	// 撤回最后一条：占位的「消息已撤回」，不再带图片
	if code, out := doJSON(t, "DELETE", ts.URL+"/api/conversations/"+ab+"/messages/"+pictured["id"].(string), tokB, nil); code != http.StatusOK {
		t.Fatalf("recall: %d %v", code, out)
	}
	list := listTitles(t, ts, tokA)
	if got := lastField(t, list, ab, "last_preview"); got != "消息已撤回" {
		t.Fatalf("recalled preview = %v", got)
	}
	if got := lastField(t, list, ab, "last_image_id"); got != nil {
		t.Fatalf("a recalled message should have no last_image_id, got %v", got)
	}

	// 太长的消息只给前 80 个字加省略号
	tick()
	sendTo(t, ts, tokA, ab, map[string]any{"content": strings.Repeat("长", 300)})
	if got := lastField(t, listTitles(t, ts, tokB), ab, "last_preview"); got != strings.Repeat("长", previewMaxRunes)+"…" {
		t.Fatalf("long preview should be cut to %d runes, got %d", previewMaxRunes, len([]rune(got.(string))))
	}

	// 有新消息的会话排在前面
	_, out = doJSON(t, "POST", ts.URL+"/api/conversations/with", tokA, map[string]any{"peer_id": uidC})
	ac := convIDOf(out)
	if ids := convIDs(listTitles(t, ts, tokA)); ids[0] != ab || ids[1] != ac {
		t.Fatalf("order with no messages in the new conversation: %v", ids)
	}
	tick()
	sendTo(t, ts, tokC, ac, map[string]any{"content": "丙先说话"})
	if ids := convIDs(listTitles(t, ts, tokA)); ids[0] != ac || ids[1] != ab {
		t.Fatalf("the conversation with the newest message should come first: %v", ids)
	}
	tick()
	sendTo(t, ts, tokA, ab, map[string]any{"content": "又轮到这个了"})
	if ids := convIDs(listTitles(t, ts, tokA)); ids[0] != ab || ids[1] != ac {
		t.Fatalf("order after a new message: %v", ids)
	}
}

func convIDs(list []map[string]any) []string {
	out := []string{}
	for _, c := range list {
		out = append(out, c["id"].(string))
	}
	return out
}

// 每个会话有几十条消息时，列表里每个会话带的都是各自最后一条（两个人轮流说，最后一句是对方说的）。
// 每条消息各占一秒：数据库后端里同一秒内的消息先后本来就不确定（消息没有序号，id 是随机的），
// 这是那个后端的遗留问题，不是这里要测的东西。
func TestConvListLastMessageAcrossMany(t *testing.T) {
	st := testStore(t)
	tick := stepClock(t)
	a, _, err := st.CreateUser("many-a", "Many A", "password123")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]*Message{} // 会话 → 它的最后一条消息
	for i := 0; i < 6; i++ {
		b, _, err := st.CreateUser("many-"+newID()[:8], "Many "+newID()[:8], "password123")
		if err != nil {
			t.Fatal(err)
		}
		conv, err := st.NewConvWith(a.ID, b.ID)
		if err != nil {
			t.Fatal(err)
		}
		var m *Message
		for j := 0; j < 12; j++ {
			sender := a
			if j%2 == 1 {
				sender = b
			}
			tick()
			if m, err = st.AddMessage(conv.ID, sender.ID, sender.Nickname, fmt.Sprintf("第%d句", j), ""); err != nil {
				t.Fatal(err)
			}
		}
		want[conv.ID] = m
	}
	list := st.ListConvs(a.ID)
	if len(list) != len(want) {
		t.Fatalf("list length = %d, want %d", len(list), len(want))
	}
	for _, c := range list {
		m := want[c.ID]
		if m == nil || c.LastMsgID != m.ID || c.LastSenderID != m.SenderID || c.LastPreview != m.Content {
			t.Fatalf("conversation %s: last = %q by %q, want %q by %q", c.ID, c.LastPreview, c.LastSenderID, m.Content, m.SenderID)
		}
	}
}

func TestConvPin(t *testing.T) {
	ts := newTestServer(t)
	tick := stepClock(t)
	tokA, uidA := registerUID(t, ts, "pin-a", "甲")
	tokB, uidB := registerUID(t, ts, "pin-b", "乙")
	tokC, uidC := registerUID(t, ts, "pin-c", "丙")
	_, out := doJSON(t, "POST", ts.URL+"/api/conversations/with", tokA, map[string]any{"peer_id": uidB})
	ab := convIDOf(out)
	tick()
	sendTo(t, ts, tokA, ab, map[string]any{"content": "和乙的会话"})
	_, out = doJSON(t, "POST", ts.URL+"/api/conversations/with", tokA, map[string]any{"peer_id": uidC})
	ac := convIDOf(out)
	tick()
	sendTo(t, ts, tokC, ac, map[string]any{"content": "和丙的会话，更新"})
	_, out = doJSON(t, "POST", ts.URL+"/api/conversations", tokA, map[string]any{"title": "空会话"})
	empty := convIDOf(out)
	if ids := convIDs(listTitles(t, ts, tokA)); strings.Join(ids, ",") != strings.Join([]string{ac, ab, empty}, ",") {
		t.Fatalf("initial order: %v", ids)
	}

	pin := func(convID, tok, method string) int {
		code, out := doJSON(t, method, ts.URL+"/api/conversations/"+convID+"/pin", tok, nil)
		if code == http.StatusOK && out["ok"] != true {
			t.Fatalf("pin response = %v", out)
		}
		return code
	}
	// 置顶一个还没有消息的会话：它排到最前面，带着 pinned_at
	if code := pin(empty, tokA, "PUT"); code != http.StatusOK {
		t.Fatalf("pin: %d", code)
	}
	list := listTitles(t, ts, tokA)
	if ids := convIDs(list); strings.Join(ids, ",") != strings.Join([]string{empty, ac, ab}, ",") {
		t.Fatalf("pinned conversation should come first: %v", ids)
	}
	if at, _ := lastField(t, list, empty, "pinned_at").(float64); at == 0 {
		t.Fatalf("pinned_at = %v", lastField(t, list, empty, "pinned_at"))
	}
	// 置顶是我一个人的事：乙的列表里顺序和原来一样，也没有 pinned_at
	if ids := convIDs(listTitles(t, ts, tokB)); len(ids) != 1 || ids[0] != ab {
		t.Fatalf("B's list changed: %v", ids)
	}
	if got := lastField(t, listTitles(t, ts, tokB), ab, "pinned_at"); got != nil {
		t.Fatalf("B should not see A's pin: %v", got)
	}

	// 再置顶一个：两个置顶的之间还是按最后一条消息的时间排（有消息的在没有消息的前面）
	if code := pin(ab, tokA, "PUT"); code != http.StatusOK {
		t.Fatalf("pin second: %d", code)
	}
	if ids := convIDs(listTitles(t, ts, tokA)); strings.Join(ids, ",") != strings.Join([]string{ab, empty, ac}, ",") {
		t.Fatalf("two pinned: %v", ids)
	}
	// 没置顶的会话来了新消息：还是排在置顶的后面
	tick()
	sendTo(t, ts, tokC, ac, map[string]any{"content": "再新一点"})
	if ids := convIDs(listTitles(t, ts, tokA)); strings.Join(ids, ",") != strings.Join([]string{ab, empty, ac}, ",") {
		t.Fatalf("new messages must not overtake pinned conversations: %v", ids)
	}
	// 取消置顶：回到按时间排
	if code := pin(ab, tokA, "DELETE"); code != http.StatusOK {
		t.Fatalf("unpin: %d", code)
	}
	list = listTitles(t, ts, tokA)
	if ids := convIDs(list); strings.Join(ids, ",") != strings.Join([]string{empty, ac, ab}, ",") {
		t.Fatalf("after unpinning: %v", ids)
	}
	if got := lastField(t, list, ab, "pinned_at"); got != nil {
		t.Fatalf("unpinned conversation still carries pinned_at: %v", got)
	}
	// 归档的同时取消置顶；从归档里还原回来也不再置顶
	if code, _ := doJSON(t, "PUT", ts.URL+"/api/conversations/"+empty+"/archive", tokA, nil); code != http.StatusOK {
		t.Fatalf("archive: %d", code)
	}
	if got := lastField(t, listTitles(t, ts, tokA), empty, "pinned_at"); got != nil {
		t.Fatalf("archiving should clear the pin: %v", got)
	}
	if code, _ := doJSON(t, "DELETE", ts.URL+"/api/conversations/"+empty+"/archive", tokA, nil); code != http.StatusOK {
		t.Fatalf("unarchive: %d", code)
	}
	if ids := convIDs(listTitles(t, ts, tokA)); strings.Join(ids, ",") != strings.Join([]string{ac, ab, empty}, ",") {
		t.Fatalf("restored conversation should not be pinned any more: %v", ids)
	}
	// 重复置顶、重复取消都不报错
	if pin(ab, tokA, "PUT") != http.StatusOK || pin(ab, tokA, "PUT") != http.StatusOK || pin(ab, tokA, "DELETE") != http.StatusOK || pin(ab, tokA, "DELETE") != http.StatusOK {
		t.Fatal("repeated pin/unpin should be fine")
	}

	// 不是成员的人置顶不了；没登录不行；这个地址只认 PUT 和 DELETE
	if code := pin(ab, tokC, "PUT"); code != http.StatusNotFound {
		t.Fatalf("outsider pin: %d", code)
	}
	if got := lastField(t, listTitles(t, ts, tokA), ab, "pinned_at"); got != nil {
		t.Fatalf("outsider managed to pin: %v", got)
	}
	if code := pin(ab, "", "PUT"); code != http.StatusUnauthorized {
		t.Fatalf("anonymous pin: %d", code)
	}
	if code := pin(ab, tokA, "GET"); code != http.StatusNotFound {
		t.Fatalf("GET .../pin: %d", code)
	}
	_ = uidA
}

// 文件后端：置顶写进了 data.json，重开以后还在。
func TestFileStorePinPersists(t *testing.T) {
	dir := t.TempDir()
	s, err := OpenFileStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	a, _, err := s.CreateUser("pin_a", "Pin A", "password123")
	if err != nil {
		t.Fatal(err)
	}
	b, _, err := s.CreateUser("pin_b", "Pin B", "password123")
	if err != nil {
		t.Fatal(err)
	}
	conv, err := s.NewConvWith(a.ID, b.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetConvPinned(conv.ID, a.ID, true); err != nil {
		t.Fatal(err)
	}
	reloaded, err := OpenFileStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got := reloaded.ListConvs(a.ID); len(got) != 1 || got[0].PinnedAt == 0 {
		t.Fatalf("pin lost after reload: %+v", got)
	}
	if got := reloaded.ListConvs(b.ID); len(got) != 1 || got[0].PinnedAt != 0 {
		t.Fatalf("pin must stay with the member who pinned: %+v", got)
	}
	if err := reloaded.SetConvPinned(conv.ID, "stranger", true); err != ErrNotFound {
		t.Fatalf("pinning as a non-member: %v", err)
	}
	if err := reloaded.SetConvPinned("nope", a.ID, true); err != ErrNotFound {
		t.Fatalf("pinning a missing conversation: %v", err)
	}
	if err := reloaded.SetConvDeleted(conv.ID, a.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := reloaded.SetConvDeleted(conv.ID, a.ID, false); err != nil {
		t.Fatal(err)
	}
	if got := reloaded.ListConvs(a.ID); len(got) != 1 || got[0].PinnedAt != 0 {
		t.Fatalf("a restored conversation should not be pinned: %+v", got)
	}
}
