package main

// 模型接入：OpenAI 兼容的 chat/completions 接口。只用标准库 net/http，不引入第三方依赖。
//
// 来源有两个（机器人用哪个见 provider.go 的 botModel）：
//   - llm.json：可选的「内置来源」。文件在，它就人人可用、不能改不能删；管理员没有另设站点默认时它就是默认。
//     文件在运行期间被修改或删除时会自动重新读取（换模型、改密钥、临时关掉都不用重启）。
//     它不在时机器人功能照样可以开——只要管理员在界面里配了模型供应商；两边都没有才整个关闭。
//   - 模型供应商：管理员在界面里添加的（provider.go），每个机器人可以自带其中一个模型。

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	llmDefaultConcurrency  = 1    // 本地模型一次通常只能处理一个请求
	llmDefaultTimeoutSec   = 120  // 单次生成（含排队后的模型推理）的最长等待
	llmDefaultHistoryChars = 6000 // 带给模型的历史消息字符预算
	llmDefaultMaxMessages  = 100  // 最多取最近多少条消息
	llmMaxResponseBytes    = 4 << 20

	llmDefaultDisplayName  = "本地模型" // llm.json 没写 display_name 时，界面上叫这个名字
	llmMaxDisplayNameRunes = 40
)

// llmSettingsCheckEvery 多久看一眼 llm.json 有没有被改动。
var llmSettingsCheckEvery = 2 * time.Second

// llmConfig 是 llm.json 的内容。
type llmConfig struct {
	BaseURL string `json:"base_url"` // 接口地址，如 http://127.0.0.1:8091/v1
	APIKey  string `json:"api_key,omitempty"`
	Model   string `json:"model"` // 模型名

	// DisplayName 这个模型在界面上叫什么（「本地模型」「GLM-5.3」……），不填就是「本地模型」。
	// 接口只把它给前端看；地址、密钥、真正的模型名都不出服务端。
	DisplayName string `json:"display_name,omitempty"`

	Concurrency int      `json:"concurrency,omitempty"` // 同时进行的生成数，默认 1
	TimeoutSec  int      `json:"timeout_sec,omitempty"` // 单次请求超时（秒），默认 120
	MaxTokens   int      `json:"max_tokens,omitempty"`  // 回复长度上限，0 = 不限制
	Temperature *float64 `json:"temperature,omitempty"` // 采样温度，不填 = 用服务端默认

	HistoryChars int `json:"history_chars,omitempty"` // 带给模型的历史字符预算，默认 6000
	MaxMessages  int `json:"max_messages,omitempty"`  // 最多取最近多少条消息，默认 100

	// ExtraBody 原样并入请求体，用来传某个模型服务特有的参数，例如 vLLM / llama.cpp 的
	// chat_template_kwargs。model / messages / stream 由程序自己填，写了也会被忽略。
	ExtraBody map[string]any `json:"extra_body,omitempty"`
}

func (c *llmConfig) concurrency() int {
	if c.Concurrency < 1 {
		return llmDefaultConcurrency
	}
	return c.Concurrency
}

func (c *llmConfig) timeout() time.Duration {
	if c.TimeoutSec < 1 {
		return llmDefaultTimeoutSec * time.Second
	}
	return time.Duration(c.TimeoutSec) * time.Second
}

func (c *llmConfig) historyChars() int {
	if c.HistoryChars < 500 {
		return llmDefaultHistoryChars
	}
	return c.HistoryChars
}

func (c *llmConfig) maxMessages() int {
	if c.MaxMessages < 1 {
		return llmDefaultMaxMessages
	}
	if c.MaxMessages > 500 {
		return 500
	}
	return c.MaxMessages
}

// displayName 界面上显示的模型名字：llm.json 的 display_name，没写、或者只写了空白，就是「本地模型」。
func (c *llmConfig) displayName() string {
	name := strings.TrimSpace(c.DisplayName)
	if name == "" {
		return llmDefaultDisplayName
	}
	if r := []rune(name); len(r) > llmMaxDisplayNameRunes {
		name = string(r[:llmMaxDisplayNameRunes])
	}
	return name
}

