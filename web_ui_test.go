package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// ---- 新界面的产物（web/next/）和源码（web-next/）对不对得上 ----
//
// 产物入库是为了只装 Go 也能 go build，代价是可能忘记重新构建。下面两条测试防这个，不需要 Node。

// 这份名单和 scripts/build-web.mjs 里的 SOURCE_FILES / SOURCE_DIRS 是同一份，改一边要改另一边。
var (
	webNextSourceFiles = []string{"index.html", "package.json", "package-lock.json", "tsconfig.json", "vite.config.ts", "scripts/build-web.mjs"}
	webNextSourceDirs  = []string{"src", "public"}
)

const (
	webNextSrcDir   = "web-next"
	webNextManifest = "web/next/_build-manifest.json" // 下划线开头，go:embed 不带它
)

// webNextBuild is the manifest scripts/build-web.mjs leaves in web/next/.
type webNextBuild struct {
	Version string            `json:"version"`
	Sources map[string]string `json:"sources"` // 源码路径 → sha256
	Files   map[string]string `json:"files"`   // 产物路径（相对 web/next/）→ sha256
}

// TestWebNextBuildUpToDate fails when web/next/ no longer matches what was
// built: the sources changed and nobody ran `npm run build:web`, or the output
// was committed only partly (or with stale files left behind).
func TestWebNextBuildUpToDate(t *testing.T) {
	raw, err := os.ReadFile(webNextManifest)
	if err != nil {
		t.Fatalf("%v\n读不到 web/next/ 的构建清单：在 web-next 里跑 npm run build:web 重新生成产物", err)
	}
	var build webNextBuild
	if err := json.Unmarshal(raw, &build); err != nil {
		t.Fatalf("parse %s: %v", webNextManifest, err)
	}

	t.Run("sources", func(t *testing.T) {
		got := webNextSourceHashes(t)
		paths := make([]string, 0, len(got)+len(build.Sources))
		for p := range got {
			paths = append(paths, p)
		}
		for p := range build.Sources {
			if _, ok := got[p]; !ok {
				paths = append(paths, p)
			}
		}
		sort.Strings(paths)
		var drift []string
		for _, p := range paths {
			switch {
			case build.Sources[p] == "":
				drift = append(drift, p+"：源码里有，构建清单里没有")
			case got[p] == "":
				drift = append(drift, p+"：构建清单里有，源码里已经没有")
			case got[p] != build.Sources[p]:
				drift = append(drift, p+"：内容和构建时不一样")
			}
		}
		if len(drift) > 0 {
			t.Fatalf("web-next 的源码和 web/next/ 的构建对不上（%d 处）：\n  %s\n"+
				"改了参与构建的源码要重新构建：cd web-next && npm run build:web，再把 web/next/ 一起提交。",
				len(drift), strings.Join(drift, "\n  "))
		}
	})

	t.Run("output", func(t *testing.T) {
		seen := make(map[string]bool, len(build.Files))
		var drift []string
		err := fs.WalkDir(webTree, "next", func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				return nil
			}
			name := strings.TrimPrefix(p, "next/")
			seen[name] = true
			if build.Files[name] == "" {
				drift = append(drift, name+"：产物里有，构建清单里没有（旧文件没清掉？）")
				return nil
			}
			b, err := fs.ReadFile(webTree, p)
			if err != nil {
				return err
			}
			if sum := sha256.Sum256(b); hex.EncodeToString(sum[:]) != build.Files[name] {
				drift = append(drift, name+"：和构建清单里记的不一样")
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk web/next: %v", err)
		}
		for name := range build.Files {
			if !seen[name] {
				drift = append(drift, name+"：构建清单里有，产物里没有（没提交全？）")
			}
		}
		sort.Strings(drift)
		if len(drift) > 0 {
			t.Fatalf("web/next/ 里的文件和构建清单对不上（%d 处）：\n  %s\n"+
				"把 npm run build:web 生成的 web/next/ 整个目录一起提交（预压缩的 .gz / .br 也在内）。",
				len(drift), strings.Join(drift, "\n  "))
		}
	})
}

