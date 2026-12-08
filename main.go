package main

import (
	"bufio"
	"chatnogpt/plugins/dixit"
	"chatnogpt/plugins/guessnumber"
	"chatnogpt/plugins/murdermystery"
	"chatnogpt/plugins/novelreader"
	"chatnogpt/plugins/pluginbase"
	"chatnogpt/plugins/turtlesoup"
	"chatnogpt/plugins/undercover"
	"database/sql"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

//go:embed web
var webFiles embed.FS

//go:embed sites
var siteFiles embed.FS

// siteHosts maps public hostnames to embedded frontend directories. All
// fronts share the same API/WS backend; only the presentation differs.
// Defaults are placeholders; real deployments override them via the file
// given by -sites (sites.json, see sites.example.json).
var siteHosts = map[string]string{
	"play.example.com": "sites/play", // 3D 游戏：NPC 对话
	"mall.example.com": "sites/mall", // 电商：AI 客服
	"news.example.com": "sites/news", // 新闻：评论区
	"work.example.com": "sites/work", // OA：审批工作流
	"dev.example.com":  "sites/dev",  // 终端：命令输出
}

// siteDirs aliases for local debugging (?_site=play).
var siteDirs = map[string]string{
	"play": "sites/play",
	"mall": "sites/mall",
	"news": "sites/news",
	"work": "sites/work",
	"dev":  "sites/dev",
}

// loadSiteOverrides merges {"host": "sites/<name>"} pairs from path into
// siteHosts. Unknown dirs are rejected, so a typo cannot escape the embedded
// tree. Missing file is fine: defaults (or demo hosts) still work.
func loadSiteOverrides(path string) {
	if path == "" {
		return
	}
	b, err := os.ReadFile(path)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("sites config %s: %v (using defaults)", path, err)
		}
		return
	}
	var m map[string]string
	if err := json.Unmarshal(b, &m); err != nil {
		log.Fatalf("parse %s: %v", path, err)
	}
	n := 0
	for host, dir := range m {
		known := false
		for _, d := range siteDirs {
			if dir == d {
				known = true
				break
			}
		}
		if !known {
			log.Printf("%s: skip %q: unknown site dir %q", path, host, dir)
			continue
		}
		siteHosts[strings.ToLower(host)] = dir
		n++
	}
	log.Printf("loaded %d site host(s) from %s", n, path)
}

// frontendForRequest picks the embedded frontend for this request's host, and
// reports whether that is the main site (web/next/, served by web_ui.go)
// rather than one of the site skins.
func frontendForRequest(r *http.Request) (fe fs.FS, mainSite bool) {
	host := strings.ToLower(strings.Split(r.Host, ":")[0])
	if dir, ok := siteHosts[host]; ok {
		if sub, err := fs.Sub(siteFiles, dir); err == nil {
			return sub, false
		}
	}
	if s := r.URL.Query().Get("_site"); s != "" {
		if dir, ok := siteDirs[s]; ok {
			if sub, err := fs.Sub(siteFiles, dir); err == nil {
				return sub, false
			}
		}
	}
	return webTree, true
}

type server struct {
	store  Store
	hub    *hub
	cover  *coverStore
	llm    *llmSettings // llm.json 这个内置来源的配置；没有它机器人照样可以用界面里配的模型供应商（provider.go）
	bots   *botEngine
	typing *typingRegistry // 谁正在哪个会话里输入（会话列表用），只在内存里
	// startedAt 程序（这个服务端实例）的启动时刻：后台概览里显示
	startedAt time.Time

	// 模型供应商：改动它们的几处「读了再改」用 provMu 排队；名册的缓存归 provCacheMu 管（见 provider.go）
	provMu      sync.Mutex
	provCacheMu sync.Mutex
	provCache   []Provider
	provAt      time.Time
	provGen     uint64
}

func newServer(st Store) *server {
	return newServerWithLLM(st, nil)
}

// newServerWithLLM 带上模型配置建服务端；llm 为 nil 表示没有配置 llm.json。
func newServerWithLLM(st Store, llm *llmSettings) *server {
	if llm == nil {
		llm = &llmSettings{}
	}
	s := &server{store: st, hub: newHub(), cover: &coverStore{lines: builtinCoverLines}, llm: llm,
		typing: newTypingRegistry(), startedAt: time.Now()}
	s.bots = newBotEngine(s)
	s.wirePluginHooks() // 后台管理的插件回调（读设置、列素材、记用量）接到这家服务端的存储上
	return s
}