// llmRoot 接口地址的根：填到 /v1 或 /v1/ 都可以，直接填完整的 .../chat/completions 也认。
// llm.json 和界面里添加的模型供应商（provider.go）用的是同一种写法。
func llmRoot(baseURL string) string {
	return strings.TrimSuffix(strings.TrimRight(strings.TrimSpace(baseURL), "/"), "/chat/completions")
}

// endpoint 把接口地址补成完整的 chat/completions 地址。
func (c *llmConfig) endpoint() string {
	return llmRoot(c.BaseURL) + "/chat/completions"
}

func (c *llmConfig) validate() error {
	switch {
	case !strings.HasPrefix(strings.TrimSpace(c.BaseURL), "http://") && !strings.HasPrefix(strings.TrimSpace(c.BaseURL), "https://"):
		return errors.New("base_url 需以 http:// 或 https:// 开头")
	case strings.TrimSpace(c.Model) == "":
		return errors.New("model 不能为空")
	}
	return nil
}

// parseLLMConfig 解析并校验一份配置文本。
func parseLLMConfig(data []byte) (*llmConfig, error) {
	var c llmConfig
	if err := json.Unmarshal(data, &c); err != nil {
		return nil, err
	}
	if err := c.validate(); err != nil {
		return nil, err
	}
	return &c, nil
}

// llmSettings 持有当前生效的配置。文件在运行期间被修改或删除时会自动重新读取
// （换模型、改密钥、临时关掉功能都不用重启）；新内容不合法时继续用上一份有效配置。
type llmSettings struct {
	path string // 为空表示不读文件（测试里直接注入配置）

	mu      sync.Mutex
	cfg     *llmConfig
	cfgJSON string // 当前配置的 JSON 文本，用来判断重读后内容有没有变
	sig     string // 文件签名：存在性 + 大小 + 修改时间
	checked time.Time
}

// loadLLMSettings 读取 path 处的 llm.json。文件不存在不是错误：机器人功能保持关闭。
func loadLLMSettings(path string) *llmSettings {
	l := &llmSettings{path: path}
	if path == "" {
		return l
	}
	l.mu.Lock()
	l.refreshLocked(true)
	l.mu.Unlock()
	if l.cfg != nil {
		log.Printf("bots enabled (llm: %s, model: %s)", l.cfg.endpoint(), l.cfg.Model)
	} else {
		// 这里不再说「机器人功能关闭」：管理员还可以在界面里配模型供应商，开没开要看整份名册（server.botsAvailable）
		log.Printf("no built-in model config: %s not found or invalid (optional; add model providers in the settings, or copy llm.example.json)", path)
	}
	return l
}

// staticLLMSettings 用一份现成的配置构造（不读文件），测试用。
func staticLLMSettings(c *llmConfig) *llmSettings {
	return &llmSettings{cfg: c}
}

func fileSignature(path string) string {
	st, err := os.Stat(path)
	if err != nil {
		return "missing"
	}
	return fmt.Sprintf("%d|%d|%d", st.Size(), st.ModTime().UnixNano(), 1)
}

// refreshLocked 重新读文件（需持锁）。force 为真时忽略签名直接读。
// 文件被删除 → 功能关闭；文件暂时读不到或不合法（多半是正写到一半）→ 沿用上一份有效配置。
func (l *llmSettings) refreshLocked(force bool) bool {
	sig := fileSignature(l.path)
	if !force && sig == l.sig {
		return false
	}
	l.sig = sig
	if sig == "missing" {
		if l.cfg != nil {
			l.cfg, l.cfgJSON = nil, ""
			if !force {
				log.Printf("llm config removed - bots disabled")
			}
		}
		return true
	}
	b, err := os.ReadFile(l.path)
	if err != nil {
		log.Printf("llm config %s: %v", l.path, err)
		return true
	}
	c, err := parseLLMConfig(b)
	if err != nil {
		log.Printf("llm config %s: %v (keeping the previous config)", l.path, err)
		return true
	}
	normalized, _ := json.Marshal(c)
	if string(normalized) != l.cfgJSON {
		l.cfg, l.cfgJSON = c, string(normalized)
		if !force {
			log.Printf("llm config reloaded (model: %s)", c.Model)
		}
	}
	return true
}

