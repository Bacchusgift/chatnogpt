package main

// 对话方（speaker）：插件提供的虚拟说话者。
// 两种存储都会跑同一套用例（testStore：有 CHATNOGPT_TEST_DSN 走数据库，否则走文件）。
// 覆盖：创建 / 删除 / 替发只有创建者可以；消息落在它和创建者的私聊里（带字体字段）；
// 别人在名册、成员搜索、建群候选里都看不到它；机器人引擎完全不管它（发消息、@ 它都不回、不开场白）；
// 老数据（还没有对话方的书）第一次访问时补建，每本书都有对话方。

import (
	"net/http"
	"testing"
)

// userIDOf 拿登录者自己的账号 id（register 给回的是 token，不是 id）。
func userIDOf(t *testing.T, baseURL string, tok string) string {
	t.Helper()
	_, out := doJSON(t, "GET", baseURL+"/api/me", tok, nil)
	me, _ := out["user"].(map[string]any)
	id, _ := me["id"].(string)
	if id == "" {
		t.Fatalf("读不到自己的账号 id: %v", out)
	}
	return id
}

// newSpeakerEnv 起一个带对话方测试环境：注册甲（创建者）、乙（别人），建一本书和它的对话方。
// 返回里 aliceID / bobID 是账号 id；alice / bob 是登录 token。
func newSpeakerEnv(t *testing.T) (*botEnv, string, string, string, string, string, string, string) {
	t.Helper()
	env := newBotEnv(t, nil)
	alice := register(t, env.ts, "alice", "alice")
	bob := register(t, env.ts, "bob", "bob")
	code, out := doJSON(t, "POST", env.ts.URL+"/api/speakers", alice, map[string]any{
		"name": "三体", "plugin": "novel-reader", "ref": "book-1",
	})
	if code != http.StatusOK {
		t.Fatalf("create speaker: %d %v", code, out)
	}
	sp, _ := out["speaker"].(map[string]any)
	speakerID, _ := sp["id"].(string)
	if speakerID == "" {
		t.Fatalf("create speaker: 没有返回 id: %v", out)
	}
	convID := convIDOf(out)
	if convID == "" {
		t.Fatalf("create speaker: 没有建出和创建者的私聊: %v", out)
	}
	return env, alice, bob, userIDOf(t, env.ts.URL, alice), userIDOf(t, env.ts.URL, bob), speakerID, convID, "book-1"
}

func speakerSay(t *testing.T, env *botEnv, tok, speakerID string, body map[string]any) (int, map[string]any) {
	t.Helper()
	return doJSON(t, "POST", env.ts.URL+"/api/speakers/"+speakerID+"/say", tok, body)
}

func TestSpeakerCreateAndSay(t *testing.T) {
	env, alice, _, _, _, speakerID, convID, _ := newSpeakerEnv(t)

	// 替它发两段：每段一条消息，落在它和创建者的私聊里，带同一段字体地址
	code, out := speakerSay(t, env, alice, speakerID, map[string]any{
		"segments": []string{"第一段的内容。", "第二段的内容。"},
		"font_url": "https://lf3-awef.bytetos.com/obj/abc.woff2",
	})
	if code != http.StatusOK {
		t.Fatalf("say: %d %v", code, out)
	}
	msgs := env.history(alice, convID)
	got := contentsOf(msgs, speakerID)
	if len(got) != 2 || got[0] != "第一段的内容。" || got[1] != "第二段的内容。" {
		t.Fatalf("say 后的私聊历史不对: %v", got)
	}
	for _, m := range msgs {
		if m["sender_id"] != speakerID {
			continue
		}
		if m["font_url"] != "https://lf3-awef.bytetos.com/obj/abc.woff2" {
			t.Fatalf("消息没有带上字体地址: %v", m)
		}
	}

	// 无效字体地址、空段、超量段：都拒
	code, _ = speakerSay(t, env, alice, speakerID, map[string]any{"segments": []string{"x"}, "font_url": "http://a.com/b.woff2"})
	if code != http.StatusBadRequest {
		t.Fatalf("http 字体地址应被拒: %d", code)
	}
	code, _ = speakerSay(t, env, alice, speakerID, map[string]any{"segments": []string{"   "}})
	if code != http.StatusBadRequest {
		t.Fatalf("空段应被拒: %d", code)
	}
	many := make([]string, 51)
	for i := range many {
		many[i] = "段"
	}
	code, _ = speakerSay(t, env, alice, speakerID, map[string]any{"segments": many})
	if code != http.StatusBadRequest {
		t.Fatalf("超过 50 段应被拒: %d", code)
	}
}

