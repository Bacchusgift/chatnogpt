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

// ---- 后台管理（web/admin/）：同一条防漂移、同一套出文件的规矩 ----
//
// 产物入库是为了只装 Go 也能 go build，代价是可能忘记重新构建——和 web/next 一模一样的问题，用一模一样的两条测试防。

var (
	webAdminSourceFiles = []string{"index.html", "package.json", "package-lock.json", "tsconfig.json", "vite.config.ts", "scripts/build-admin.mjs"}
	webAdminSourceDirs  = []string{"src"}
)

const (
	webAdminSrcDir   = "web-admin"
	webAdminManifest = "web/admin/_build-manifest.json"
)

// TestWebAdminBuildUpToDate 和 TestWebNextBuildUpToDate 是同一套检查，换了个目录：源码改了要重新
// cd web-admin && npm run build:web（主站的 build:web 也会顺手构建它），web/admin/ 要整个一起提交。
func TestWebAdminBuildUpToDate(t *testing.T) {
	raw, err := os.ReadFile(webAdminManifest)
	if err != nil {
		t.Fatalf("%v\n读不到 web/admin/ 的构建清单：在 web-admin 里跑 npm run build:web 重新生成产物", err)
	}
	var build webNextBuild
	if err := json.Unmarshal(raw, &build); err != nil {
		t.Fatalf("parse %s: %v", webAdminManifest, err)
	}

	t.Run("sources", func(t *testing.T) {
		got := frontendSourceHashes(t, webAdminSrcDir, webAdminSourceFiles, webAdminSourceDirs)
		var drift []string
		for p, sum := range got {
			if build.Sources[p] != sum {
				drift = append(drift, p+"：和构建清单里记的不一样（清单里没有也算）")
			}
		}
		for p := range build.Sources {
			if _, ok := got[p]; !ok {
				drift = append(drift, p+"：清单里有，源码里已经没有")
			}
		}
		if len(drift) > 0 {
			t.Fatalf("web-admin 的源码和 web/admin/ 的构建对不上（%d 处）：\n  %s\n"+
				"改了参与构建的源码要重新构建：cd web-admin && npm run build:web，再把 web/admin/ 一起提交。",
				len(drift), strings.Join(drift, "\n  "))
		}
	})

	t.Run("output", func(t *testing.T) {
		seen := make(map[string]bool, len(build.Files))
		var drift []string
		err := fs.WalkDir(webTree, "admin", func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				return nil
			}
			name := strings.TrimPrefix(p, "admin/")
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
			t.Fatalf("walk web/admin: %v", err)
		}
		for name := range build.Files {
			if !seen[name] {
				drift = append(drift, name+"：构建清单里有，产物里没有（没提交全？）")
			}
		}
		sort.Strings(drift)
		if len(drift) > 0 {
			t.Fatalf("web/admin/ 里的文件和构建清单对不上（%d 处）：\n  %s\n"+
				"把构建生成的 web/admin/ 整个目录一起提交（预压缩的 .gz / .br 也在内）。",
				len(drift), strings.Join(drift, "\n  "))
		}
	})
}

// frontendSourceHashes 是 webNextSourceHashes 的通用版：换目录、换名单。
func frontendSourceHashes(t *testing.T, srcDir string, sourceFiles, sourceDirs []string) map[string]string {
	t.Helper()
	paths := append([]string{}, sourceFiles...)
	for _, dir := range sourceDirs {
		err := filepath.WalkDir(filepath.Join(srcDir, filepath.FromSlash(dir)), func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() || webNextJunkName(d.Name()) {
				return nil
			}
			rel, err := filepath.Rel(srcDir, p)
			if err != nil {
				return err
			}
			paths = append(paths, filepath.ToSlash(rel))
			return nil
		})
		if err != nil {
			t.Fatalf("%v\n读不到 %s 的源码目录：它要和 Go 代码在同一个仓库里", err, srcDir)
		}
	}
	hashes := make(map[string]string, len(paths))
	for _, p := range paths {
		b, err := os.ReadFile(filepath.Join(srcDir, filepath.FromSlash(p)))
		if err != nil {
			t.Fatalf("%v\n%s 的源码不完整", err, srcDir)
		}
		sum := sha256.Sum256(bytes.ReplaceAll(b, []byte("\r\n"), []byte("\n")))
		hashes[p] = hex.EncodeToString(sum[:])
	}
	return hashes
}

