package murdermystery

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"chatnogpt/plugins/pluginbase"
)

func TestPluginOffersGroupModeAndServesScript(t *testing.T) {
	p := New(Config{})
	meta := p.Meta()
	if meta.Name != Name || len(meta.RoomModes) != 1 || meta.RoomModes[0].ID != Name {
		t.Fatalf("unexpected plugin metadata: %+v", meta)
	}
	mux := http.NewServeMux()
	p.Mount(mux, passthrough)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, FrontendJS, nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "room-created") {
		t.Fatalf("plugin script not served: status %d", rec.Code)
	}
}

// passthrough 测试用的直通门禁（正式环境里是基座给的鉴权 + 启用检查）。
func passthrough(next http.HandlerFunc) http.HandlerFunc { return next }

// TestRoomRecordsPlayOncePerStart 组局登记：是群成员才记得到用量（RecordPlay），不是成员 403。
// 门禁用最简单的直通 gate；成员校验由注入的 Members 回调扮演。
func TestRoomRecordsPlayOncePerStart(t *testing.T) {
	var plays []string
	pluginbase.SetHooks(pluginbase.Hooks{RecordPlay: func(plugin, userID, convID string) { plays = append(plays, userID+"@"+convID) }})
	inConv := map[string]bool{"member-a@room-1": true}
	p := New(Config{Members: func(convID, userID string) error {
		if inConv[userID+"@"+convID] {
			return nil
		}
		return errNotMemberShim
	}})
	mux := http.NewServeMux()
	p.Mount(mux, func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			next(w, r.WithContext(pluginbase.WithUser(r.Context(), "member-a")))
		}
	})

	post := func(body string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, Prefix+"/rooms", strings.NewReader(body)))
		return rec
	}
	if rec := post(`{"conv_id":"room-1"}`); rec.Code != http.StatusOK {
		t.Fatalf("member register: %d %s", rec.Code, rec.Body.String())
	}
	if rec := post(`{"conv_id":"room-2"}`); rec.Code != http.StatusForbidden {
		t.Fatalf("outsider register: %d, want 403", rec.Code)
	}
	if rec := post(`{"conv_id":""}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("empty conv: %d, want 400", rec.Code)
	}
	if len(plays) != 1 || plays[0] != "member-a@room-1" {
		t.Fatalf("plays = %v, want exactly one for member-a@room-1", plays)
	}
}

var errNotMemberShim = notMember{}

type notMember struct{}

func (notMember) Error() string { return "无权访问该群聊" }