func TestSpeakerOnlyOwnerAllowed(t *testing.T) {
	env, alice, bob, _, _, speakerID, convID, _ := newSpeakerEnv(t)

	// 别人替它发话：403；别人的私聊里什么都没有
	code, _ := speakerSay(t, env, bob, speakerID, map[string]any{"segments": []string{"偷的话"}})
	if code != http.StatusForbidden {
		t.Fatalf("别人调 say 应为 403，得到 %d", code)
	}
	code, _ = doJSON(t, "DELETE", env.ts.URL+"/api/speakers/"+speakerID, bob, nil)
	if code != http.StatusForbidden {
		t.Fatalf("别人删除应为 403，得到 %d", code)
	}
	if got := contentsOf(env.history(bob, convID), speakerID); len(got) != 0 {
		t.Fatalf("乙不应该看到对话方的话: %v", got)
	}

	// 别人建同名对话方（同一个 ref 已被甲占用）：403；换个 ref 才建得出来，但归乙自己
	code, _ = doJSON(t, "POST", env.ts.URL+"/api/speakers", bob, map[string]any{"name": "三体", "plugin": "novel-reader", "ref": "book-1"})
	if code != http.StatusForbidden {
		t.Fatalf("别人登记同一个 ref 应为 403，得到 %d", code)
	}
	code, out := doJSON(t, "POST", env.ts.URL+"/api/speakers", bob, map[string]any{"name": "三体乙", "plugin": "novel-reader", "ref": "book-2"})
	if code != http.StatusOK {
		t.Fatalf("乙建自己的对话方失败: %d %v", code, out)
	}

	// 创建者删除：之后 say 404
	code, _ = doJSON(t, "DELETE", env.ts.URL+"/api/speakers/"+speakerID, alice, nil)
	if code != http.StatusOK {
		t.Fatalf("创建者删除失败: %d", code)
	}
	code, _ = speakerSay(t, env, alice, speakerID, map[string]any{"segments": []string{"还在吗"}})
	if code != http.StatusNotFound {
		t.Fatalf("删除后的 say 应为 404，得到 %d", code)
	}
}

func TestSpeakerInvisibleToOthers(t *testing.T) {
	env, alice, bob, _, _, speakerID, _, _ := newSpeakerEnv(t)

	// 名册（/api/models）谁的名册里都没有它——包括创建者自己
	for _, tok := range []string{alice, bob} {
		_, out := doJSON(t, "GET", env.ts.URL+"/api/models", tok, nil)
		raw, _ := out["models"].([]any)
		for _, it := range raw {
			if m, _ := it.(map[string]any); m["id"] == speakerID {
				t.Fatalf("对话方出现在名册里（token %v）", tok == alice)
			}
		}
	}
	// 机器人列表带 kind，创建者看得到对话方，乙看不到
	_, out := doJSON(t, "GET", env.ts.URL+"/api/bots", alice, nil)
	raw, _ := out["bots"].([]any)
	seen := false
	for _, it := range raw {
		if b, _ := it.(map[string]any); b["id"] == speakerID {
			seen = true
			if b["kind"] != BotKindSpeaker || b["plugin"] != "novel-reader" {
				t.Fatalf("机器人列表没带 kind/plugin: %v", b)
			}
		}
	}
	if !seen {
		t.Fatal("创建者的机器人列表里没有对话方")
	}
	_, out = doJSON(t, "GET", env.ts.URL+"/api/bots", bob, nil)
	raw, _ = out["bots"].([]any)
	for _, it := range raw {
		if b, _ := it.(map[string]any); b["id"] == speakerID {
			t.Fatal("乙的机器人列表里出现了对话方")
		}
	}
	// 成员搜索（建群候选）：谁都搜不到它
	for _, tok := range []string{alice, bob} {
		_, out := doJSON(t, "GET", env.ts.URL+"/api/users?q=%E4%B8%89%E4%BD%93", tok, nil)
		raw, _ := out["users"].([]any)
		for _, it := range raw {
			if m, _ := it.(map[string]any); m["id"] == speakerID {
				t.Fatalf("对话方出现在成员搜索里")
			}
		}
	}
	// 拉进群：按名字邀请按 missing 退回；直接加成员 404
	_, out = doJSON(t, "POST", env.ts.URL+"/api/rooms", alice, map[string]any{"title": "群", "invite": []string{"三体"}})
	if missing, _ := out["missing"].([]any); len(missing) != 1 || missing[0] != "三体" {
		t.Fatalf("对话方应进不了群（missing 退回）: %v", out["missing"])
	}
}

func TestSpeakerEngineIgnoresSpeaker(t *testing.T) {
	env, alice, bob, _, _, speakerID, convID, _ := newSpeakerEnv(t)

	// 私聊里发一句、@ 它：引擎都不该生成任何东西（对话方不是大模型）
	env.send(alice, convID, "继续", "")
	env.send(alice, convID, "@三体 念一段", "")
	// 打开它的会话详情：也不该有开场白
	doJSON(t, "GET", env.ts.URL+"/api/conversations/"+convID, alice, nil)
	env.idle()
	if reqs := env.llm.requests(); len(reqs) != 0 {
		t.Fatalf("机器人引擎对对话方发了 %d 次生成请求，应当完全不理它", len(reqs))
	}

	// 乙被 @ 也一样：对对话方的私聊，乙连成员都不是
	if _, err := doJSON(t, "GET", env.ts.URL+"/api/conversations/"+convID, bob, nil); err == nil {
		t.Fatal("乙不该读得到甲和对话方的私聊")
	}
	_ = speakerID
}

