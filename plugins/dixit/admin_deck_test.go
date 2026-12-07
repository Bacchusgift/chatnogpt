package dixit

// 牌库素材（v2.9.0 后台管理）的接口：GET /deck 列有哪些牌号有图；GET /deck/<牌号> 给那张图的 dataURL。
// 后台没传的牌号不给（404），前端照旧用矢量卡面。走 gate，这里用直通的假门禁注入调用者。

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"chatnogpt/plugins/pluginbase"
)

func TestDeckEndpoint(t *testing.T) {
	// 假的素材回调：槽位里有两张（第 1 张 png 读得到，第 2 张的文件丢了）
	pluginbase.SetHooks(pluginbase.Hooks{
		ListAssets: func(plugin, slot string) []pluginbase.AssetBrief {
			if plugin != Name || slot != DeckSlot {
				return nil
			}
			return []pluginbase.AssetBrief{{ID: "asset-1", Ext: "png"}, {ID: "asset-2", Ext: "jpg"}}
		},
		ReadAsset: func(plugin, id string) ([]byte, error) {
			if plugin == Name && id == "asset-1" {
				return append([]byte{0x89, 'P', 'N', 'G'}, make([]byte, 16)...), nil
			}
			return nil, errors.New("file gone")
		},
	})

	mux := http.NewServeMux()
	p := New(Config{})
	p.Mount(mux, func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			next(w, r.WithContext(WithUser(r.Context(), "player-a")))
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	get := func(path string) (int, string) {
		resp, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		defer resp.Body.Close()
		var b strings.Builder
		buf := make([]byte, 4096)
		for {
			n, err := resp.Body.Read(buf)
			b.Write(buf[:n])
			if err != nil {
				break
			}
		}
		return resp.StatusCode, b.String()
	}

	// 清单：两张图 = 牌号 1 和 2
	code, body := get(Prefix + "/deck")
	if code != http.StatusOK || body != `{"cards":[1,2]}`+"\n" {
		t.Fatalf("deck list: %d %q", code, body)
	}
	// 第 1 张：png 的 dataURL
	code, body = get(Prefix + "/deck/1")
	if code != http.StatusOK || !strings.HasPrefix(body, `{"src":"data:image/png;base64,`) {
		t.Fatalf("deck card 1: %d %q", code, body)
	}
	// 第 2 张的文件丢了：404，前端用矢量
	if code, _ := get(Prefix + "/deck/2"); code != http.StatusNotFound {
		t.Fatalf("deck card 2 (file gone): %d, want 404", code)
	}
	// 没有的牌号：404
	if code, _ := get(Prefix + "/deck/3"); code != http.StatusNotFound {
		t.Fatalf("deck card 3 (no asset): %d, want 404", code)
	}
	if code, _ := get(Prefix + "/deck/0"); code != http.StatusNotFound {
		t.Fatalf("deck card 0: %d, want 404", code)
	}
	if code, _ := get(Prefix + "/deck/nope"); code != http.StatusNotFound {
		t.Fatalf("deck card bogus: %d, want 404", code)
	}
}
