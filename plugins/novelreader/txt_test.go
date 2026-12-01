package novelreader

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestSplitTXTHeadings(t *testing.T) {
	text := "作品介绍\n\n[1]第 1 章\n第一章正文\n\n[2]第 2 章\n第二章正文\n"
	chapters := splitTXT(text)
	if len(chapters) != 3 {
		t.Fatalf("章节数：%d", len(chapters))
	}
	if chapters[1].Title != "[1]第 1 章" || !strings.Contains(text[chapters[2].Start:chapters[2].End], "第二章正文") {
		t.Fatalf("章节解析异常：%+v", chapters)
	}
}
func TestProvidedTXTFiles(t *testing.T) {
	for _, item := range []struct {
		env string
		min int
	}{{"CNGP_TXT_SAMPLE_ONE", 100}, {"CNGP_TXT_SAMPLE_TWO", 400}} {
		path := os.Getenv(item.env)
		if path == "" {
			continue
		}
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		chapters := splitTXT(string(b))
		if len(chapters) < item.min {
			t.Errorf("%s 只识别 %d 章", item.env, len(chapters))
		} else {
			t.Logf("%s 识别 %d 个目录项", item.env, len(chapters))
		}
	}
}

func TestTXTUploadAndChapterAPI(t *testing.T) {
	p := New(Config{Dir: t.TempDir()})
	m, err := p.createModel("owner", "test", "https://fanqienovel.com/reader/123")
	if err != nil {
		t.Fatal(err)
	}
	path := os.Getenv("CNGP_TXT_SAMPLE_TWO")
	if path == "" {
		t.Skip("真实 TXT 测试文件未配置")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(map[string]string{"text": string(b)})
	if err != nil {
		t.Fatal(err)
	}
	invoke := func(method, action string, body []byte) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, Prefix+"/"+m.ID+"/"+action, bytes.NewReader(body))
		r = r.WithContext(WithUser(r.Context(), "owner"))
		w := httptest.NewRecorder()
		p.handleModelSub(w, r)
		return w
	}
	if w := invoke("PUT", "text", body); w.Code != 200 {
		t.Fatalf("upload %d %s", w.Code, w.Body.String())
	}
	w := invoke("GET", "txt-catalog", nil)
	if w.Code != 200 {
		t.Fatalf("catalog %d", w.Code)
	}
	var catalog struct {
		Chapters []struct {
			Title string `json:"title"`
		} `json:"chapters"`
	}
	if err = json.Unmarshal(w.Body.Bytes(), &catalog); err != nil || len(catalog.Chapters) < 400 {
		t.Fatalf("catalog count %d: %v", len(catalog.Chapters), err)
	}
	w = invoke("GET", "txt-chapter?index=2", nil)
	if w.Code != 200 {
		t.Fatalf("chapter %d", w.Code)
	}
	var chapter struct {
		Title string `json:"title"`
		Text  string `json:"text"`
	}
	if err = json.Unmarshal(w.Body.Bytes(), &chapter); err != nil || chapter.Title != catalog.Chapters[2].Title || len(chapter.Text) < 100 {
		t.Fatal("chapter response invalid")
	}
	model, err := p.getModel(m.ID, "owner")
	if err != nil || model.URL != "https://fanqienovel.com/reader/123" {
		t.Fatal("upload changed web source")
	}
}
