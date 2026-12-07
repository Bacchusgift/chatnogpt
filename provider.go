package main

// 模型供应商：管理员在界面里添加的 OpenAI 兼容接口——地址、密钥、一份模型名单。
// 机器人自己带一个（供应商 + 模型）；没带就用站点默认（管理员设的 → llm.json）。
// llm.json 从「唯一来源」降成只读的「内置来源」：在，就人人可用、不能改不能删；不在也不影响界面里配的供应商。
//
// 密钥只写不读（这一块最要紧）：
//   - 存储里是明文，但任何接口的响应里都不出现——给管理员的也只有末四位（providerAdminView）；
//   - 去供应商那里拉模型、测试连接时，对方可能把密钥原样回显在报错里：原文带回页面之前先换掉（redactKey）；
//   - 日志里只写供应商的名称和模型名；
//   - 测试里只用假的密钥，不对真的模型服务发请求。

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"time"
	"unicode"
)

var (
	ErrNotAdmin   = errors.New("只有管理员能管理模型供应商")
	ErrNoBotModel = errors.New("这个站点还没有可用的模型，建机器人时要先选一个")
)

const (
	providerMaxCount      = 50  // 最多几个供应商
	providerMaxModels     = 500 // 一个供应商最多列多少个模型
	providerMaxNameRunes  = 60
	providerMaxKeyBytes   = 4096
	providerMaxModelRunes = 200
	providerMaxExtraBytes = 8 << 10
	// providerCacheTTL 名册在内存里留多久：每条消息都要问「有没有能用的模型」，不必每条消息都读一遍存储
	providerCacheTTL = 2 * time.Second

	redactedKey = "••••"
)

// providerProbeTimeout 拉模型、测试连接各等这么久。变量：测试里调短。
var providerProbeTimeout = 10 * time.Second

// Provider 一个模型供应商：一处 OpenAI 兼容的接口，加上从它那里拉来（或者手填）的模型名单。
type Provider struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	BaseURL string `json:"base_url"`
	APIKey  string `json:"api_key,omitempty"` // 明文只在存储里；接口给出去的是 providerAdminView，不是这一份
	// Shared 别人（不是管理员的）建机器人时能不能选它的模型。取消共享只影响以后能不能选，已经在用的照常
	Shared    bool            `json:"shared"`
	Models    []ProviderModel `json:"models"`
	Options   ProviderOptions `json:"options"`
	CreatedAt int64           `json:"created_at"`
	UpdatedAt int64           `json:"updated_at"`
}

// ProviderModel 供应商里的一个模型。Alias 是给别人看的显示名，没填就显示模型名。
type ProviderModel struct {
	ID    string `json:"id"`
	Alias string `json:"alias,omitempty"`
}

// ProviderOptions 每个供应商自己的并发和超时：不同供应商互不占用，同一个供应商里换了模型的机器人共用这个上限。
type ProviderOptions struct {
	Concurrency int            `json:"concurrency"`
	TimeoutSec  int            `json:"timeout_sec"`
	ExtraBody   map[string]any `json:"extra_body,omitempty"`
}

// DefaultModel 站点默认模型：没带模型的机器人用它。
type DefaultModel struct {
	ProviderID string `json:"provider_id"`
	Model      string `json:"model"`
}

func (p *Provider) hasModel(model string) bool {
	for _, m := range p.Models {
		if m.ID == model {
			return true
		}
	}
	return false
}

// displayName 这个模型给别人看叫什么：显示名，没填就是模型名。
func (p *Provider) displayName(model string) string {
	for _, m := range p.Models {
		if m.ID == model && m.Alias != "" {
			return m.Alias
		}
	}
	return model
}

// config 用这个供应商的地址、密钥和生成参数，去跑其中的某个模型。
// 带给模型的历史长度、条数用默认值（那两项只有 llm.json 里能调）。
func (p *Provider) config(model string) *llmConfig {
	return &llmConfig{
		BaseURL: p.BaseURL, APIKey: p.APIKey, Model: model,
		Concurrency: p.Options.Concurrency, TimeoutSec: p.Options.TimeoutSec, ExtraBody: p.Options.ExtraBody,
	}
}

// ---- 管理员 ----

