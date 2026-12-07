package main

// 机器人的头像（上传的图片或预设形象）和它用的模型在界面上叫什么。
// 用假的 OpenAI 接口；文件/数据库两种后端都会跑同一套用例（CHATNOGPT_TEST_DSN 存在时走 DB）。

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

// paddedWebP 一张合法的、比头像上限大的 WebP：在最小的那张后面挂一个填充用的块。
// 上传通道放行（上限 1 MiB），当头像用就该被拦下（上限 256 KB）。
func paddedWebP(pad int) []byte {
	out := append([]byte{}, tinyWebP()...)
	chunk := make([]byte, 8+pad)
	copy(chunk, "PADT")
	binary.LittleEndian.PutUint32(chunk[4:], uint32(pad))
	out = append(out, chunk...)
	binary.LittleEndian.PutUint32(out[4:], uint32(len(out)-8))
	return out
}

func TestBotAvatar(t *testing.T) {
	env := newBotEnv(t, nil)
	ts := env.ts
	tokA, uidA := registerUID(t, ts, "ava-a", "甲")
	tokB, uidB := registerUID(t, ts, "ava-b", "乙")
	create := func(tok string, body map[string]any) (int, map[string]any) {
		return doJSON(t, "POST", ts.URL+"/api/bots", tok, body)
	}
	patch := func(botID, tok string, body map[string]any) (int, map[string]any) {
		return doJSON(t, "PATCH", ts.URL+"/api/bots/"+botID, tok, body)
	}
	botOf := func(out map[string]any) map[string]any { return out["bot"].(map[string]any) }
	// bot 有哪些头像字段
	avatar := func(m map[string]any) (int, string) {
		preset, _ := m["avatar_preset"].(float64)
		image, _ := m["avatar_image"].(string)
		return int(preset), image
	}

	// 没给头像：两项都是空的
	_, plain := env.createBot(tokA, map[string]any{"name": "没头像"})
	if p, i := avatar(botOf(plain)); p != 0 || i != "" {
		t.Fatalf("no avatar given, got preset %d image %q", p, i)
	}

	// 预设形象：编号 1-12，别的不要
	_, preset := env.createBot(tokA, map[string]any{"name": "小狐狸", "avatar_preset": 3, "public": true})
	fox := botOf(preset)
	foxID := fox["id"].(string)
	if p, i := avatar(fox); p != 3 || i != "" {
		t.Fatalf("preset avatar = %d / %q, want 3 / none", p, i)
	}
	for _, n := range []int{-1, 13, 999} {
		if code, out := create(tokA, map[string]any{"name": fmt.Sprintf("坏形象%d", n), "avatar_preset": n}); code == http.StatusOK {
			t.Fatalf("preset %d accepted: %v", n, out)
		}
	}

	// 上传的头像：只能用自己传上来的图片，而且不能太大
	code, up := imageRequest(t, ts.URL, tokA, tinyWebP())
	if code != http.StatusOK {
		t.Fatalf("upload: %d %v", code, up)
	}
	imgID := up["id"].(string)
	for _, bad := range []string{"not-an-image", newID()} {
		if code, out := create(tokA, map[string]any{"name": "借来的" + newID()[:6], "avatar_image": bad}); code == http.StatusOK {
			t.Fatalf("unknown image %q accepted as avatar: %v", bad, out)
		}
	}
	if code, big := imageRequest(t, ts.URL, tokA, paddedWebP(300000)); code != http.StatusOK {
		t.Fatalf("uploading a 300 KB image is allowed in general: %d %v", code, big)
	} else if code, out := create(tokA, map[string]any{"name": "大头像", "avatar_image": big["id"]}); code == http.StatusOK {
		t.Fatalf("a 300 KB avatar accepted: %v", out)
	}
	code, upB := imageRequest(t, ts.URL, tokB, tinyWebP())
	if code != http.StatusOK {
		t.Fatalf("B upload: %d %v", code, upB)
	}
	if code, out := create(tokA, map[string]any{"name": "偷别人的图", "avatar_image": upB["id"]}); code == http.StatusOK {
		t.Fatalf("someone else's image accepted as avatar: %v", out)
	}

	_, custom := env.createBot(tokA, map[string]any{"name": "自定义"})
	customID := botOf(custom)["id"].(string)
	if code, out := patch(customID, tokA, map[string]any{"avatar_image": imgID}); code != http.StatusOK {
		t.Fatalf("set image avatar: %d %v", code, out)
	} else if p, i := avatar(botOf(out)); p != 0 || i != imgID {
		t.Fatalf("image avatar = %d / %q, want none / %s", p, i, imgID)
	}
	// 两样同时给：用图片，形象编号清掉
	_, both := env.createBot(tokA, map[string]any{"name": "两样都给", "avatar_preset": 5, "avatar_image": imgID})
	if p, i := avatar(botOf(both)); p != 0 || i != imgID {
		t.Fatalf("both given should resolve to the image, got %d / %q", p, i)
	}

	// 改头像：换成预设形象，图片就清掉；换回图片，形象编号清掉；传空的是把它清掉
	steps := []struct {
		body       map[string]any
		wantPreset int
		wantImage  string
	}{
		{map[string]any{"avatar_image": imgID}, 0, imgID},
		{map[string]any{"avatar_preset": 7}, 7, ""},
		{map[string]any{"avatar_image": ""}, 0, ""},
		{map[string]any{"avatar_preset": 12}, 12, ""},
		{map[string]any{"avatar_preset": 0}, 0, ""},
		{map[string]any{"avatar_preset": 4}, 4, ""},
	}
	for i, st := range steps {
		code, out := patch(foxID, tokA, st.body)
		if code != http.StatusOK {
			t.Fatalf("step %d: %d %v", i, code, out)
		}
		if p, img := avatar(botOf(out)); p != st.wantPreset || img != st.wantImage {
			t.Fatalf("step %d (%v): avatar = %d / %q, want %d / %q", i, st.body, p, img, st.wantPreset, st.wantImage)
		}
	}
	// 改坏了不生效：还是上一步的样子
	for _, body := range []map[string]any{{"avatar_preset": 13}, {"avatar_preset": -2}, {"avatar_image": newID()}, {"avatar_image": upB["id"]}} {
		if code, out := patch(foxID, tokA, body); code == http.StatusOK {
			t.Fatalf("bad avatar patch %v accepted: %v", body, out)
		}
	}
	_, listed := doJSON(t, "GET", ts.URL+"/api/bots", tokA, nil)
	for _, b := range listed["bots"].([]any) {
		if m := b.(map[string]any); m["id"] == foxID {
			if p, i := avatar(m); p != 4 || i != "" {
				t.Fatalf("a rejected patch must not change the avatar: %d / %q", p, i)
			}
		}
	}
	// 别人不能改（公开机器人对别人是 403）
	if code, _ := patch(foxID, tokB, map[string]any{"avatar_preset": 1}); code != http.StatusForbidden {
		t.Fatalf("non-owner avatar patch: %d", code)
	}

	// 各处都带着头像：机器人列表、模型选择器、成员搜索、会话成员
	findBot := func(list []any, id string) map[string]any {
		for _, it := range list {
			if m := it.(map[string]any); m["id"] == id {
				return m
			}
		}
		return nil
	}
	_, modelsB := doJSON(t, "GET", ts.URL+"/api/models", tokB, nil)
	m := findBot(modelsB["models"].([]any), foxID)
	if p, i := avatar(m); m == nil || p != 4 || i != "" {
		t.Fatalf("model list entry for the bot = %v", m)
	}
	_, modelsA := doJSON(t, "GET", ts.URL+"/api/models", tokA, nil)
	if m := findBot(modelsA["models"].([]any), customID); m == nil || m["avatar_image"] != imgID || m["avatar_preset"] != nil {
		t.Fatalf("model list entry should carry the image avatar: %v", m)
	}
	_, usersB := doJSON(t, "GET", ts.URL+"/api/users?q=小狐狸", tokB, nil)
	if u := usersB["users"].([]any); len(u) != 1 || u[0].(map[string]any)["avatar_preset"] != float64(4) {
		t.Fatalf("member search should carry the avatar: %v", usersB)
	}
	room := postOK(t, ts.URL, "/api/rooms", tokA, map[string]any{"title": "头像群", "invite": []string{"乙", "小狐狸"}})
	roomID := convIDOf(room)
	env.idle()
	_, detail := doJSON(t, "GET", ts.URL+"/api/conversations/"+roomID, tokB, nil)
	members := detail["conversation"].(map[string]any)["members"].([]any)
	if m := findBot(members, foxID); m == nil || m["is_bot"] != true || m["avatar_preset"] != float64(4) {
		t.Fatalf("conversation member should carry the avatar: %v", members)
	}
	if m := findBot(members, uidA); m == nil || m["avatar_preset"] != nil || m["avatar_image"] != nil {
		t.Fatalf("a human member must not carry bot avatar fields: %v", m)
	}

	// 读头像图片：创建者、用得了这个机器人的人都能读；用不了的人读不了。
	// 头像可以按 id 缓存一天（每次上传都是新的 id）；聊天里的图片照旧不落盘。
	_, priv := env.createBot(tokA, map[string]any{"name": "私有头像", "avatar_image": imgID})
	privID := botOf(priv)["id"].(string)
	if code, _, h := imageGet(t, ts.URL, tokA, imgID); code != http.StatusOK || h.Get("Cache-Control") != "private, max-age=86400" {
		t.Fatalf("owner reading the avatar: %d %v", code, h)
	}
	if code, _, _ := imageGet(t, ts.URL, tokB, imgID); code != http.StatusNotFound {
		t.Fatalf("B must not read a private bot's avatar: %d", code)
	}
	if code, _, _ := imageGet(t, ts.URL, "", imgID); code != http.StatusUnauthorized {
		t.Fatalf("anonymous reading the avatar: %d", code)
	}
	if code, _ := patch(privID, tokA, map[string]any{"public": true}); code != http.StatusOK {
		t.Fatalf("make public: %d", code)
	}
	if code, body, h := imageGet(t, ts.URL, tokB, imgID); code != http.StatusOK || string(body) != string(tinyWebP()) || h.Get("Content-Type") != "image/webp" || h.Get("Cache-Control") != "private, max-age=86400" {
		t.Fatalf("B should read a public bot's avatar once it is usable: %d %d bytes %v", code, len(body), h)
	}
	chat := postOK(t, ts.URL, "/api/conversations/with", tokA, map[string]any{"peer_id": uidB})
	if code, out := doJSON(t, "POST", ts.URL+"/api/conversations/"+convIDOf(chat)+"/send", tokB, map[string]any{"image_id": upB["id"], "client_msg_id": "ava-chat-1"}); code != http.StatusOK {
		t.Fatalf("B sending a picture: %d %v", code, out)
	}
	if code, _, h := imageGet(t, ts.URL, tokA, upB["id"].(string)); code != http.StatusOK || h.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("a picture sent in a chat must stay uncacheable: %d %v", code, h)
	}
}

