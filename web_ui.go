package main

// 主站的前端只有一套：web-next/ 构建出来的 web/next/（React，产物入库，见 web-next/scripts/build-web.mjs）。
// 入口页在根路径下，带哈希的资源挂在 /next/assets/ 下。图标和 manifest.json 留在 web/ 根下。
// /sw.js 是以前旧界面的 Service Worker 的地址：现在那里放的是只做清理的最后一版（见 web/sw.js）。
// 五套皮肤（sites/）不走这里：各出自己的 index.html 和文件，和主站共用后端。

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
	// web/next/assets/（和 web/admin/assets/）下的文件名带内容哈希，可以缓存一年；其余（入口页、sw.js、图标）仍然 no-cache
	nextAssetsCache = "public, max-age=31536000, immutable"
)

// webTree 是前端眼里的 web/：路径不带 "web/" 前缀（"icons/icon.svg"、"next/assets/index-abc.js"）。
var webTree, _ = fs.Sub(webFiles, "web")

// serveFrontend 处理没有被更具体的路由接走的 / 下的请求：一套皮肤，或者主站。
func (s *server) serveFrontend(w http.ResponseWriter, r *http.Request) {
	fe, mainSite := frontendForRequest(r)
	if !mainSite {
		serveStatic(w, r, fe)
		return
	}
	p := path.Clean("/" + r.URL.Path)
	switch {
	case isMainEntry(r.URL.Path):
		// 入口：根路径、/next/、分享链接 /s/<code>。出的都是新界面的入口页
		serveNextFile(w, r, "next/index.html")
	case r.URL.Path == "/index.html" || r.URL.Path == "/next/index.html":
		// 入口页不按文件名对外：一直的做法是 301 到所在的目录（查询参数带上）
		to := "./"
		if q := r.URL.RawQuery; q != "" {
			to += "?" + q
		}
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Location", to)
		w.WriteHeader(http.StatusMovedPermanently)
	case strings.HasPrefix(p, "/next/"):
		serveNextFile(w, r, "next/"+strings.TrimPrefix(p, "/next/"))
	case r.URL.Path == "/admin/":
		// 后台管理（v2.9.0）：入口页。注意不能用 path.Clean 过的 p 判（"/admin/" 会被清成 "/admin"）
		serveAdminFile(w, r, "admin/index.html")
	case r.URL.Path == "/admin" || r.URL.Path == "/admin/index.html":
		// 入口页不按文件名对外：301 到所在的目录（查询参数带上，和主站一个做法）
		to := "/admin/"
		if q := r.URL.RawQuery; q != "" {
			to += "?" + q
		}
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Location", to)
		w.WriteHeader(http.StatusMovedPermanently)
	case strings.HasPrefix(p, "/admin/"):
		serveAdminFile(w, r, "admin/"+strings.TrimPrefix(p, "/admin/"))
	default:
		// 图标、manifest.json、/sw.js 在 web/ 根下
		w.Header().Set("Cache-Control", "no-cache")
		http.FileServer(http.FS(webTree)).ServeHTTP(w, r)
	}
}

// serveStatic 是皮肤一直以来的服务方式：/s/<code> 是分享链接的入口，出这个前端的 index.html；
// 其余文件直接从 fe 出，Cache-Control: no-cache。
func serveStatic(w http.ResponseWriter, r *http.Request, fe fs.FS) {
	if strings.HasPrefix(r.URL.Path, "/s/") {
		serveIndex(w, r, fe)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.FileServer(http.FS(fe)).ServeHTTP(w, r)
}

// isMainEntry 判断这个地址是不是主站入口页的地址。
func isMainEntry(p string) bool {
	return p == "/" || p == "/next/" || strings.HasPrefix(p, "/s/")
}

// serveNextFile 发 web/next 里的一个文件。name 相对 web/，而且已经是干净的路径（"next/assets/index-abc.js"）。
func serveNextFile(w http.ResponseWriter, r *http.Request, name string) {
	if name == "next/sw.js" {
		// sw.js 在 /next/ 下，但要接管整个站点（页面在 / 下）；没有这个头，浏览器只许它的作用域是 /next/
		w.Header().Set("Service-Worker-Allowed", "/")
	}
	serveEmbeddedFile(w, r, "next", name)
}

// serveAdminFile 发 web/admin 里的一个文件（后台管理，v2.9.0）。name 相对 web/（"admin/index.html"）。
// 没有的文件就是 404：后台用的是 hash 路由，不会出现要回退到入口页的子路径。
func serveAdminFile(w http.ResponseWriter, r *http.Request, name string) {
	serveEmbeddedFile(w, r, "admin", name)
}

// serveEmbeddedFile 是主站和后台共用的出文件逻辑：预压缩副本按 Accept-Encoding 发，
// assets/ 下的带哈希文件长缓存，其余 no-cache。dir 是缓存规则用的前缀（"next"、"admin"），
// name 是相对 web/ 的干净路径。
func serveEmbeddedFile(w http.ResponseWriter, r *http.Request, dir, name string) {
	h := w.Header()
	if strings.HasSuffix(name, ".br") || strings.HasSuffix(name, ".gz") {
		http.NotFound(w, r) // 预压缩的副本只按 Accept-Encoding 发，不单独对外
		return
	}
	if !nextFileExists(name) {
		http.NotFound(w, r)
		return
	}

	if strings.HasPrefix(name, dir+"/assets/") {
		h.Set("Cache-Control", nextAssetsCache)
	} else {
		h.Set("Cache-Control", "no-cache")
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