// adminList CHATNOGPT_ADMINS 里列的账号（逗号分隔）：登录时填的名字（不分大小写）和用户 id 都认。
// 每次现读环境变量：改了它不用重启。
func adminList() (names, ids map[string]bool) {
	names, ids = map[string]bool{}, map[string]bool{}
	for _, raw := range strings.Split(os.Getenv("CHATNOGPT_ADMINS"), ",") {
		v := strings.TrimSpace(raw)
		if v == "" {
			continue
		}
		ids[v] = true
		names[strings.ToLower(v)] = true
	}
	return names, ids
}

// isAdmin 这个人是不是管理员：CHATNOGPT_ADMINS 列了的账号、后台里设了管理员标记的账号；
// 没配变量也没人被标过时，最早注册的账号是管理员。
// 每次现算，不在启动时定死。机器人的 owner 和管理员是两回事：谁建的机器人归谁改，管理员不因此能改别人的机器人。
//
// 「登录时填的名字」是界面上注册时起的那个模型名称（Nickname）：中文名（「测试甲」）在内部另有一个 slug 当 Username
// （u-xxxx），登录时填的是模型名称，所以名单里写的也该是它。Username 也认，兼容直接写 slug 的。
func (s *server) isAdmin(u *User) bool {
	if u == nil || u.IsBot {
		return false
	}
	if u.IsAdmin {
		return true
	}
	names, ids := adminList()
	if len(names) > 0 {
		return ids[u.ID] || names[strings.ToLower(u.Username)] || names[strings.ToLower(u.Nickname)]
	}
	first := s.store.EarliestUser()
	return first != nil && first.ID == u.ID
}

// ---- 名册（内存里留一小会儿）----

// providers 全部供应商。每条消息都要问「有没有能用的模型」，所以名册在内存里留 providerCacheTTL 这么久。
// 读存储不占着锁：读回来的时候发现这中间有人动过名册（provGen 变了），就不把手里这份旧的留下。
func (s *server) providers() []Provider {
	s.provCacheMu.Lock()
	if !s.provAt.IsZero() && time.Since(s.provAt) < providerCacheTTL {
		list := s.provCache
		s.provCacheMu.Unlock()
		return list
	}
	gen := s.provGen
	s.provCacheMu.Unlock()
	list := s.store.ListProviders()
	s.provCacheMu.Lock()
	if s.provGen == gen {
		s.provCache, s.provAt = list, time.Now()
	}
	s.provCacheMu.Unlock()
	return list
}

// providersChanged 名册动过以后调用：下一次问到时重新读。
func (s *server) providersChanged() {
	s.provCacheMu.Lock()
	s.provCache, s.provAt, s.provGen = nil, time.Time{}, s.provGen+1
	s.provCacheMu.Unlock()
}

func (s *server) providerByID(id string) (*Provider, bool) {
	for _, p := range s.providers() {
		if p.ID == id {
			return &p, true
		}
	}
	return nil, false
}

// ---- 机器人用哪个模型 ----

// modelChoice 一个能用的模型：怎么调它（cfg）、算哪个供应商的并发名额（key）、界面上叫什么（name）。
type modelChoice struct {
	cfg  *llmConfig
	key  string // "provider:<id>" 或者 "builtin"（llm.json）
	name string
}

// defaultModelChoice 站点默认模型：管理员设的 → llm.json。都没有时 ok=false。
func (s *server) defaultModelChoice() (modelChoice, bool) {
	if d, ok := s.store.DefaultModel(); ok {
		if p, ok := s.providerByID(d.ProviderID); ok && p.hasModel(d.Model) {
			return modelChoice{cfg: p.config(d.Model), key: "provider:" + p.ID, name: p.displayName(d.Model)}, true
		}
	}
	if cfg, ok := s.llm.Get(); ok {
		return modelChoice{cfg: cfg, key: "builtin", name: cfg.displayName()}, true
	}
	return modelChoice{}, false
}

// botModel 这个机器人现在用哪个模型：自己带的优先，没有（或者带的那一个已经不在供应商的名单里）就用站点默认。
// usable=false 表示它自己带的那一个已经不可用，现在是在退而求默认：创建者会在设置面板里看到提示。ok=false 时它回复不了。
// def、hasDef 是站点默认模型（defaultModelChoice）：调用方先算好，一次请求里用同一份，名册里每个机器人不用各问一遍。
func (s *server) botModel(b *Bot, def modelChoice, hasDef bool) (choice modelChoice, usable, ok bool) {
	usable = true
	if b.ProviderID != "" && b.Model != "" {
		if p, found := s.providerByID(b.ProviderID); found && p.hasModel(b.Model) {
			return modelChoice{cfg: p.config(b.Model), key: "provider:" + p.ID, name: p.displayName(b.Model)}, true, true
		}
		usable = false
	}
	if hasDef {
		return def, usable, true
	}
	return modelChoice{}, usable, false
}