func main() {
	addr := flag.String("addr", "127.0.0.1:8080", "HTTP listen address")
	dataDir := flag.String("data", "data", "data directory (images live here)")
	sitesCfg := flag.String("sites", "sites.json", "optional JSON file mapping hostnames to site dirs (see sites.example.json); empty to disable")
	llmCfg := flag.String("llm", "llm.json", "optional built-in bot model source (OpenAI-compatible chat/completions; see llm.example.json); admins can also add model providers in the settings")
	open := flag.Bool("open", true, "open the browser automatically on start")
	dbDsn := flag.String("db-dsn", "", "MariaDB DSN; falls back to CHATNOGPT_DB_DSN env")
	freshDB := flag.Bool("fresh-db", false, "empty all database tables on start (tests only)")
	migrateFrom := flag.String("migrate-from", "", "import a legacy data.json store into the database, then exit")
	flag.Parse()
	loadSiteOverrides(*sitesCfg)
	registerMimeTypes()

	var store Store
	var err error
	dsn := *dbDsn
	if dsn == "" {
		dsn = os.Getenv("CHATNOGPT_DB_DSN")
	}
	if dsn != "" {
		store, err = OpenStore(dsn, *dataDir)
		if err != nil {
			log.Fatalf("open database store: %v", err)
		}
		if *freshDB {
			if err := store.Fresh(); err != nil {
				log.Fatalf("fresh db: %v", err)
			}
		}
		if *migrateFrom != "" {
			if err := migrateFromJSON(*migrateFrom, store.(*dbStore).DB()); err != nil {
				log.Fatalf("migrate %s: %v", *migrateFrom, err)
			}
			log.Printf("migrated %s into the database", *migrateFrom)
			return
		}
		log.Printf("database storage enabled (MariaDB/MySQL)")
	} else {
		if *migrateFrom != "" {
			log.Fatal("-migrate-from 需要数据库模式：用 -db-dsn 或 CHATNOGPT_DB_DSN 提供连接")
		}
		store, err = OpenFileStore(*dataDir)
		if err != nil {
			log.Fatalf("open file store: %v", err)
		}
		if *freshDB {
			if err := store.Fresh(); err != nil {
				log.Fatalf("fresh data: %v", err)
			}
		}
		log.Printf("no database configured - using local file storage (%s)", filepath.Join(*dataDir, "data.json"))
	}
	srv := newServerWithLLM(store, loadLLMSettings(*llmCfg))
	if srv.botsAvailable() {
		log.Printf("bots enabled (%d model provider(s) configured)", len(srv.providers()))
	} else {
		log.Print("bots disabled: no model configured yet - an admin can add model providers in the settings (or copy llm.example.json as a built-in source)")
	}
	go func() {
		ticker := time.NewTicker(time.Hour)
		defer ticker.Stop()
		for range ticker.C {
			if err := store.PurgeExpiredArchives(); err != nil {
				log.Printf("purge archived conversations: %v", err)
			}
		}
	}()

	if *open && isLoopbackAddr(*addr) {
		go func() {
			time.Sleep(400 * time.Millisecond)
			openBrowser("http://" + *addr)
		}()
	}

	log.Printf("ChatNoGPT listening on http://%s (data: %s)", *addr, *dataDir)
	if err := http.ListenAndServe(*addr, buildMux(srv)); err != nil {
		log.Fatal(err)
	}
}

func isLoopbackAddr(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

// registerMimeTypes pins the content types of what the embedded frontends
// serve. Windows may map .js/.css to wrong MIME types via the registry, and
// the registry has no entry for the webfonts the new UI (web/next) ships.
func registerMimeTypes() {
	_ = mime.AddExtensionType(".html", "text/html; charset=utf-8")
	_ = mime.AddExtensionType(".js", "text/javascript; charset=utf-8")
	_ = mime.AddExtensionType(".css", "text/css; charset=utf-8")
	_ = mime.AddExtensionType(".svg", "image/svg+xml")
	_ = mime.AddExtensionType(".woff", "font/woff")
	_ = mime.AddExtensionType(".woff2", "font/woff2")
}

func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	_ = cmd.Start()
}

func buildMux(s *server) http.Handler {
	mux := http.NewServeMux()
	s.buildRoutes(mux)
	return logRequests(mux)
}

