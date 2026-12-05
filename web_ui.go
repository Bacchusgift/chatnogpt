package main

// 主站有两套界面。旧界面是 web/ 根下手写的 index.html、app.js、style.css；新界面是 web-next/ 构建出来的
// web/next/（React，产物入库，见 web-next/scripts/build-web.mjs）。启动参数 -ui=legacy|next 选一套，
// 默认 legacy，对外行为和只有旧界面时完全一样。-ui-preview 打开以后，还可以用 ?ui=next / ?ui=legacy
// 写一个 Cookie 临时切换，方便对比和验收。五套皮肤（sites/）不走这里。

import (
	"io"
	"io/fs"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"
)

const (
	uiLegacy     = "legacy"
	uiNext       = "next"
	uiCookieName = "cngp_ui" // 只在 -ui-preview 打开时读写

	// web/next/assets/ 下的文件名带内容哈希，可以缓存一年；其余（入口页、sw.js、图标）仍然 no-cache
	nextAssetsCache = "public, max-age=31536000, immutable"
)

// webTree 是前端眼里的 web/：路径不带 "web/" 前缀（"index.html"、"next/assets/index-abc.js"）。
var webTree, _ = fs.Sub(webFiles, "web")

// serveFrontend 处理没有被更具体的路由接走的 / 下的请求：一套皮肤，或者按 -ui 选好界面的主站。
func (s *server) serveFrontend(w http.ResponseWriter, r *http.Request) {
	fe, mainSite := frontendForRequest(r)
	if !mainSite {
		serveStatic(w, r, fe)
		return
	}
	s.serveWeb(w, r)
}

// serveStatic 是前端一直以来的服务方式：/s/<code> 是分享链接的入口，出这个前端的 index.html
// （由 app.js 执行加入流程，所以分享链接长得和 ChatGPT 的一模一样）；其余文件直接从 fe 出，Cache-Control: no-cache。
func serveStatic(w http.ResponseWriter, r *http.Request, fe fs.FS) {
	if strings.HasPrefix(r.URL.Path, "/s/") {
		serveIndex(w, r, fe)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.FileServer(http.FS(fe)).ServeHTTP(w, r)
}

// uiForRequest 回答这个请求该由主站的哪套界面出：启动参数选的那套，或者 -ui-preview 打开时 ?ui= 写进 Cookie 的那套。
func (s *server) uiForRequest(r *http.Request) string {
	if s.uiPreview {
		if c, err := r.Cookie(uiCookieName); err == nil {
			if c.Value == uiNext {
				return uiNext
			}
			if c.Value == uiLegacy {
				return uiLegacy
			}
		}
	}
	if s.ui == uiNext {
		return uiNext
	}
	return uiLegacy
}

// switchUIParam 处理 ?ui=next / ?ui=legacy：-ui-preview 打开时把选择写进 Cookie，再跳到去掉这个参数的同一个地址，
// 这样地址栏和 Service Worker 的外壳缓存里只有干净的地址。返回是否已经由它答复了这个请求。
func (s *server) switchUIParam(w http.ResponseWriter, r *http.Request) bool {
	if !s.uiPreview || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		return false
	}
	v := r.URL.Query().Get("ui")
	if v != uiLegacy && v != uiNext {
		return false
	}
	http.SetCookie(w, &http.Cookie{
		Name:     uiCookieName,
		Value:    v,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   30 * 24 * 60 * 60,
	})
	q := r.URL.Query()
	q.Del("ui")
	u := *r.URL
	u.RawQuery = q.Encode()
	http.Redirect(w, r, u.RequestURI(), http.StatusFound)
	return true
}

// nextEntry 判断 p 是不是会打开新界面入口页的地址。（/index.html 和 /next/index.html 留给文件服务，
// 它一直的做法是 301 到所在的目录。）
func nextEntry(p string) bool {
	return p == "/" || p == "/next/" || strings.HasPrefix(p, "/s/")
}