// webNextSourceHashes hashes the sources that take part in the build the way
// the build script does: the same file list, and CRLF counted as LF so that a
// checkout's line endings never look like a change.
func webNextSourceHashes(t *testing.T) map[string]string {
	t.Helper()
	paths := append([]string{}, webNextSourceFiles...)
	for _, dir := range webNextSourceDirs {
		err := filepath.WalkDir(filepath.Join(webNextSrcDir, filepath.FromSlash(dir)), func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() || webNextJunkName(d.Name()) {
				return nil
			}
			rel, err := filepath.Rel(webNextSrcDir, p)
			if err != nil {
				return err
			}
			paths = append(paths, filepath.ToSlash(rel))
			return nil
		})
		if err != nil {
			t.Fatalf("%v\n读不到新界面的源码目录：web-next 要和 Go 代码在同一个仓库里", err)
		}
	}
	hashes := make(map[string]string, len(paths))
	for _, p := range paths {
		b, err := os.ReadFile(filepath.Join(webNextSrcDir, filepath.FromSlash(p)))
		if err != nil {
			t.Fatalf("%v\n新界面的源码不完整", err)
		}
		sum := sha256.Sum256(bytes.ReplaceAll(b, []byte("\r\n"), []byte("\n")))
		hashes[p] = hex.EncodeToString(sum[:])
	}
	return hashes
}

// webNextJunkName matches what the build script leaves out of the hash:
// hidden and underscore-prefixed files, editor backups, patch leftovers, logs.
func webNextJunkName(name string) bool {
	return strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_") || strings.HasSuffix(name, "~") ||
		strings.HasSuffix(name, ".log") || strings.HasSuffix(name, ".bak") || strings.HasSuffix(name, ".orig") || strings.HasSuffix(name, ".rej")
}

// TestWebNextEntryAssetsExist checks that everything the new UI's entry page
// points at is in the binary, and so is everything its stylesheets and scripts
// refer to under /next/assets/ (the font slices included). Nothing falls back
// to index.html for a missing hashed asset, so a gap here would be a broken page.
func TestWebNextEntryAssetsExist(t *testing.T) {
	entry := mustReadWeb(t, "next/index.html")
	refs := regexp.MustCompile(`\b(?:src|href)="(/[^"?]*)"`).FindAllSubmatch(entry, -1)
	if len(refs) == 0 {
		t.Fatalf("新界面的入口页里没有找到任何资源引用：\n%s", entry)
	}
	for _, m := range refs {
		if !nextFileExists(strings.TrimPrefix(string(m[1]), "/")) {
			t.Errorf("入口页引用了内嵌文件里没有的 %s", m[1])
		}
	}

	// 入口页注册的 Service Worker：版本号和前缀应该都已经由构建写进去
	if sw := string(mustReadWeb(t, "next/sw.js")); strings.Contains(sw, "__CNGP_") {
		t.Error("next/sw.js 里还有没替换的占位符：重新跑 npm run build:web")
	}

	// 样式表和脚本里引用的应用资源（字体的 url()、动态引入的字体样式表）；产物里不能带 source map
	asset := regexp.MustCompile(`/next/assets/[A-Za-z0-9_.-]+`)
	for name, text := range webNextTextFiles(t) {
		for _, ref := range asset.FindAllString(text, -1) {
			if !nextFileExists(strings.TrimPrefix(ref, "/")) {
				t.Errorf("web/next/%s 引用了内嵌文件里没有的 %s", name, ref)
			}
		}
		if strings.Contains(text, "sourceMappingURL") {
			t.Errorf("web/next/%s 里带了对 source map 的引用", name)
		}
	}
}