// hasDefaultModel 站点有没有默认模型：没带模型的机器人靠它回复，没有的话建机器人时「模型」就得选。
func (s *server) hasDefaultModel() bool {
	_, ok := s.defaultModelChoice()
	return ok
}

// botsAvailable 这个站点现在有没有能用的模型（llm.json 在，或者有哪个供应商带着模型）。没有时机器人功能整个算是关着的。
func (s *server) botsAvailable() bool {
	if s.llm.Enabled() {
		return true
	}
	for _, p := range s.providers() {
		if len(p.Models) > 0 {
			return true
		}
	}
	return false
}

// anyModelFor 这个人现在能不能让一个机器人跑起来：站点有默认模型，或者有他能选到的模型
// （管理员都能选，其他人只有被共享的）。
func (s *server) anyModelFor(u *User) bool {
	if s.hasDefaultModel() {
		return true
	}
	admin := s.isAdmin(u)
	for _, p := range s.providers() {
		if len(p.Models) > 0 && (p.Shared || admin) {
			return true
		}
	}
	return false
}

// checkBotModel 建机器人、改机器人时带的（供应商、模型）行不行：供应商存在、模型在它的名单里、这个账号现在能选它。
// 两个都为空 = 不自带模型，用站点默认；那站点就得有默认模型。same 表示和它现在带的是同一个（那就不重新核对了：
// 取消共享、移出名单只影响以后能不能选，已经在用的照常）。
func (s *server) checkBotModel(u *User, providerID, model string, same bool) error {
	if providerID == "" && model == "" {
		if !s.hasDefaultModel() {
			return ErrNoBotModel
		}
		return nil
	}
	if providerID == "" || model == "" {
		return errors.New("模型要选到具体的一个")
	}
	if same {
		return nil
	}
	p, ok := s.providerByID(providerID)
	if !ok {
		return errors.New("模型供应商不存在")
	}
	if !p.hasModel(model) {
		return errors.New("这个供应商里没有这个模型")
	}
	if !p.Shared && !s.isAdmin(u) {
		return errors.New("这个模型没有共享给你使用")
	}
	return nil
}

// ---- 校验 ----

// providerReq 新建和修改供应商时页面交上来的内容。修改时没交上来的部分保持原样：
// 名称、地址留空是不改；api_key 留空是沿用存着的那个（前提是接口地址没变）；shared、models、options 不传是不改。
type providerReq struct {
	Name    string             `json:"name"`
	BaseURL string             `json:"base_url"`
	APIKey  *string            `json:"api_key"`
	Shared  *bool              `json:"shared"`
	Models  *[]ProviderModel   `json:"models"`
	Options *providerOptionsIn `json:"options"`
}

// providerOptionsIn 「高级」那几项。
type providerOptionsIn struct {
	Concurrency int             `json:"concurrency"`
	TimeoutSec  int             `json:"timeout_sec"`
	ExtraBody   json.RawMessage `json:"extra_body"`
}

func hasControlChars(s string) bool {
	return strings.ContainsFunc(s, unicode.IsControl)
}

// normalizeProviderURL 接口地址：必须以 http:// 或 https:// 开头，去掉末尾的斜杠。
// 填到 /v1 或完整的 .../chat/completions 都认（见 llmRoot）。
func normalizeProviderURL(raw string) (string, error) {
	u := strings.TrimRight(strings.TrimSpace(raw), "/")
	if !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "https://") {
		return "", errors.New("接口地址需以 http:// 或 https:// 开头")
	}
	parsed, err := url.Parse(u)
	if err != nil || parsed.Hostname() == "" {
		return "", errors.New("接口地址不完整")
	}
	if parsed.User != nil {
		return "", errors.New("接口地址里不要带账号密码，密钥填在下面那一栏")
	}
	if len(u) > 2048 {
		return "", errors.New("接口地址太长了")
	}
	return u, nil
}

