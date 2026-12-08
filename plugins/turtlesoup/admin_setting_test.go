package turtlesoup

// 后台的开关「选故事本时显示别人上传的故事本」（v2.9.0）：默认开（原来的行为就是
// 大家都能看到别人上传的故事本，插件里一直写着「上传自己的故事本，别人可以拿它玩」），
// 管理员设了「关」才只看内置的和自己上传的。谜底照旧只有主持人可见，这个接口本来就不给谜底。

import (
	"net/http"
	"strings"
	"testing"

	"chatnogpt/plugins/pluginbase"
)

func TestShowPublicStoriesSetting(t *testing.T) {
	settings := map[string]string{}
	pluginbase.SetHooks(pluginbase.Hooks{GetSetting: func(plugin, key string) (string, bool) {
		if plugin != Name {
			return "", false
		}
		v, ok := settings[key]
		return v, ok
	}})

	dir := t.TempDir()
	both := New(Config{Dir: dir})
	srv := newTestServer(t, both)
	// 甲上传一份，乙上传一份
	if code, body := soupDo(t, srv, http.MethodPost, Prefix, "user-a", `{"riddle":"甲的谜面一二三四五","answer":"甲的谜底"}`); code != http.StatusOK {
		t.Fatalf("a upload: %d %s", code, body)
	}
	if code, body := soupDo(t, srv, http.MethodPost, Prefix, "user-b", `{"riddle":"乙的谜面一二三四五","answer":"乙的谜底"}`); code != http.StatusOK {
		t.Fatalf("b upload: %d %s", code, body)
	}

	visibleTo := func(user string) string {
		code, body := soupDo(t, srv, http.MethodGet, Prefix, user, "")
		if code != http.StatusOK {
			t.Fatalf("list stories: %d %s", code, body)
		}
		return body
	}

	// 默认开（没设置过）：互相看得到别人的，内置的也在
	for _, user := range []string{"user-a", "user-b"} {
		body := visibleTo(user)
		if !strings.Contains(body, "甲的谜面") || !strings.Contains(body, "乙的谜面") {
			t.Errorf("默认应当互相看得到：%s 的名单里缺了别人的：%s", user, body)
		}
		if !strings.Contains(body, `"system":true`) {
			t.Errorf("内置故事本不见了：%s", body)
		}
	}
	// 管理员关掉：各自的名单里只有内置的（system）和自己的
	settings["show_public_stories"] = "0"
	for _, user := range []string{"user-a", "user-b"} {
		body := visibleTo(user)
		if strings.Contains(body, "甲的谜面") && user != "user-a" {
			t.Errorf("关掉以后：%s 也看到了甲上传的：%s", user, body)
		}
		if !strings.Contains(body, `"system":true`) {
			t.Errorf("内置故事本不见了：%s", body)
		}
	}
	// 开回去：互相看得到
	settings["show_public_stories"] = "1"
	for _, user := range []string{"user-a", "user-b"} {
		body := visibleTo(user)
		if !strings.Contains(body, "甲的谜面") || !strings.Contains(body, "乙的谜面") {
			t.Errorf("开回去以后：%s 的名单里缺了别人的：%s", user, body)
		}
	}
}