// TestAdminUIIsServed 后台在 /admin/ 下：入口页 no-cache、带哈希的资源长缓存、预压缩副本按 Accept-Encoding 发、
// 没有的文件 404（后台用 hash 路由，不存在要回退到入口页的子路径）、/api/admin/ 不会被页面路由抢走。
func TestAdminUIIsServed(t *testing.T) {
	quietLogs(t)
	registerMimeTypes()
	base := newUITestServer(t)
	entry := mustReadWeb(t, "admin/index.html")

	// /admin 和 /admin/index.html 都进入口页（301 到 /admin/）
	for _, path := range []string{"/admin", "/admin/index.html"} {
		got := uiGet(t, base, "GET", path, "")
		if got.status != http.StatusMovedPermanently || got.header.Get("Location") != "/admin/" {
			t.Errorf("GET %s = %d, Location %q; want 301 to /admin/", path, got.status, got.header.Get("Location"))
		}
	}
	got := uiGet(t, base, "GET", "/admin/", "")
	if got.status != http.StatusOK || got.header.Get("Cache-Control") != "no-cache" || !bytes.Equal(got.body, entry) {
		t.Fatalf("GET /admin/ = %d, Cache-Control %q; want the admin entry page with no-cache", got.status, got.header.Get("Cache-Control"))
	}

	// 入口页引用的每个资源都在，而且带哈希的是长缓存
	for _, m := range regexp.MustCompile(`\b(?:src|href)="(/admin/[^"?]*)"`).FindAllSubmatch(entry, -1) {
		ref := string(m[1])
		name := "admin/" + strings.TrimPrefix(ref, "/admin/")
		if !nextFileExists(name) {
			t.Errorf("后台入口页引用了内嵌文件里没有的 %s", ref)
			continue
		}
		want := "no-cache"
		if strings.HasPrefix(ref, "/admin/assets/") {
			want = nextAssetsCache
		}
		if got := uiGet(t, base, "GET", ref, ""); got.status != http.StatusOK || got.header.Get("Cache-Control") != want {
			t.Errorf("GET %s = %d, Cache-Control %q; want 200 with %s", ref, got.status, got.header.Get("Cache-Control"), want)
		}
	}
	// 预压缩：要 br 就发 br
	jsRef := regexp.MustCompile(`/admin/assets/[A-Za-z0-9_.-]+\.js`).FindString(string(entry))
	if jsRef != "" {
		want := mustReadWeb(t, strings.TrimPrefix(jsRef, "/")+".br")
		got := uiGet(t, base, "GET", jsRef, "br")
		if got.status != http.StatusOK || got.header.Get("Content-Encoding") != "br" || !bytes.Equal(got.body, want) {
			t.Errorf("GET %s with br = %d, %d bytes; want the .br copy as is (%d bytes)", jsRef, got.status, len(got.body), len(want))
		}
	}
	// 没有的文件 404，预压缩副本不单独对外
	for _, path := range []string{"/admin/assets/none-abc.js", "/admin/no-such.js", "/admin/sw.js.gz"} {
		if got := uiGet(t, base, "GET", path, ""); got.status != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", path, got.status)
		}
	}

	// /api/admin/… 是接口：没有令牌是 401，不是入口页
	for _, path := range []string{"/api/admin/overview", "/api/admin/users", "/api/admin/no-such-thing"} {
		if got := uiGet(t, base, "GET", path, ""); got.status != http.StatusUnauthorized && got.status != http.StatusNotFound {
			t.Errorf("GET %s = %d; want 401 (known) or 404 (unknown), not a page", path, got.status)
		}
	}
	// 别的前缀不受影响：主站入口照旧
	if got := uiGet(t, base, "GET", "/", ""); got.status != http.StatusOK || !bytes.Equal(got.body, mustReadWeb(t, "next/index.html")) {
		t.Error("GET / 应当照旧出新界面的入口页")
	}
}