// Get 返回当前生效的配置；没有配置（或配置不合法）时 ok=false。
func (l *llmSettings) Get() (*llmConfig, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.path != "" && time.Since(l.checked) >= llmSettingsCheckEvery {
		l.checked = time.Now()
		l.refreshLocked(false)
	}
	if l.cfg == nil {
		return nil, false
	}
	return l.cfg, true
}

// Enabled 机器人功能是否开启（llm.json 存在且合法）。
func (l *llmSettings) Enabled() bool {
	_, ok := l.Get()
	return ok
}

// ---- 调模型 ----

type llmMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

var errLLMContext = errors.New("模型拒绝了这批消息（多为上下文超长）")

type llmStatusError struct {
	status int
	body   string
}

func (e *llmStatusError) Error() string {
	return fmt.Sprintf("模型接口返回 %d", e.status)
}

// isContextOverflow 模型是否以“请求不合法/太长”拒绝了这批消息：400 多为上下文超长，
// 个别服务用 413。这类错误在历史减半后有机会成功。
func isContextOverflow(err error) bool {
	var se *llmStatusError
	if errors.As(err, &se) {
		return se.status == http.StatusBadRequest || se.status == http.StatusRequestEntityTooLarge
	}
	return errors.Is(err, errLLMContext)
}

func (c *llmConfig) newClient() *http.Client {
	return &http.Client{Timeout: c.timeout()}
}

// complete 发一次非流式的 chat/completions 请求，返回助手的回复文本。
func (c *llmConfig) complete(ctx context.Context, msgs []llmMessage) (string, error) {
	body := map[string]any{"model": c.Model, "messages": msgs, "stream": false}
	if c.MaxTokens > 0 {
		body["max_tokens"] = c.MaxTokens
	}
	if c.Temperature != nil {
		body["temperature"] = *c.Temperature
	}
	for k, v := range c.ExtraBody {
		if k == "model" || k == "messages" || k == "stream" {
			continue
		}
		body[k] = v
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint(), bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}
	resp, err := c.newClient().Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, llmMaxResponseBytes))
	if err != nil {
		return "", err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", &llmStatusError{status: resp.StatusCode, body: string(data)}
	}
	var out struct {
		Choices []struct {
			Message struct {
				Content json.RawMessage `json:"content"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return "", fmt.Errorf("模型返回的内容无法解析")
	}
	if out.Error != nil {
		return "", errors.New("模型返回了错误")
	}
	if len(out.Choices) == 0 {
		return "", errors.New("模型没有返回内容")
	}
	text := decodeLLMContent(out.Choices[0].Message.Content)
	if strings.TrimSpace(text) == "" {
		return "", errors.New("模型返回了空内容")
	}
	return text, nil
}

// decodeLLMContent content 既可能是字符串，也可能是 [{type:"text", text:...}] 这样的分段数组。
func decodeLLMContent(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &parts); err != nil {
		return ""
	}
	var b strings.Builder
	for _, p := range parts {
		if p.Type == "text" || p.Type == "output_text" || p.Type == "" {
			b.WriteString(p.Text)
		}
	}
	return b.String()
}

// cleanBotReply 整理模型输出，变成可以直接发出去的一条消息：
// 去掉有些模型混在正文里的 <think> 推理段，统一换行，限制长度。
func cleanBotReply(text string) string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")
	if i := strings.Index(text, "<think>"); i >= 0 {
		if j := strings.Index(text[i:], "</think>"); j >= 0 {
			text = text[:i] + text[i+j+len("</think>"):]
		} else {
			text = text[:i] // 推理没结束就被截断：正文还没有开始
		}
	}
	text = strings.TrimSpace(text)
	if n := len([]rune(text)); n > botMaxReplyRunes {
		text = strings.TrimSpace(string([]rune(text)[:botMaxReplyRunes])) + "…"
	}
	return text
}