// webNextTextFiles returns the stylesheets and scripts of web/next by path.
func webNextTextFiles(t *testing.T) map[string]string {
	t.Helper()
	files := map[string]string{}
	err := fs.WalkDir(webTree, "next", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		name := strings.TrimPrefix(p, "next/")
		switch filepath.Ext(name) {
		case ".map":
			t.Errorf("产物里带了 source map：%s", name)
		case ".css", ".js":
			files[name] = string(mustReadWeb(t, p))
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk web/next: %v", err)
	}
	return files
}

func mustReadWeb(t *testing.T, name string) []byte {
	t.Helper()
	b, err := fs.ReadFile(webTree, name)
	if err != nil {
		t.Fatalf("read embedded web/%s: %v", name, err)
	}
	return b
}

// assetURL returns the first /next/assets/… URL that ends in ext, as referred
// to from the embedded file name (relative to web/).
func assetURL(t *testing.T, name, ext string) string {
	t.Helper()
	u := regexp.MustCompile(`/next/assets/[A-Za-z0-9_.-]+` + regexp.QuoteMeta(ext)).FindString(string(mustReadWeb(t, name)))
	if u == "" {
		t.Fatalf("web/%s refers to no %s asset", name, ext)
	}
	return u
}

// ---- -ui 开关、?ui= 临时切换、缓存头、预压缩 ----

type uiResponse struct {
	status int
	header http.Header
	body   []byte
}

// uiClient never follows redirects, and never asks for gzip on its own: these
// tests set Accept-Encoding themselves and want to see the bytes as sent.
var uiClient = &http.Client{
	Transport:     &http.Transport{DisableCompression: true},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// newUITestServer starts the app on a throwaway file store with the given -ui
// settings and returns its base URL.
func newUITestServer(t *testing.T, ui string, preview bool) string {
	t.Helper()
	st, err := OpenFileStore(t.TempDir())
	if err != nil {
		t.Fatalf("open file store: %v", err)
	}
	srv := newServerWithLLM(st, nil)
	srv.ui, srv.uiPreview = ui, preview
	ts := httptest.NewServer(buildMux(srv))
	t.Cleanup(ts.Close)
	return ts.URL
}

// uiGet sends a request that does not follow redirects and returns the whole response.
func uiGet(t *testing.T, base, method, path, cookie, acceptEncoding string) uiResponse {
	t.Helper()
	req, err := http.NewRequest(method, base+path, nil)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	if cookie != "" {
		req.Header.Set("Cookie", uiCookieName+"="+cookie)
	}
	if acceptEncoding != "" {
		req.Header.Set("Accept-Encoding", acceptEncoding)
	}
	resp, err := uiClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	return uiResponse{resp.StatusCode, resp.Header, body}
}

// quietLogs hides the request log while these tests hammer the static routes.
func quietLogs(t *testing.T) {
	t.Helper()
	out := log.Writer()
	log.SetOutput(io.Discard)
	t.Cleanup(func() { log.SetOutput(out) })
}

// With no -ui at all the server must behave exactly as before web/next existed.
func TestUISwitchDefaultIsLegacy(t *testing.T) {
	quietLogs(t)
	registerMimeTypes()
	base := newUITestServer(t, "", false)
	legacy := mustReadWeb(t, "index.html")

	for _, path := range []string{"/", "/s/ABCD2345"} {
		got := uiGet(t, base, "GET", path, "", "")
		if got.status != http.StatusOK || got.header.Get("Cache-Control") != "no-cache" || !bytes.Equal(got.body, legacy) {
			t.Errorf("GET %s = %d, Cache-Control %q, %d bytes; want the legacy entry with no-cache", path, got.status, got.header.Get("Cache-Control"), len(got.body))
		}
	}
	// /index.html 一直是 301 到所在的目录，这是文件服务原来的行为
	if got := uiGet(t, base, "GET", "/index.html", "", ""); got.status != http.StatusMovedPermanently || got.header.Get("Location") != "./" {
		t.Errorf("GET /index.html = %d, Location %q; want 301 to ./", got.status, got.header.Get("Location"))
	}
	app := uiGet(t, base, "GET", "/app.js?v=2.6.0", "", "")
	if app.status != http.StatusOK || app.header.Get("Cache-Control") != "no-cache" || !bytes.Equal(app.body, mustReadWeb(t, "app.js")) {
		t.Errorf("GET /app.js = %d, Cache-Control %q; want 200 with no-cache and the file's bytes", app.status, app.header.Get("Cache-Control"))
	}

	// 新界面这时不对外：和这个目录不存在一样是 404
	for _, path := range []string{"/next", "/next/", "/next/index.html", "/next/sw.js", "/next/assets/none.js", "/%6eext/index.html"} {
		if got := uiGet(t, base, "GET", path, "", ""); got.status != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404: the new UI must not be reachable by default", path, got.status)
		}
	}

	// ?ui= 和 Cookie 在没打开 -ui-preview 时都不起作用
	for _, path := range []string{"/?ui=next", "/?ui=legacy"} {
		got := uiGet(t, base, "GET", path, "", "")
		if got.status != http.StatusOK || got.header.Get("Set-Cookie") != "" || !bytes.Equal(got.body, legacy) {
			t.Errorf("GET %s = %d, Set-Cookie %q; want the legacy entry, no redirect, no cookie", path, got.status, got.header.Get("Set-Cookie"))
		}
	}
	if got := uiGet(t, base, "GET", "/", uiNext, ""); !bytes.Equal(got.body, legacy) {
		t.Error("a cngp_ui=next cookie switched the UI although -ui-preview is off")
	}

	// 皮肤照常
	if got := uiGet(t, base, "GET", "/?_site=play", "", ""); !bytes.Equal(got.body, mustReadSite(t, "sites/play/index.html")) {
		t.Error("GET /?_site=play did not serve the play skin")
	}
}

func TestUISwitchNext(t *testing.T) {
	quietLogs(t)
	registerMimeTypes()
	base := newUITestServer(t, uiNext, false)
	entry := mustReadWeb(t, "next/index.html")

	// 每个入口地址出的都是新界面的入口页，而且不缓存；/index.html 和 /next/index.html 照旧 301 到所在的目录
	for _, path := range []string{"/", "/next/", "/s/ABCD2345"} {
		got := uiGet(t, base, "GET", path, "", "")
		if got.status != http.StatusOK || got.header.Get("Cache-Control") != "no-cache" || got.header.Get("Content-Type") != "text/html; charset=utf-8" || !bytes.Equal(got.body, entry) {
			t.Errorf("GET %s = %d, Cache-Control %q, Content-Type %q; want the next entry with no-cache", path, got.status, got.header.Get("Cache-Control"), got.header.Get("Content-Type"))
		}
	}
	for _, path := range []string{"/index.html", "/next/index.html"} {
		if got := uiGet(t, base, "GET", path, "", ""); got.status != http.StatusMovedPermanently || got.header.Get("Location") != "./" {
			t.Errorf("GET %s = %d, Location %q; want 301 to ./", path, got.status, got.header.Get("Location"))
		}
	}

	// 入口页引用的资源全部 200：带哈希的应用资源长缓存，其余 no-cache
	for _, m := range regexp.MustCompile(`\b(?:src|href)="(/[^"?]*)"`).FindAllSubmatch(entry, -1) {
		want := "no-cache"
		if strings.HasPrefix(string(m[1]), "/next/assets/") {
			want = nextAssetsCache
		}
		got := uiGet(t, base, "GET", string(m[1]), "", "")
		if got.status != http.StatusOK || got.header.Get("Cache-Control") != want {
			t.Errorf("GET %s = %d, Cache-Control %q; want 200 with Cache-Control: %s", m[1], got.status, got.header.Get("Cache-Control"), want)
		}
	}
	font := assetURL(t, strings.TrimPrefix(assetURL(t, "next/index.html", ".css"), "/"), ".woff2")
	if got := uiGet(t, base, "GET", font, "", ""); got.status != http.StatusOK || got.header.Get("Cache-Control") != nextAssetsCache || got.header.Get("Content-Type") != "font/woff2" {
		t.Errorf("GET %s = %d, Cache-Control %q, Content-Type %q; want 200, immutable, font/woff2", font, got.status, got.header.Get("Cache-Control"), got.header.Get("Content-Type"))
	}

	// Service Worker 不缓存，并且允许接管整个站点
	sw := uiGet(t, base, "GET", "/next/sw.js", "", "")
	if sw.status != http.StatusOK || sw.header.Get("Cache-Control") != "no-cache" || sw.header.Get("Service-Worker-Allowed") != "/" {
		t.Errorf("GET /next/sw.js = %d, Cache-Control %q, Service-Worker-Allowed %q; want 200, no-cache, /", sw.status, sw.header.Get("Cache-Control"), sw.header.Get("Service-Worker-Allowed"))
	}

	// 图标和 manifest 共用 web/ 根下的那一份
	for _, path := range []string{"/icons/icon.svg", "/manifest.json"} {
		got := uiGet(t, base, "GET", path, "", "")
		if got.status != http.StatusOK || got.header.Get("Cache-Control") != "no-cache" || !bytes.Equal(got.body, mustReadWeb(t, strings.TrimPrefix(path, "/"))) {
			t.Errorf("GET %s = %d, Cache-Control %q; want 200 with no-cache", path, got.status, got.header.Get("Cache-Control"))
		}
	}

	// 找不到就是 404：带哈希的资源不回 index.html，预压缩的副本不单独对外
	js := assetURL(t, "next/index.html", ".js")
	for _, path := range []string{"/next/assets/none-abc.js", "/other/unknown", js + ".gz", "/next/sw.js.br", "/next/none.js.gz"} {
		if got := uiGet(t, base, "GET", path, "", "br, gzip"); got.status != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", path, got.status)
		}
	}

	// 没打开 -ui-preview：?ui=legacy 和 Cookie 都切不回旧界面
	for _, path := range []string{"/?ui=legacy", "/?ui=next"} {
		got := uiGet(t, base, "GET", path, "", "")
		if got.status != http.StatusOK || got.header.Get("Set-Cookie") != "" || !bytes.Equal(got.body, entry) {
			t.Errorf("GET %s = %d, Set-Cookie %q; want the next entry, no redirect, no cookie", path, got.status, got.header.Get("Set-Cookie"))
		}
	}
	if got := uiGet(t, base, "GET", "/", uiLegacy, ""); !bytes.Equal(got.body, entry) {
		t.Error("a cngp_ui=legacy cookie switched the UI although -ui-preview is off")
	}
}