// ---- 主站：入口、缓存头、预压缩；旧 Service Worker 的清理；manifest ----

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

// newUITestServer starts the app on a throwaway file store and returns its base URL.
func newUITestServer(t *testing.T) string {
	t.Helper()
	st, err := OpenFileStore(t.TempDir())
	if err != nil {
		t.Fatalf("open file store: %v", err)
	}
	srv := newServerWithLLM(st, nil)
	ts := httptest.NewServer(buildMux(srv))
	t.Cleanup(ts.Close)
	return ts.URL
}

// uiGet sends a request that does not follow redirects and returns the whole response.
func uiGet(t *testing.T, base, method, path, acceptEncoding string) uiResponse {
	t.Helper()
	return uiGetAs(t, base, "", method, path, acceptEncoding)
}

// uiGetAs 是 uiGet，另外可以换一个 Host（皮肤按主机名选）。
func uiGetAs(t *testing.T, base, host, method, path, acceptEncoding string) uiResponse {
	t.Helper()
	req, err := http.NewRequest(method, base+path, nil)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	if host != "" {
		req.Host = host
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

// 主站只有一套界面：根路径直接就是它，没有开关了。
func TestMainSiteIsTheOnlyUI(t *testing.T) {
	quietLogs(t)
	registerMimeTypes()
	base := newUITestServer(t)
	entry := mustReadWeb(t, "next/index.html")

	// 每个入口地址出的都是入口页，而且不缓存；/index.html 和 /next/index.html 照旧 301 到所在的目录
	for _, path := range []string{"/", "/next/", "/s/ABCD2345"} {
		got := uiGet(t, base, "GET", path, "")
		if got.status != http.StatusOK || got.header.Get("Cache-Control") != "no-cache" || got.header.Get("Content-Type") != "text/html; charset=utf-8" || !bytes.Equal(got.body, entry) {
			t.Errorf("GET %s = %d, Cache-Control %q, Content-Type %q; want the entry page with no-cache", path, got.status, got.header.Get("Cache-Control"), got.header.Get("Content-Type"))
		}
	}
	for _, path := range []string{"/index.html", "/next/index.html"} {
		if got := uiGet(t, base, "GET", path, ""); got.status != http.StatusMovedPermanently || got.header.Get("Location") != "./" {
			t.Errorf("GET %s = %d, Location %q; want 301 to ./", path, got.status, got.header.Get("Location"))
		}
	}

	// 入口页引用的资源全部 200：带哈希的应用资源长缓存，其余 no-cache
	for _, m := range regexp.MustCompile(`\b(?:src|href)="(/[^"?]*)"`).FindAllSubmatch(entry, -1) {
		want := "no-cache"
		if strings.HasPrefix(string(m[1]), "/next/assets/") {
			want = nextAssetsCache
		}
		got := uiGet(t, base, "GET", string(m[1]), "")
		if got.status != http.StatusOK || got.header.Get("Cache-Control") != want {
			t.Errorf("GET %s = %d, Cache-Control %q; want 200 with Cache-Control: %s", m[1], got.status, got.header.Get("Cache-Control"), want)
		}
	}
	font := assetURL(t, strings.TrimPrefix(assetURL(t, "next/index.html", ".css"), "/"), ".woff2")
	if got := uiGet(t, base, "GET", font, ""); got.status != http.StatusOK || got.header.Get("Cache-Control") != nextAssetsCache || got.header.Get("Content-Type") != "font/woff2" {
		t.Errorf("GET %s = %d, Cache-Control %q, Content-Type %q; want 200, immutable, font/woff2", font, got.status, got.header.Get("Cache-Control"), got.header.Get("Content-Type"))
	}

	// Service Worker 不缓存，并且允许接管整个站点
	sw := uiGet(t, base, "GET", "/next/sw.js", "")
	if sw.status != http.StatusOK || sw.header.Get("Cache-Control") != "no-cache" || sw.header.Get("Service-Worker-Allowed") != "/" {
		t.Errorf("GET /next/sw.js = %d, Cache-Control %q, Service-Worker-Allowed %q; want 200, no-cache, /", sw.status, sw.header.Get("Cache-Control"), sw.header.Get("Service-Worker-Allowed"))
	}

	// 图标和 manifest 在 web/ 根下
	for _, path := range []string{"/icons/icon.svg", "/manifest.json"} {
		got := uiGet(t, base, "GET", path, "")
		if got.status != http.StatusOK || got.header.Get("Cache-Control") != "no-cache" || !bytes.Equal(got.body, mustReadWeb(t, strings.TrimPrefix(path, "/"))) {
			t.Errorf("GET %s = %d, Cache-Control %q; want 200 with no-cache", path, got.status, got.header.Get("Cache-Control"))
		}
	}

	// 找不到就是 404：带哈希的资源不回 index.html，预压缩的副本不单独对外，旧界面的文件已经没有了
	js := assetURL(t, "next/index.html", ".js")
	for _, path := range []string{"/next/assets/none-abc.js", "/other/unknown", js + ".gz", "/next/sw.js.br", "/next/none.js.gz", "/app.js", "/app.js?v=2.6.1", "/style.css"} {
		if got := uiGet(t, base, "GET", path, "br, gzip"); got.status != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", path, got.status)
		}
	}

	// 以前切换界面用的那个查询参数不再起作用：不跳转、不写 Cookie，照常是入口页。
	// （参数不在这里直接写全：仓库里已经搜不到它，说明没有代码认它了）
	oldSwitch := "ui=leg" + "acy"
	for _, path := range []string{"/?" + oldSwitch, "/?a=1&" + oldSwitch + "&b=2"} {
		got := uiGet(t, base, "GET", path, "")
		if got.status != http.StatusOK || got.header.Get("Set-Cookie") != "" || !bytes.Equal(got.body, entry) {
			t.Errorf("GET %s = %d, Set-Cookie %q; want the entry page, no redirect, no cookie", path, got.status, got.header.Get("Set-Cookie"))
		}
	}

	// ?_site= 调试入口有意只换入口页，这一点保持现状。
	// 皮肤是按主机名出的（frontendForRequest 先认主机名），入口页里写的又是根路径（/style.css、/app.js），不带这个参数，
	// 所以带 ?_site= 打开时它引用的那几个文件在主站上是 404（TestLegacyUIFilesAreGone 盯着这个），页面加载不完整。
	// 要补上，得按 Referer 或者路径前缀去认皮肤，那就动到了五套皮肤的出法，收益只是本地调试方便一点——不值得。
	// 本地要看皮肤：用主机名（sites.example.json 里那几个域名，或者在 hosts 里指到本机），见 TestSiteSkinsAreServedWhole。
	for _, site := range []string{"play", "mall", "news", "work", "dev"} {
		if got := uiGet(t, base, "GET", "/?_site="+site, ""); got.status != http.StatusOK || !bytes.Equal(got.body, mustReadSite(t, "sites/"+site+"/index.html")) {
			t.Errorf("GET /?_site=%s did not serve the %s skin", site, site)
		}
	}
}

// 五套皮肤按主机名出，和主站共用后端：入口页和它引用的每个文件都来自皮肤自己的目录，和仓库里的文件一个字节不差。
// 旧界面下线动的是主站的路由，这里盯着皮肤没有被牵连。
func TestSiteSkinsAreServedWhole(t *testing.T) {
	quietLogs(t)
	registerMimeTypes()
	base := newUITestServer(t)
	for _, site := range []string{"play", "mall", "news", "work", "dev"} {
		host := site + ".example.com"
		index := mustReadSite(t, "sites/"+site+"/index.html")
		files := []string{"style.css", "app.js"}
		for _, m := range regexp.MustCompile(`\b(?:src|href)="(/[^"?]*)"`).FindAllSubmatch(index, -1) {
			if name := strings.TrimPrefix(string(m[1]), "/"); name != "" {
				files = append(files, name)
			}
		}
		// 入口页按根路径出
		if got := uiGetAs(t, base, host, "GET", "/", ""); got.status != http.StatusOK || got.header.Get("Cache-Control") != "no-cache" || !bytes.Equal(got.body, index) {
			t.Errorf("GET http://%s/ = %d, Cache-Control %q; want the skin's index.html with no-cache", host, got.status, got.header.Get("Cache-Control"))
		}
		for _, name := range files {
			got := uiGetAs(t, base, host, "GET", "/"+name, "")
			if got.status != http.StatusOK || !bytes.Equal(got.body, mustReadSite(t, "sites/"+site+"/"+name)) {
				t.Errorf("GET http://%s/%s = %d, %d bytes; want the skin's own file", host, name, got.status, len(got.body))
			}
		}
	}
}

// 旧界面自己的文件不再内嵌在程序里。
func TestLegacyUIFilesAreGone(t *testing.T) {
	for _, name := range []string{"app.js", "index.html", "style.css"} {
		if _, err := fs.Stat(webTree, name); err == nil {
			t.Errorf("web/%s is still embedded: the old UI was removed", name)
		}
	}
}

// 旧界面的 Service Worker 以前就在 /sw.js。装过它（装成 PWA）的浏览器还会到这个地址来取新版本，
// 所以这里留一份只做清理的最后一版：清掉旧界面写下的缓存、注销自己、放开对页面的管辖，不接管任何请求。
// 真实浏览器里的那一遍（先装上旧的和它的缓存，再打开站点）在 web-next 的验收脚本里。
func TestLegacyServiceWorkerIsCleanupOnly(t *testing.T) {
	quietLogs(t)
	registerMimeTypes()
	base := newUITestServer(t)
	got := uiGet(t, base, "GET", "/sw.js", "")
	if got.status != http.StatusOK || got.header.Get("Cache-Control") != "no-cache" || !strings.HasPrefix(got.header.Get("Content-Type"), "text/javascript") {
		t.Errorf("GET /sw.js = %d, Cache-Control %q, Content-Type %q; want 200, no-cache, text/javascript", got.status, got.header.Get("Cache-Control"), got.header.Get("Content-Type"))
	}
	// 发出去的就是仓库里的那一份
	if !bytes.Equal(got.body, mustReadWeb(t, "sw.js")) {
		t.Error("GET /sw.js did not serve web/sw.js as is")
	}
	// 只看代码：注释里为了说清「不做什么」，会提到那些词
	code := regexp.MustCompile(`//[^\n]*`).ReplaceAllString(string(got.body), "")
	// 要做的：认得旧界面的两个缓存前缀，删掉它们，然后注销自己
	for _, want := range []string{"cngp-shell-", "cngp-asset-", "caches.delete", "unregister(", "skipWaiting"} {
		if !strings.Contains(code, want) {
			t.Errorf("web/sw.js must contain %q: it has to drop the old UI's caches and then unregister itself", want)
		}
	}
	// 不做的：不接管请求（没有 fetch 处理，也不取任何东西），不打开也不写入缓存，不认领页面，不碰新界面的缓存
	for _, banned := range []string{"fetch", "cngp-next-", "caches.open", ".put(", "clients.claim"} {
		if strings.Contains(code, banned) {
			t.Errorf("web/sw.js must not contain %q: the cleanup version serves nothing, stores nothing, claims no page and leaves the new UI's caches alone", banned)
		}
	}
}

// 有的浏览器是新界面的 Service Worker 先顶替了旧的那一个，不会再回来取 /sw.js：旧界面留下的缓存由它在激活时顺手清掉。
func TestNextServiceWorkerDropsLegacyCaches(t *testing.T) {
	sw := string(mustReadWeb(t, "next/sw.js"))
	for _, want := range []string{"cngp-shell-", "cngp-asset-", "caches.delete", "cngp-next-"} {
		if !strings.Contains(sw, want) {
			t.Errorf("web/next/sw.js must contain %q: on activate it drops the old UI's caches and keeps only its own", want)
		}
	}
}

// web/manifest.json 谁都能读到：说明文字不能把站点说破。web-next/public 里的那一份要和它一样（产物共用根下的这一份）。
func TestManifestIsNeutralAndShared(t *testing.T) {
	m := mustReadWeb(t, "manifest.json")
	for _, banned := range []string{"真人", "伪装"} {
		if bytes.Contains(m, []byte(banned)) {
			t.Errorf("web/manifest.json still says %q: the file is public and must not give the site away", banned)
		}
	}
	var doc struct {
		Description string `json:"description"`
	}
	if err := json.Unmarshal(m, &doc); err != nil || strings.TrimSpace(doc.Description) == "" {
		t.Errorf("web/manifest.json has no description (%v)", err)
	}
	other, err := os.ReadFile(filepath.Join("web-next", "public", "manifest.json"))
	if err != nil {
		t.Fatalf("read web-next/public/manifest.json: %v", err)
	}
	if !bytes.Equal(m, other) {
		t.Error("web/manifest.json and web-next/public/manifest.json differ; keep them the same (the build serves the one in web/)")
	}
}

func TestNextPrecompressed(t *testing.T) {
	quietLogs(t)
	registerMimeTypes()
	base := newUITestServer(t)

	// 不认识的一律按不压缩发；要 br 就发 br（更小）；明说不要的（q=0）不给
	cases := []struct{ acceptEncoding, enc string }{
		{"", ""},
		{"identity", ""},
		{"compress, identity", ""},
		{"deflate", ""},
		{"gzip", "gzip"},
		{"br", "br"},
		{"gzip, deflate, br, zstd", "br"},
		{"br;q=0, gzip;q=1", "gzip"},
		{"BR", "br"},
		{" gzip;q=0.5 ", "gzip"},
		{"*", "br"},
		{"*;q=0", ""},
		{"br, *;q=0", "br"},
	}
	suffix := map[string]string{"": "", "br": ".br", "gzip": ".gz"}
	files := []struct{ path, name, contentType string }{
		{"/", "next/index.html", "text/html; charset=utf-8"},
		{assetURL(t, "next/index.html", ".js"), strings.TrimPrefix(assetURL(t, "next/index.html", ".js"), "/"), "text/javascript; charset=utf-8"},
	}
	for _, c := range cases {
		for _, f := range files {
			want := mustReadWeb(t, f.name+suffix[c.enc])
			got := uiGet(t, base, "GET", f.path, c.acceptEncoding)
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
	zr, err := gzip.NewReader(bytes.NewReader(uiGet(t, base, "GET", js.path, "gzip").body))
	if err != nil {
		t.Fatalf("the .gz served for %s is not gzip: %v", js.path, err)
	}
	if plain, err := io.ReadAll(zr); err != nil || !bytes.Equal(plain, mustReadWeb(t, js.name)) {
		t.Errorf("the .gz served for %s does not decode to the file itself (err %v)", js.path, err)
	}

	// 字体本来就不压缩：没有 Content-Encoding，也不需要 Vary
	font := assetURL(t, strings.TrimPrefix(assetURL(t, "next/index.html", ".css"), "/"), ".woff2")
	if got := uiGet(t, base, "GET", font, "br, gzip"); got.status != http.StatusOK || got.header.Get("Content-Encoding") != "" || got.header.Get("Vary") != "" || !bytes.Equal(got.body, mustReadWeb(t, strings.TrimPrefix(font, "/"))) {
		t.Errorf("GET %s = %d, Content-Encoding %q, Vary %q, %d bytes; want the woff2 as is", font, got.status, got.header.Get("Content-Encoding"), got.header.Get("Vary"), len(got.body))
	}

	// HEAD 报的长度是压缩后的
	br := mustReadWeb(t, "next/index.html.br")
	if got := uiGet(t, base, "HEAD", "/", "br"); got.status != http.StatusOK || got.header.Get("Content-Length") != strconv.Itoa(len(br)) || len(got.body) != 0 {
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

func mustReadSite(t *testing.T, name string) []byte {
	t.Helper()
	b, err := fs.ReadFile(siteFiles, name)
	if err != nil {
		t.Fatalf("read embedded %s: %v", name, err)
	}
	return b
}