func cleanModels(in []ProviderModel) ([]ProviderModel, error) {
	out := []ProviderModel{}
	seen := map[string]bool{}
	for _, m := range in {
		id := strings.TrimSpace(m.ID)
		if id == "" {
			continue
		}
		if seen[id] {
			return nil, errors.New("模型名不能重复")
		}
		seen[id] = true
		if len([]rune(id)) > providerMaxModelRunes || hasControlChars(id) {
			return nil, fmt.Errorf("模型名最多 %d 个字，不能带换行", providerMaxModelRunes)
		}
		alias := strings.TrimSpace(m.Alias)
		if len([]rune(alias)) > providerMaxNameRunes || hasControlChars(alias) {
			return nil, fmt.Errorf("显示名最多 %d 个字，不能带换行", providerMaxNameRunes)
		}
		out = append(out, ProviderModel{ID: id, Alias: alias})
	}
	if len(out) > providerMaxModels {
		return nil, fmt.Errorf("一个供应商最多列 %d 个模型", providerMaxModels)
	}
	return out, nil
}

// cleanOptions 高级选项：同时生成数 1–32（不填是 1），超时 5–600 秒（不填是 120），额外请求参数必须是一个 JSON 对象。
func cleanOptions(in *providerOptionsIn) (ProviderOptions, error) {
	out := ProviderOptions{}
	switch c := in.Concurrency; {
	case c == 0:
		out.Concurrency = llmDefaultConcurrency
	case c < 1 || c > 32:
		return out, errors.New("同时生成数需在 1–32 之间")
	default:
		out.Concurrency = c
	}
	switch t := in.TimeoutSec; {
	case t == 0:
		out.TimeoutSec = llmDefaultTimeoutSec
	case t < 5 || t > 600:
		return out, errors.New("超时需在 5–600 秒之间")
	default:
		out.TimeoutSec = t
	}
	raw := bytes.TrimSpace(in.ExtraBody)
	if len(raw) > providerMaxExtraBytes {
		return out, errors.New("额外请求参数太长了")
	}
	if len(raw) > 0 && !bytes.Equal(raw, []byte("null")) {
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil || m == nil {
			return out, errors.New("额外请求参数必须是一个 JSON 对象")
		}
		// 这三项由程序自己填，留着也不生效：去掉，免得看的人误会
		for _, k := range []string{"model", "messages", "stream"} {
			delete(m, k)
		}
		out.ExtraBody = m
	}
	return out, nil
}

// build 把页面交上来的内容整理成一份可以存下的供应商。cur 为 nil 是新建；否则是修改，没交上来的部分保持原样。
func (in *providerReq) build(cur *Provider) (*Provider, error) {
	in = &providerReq{Name: in.Name, BaseURL: in.BaseURL, APIKey: in.APIKey, Shared: in.Shared, Models: in.Models, Options: in.Options}
	p := &Provider{Shared: true, Models: []ProviderModel{}}
	if cur != nil {
		*p = *cur
		if strings.TrimSpace(in.Name) == "" {
			in.Name = cur.Name // 没交上来 = 不改
		}
		if strings.TrimSpace(in.BaseURL) == "" {
			in.BaseURL = cur.BaseURL
		}
	}
	p.Name = strings.TrimSpace(in.Name)
	if p.Name == "" {
		return nil, errors.New("请给供应商起个名字")
	}
	if len([]rune(p.Name)) > providerMaxNameRunes || hasControlChars(p.Name) {
		return nil, fmt.Errorf("名称最多 %d 个字，不能带换行", providerMaxNameRunes)
	}
	base, err := normalizeProviderURL(in.BaseURL)
	if err != nil {
		return nil, err
	}
	key := ""
	if in.APIKey != nil {
		key = strings.TrimSpace(*in.APIKey)
	}
	if len(key) > providerMaxKeyBytes {
		return nil, errors.New("API 密钥太长了")
	}
	switch {
	case key != "":
		p.APIKey = key
	case cur != nil:
		// 留空 = 沿用存着的密钥。但接口地址改了就必须重填：不让存着的密钥被发到别的地址去
		if cur.APIKey != "" && cur.BaseURL != base {
			return nil, errors.New("改了接口地址就要重新填 API 密钥：不让存着的密钥被发到别的地址")
		}
	default:
		p.APIKey = ""
	}
	p.BaseURL = base
	if in.Shared != nil {
		p.Shared = *in.Shared
	}
	if in.Models != nil {
		if p.Models, err = cleanModels(*in.Models); err != nil {
			return nil, err
		}
	}
	if in.Options != nil {
		if p.Options, err = cleanOptions(in.Options); err != nil {
			return nil, err
		}
	} else if cur == nil {
		if p.Options, err = cleanOptions(&providerOptionsIn{}); err != nil {
			return nil, err
		}
	}
	return p, nil
}