func TestUISwitchPrecompressed(t *testing.T) {
	quietLogs(t)
	registerMimeTypes()
	base := newUITestServer(t, uiNext, false)

	cases := []struct{ acceptEncoding, enc string }{
		{"", ""},                          // 没说就按不压缩发
		{"identity", ""},                  //
		{"compress, identity", ""},        // 都不认识
		{"deflate", ""},                   //
		{"gzip", "gzip"},                  //
		{"br", "br"},                      //
		{"gzip, deflate, br, zstd", "br"}, // 都要：发更小的那个
		{"br;q=0, gzip;q=1", "gzip"},      // 明说不要 br
		{"BR", "br"},                      // 不分大小写
		{" gzip;q=0.5 ", "gzip"},          //
		{"*", "br"},                       // 通配
		{"*;q=0", ""},                     // 通配也不要
		{"br, *;q=0", "br"},               // 点名要 br
	}
	suffix := map[string]string{"": "", "br": ".br", "gzip": ".gz"}
	files := []struct{ path, name, contentType string }{
		{"/", "next/index.html", "text/html; charset=utf-8"},
		{assetURL(t, "next/index.html", ".js"), strings.TrimPrefix(assetURL(t, "next/index.html", ".js"), "/"), "text/javascript; charset=utf-8"},
	}
	for _, c := range cases {
		for _, f := range files {
			want := mustReadWeb(t, f.name+suffix[c.enc])
			got := uiGet(t, base, "GET", f.path, "", c.acceptEncoding)
			if got.status != http.StatusOK || got.header.Get("Content-Encoding") != c.enc || got.header.Get("Vary") != "Accept-Encoding" ||
				got.header.Get("Content-Length") != strconv.Itoa(len(want)) || got.header.Get("Content-Type") != f.contentType || !bytes.Equal(got.body, want) {
				t.Errorf("GET %s with Accept-Encoding %q = %d, Content-Encoding %q, Vary %q, Content-Length %q, Content-Type %q, %d bytes; want %s%s as is (%d bytes)",
					f.path, c.acceptEncoding, got.status, got.header.Get("Content-Encoding"), got.header.Get("Vary"), got.header.Get("Content-Length"), got.header.Get("Content-Type"),
					len(got.body), f.name, suffix[c.enc], len(want))
			}
		}
	}

	// .gz 解开来就是原文件（.br 标准库解不了，交给无头浏览器那一步验证）
	js := files[1]
	zr, err := gzip.NewReader(bytes.NewReader(uiGet(t, base, "GET", js.path, "", "gzip").body))
	if err != nil {
		t.Fatalf("the .gz served for %s is not gzip: %v", js.path, err)
	}
	if plain, err := io.ReadAll(zr); err != nil || !bytes.Equal(plain, mustReadWeb(t, js.name)) {
		t.Errorf("the .gz served for %s does not decode to the file itself (err %v)", js.path, err)
	}

	// 字体本来就不压缩：没有 Content-Encoding，也不需要 Vary
	font := assetURL(t, strings.TrimPrefix(assetURL(t, "next/index.html", ".css"), "/"), ".woff2")
	if got := uiGet(t, base, "GET", font, "", "br, gzip"); got.status != http.StatusOK || got.header.Get("Content-Encoding") != "" || got.header.Get("Vary") != "" || !bytes.Equal(got.body, mustReadWeb(t, strings.TrimPrefix(font, "/"))) {
		t.Errorf("GET %s = %d, Content-Encoding %q, Vary %q, %d bytes; want the woff2 as is", font, got.status, got.header.Get("Content-Encoding"), got.header.Get("Vary"), len(got.body))
	}

	// HEAD 报的长度是压缩后的
	br := mustReadWeb(t, "next/index.html.br")
	if got := uiGet(t, base, "HEAD", "/", "", "br"); got.status != http.StatusOK || got.header.Get("Content-Length") != strconv.Itoa(len(br)) || len(got.body) != 0 {
		t.Errorf("HEAD / = %d, Content-Length %q, %d bytes; want 200, Content-Length %d, no body", got.status, got.header.Get("Content-Length"), len(got.body), len(br))
	}
}