// pluginMessagesFn 给插件的通用回调（Config.Messages）：把一段会话的消息摘录交出去。
// userID 必须是这段会话的成员（存储层照惯例校验，插件调用前都已过门禁）；since 之后的消息按时间正序，
// 最多 limit 条（存储层封顶）。机器人发送者用 IsBot 标出来，算不算由插件自己定。
func pluginMessagesFn(store Store) func(convID, userID string, since int64, limit int) ([]pluginbase.PluginMsg, error) {
	return func(convID, userID string, since int64, limit int) ([]pluginbase.PluginMsg, error) {
		msgs, err := store.HistoryMessages(convID, userID, since, 0, "", limit)
		if err != nil {
			return nil, err
		}
		bots := map[string]bool{}
		for _, b := range store.ConversationBots(convID) {
			bots[b.ID] = true
		}
		out := make([]pluginbase.PluginMsg, 0, len(msgs))
		for _, m := range msgs {
			out = append(out, pluginbase.PluginMsg{
				ID: m.ID, SenderID: m.SenderID, Nickname: m.Nickname, Content: m.Content,
				ReplyTo: m.ReplyTo, ImageID: m.ImageID, TS: m.TS, IsBot: bots[m.SenderID],
			})
		}
		return out, nil
	}
}

// buildRoutes 把基座与已注册插件的路由挂到 mux 上（测试可直接调用）。
func (s *server) buildRoutes(mux *http.ServeMux) {
	// 插件：小说阅读（独立目录 plugins/novelreader，按用户启用）
	var pluginDB *sql.DB
	if dbs, ok := s.store.(*dbStore); ok {
		pluginDB = dbs.DB()
	}
	novelPlugin := novelreader.New(novelreader.Config{DB: pluginDB, Dir: s.store.Dir()})
	// 插件注册：新插件实现 pluginbase.Plugin 后在此登记一次，基座其余处零感知
	pluginbase.Register(novelPlugin)
	pluginbase.Register(turtlesoup.New(turtlesoup.Config{DB: pluginDB, Dir: s.store.Dir(), Messages: pluginMessagesFn(s.store), Members: func(convID, userID string) error {
		// 登记房间和之后对房间的操作：调用者得是这个群的成员
		c, err := s.store.ConvDetail(convID, userID)
		if err != nil {
			return err
		}
		if c.Kind != 1 {
			return errors.New("需要群聊")
		}
		return nil
	}}))
	dixitPlugin := dixit.New(dixit.Config{DB: pluginDB, Dir: s.store.Dir(), Members: func(convID, userID string) ([]dixit.Member, error) {
		// 调用者得是这个群的成员；返回群里的成员（含机器人，算不算玩家由插件决定）
		c, err := s.store.ConvDetail(convID, userID)
		if err != nil {
			return nil, err
		}
		if c.Kind != 1 {
			return nil, errors.New("需要群聊")
		}
		members := make([]dixit.Member, 0, len(c.Members))
		for _, m := range c.Members {
			members = append(members, dixit.Member{ID: m.ID, Nickname: m.Nickname, IsBot: m.IsBot})
		}
		return members, nil
	}})
	ucPlugin := undercover.New(undercover.Config{DB: pluginDB, Dir: s.store.Dir(), Members: func(convID, userID string) ([]undercover.Member, error) {
		// 调用者得是这个群的成员；返回群里的成员（含机器人，算不算玩家由插件决定）
		c, err := s.store.ConvDetail(convID, userID)
		if err != nil {
			return nil, err
		}
		if c.Kind != 1 {
			return nil, errors.New("需要群聊")
		}
		members := make([]undercover.Member, 0, len(c.Members))
		for _, m := range c.Members {
			members = append(members, undercover.Member{ID: m.ID, Nickname: m.Nickname, IsBot: m.IsBot})
		}
		return members, nil
	}})
	pluginbase.Register(dixitPlugin)
	pluginbase.Register(ucPlugin)
	pluginbase.Register(murdermystery.New(murdermystery.Config{Members: func(convID, userID string) error {
		// 组局登记的成员校验：调用者得是这个群的成员（和海龟汤的同一套）
		c, err := s.store.ConvDetail(convID, userID)
		if err != nil {
			return err
		}
		if c.Kind != 1 {
			return errors.New("需要群聊")
		}
		return nil
	}}))
	pluginbase.Register(guessnumber.New(guessnumber.Config{DB: pluginDB, Dir: s.store.Dir(), Members: func(convID, userID string) ([]guessnumber.Player, error) {
		c, err := s.store.ConvDetail(convID, userID)
		if err != nil {
			return nil, err
		}
		if c.Kind != 1 {
			return nil, errors.New("需要群聊")
		}
		players := make([]guessnumber.Player, 0, len(c.Members))
		for _, m := range c.Members {
			if m.IsBot {
				continue // 机器人不会猜数：不把它算作玩家
			}
			players = append(players, guessnumber.Player{ID: m.ID, Nickname: m.Nickname})
		}
		return players, nil
	}}))
	for _, pl := range pluginbase.All() {
		pl := pl
		meta := pl.Meta()
		pl.Mount(mux, func(next http.HandlerFunc) http.HandlerFunc {
			return func(w http.ResponseWriter, r *http.Request) {
				u := s.authUser(r)
				if u == nil {
					writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
					return
				}
				// 全站停用（后台管理设的）：谁的目录里都没有它，接口一律 403
				if s.pluginSiteDisabled(meta.Name) {
					writeErr(w, http.StatusForbidden, errors.New("插件已被管理员全站停用"))
					return
				}
				for _, name := range u.DisabledPlugins {
					if name == meta.Name {
						writeErr(w, http.StatusForbidden, errors.New("插件未启用，可在侧栏「插件」页中开启"))
						return
					}
				}
				next(w, r.WithContext(pluginbase.WithUser(r.Context(), u.ID)))
			}
		})
	}
	s.buildAdminRoutes(mux)
	mux.HandleFunc("/api/plugins", s.handlePlugins)
	mux.HandleFunc("/downloads/fanqie-extension.zip", s.handleExtensionZip)
	// 对话方（插件的虚拟说话者）：创建 / 删除 / 替它发消息，都只有创建者可以
	pluginbase.RegisterSpeakerBackend(speakerBackend{srv: s})
	mux.HandleFunc("/api/speakers", s.handleSpeakers)
	mux.HandleFunc("/api/speakers/", s.handleSpeakerSub)
	mux.HandleFunc("/api/projects", s.handleProjects)
	mux.HandleFunc("/api/projects/", s.handleProjectSub)

	mux.HandleFunc("/api/register", s.handleRegister)
	mux.HandleFunc("/api/login", s.handleLogin)
	mux.HandleFunc("/api/logout", s.handleLogout)
	mux.HandleFunc("/api/me", s.handleMe)
	mux.HandleFunc("/api/models", s.handleModels)
	mux.HandleFunc("/api/model-suggest", s.handleModelSuggest)
	mux.HandleFunc("/api/users", s.handleUsers)
	mux.HandleFunc("/api/bots", s.handleBots)
	mux.HandleFunc("/api/bots/", s.handleBotSub)
	mux.HandleFunc("/api/providers", s.handleProviders)
	mux.HandleFunc("/api/providers/", s.handleProviderSub)
	mux.HandleFunc("/api/cover-lines", s.handleCoverLines)
	mux.HandleFunc("/api/rooms", s.handleRooms)
	mux.HandleFunc("/api/search", s.handleSearch)
	mux.HandleFunc("/api/conversations/join", s.handleJoinConv)
	mux.HandleFunc("/api/conversations/with", s.handleConvWith)
	mux.HandleFunc("/api/conversations/new", s.handleConvNew)
	mux.HandleFunc("/api/images", s.handleImages)
	mux.HandleFunc("/api/images/", s.handleImage)
	mux.HandleFunc("/api/conversations", s.handleConversations)
	mux.HandleFunc("/api/conversations/", s.handleConvSub)
	mux.HandleFunc("/ws", s.handleWS)

	mux.HandleFunc("/", s.serveFrontend)
	logRequests(mux)
}

// serveIndex writes the embedded index.html for SPA client-side routes.
func serveIndex(w http.ResponseWriter, r *http.Request, fsys fs.FS) {
	f, err := fsys.Open("index.html")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	rs, ok := f.(io.ReadSeeker)
	if !ok {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, "index.html", time.Time{}, rs)
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (sw *statusWriter) WriteHeader(code int) {
	sw.status = code
	sw.ResponseWriter.WriteHeader(code)
}

// Hijack forwards to the underlying writer so websocket upgrades still work
// through the logging middleware.
func (sw *statusWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := sw.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("response writer does not support hijacking")
	}
	return hj.Hijack()
}

func logRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sw := &statusWriter{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(sw, r)
		log.Printf("%s %s -> %d", r.Method, r.URL.Path, sw.status)
	})
}