// /api/bots 里每个机器人带着它用的模型在界面上的名字；地址、密钥、真正的模型名都不出门。
func TestBotModelName(t *testing.T) {
	nameIn := func(env *botEnv) map[string]any {
		tok, _ := registerUID(t, env.ts, "model-"+newID()[:8], "模型"+newID()[:6])
		_, created := env.createBot(tok, map[string]any{"name": "用模型的" + newID()[:6]})
		return created["bot"].(map[string]any)
	}
	if got := nameIn(newBotEnv(t, nil))["model_name"]; got != "本地模型" {
		t.Fatalf("default model name = %v, want 本地模型", got)
	}
	if got := nameIn(newBotEnv(t, func(c *llmConfig) { c.DisplayName = "  GLM-5.3  " }))["model_name"]; got != "GLM-5.3" {
		t.Fatalf("model name = %v, want GLM-5.3 (trimmed)", got)
	}
	if got := nameIn(newBotEnv(t, func(c *llmConfig) { c.DisplayName = "   " }))["model_name"]; got != "本地模型" {
		t.Fatalf("a blank display_name = %v, want 本地模型", got)
	}
	if got := nameIn(newBotEnv(t, func(c *llmConfig) { c.DisplayName = strings.Repeat("长", 60) }))["model_name"]; got != strings.Repeat("长", llmMaxDisplayNameRunes) {
		t.Fatalf("a long display name should be cut to %d runes, got %v", llmMaxDisplayNameRunes, got)
	}

	// 列表里也一样；响应里找不到地址、密钥和模型 id
	env := newBotEnv(t, func(c *llmConfig) {
		c.DisplayName, c.APIKey, c.Model = "本地 Qwen", "sk-secret-key", "secret-model-id"
	})
	tok, _ := registerUID(t, env.ts, "model-leak", "防泄露")
	env.createBot(tok, map[string]any{"name": "不泄露"})
	_, out := doJSON(t, "GET", env.ts.URL+"/api/bots", tok, nil)
	raw, _ := json.Marshal(out)
	for _, secret := range []string{"sk-secret-key", "secret-model-id", env.llm.ts.URL} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("/api/bots leaks %q: %s", secret, raw)
		}
	}
	if bots := out["bots"].([]any); len(bots) != 1 || bots[0].(map[string]any)["model_name"] != "本地 Qwen" {
		t.Fatalf("bots = %s", raw)
	}
	// 名单本身也带着这个站点的模型名：一个机器人都没有的时候，新建的表单靠它显示
	if got := out["model_name"]; got != "本地 Qwen" {
		t.Fatalf("list model_name = %v, want 本地 Qwen", got)
	}
	tokNone, _ := registerUID(t, env.ts, "model-nobots", "没有机器人")
	_, none := doJSON(t, "GET", env.ts.URL+"/api/bots", tokNone, nil)
	if got := none["model_name"]; got != "本地 Qwen" {
		t.Fatalf("with no bots yet, list model_name = %v, want 本地 Qwen", got)
	}
}