func TestAcceptsEncoding(t *testing.T) {
	cases := []struct {
		acceptEncoding string
		br, gzip       bool
	}{
		{"", false, false},
		{"identity", false, false},
		{"gzip", false, true},
		{"br", true, false},
		{"gzip, br", true, true},
		{"br;q=0", false, false},
		{"br;q=0, gzip;q=0.001", false, true},
		{"br;q=0.0, gzip;q=0", false, false},
		{"*", true, true},
		{"*;q=0.5", true, true},
		{"*;q=0", false, false},
		{"br;q=0, *", false, true}, // 点名说不要 br，通配符管不到它
		{"br, *;q=0", true, false}, // 点名要 br
		{"identity;q=1, *;q=0", false, false},
		{"br;q=abc", true, false}, // q 写坏了按 1 算
	}
	for _, c := range cases {
		r, _ := http.NewRequest("GET", "/", nil)
		if c.acceptEncoding != "" {
			r.Header.Set("Accept-Encoding", c.acceptEncoding)
		}
		if gotBr, gotGzip := acceptsEncoding(r, "br"), acceptsEncoding(r, "gzip"); gotBr != c.br || gotGzip != c.gzip {
			t.Errorf("Accept-Encoding %q: br=%t gzip=%t, want br=%t gzip=%t", c.acceptEncoding, gotBr, gotGzip, c.br, c.gzip)
		}
	}
}