// ---- 给页面的样子（密钥不在这里面）----

// keyHint 密钥的末四位。太短的密钥一位也不给。
func keyHint(key string) string {
	r := []rune(key)
	if len(r) <= 4 {
		return ""
	}
	return redactedKey + string(r[len(r)-4:])
}

// modelViews 一份模型名单。def 不为 nil 时，其中被设成站点默认的那一个带 is_default。
func modelViews(p *Provider, def *DefaultModel) []map[string]any {
	out := make([]map[string]any, 0, len(p.Models))
	for _, m := range p.Models {
		isDefault := def != nil && def.ProviderID == p.ID && def.Model == m.ID
		out = append(out, map[string]any{"id": m.ID, "alias": m.Alias, "is_default": isDefault})
	}
	return out
}

// providerAdminView 给管理员的：全部字段，密钥只有末四位，另有几个机器人正在用它（删除前的确认要写明）。
func providerAdminView(p *Provider, def *DefaultModel, botsUsing int) map[string]any {
	extra := p.Options.ExtraBody
	if extra == nil {
		extra = map[string]any{}
	}
	return map[string]any{
		"id": p.ID, "name": p.Name, "base_url": p.BaseURL,
		"api_key_hint": keyHint(p.APIKey), "has_key": p.APIKey != "",
		"shared": p.Shared, "models": modelViews(p, def),
		"options":    map[string]any{"concurrency": p.Options.Concurrency, "timeout_sec": p.Options.TimeoutSec, "extra_body": extra},
		"bots_using": botsUsing,
		"created_at": p.CreatedAt, "updated_at": p.UpdatedAt,
	}
}

// ---- 去供应商那里拉模型、测试连接 ----

// providerProbeError 请求供应商没成功。msg 是给页面看的那一句，已经脱敏。
type providerProbeError struct {
	msg string
}

func (e *providerProbeError) Error() string { return e.msg }

// redactKey 把文字里出现的密钥换成「••••」。对方回的报错原文可能带着它，所以带回页面之前先过这一遍。
// 密钥在原文里也可能被转义过（URL 编码、JSON 转义），这几种写法一起换。
func redactKey(text, key string) string {
	key = strings.TrimSpace(key)
	if key == "" {
		return text
	}
	forms := []string{key}
	if q := url.QueryEscape(key); q != key {
		forms = append(forms, q)
	}
	if q := url.PathEscape(key); q != key {
		forms = append(forms, q)
	}
	if b, err := json.Marshal(key); err == nil && len(b) >= 2 {
		if q := string(b[1 : len(b)-1]); q != key {
			forms = append(forms, q)
		}
	}
	for _, f := range forms {
		text = strings.ReplaceAll(text, f, redactedKey)
	}
	return text
}

func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// describeProbeError 连不上的原因，说成人话。不带上地址（那里面可能有别的东西），只留最后一段原因。
func describeProbeError(err error) string {
	if errors.Is(err, context.DeadlineExceeded) {
		wait := fmt.Sprintf("%d 秒", int(providerProbeTimeout/time.Second))
		if providerProbeTimeout < time.Second {
			wait = fmt.Sprintf("%d 毫秒", providerProbeTimeout.Milliseconds())
		}
		return wait + "内没有响应：地址不对，或者那边的服务没有起来"
	}
	msg := err.Error()
	var ue *url.Error
	if errors.As(err, &ue) && ue.Err != nil {
		msg = ue.Err.Error()
	}
	if r := []rune(msg); len(r) > 160 {
		msg = string(r[:160]) + "…"
	}
	return "连不上这个地址：" + msg
}