func (s *server) serveWeb(w http.ResponseWriter, r *http.Request) {
	if s.switchUIParam(w, r) {
		return
	}
	p := path.Clean("/" + r.URL.Path)
	if s.uiForRequest(r) != uiNext {
		// 旧界面：和引入新界面之前一样，web/next/ 这时不对外（和不存在一样是 404）。
		if p == "/next" || strings.HasPrefix(p, "/next/") {
			w.Header().Set("Cache-Control", "no-cache")
			http.NotFound(w, r)
			return
		}
		serveStatic(w, r, webTree)
		return
	}
	switch {
	case nextEntry(r.URL.Path):
		serveNextFile(w, r, "next/index.html")
	case strings.HasPrefix(p, "/next/") && p != "/next/index.html":
		serveNextFile(w, r, "next/"+strings.TrimPrefix(p, "/next/"))
	default:
		// 图标、manifest.json 在 web/ 根下，和旧界面共用，照常
		serveStatic(w, r, webTree)
	}
}

// serveNextFile 发 web/next 里的一个文件。name 相对 web/，而且已经是干净的路径（"next/assets/index-abc.js"）。
func serveNextFile(w http.ResponseWriter, r *http.Request, name string) {
	h := w.Header()
	if strings.HasSuffix(name, ".br") || strings.HasSuffix(name, ".gz") {
		http.NotFound(w, r) // 预压缩的副本只按 Accept-Encoding 发，不单独对外
		return
	}
	if !nextFileExists(name) {
		http.NotFound(w, r)
		return
	}

	if strings.HasPrefix(name, "next/assets/") {
		h.Set("Cache-Control", nextAssetsCache)
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	if name == "next/sw.js" {
		// sw.js 在 /next/ 下，但要接管整个站点（页面在 / 下）；没有这个头，浏览器只许它的作用域是 /next/
		h.Set("Service-Worker-Allowed", "/")
	}

	// 预压缩：构建时给文本类文件生成了 .br / .gz，Accept-Encoding 要哪个就发哪个副本（br 更小，优先）。
	hasBr, hasGz := nextFileExists(name+".br"), nextFileExists(name+".gz")
	send, enc := name, ""
	switch {
	case hasBr && acceptsEncoding(r, "br"):
		send, enc = name+".br", "br"
	case hasGz && acceptsEncoding(r, "gzip"):
		send, enc = name+".gz", "gzip"
	}
	if hasBr || hasGz {
		// 有预压缩副本的文件，不压缩的那次也带 Vary：否则中间缓存会把不压缩的版本发给所有人
		h.Set("Vary", "Accept-Encoding")
	}

	f, err := webTree.Open(send)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	if enc != "" {
		h.Set("Content-Encoding", enc)
	}

	rs, ok := f.(io.ReadSeeker)
	if !ok {
		http.NotFound(w, r)
		return
	}
	if r.Header.Get("Range") == "" {
		// ServeContent 在设了 Content-Encoding 时不写 Content-Length（它不知道内容有没有被改过）；
		// 这里发的就是文件的原始字节，长度自己写上。
		if n, err := rs.Seek(0, io.SeekEnd); err == nil {
			h.Set("Content-Length", strconv.FormatInt(n, 10))
		}
	}
	http.ServeContent(w, r, path.Base(name), time.Time{}, rs)
}

func nextFileExists(name string) bool {
	_, err := fs.Stat(webTree, name)
	return err == nil
}

// acceptsEncoding 判断 r 的 Accept-Encoding 收不收 enc（"br"、"gzip"）。没带这个头就是只收不压缩的。
func acceptsEncoding(r *http.Request, enc string) bool {
	wildcard := -1.0 // 没写通配符就按不接受算
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		tok, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		q := 1.0
		for _, p := range strings.Split(params, ";") {
			if k, v, ok := strings.Cut(strings.TrimSpace(p), "="); ok && k == "q" {
				if f, err := strconv.ParseFloat(v, 64); err == nil {
					q = f
				}
			}
		}
		switch strings.ToLower(strings.TrimSpace(tok)) {
		case enc:
			return q > 0
		case "*":
			wildcard = q
		}
	}
	return wildcard > 0
}
