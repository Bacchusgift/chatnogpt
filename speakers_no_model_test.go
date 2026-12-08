package main

// 对话方不依赖有没有配模型：「阅读」的段落来自浏览器扩展，不用任何 AI 模型。
// 站点一个能用的模型都没有时（botsAvailable=false，TestBotFeatureDisabled 盯着的那个老行为
// 收窄成只管「建/用普通的 AI 机器人」）：对话方照常创建、照常列出（kind=speaker）、
// 照常替它发话；普通的机器人不出现、也建不了。两种存储跑同一套用例。

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSpeakerWorksWithoutModels(t *testing.T) {
	st := testStore(t)
	srv := newServer(st) // 没有配置 llm.json：站点一个能用的模型都没有
	ts := httptest.NewServer(buildMux(srv))
	t.Cleanup(ts.Close)
	tok, uid := registerUID(t, ts, "rd-a", "rd-a")

	// 没配模型也能建对话方
	code, out := doJSON(t, "POST", ts.URL+"/api/speakers", tok, map[string]any{
		"name": "三体", "plugin": "novel-reader", "ref": "b1",
	})
	if code != http.StatusOK {
		t.Fatalf("没有模型时建对话方失败: %d %v", code, out)
	}
	sp := out["speaker"].(map[string]any)
	speakerID, _ := sp["id"].(string)
	if speakerID == "" {
		t.Fatalf("没有返回对话方 id: %v", out)
	}
	convID := convIDOf(out)

	// /api/bots：enabled 仍是 false（建 AI 机器人仍然关着），但对话方在列表里、带着 kind/plugin
	code, out = doJSON(t, "GET", ts.URL+"/api/bots", tok, nil)
	if code != http.StatusOK || out["enabled"] != false {
		t.Fatalf("bots enabled 应为 false: %d %v", code, out)
	}
	raw, _ := out["bots"].([]any)
	found := false
	for _, it := range raw {
		b, _ := it.(map[string]any)
		if b["id"] == speakerID {
			found = true
			if b["kind"] != BotKindSpeaker || b["plugin"] != "novel-reader" {
				t.Fatalf("对话方没带 kind/plugin: %v", b)
			}
		} else {
			t.Fatalf("没配模型时列表里混进了普通机器人: %v", b)
		}
	}
	if !found {
		t.Fatal("没配模型时对话方没有列出来")
	}

	// 新建普通的 AI 机器人仍然被拒（老语义不变）
	if code, _ := doJSON(t, "POST", ts.URL+"/api/bots", tok, map[string]any{"name": "建不了"}); code != http.StatusNotFound {
		t.Fatalf("没配模型时建 AI 机器人应被拒: %d", code)
	}
	// 存储里直接塞一个普通机器人也一样：不出现在没配模型的列表里
	if _, err := st.CreateBot(uid, "普通机器人", BotProfile{}); err != nil {
		t.Fatal(err)
	}
	if _, out = doJSON(t, "GET", ts.URL+"/api/bots", tok, nil); code != http.StatusOK {
		t.Fatalf("bots: %d %v", code, out)
	}
	raw, _ = out["bots"].([]any)
	for _, it := range raw {
		b, _ := it.(map[string]any)
		if b["kind"] != BotKindSpeaker {
			t.Fatalf("没配模型时普通机器人不该列出: %v", b)
		}
	}

	// 替对话方发话照常：段落落进私聊（带字体字段），engine 不掺和（它本来也不理对话方）
	code, out = doJSON(t, "POST", ts.URL+"/api/speakers/"+speakerID+"/say", tok, map[string]any{
		"segments": []string{"没有模型也照样念的这一段。"},
		"font_url": "https://lf3-awef.bytetos.com/obj/x.woff2",
	})
	if code != http.StatusOK {
		t.Fatalf("say: %d %v", code, out)
	}
	msgs := listMsgs(t, st, convID, uid)
	said := false
	for _, m := range msgs {
		if m.SenderID == speakerID {
			said = true
			if m.FontURL == "" {
				t.Fatal("say 的消息没带上字体")
			}
		}
	}
	if !said {
		t.Fatal("私聊里没有对话方的消息")
	}

	// 名册（/api/models）和成员搜索照旧看不到它（与有没有模型无关）
	_, models := doJSON(t, "GET", ts.URL+"/api/models", tok, nil)
	for _, it := range models["models"].([]any) {
		if m, _ := it.(map[string]any); m["id"] == speakerID {
			t.Fatal("对话方出现在名册里")
		}
	}
	_, users := doJSON(t, "GET", ts.URL+"/api/users?q=%E4%B8%89%E4%BD%93", tok, nil)
	if len(users["users"].([]any)) != 0 {
		t.Fatalf("对话方出现在成员搜索里: %v", users)
	}
}