func TestSpeakerLegacyBackfill(t *testing.T) {
	env, alice, _, aliceID, _, speakerID, _, ref := newSpeakerEnv(t)

	// 老数据 = 插件存储里已经有书、还没有对话方。插件的列表接口第一次访问时补建。
	// 先经插件 API 建一本书（此刻还没有对话方），再打开 /models：每本书都应有 speaker。
	code, out := doJSON(t, "POST", env.ts.URL+"/api/plugins/novel-reader/models", alice, map[string]any{"name": "旧书", "url": ""})
	if code != http.StatusOK {
		t.Fatalf("建书失败: %d %v", code, out)
	}
	model, _ := out["model"].(map[string]any)
	modelID, _ := model["id"].(string)
	if modelID == "" {
		t.Fatalf("建书没返回 id: %v", out)
	}
	code, out = doJSON(t, "GET", env.ts.URL+"/api/plugins/novel-reader/models", alice, nil)
	if code != http.StatusOK {
		t.Fatalf("列书失败: %d %v", code, out)
	}
	b, ok := env.srv.store.SpeakerByRef("novel-reader", modelID)
	if !ok {
		t.Fatal("老书第一次访问后没有补建对话方")
	}
	if !isSpeaker(b) || b.OwnerID != aliceID || b.Name != "旧书" {
		t.Fatalf("补建的对话方不对: %+v", b)
	}
	// 幂等：再列一次不会多建（名册里 kind=speaker 的机器人只有两本：一开始那本 + 这本）
	doJSON(t, "GET", env.ts.URL+"/api/plugins/novel-reader/models", alice, nil)
	list := env.srv.store.ListBots(aliceID)
	n := 0
	for i := range list {
		if isSpeaker(&list[i]) {
			n++
		}
	}
	if n != 2 {
		t.Fatalf("对话方数量不对（应为 2，得到 %d）", n)
	}
	_ = speakerID
	_ = ref
}

func TestSpeakerEnsureSpeakerRename(t *testing.T) {
	env, _, _, aliceID, _, _, _, _ := newSpeakerEnv(t)
	// 书改名了：ensureSpeaker 把对话方的名字跟着改
	id, err := env.srv.ensureSpeaker(aliceID, "novel-reader", "book-1", "三体（新版）")
	if err != nil {
		t.Fatalf("ensureSpeaker: %v", err)
	}
	b, ok := env.srv.store.BotByID(id)
	if !ok || b.Name != "三体（新版）" {
		t.Fatalf("对话方没有跟着改名: %+v", b)
	}
	// 名字全局唯一：再用这个名字建机器人要被拒（名字释放规矩照旧）
	if _, err := env.srv.store.CreateBot(b.OwnerID, "三体（新版）", BotProfile{}); err == nil {
		t.Fatal("对话方的名字被重复占用成功了，不该发生")
	}
}

func TestSpeakerDeletedNotResurrected(t *testing.T) {
	env, alice, _, aliceID, _, speakerID, _, ref := newSpeakerEnv(t)

	// 创建者删掉对话方以后，插件的老数据补建不许把它复活：同一条 ref 找回的是那个已删除的
	code, _ := doJSON(t, "DELETE", env.ts.URL+"/api/speakers/"+speakerID, alice, nil)
	if code != http.StatusOK {
		t.Fatalf("删除失败: %d", code)
	}
	id, err := env.srv.ensureSpeaker(aliceID, "novel-reader", ref, "三体")
	if err != nil {
		t.Fatalf("ensureSpeaker: %v", err)
	}
	if id != speakerID {
		t.Fatalf("补建新建了一个对话方（新 id %s），应该原样交还已删除的那个", id)
	}
	b, _ := env.srv.store.BotByID(id)
	if b != nil && b.DeletedAt == 0 {
		t.Fatal("已删除的对话方被补建复活了")
	}
	// 名册上也没有活着的对话方了
	list := env.srv.store.ListBots(aliceID)
	for i := range list {
		if isSpeaker(&list[i]) {
			t.Fatal("删除后的对话方还在名册里")
		}
	}
	// say 也理所当然地 404（它不再说话）
	if code, _ := doJSON(t, "POST", env.ts.URL+"/api/speakers/"+speakerID+"/say", alice, map[string]any{"segments": []string{"还在吗"}}); code != http.StatusNotFound {
		t.Fatalf("删除后的 say 应为 404，得到 %d", code)
	}
}
