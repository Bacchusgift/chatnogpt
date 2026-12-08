package main

// pluginMessagesFn（给插件的通用回调 Config.Messages）在文件、数据库两种存储上都要成立：
// since 之后的消息按时间正序、字段原样带出来（含引用和昵称快照）、机器人发送者标出来、
// 不是这段会话的成员拿不到。testStore 按 CHATNOGPT_TEST_DSN 自动选后端，两边跑同一套用例。

import (
	"testing"

	"chatnogpt/plugins/pluginbase"
)

func TestPluginMessagesCallback(t *testing.T) {
	st := testStore(t)
	u1, _, err := st.CreateUser("pmc-a", "回调甲", "test-password-123")
	if err != nil {
		t.Fatalf("create user a: %v", err)
	}
	u2, _, err := st.CreateUser("pmc-b", "回调乙", "test-password-123")
	if err != nil {
		t.Fatalf("create user b: %v", err)
	}
	outsider, _, err := st.CreateUser("pmc-x", "回调外人", "test-password-123")
	if err != nil {
		t.Fatalf("create outsider: %v", err)
	}
	bot, err := st.CreateBot(u1.ID, "回调机器人", BotProfile{Public: true})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	room, _, err := st.CreateRoom(u1.ID, "回调测试群", []string{"回调乙", "回调机器人"})
	if err != nil {
		t.Fatalf("create room: %v", err)
	}
	m1, err := st.AddMessage(room.ID, u2.ID, "回调乙", "开局前的一句", "")
	if err != nil {
		t.Fatalf("add m1: %v", err)
	}
	m2, err := st.AddMessage(room.ID, u1.ID, "回调甲", "谜面说天天下楼的人坐电梯", "")
	if err != nil {
		t.Fatalf("add m2: %v", err)
	}
	m3, err := st.AddMessage(room.ID, bot.ID, "回调机器人", "机器人插话", "")
	if err != nil {
		t.Fatalf("add m3 (bot): %v", err)
	}
	m4, err := st.AddMessageWithImage(room.ID, u2.ID, "回调乙", "引用着谜面问一句", "", "", m2.ID, "")
	if err != nil {
		t.Fatalf("add m4 (reply): %v", err)
	}
	_ = m1
	_ = m3

	fn := pluginMessagesFn(st)
	all, err := fn(room.ID, u1.ID, 0, 100)
	if err != nil {
		t.Fatalf("callback: %v", err)
	}
	if len(all) != 4 {
		t.Fatalf("callback returned %d messages, want 4: %+v", len(all), all)
	}
	// 时间正序（同一秒里的先后不保证，两边存储各自一致即可）
	for i := 1; i < len(all); i++ {
		if all[i].TS < all[i-1].TS {
			t.Fatalf("messages not in ts order: %+v", all)
		}
	}
	byID := map[string]pluginbase.PluginMsg{}
	for _, m := range all {
		byID[m.ID] = m
	}
	if m := byID[m4.ID]; m.Content != m4.Content || m.ReplyTo != m2.ID || m.SenderID != u2.ID || m.Nickname != "回调乙" {
		t.Fatalf("quoted message fields wrong: %+v", m)
	}
	for _, m := range all {
		wantBot := m.SenderID == bot.ID
		if m.IsBot != wantBot {
			t.Fatalf("IsBot for %s = %v, want %v", m.ID, m.IsBot, wantBot)
		}
	}
	// limit：只给最近的 n 条
	tail, err := fn(room.ID, u1.ID, 0, 2)
	if err != nil || len(tail) != 2 {
		t.Fatalf("limit=2 returned %d messages, err=%v", len(tail), err)
	}
	// since：以后没有消息了，一条都不给
	future, err := fn(room.ID, u1.ID, m4.TS, 100)
	if err != nil || len(future) != 0 {
		t.Fatalf("since=last ts returned %d messages, want 0, err=%v", len(future), err)
	}
	// 不是这段会话的成员：拿不到
	if _, err := fn(room.ID, outsider.ID, 0, 100); err == nil {
		t.Fatal("outsider must not read messages via callback")
	}
	// 会话不存在：报错
	if _, err := fn("nope", u1.ID, 0, 100); err == nil {
		t.Fatal("missing conv must error")
	}
}