// ?ui=next / ?ui=legacy only exist while -ui-preview is on.
func TestUISwitchPreviewParam(t *testing.T) {
	quietLogs(t)
	registerMimeTypes()
	legacy, next := mustReadWeb(t, "index.html"), mustReadWeb(t, "next/index.html")

	base := newUITestServer(t, uiLegacy, true)
	got := uiGet(t, base, "GET", "/?ui=next", "", "")
	if got.status != http.StatusFound || got.header.Get("Location") != "/" {
		t.Errorf("GET /?ui=next = %d, Location %q; want 302 to /", got.status, got.header.Get("Location"))
	}
	for _, want := range []string{"cngp_ui=next", "Path=/", "HttpOnly", "Max-Age="} {
		if !strings.Contains(got.header.Get("Set-Cookie"), want) {
			t.Errorf("Set-Cookie %q lacks %q", got.header.Get("Set-Cookie"), want)
		}
	}
	if c := uiGet(t, base, "GET", "/", "next", ""); c.status != http.StatusOK || !bytes.Equal(c.body, next) {
		t.Error("the cookie written by ?ui=next did not switch to the next entry")
	}

	// 跳转时别的查询参数留着
	got = uiGet(t, base, "GET", "/?a=1&ui=legacy&b=2", "", "")
	if got.status != http.StatusFound || got.header.Get("Location") != "/?a=1&b=2" || !strings.Contains(got.header.Get("Set-Cookie"), "cngp_ui=legacy") {
		t.Errorf("GET /?a=1&ui=legacy&b=2 = %d, Location %q, Set-Cookie %q; want 302 to /?a=1&b=2 with cngp_ui=legacy", got.status, got.header.Get("Location"), got.header.Get("Set-Cookie"))
	}
	if got := uiGet(t, base, "GET", "/s/ABCD2345?ui=next", "", ""); got.status != http.StatusFound || got.header.Get("Location") != "/s/ABCD2345" {
		t.Errorf("GET /s/ABCD2345?ui=next = %d, Location %q; want 302 to /s/ABCD2345", got.status, got.header.Get("Location"))
	}
	// 不认识的值当没看见：不跳转，也不写 Cookie
	if got := uiGet(t, base, "GET", "/?ui=bogus", "", ""); got.status != http.StatusOK || got.header.Get("Set-Cookie") != "" || !bytes.Equal(got.body, legacy) {
		t.Errorf("GET /?ui=bogus = %d, Set-Cookie %q; want the legacy entry with no redirect", got.status, got.header.Get("Set-Cookie"))
	}
	// 只对页面的 GET 起作用
	if got := uiGet(t, base, "POST", "/?ui=next", "", ""); got.status == http.StatusFound || got.header.Get("Set-Cookie") != "" {
		t.Errorf("POST /?ui=next = %d, Set-Cookie %q; want no redirect and no cookie", got.status, got.header.Get("Set-Cookie"))
	}
	// Cookie 里是不认识的值：回到启动参数选的那套
	if got := uiGet(t, base, "GET", "/", "bogus", ""); !bytes.Equal(got.body, legacy) {
		t.Error("an unknown cngp_ui cookie must fall back to the -ui default")
	}
	// 新界面打开以后才有 /next/；切回旧界面它又不见了
	if got := uiGet(t, base, "GET", "/next/sw.js", "next", ""); got.status != http.StatusOK {
		t.Errorf("GET /next/sw.js with cngp_ui=next = %d, want 200", got.status)
	}
	if got := uiGet(t, base, "GET", "/next/sw.js", "legacy", ""); got.status != http.StatusNotFound {
		t.Errorf("GET /next/sw.js with cngp_ui=legacy = %d, want 404", got.status)
	}

	// -ui=next 时同一个开关往回切
	base = newUITestServer(t, uiNext, true)
	if got := uiGet(t, base, "GET", "/?ui=legacy", "", ""); got.status != http.StatusFound || !strings.Contains(got.header.Get("Set-Cookie"), "cngp_ui=legacy") {
		t.Errorf("on a -ui=next server GET /?ui=legacy = %d, Set-Cookie %q; want 302 with cngp_ui=legacy", got.status, got.header.Get("Set-Cookie"))
	}
	if got := uiGet(t, base, "GET", "/s/ABCD2345", "legacy", ""); got.status != http.StatusOK || !bytes.Equal(got.body, legacy) {
		t.Error("cngp_ui=legacy did not switch a -ui=next server back to the legacy entry")
	}

	// 皮肤不吃这一套：不写 Cookie，照常出皮肤
	if got := uiGet(t, base, "GET", "/?_site=play&ui=next", "", ""); got.status != http.StatusOK || got.header.Get("Set-Cookie") != "" || !bytes.Equal(got.body, mustReadSite(t, "sites/play/index.html")) {
		t.Errorf("GET /?_site=play&ui=next = %d, Set-Cookie %q; want the play skin and no cookie", got.status, got.header.Get("Set-Cookie"))
	}
}

func mustReadSite(t *testing.T, name string) []byte {
	t.Helper()
	b, err := fs.ReadFile(siteFiles, name)
	if err != nil {
		t.Fatalf("read embedded %s: %v", name, err)
	}
	return b
}