// upstreamMessage 对方回的报错正文里那句人话：OpenAI 的 error.message，或者顶层的 message / error；都找不到就给正文的开头一段。
func upstreamMessage(body []byte) string {
	var v struct {
		Error   json.RawMessage `json:"error"`
		Message string          `json:"message"`
	}
	if err := json.Unmarshal(body, &v); err == nil {
		if len(v.Error) > 0 {
			var e struct {
				Message string `json:"message"`
			}
			if json.Unmarshal(v.Error, &e) == nil && strings.TrimSpace(e.Message) != "" {
				return strings.TrimSpace(e.Message)
			}
			var s string
			if json.Unmarshal(v.Error, &s) == nil && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
		if strings.TrimSpace(v.Message) != "" {
			return strings.TrimSpace(v.Message)
		}
	}
	s := strings.TrimSpace(string(body))
	if i := strings.IndexByte(s, '<'); i >= 0 && i < 40 {
		s = s[:i] // 是一页网页（多半是地址填错了）：不把它整页带回去
	}
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > 200 {
		s = string(r[:200]) + "…"
	}
	if s == "" {
		return "（对方没有说明原因）"
	}
	return s
}

// parseModelList /models 的回答：OpenAI 的 {"data":[{"id":…}]}；也认 {"models":[{"name"|"id":…}]}。
// 回模型名的列表：去重、排序。
func parseModelList(body []byte) ([]string, error) {
	var v struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
		Models []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"models"`
	}
	if err := json.Unmarshal(body, &v); err != nil {
		return nil, errors.New("对方返回的不是一份模型列表：这个地址下没有 /models 接口？（接口地址一般以 /v1 结尾）")
	}
	seen := map[string]bool{}
	out := []string{}
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		out = append(out, id)
	}
	for _, m := range v.Data {
		add(m.ID)
	}
	for _, m := range v.Models {
		add(m.ID)
		add(m.Name)
	}
	sort.Strings(out)
	return out, nil
}

// probeModels 服务端带着密钥去请求 {接口地址}/models。10 秒超时，不跟随跳转。
// 出错时返回的 *providerProbeError 已经脱敏，可以直接给页面。
func probeModels(baseURL, key string) ([]string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), providerProbeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, llmRoot(baseURL)+"/models", nil)
	if err != nil {
		return nil, &providerProbeError{msg: "接口地址不合法"}
	}
	req.Header.Set("Accept", "application/json")
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	resp, err := (&http.Client{Timeout: providerProbeTimeout, CheckRedirect: noRedirect}).Do(req)
	if err != nil {
		return nil, &providerProbeError{msg: redactKey(describeProbeError(err), key)}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, llmMaxResponseBytes))
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return nil, &providerProbeError{msg: "这个地址会跳转到别处，请直接填最终的地址"}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &providerProbeError{msg: redactKey(fmt.Sprintf("接口返回 %d：%s", resp.StatusCode, upstreamMessage(body)), key)}
	}
	models, err := parseModelList(body)
	if err != nil {
		return nil, &providerProbeError{msg: redactKey(err.Error(), key)}
	}
	return models, nil
}

// ---- HTTP：/api/providers ----

// handleProviders GET 列表、POST 新建。
// GET 是唯一一种普通用户也能用的：拿到被共享的供应商的 {id, name, models}，没有接口地址，也没有密钥的任何信息。
// 其余全部只有管理员能用，其他人一律 403。
func (s *server) handleProviders(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	switch r.Method {
	case http.MethodGet:
		if !s.isAdmin(u) {
			def, _ := s.store.DefaultModel()
			list := s.providers()
			out := make([]map[string]any, 0, len(list))
			for i := range list {
				if list[i].Shared {
					out = append(out, map[string]any{"id": list[i].ID, "name": list[i].Name, "models": modelViews(&list[i], &def)})
				}
			}
			writeJSON(w, http.StatusOK, map[string]any{"providers": out})
			return
		}
		writeJSON(w, http.StatusOK, s.providerAdminList())
	case http.MethodPost:
		if !s.isAdmin(u) {
			writeErr(w, http.StatusForbidden, ErrNotAdmin)
			return
		}
		s.handleProviderSave(w, r, "")
	default:
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
	}
}

// providerAdminList 给管理员的全貌：全部供应商、站点默认模型、llm.json 这个内置来源（在的话）。
func (s *server) providerAdminList() map[string]any {
	def, hasDef := s.store.DefaultModel()
	var defp *DefaultModel
	if hasDef {
		defp = &def
	}
	list := s.providers()
	out := make([]map[string]any, 0, len(list))
	// 在用这个供应商的机器人 = 自带它的模型的，加上（它是站点默认时）没带模型、靠默认的那些。删除前的确认要写明有几个
	byDefault := 0
	if hasDef {
		byDefault = s.store.BotsWithoutModel()
	}
	for i := range list {
		using := s.store.BotsUsingProvider(list[i].ID)
		if hasDef && def.ProviderID == list[i].ID {
			using += byDefault
		}
		out = append(out, providerAdminView(&list[i], defp, using))
	}
	res := map[string]any{"providers": out, "default": nil, "builtin": nil, "has_default": s.hasDefaultModel()}
	if hasDef {
		res["default"] = def
	}
	if cfg, ok := s.llm.Get(); ok {
		res["builtin"] = map[string]any{"name": cfg.displayName()}
	}
	return res
}

// afterProviderSaved 存下以后的两件收尾（调用方持着 provMu）。cur 是它改动以前的样子，新建时为 nil。
//   - 默认模型指向的这个供应商里已经没有那个模型了：取消它（之后退回 llm.json，再没有就是不回复）；
//   - 站点还没有默认模型（管理员没设，llm.json 也不在），而这份供应商是带着模型头一回存下来（新建的，或者原来一个模型都没有）：
//     它的第一个模型自动成为默认，页面上会写明。管理员自己取消过默认以后，光改名字、改共享不会再把默认设回来。
//
// 返回这次是不是自动设了默认。
func (s *server) afterProviderSaved(p *Provider, cur *Provider) bool {
	auto := false
	def, has := s.store.DefaultModel()
	if has && def.ProviderID == p.ID && !p.hasModel(def.Model) {
		s.store.SetDefaultModel(nil)
		has = false
	}
	firstModels := cur == nil || len(cur.Models) == 0
	if !has && !s.llm.Enabled() && firstModels && len(p.Models) > 0 {
		s.store.SetDefaultModel(&DefaultModel{ProviderID: p.ID, Model: p.Models[0].ID})
		auto = true
	}
	s.providersChanged()
	return auto
}

// handleProviderSave 新建（id 为空）或者修改。新建时默认是共享的。回的是保存以后的全貌。
func (s *server) handleProviderSave(w http.ResponseWriter, r *http.Request, id string) {
	var req providerReq
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("请求的内容不是合法的 JSON"))
		return
	}
	s.provMu.Lock()
	defer s.provMu.Unlock()
	var cur *Provider
	if id != "" {
		found, ok := s.store.ProviderByID(id)
		if !ok {
			writeErr(w, http.StatusNotFound, ErrNotFound)
			return
		}
		cur = found
	} else if len(s.store.ListProviders()) >= providerMaxCount {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("供应商最多 %d 个", providerMaxCount))
		return
	}
	p, err := req.build(cur)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	p.ID, p.CreatedAt, p.UpdatedAt = newID(), now(), now()
	if cur != nil {
		p.ID, p.CreatedAt = cur.ID, cur.CreatedAt
	}
	if err := s.store.SaveProvider(p); err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("没有保存成功，请稍后再试"))
		return
	}
	auto := s.afterProviderSaved(p, cur)
	// 日志里只写名称和模型个数（密钥不出现在任何日志里）
	log.Printf("model provider %s: %d model(s) saved", p.Name, len(p.Models))
	res := s.providerAdminList()
	res["auto_default"] = auto
	res["saved_id"] = p.ID // 页面接着要把它的某个模型设成默认：得知道刚存下来的是哪一个
	writeJSON(w, http.StatusOK, res)
}

// handleProviderSub /api/providers/ 下面的：修改、删除、设站点默认、拉模型、测试连接。全部只有管理员能用。
func (s *server) handleProviderSub(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	rest := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/providers/"), "/")
	if rest == "" || strings.Contains(rest, "/") {
		http.NotFound(w, r)
		return
	}
	if !s.isAdmin(u) {
		writeErr(w, http.StatusForbidden, ErrNotAdmin)
		return
	}
	switch rest {
	case "fetch-models":
		s.handleProviderProbe(w, r, false)
	case "test":
		s.handleProviderProbe(w, r, true)
	case "default":
		s.handleProviderDefault(w, r)
	default:
		switch r.Method {
		case http.MethodPatch:
			s.handleProviderSave(w, r, rest)
		case http.MethodDelete:
			s.handleProviderDelete(w, r, rest)
		default:
			writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
		}
	}
}

// probeKey 拉模型、测试连接时用哪个密钥：页面填了就用它的；编辑已有的供应商而密钥框留空时用存着的那个，前提是接口地址没变。
func (s *server) probeKey(id, baseURL, given string) string {
	if key := strings.TrimSpace(given); key != "" {
		return key
	}
	if id != "" {
		if p, ok := s.store.ProviderByID(id); ok && p.BaseURL == baseURL {
			return p.APIKey
		}
	}
	return ""
}

// handleProviderProbe 拉模型（test=false）或者测试连接（test=true）。两种都回 200，成没成写在 ok 里。
// 失败原因在给页面之前脱敏：对方回的报错原文里可能带着密钥。
func (s *server) handleProviderProbe(w http.ResponseWriter, r *http.Request, test bool) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
		return
	}
	var req struct {
		BaseURL string `json:"base_url"`
		APIKey  string `json:"api_key"`
		ID      string `json:"id"`
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("请求的内容不是合法的 JSON"))
		return
	}
	base, err := normalizeProviderURL(req.BaseURL)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	key := s.probeKey(req.ID, base, req.APIKey)
	start := time.Now()
	models, err := probeModels(base, key)
	elapsed := time.Since(start).Milliseconds()
	if err != nil {
		var pe *providerProbeError
		if !errors.As(err, &pe) {
			pe = &providerProbeError{msg: "没有成功，请稍后再试"}
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": redactKey(pe.msg, key), "elapsed_ms": elapsed})
		return
	}
	log.Printf("model provider probe ok: %d model(s) in %d ms", len(models), elapsed)
	res := map[string]any{"ok": true, "elapsed_ms": elapsed, "model_count": len(models)}
	if !test {
		res["models"] = models
	}
	writeJSON(w, http.StatusOK, res)
}

// handleProviderDefault 设（PUT）或者取消（DELETE）站点默认模型。回的是改完以后的全貌。
func (s *server) handleProviderDefault(w http.ResponseWriter, r *http.Request) {
	s.provMu.Lock()
	defer s.provMu.Unlock()
	switch r.Method {
	case http.MethodPut:
		var req DefaultModel
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, errors.New("请求的内容不是合法的 JSON"))
			return
		}
		p, ok := s.store.ProviderByID(req.ProviderID)
		if !ok {
			writeErr(w, http.StatusNotFound, errors.New("模型供应商不存在"))
			return
		}
		if !p.hasModel(req.Model) {
			writeErr(w, http.StatusBadRequest, errors.New("这个供应商里没有这个模型"))
			return
		}
		if err := s.store.SetDefaultModel(&req); err != nil {
			writeErr(w, http.StatusInternalServerError, errors.New("没有保存成功，请稍后再试"))
			return
		}
		log.Printf("default model: %s / %s", p.Name, req.Model)
	case http.MethodDelete:
		if err := s.store.SetDefaultModel(nil); err != nil {
			writeErr(w, http.StatusInternalServerError, errors.New("没有保存成功，请稍后再试"))
			return
		}
		log.Print("default model cleared")
	default:
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
		return
	}
	s.providersChanged()
	writeJSON(w, http.StatusOK, s.providerAdminList())
}

// handleProviderDelete 删除供应商。正在用它的机器人改用站点默认模型（存储层一起改）；它曾经是默认的话，默认也就没了。
func (s *server) handleProviderDelete(w http.ResponseWriter, r *http.Request, id string) {
	s.provMu.Lock()
	defer s.provMu.Unlock()
	p, ok := s.providerByID(id)
	if !ok {
		writeErr(w, http.StatusNotFound, ErrNotFound)
		return
	}
	// 自带它的模型的机器人会改用站点默认（bots_moved）。
	// 删完以后没有模型可用的机器人（defaultless）：站点接下来没有默认模型时（管理员设的默认不是它，llm.json 也不在），
	// 它就是默认的话靠默认的那些全算，再加上自带它模型的——它们「改用默认」，可默认已经没有了。
	// 页面据此说清楚「删除以后变成什么」（还有默认的写「改用站点默认模型」，没有的写「将不再回复」）
	moved := s.store.BotsUsingProvider(id)
	def, hasDef := s.store.DefaultModel()
	wasDefault := hasDef && def.ProviderID == id
	stillDefault := (hasDef && !wasDefault) || s.llm.Enabled()
	defaultless := 0
	if !stillDefault {
		if wasDefault {
			defaultless = s.store.BotsWithoutModel()
		}
		defaultless += moved
	}
	if err := s.store.DeleteProvider(id); err != nil {
		writeErr(w, http.StatusInternalServerError, errors.New("没有删除成功，请稍后再试"))
		return
	}
	s.providersChanged()
	log.Printf("model provider %s removed (%d bot(s) fall back to the default model, %d left without one)", p.Name, moved, defaultless)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "bots_moved": moved, "was_default": wasDefault, "defaultless": defaultless, "has_default": s.hasDefaultModel(),
	})
}
