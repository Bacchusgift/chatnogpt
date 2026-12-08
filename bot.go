package main

// 机器人回复器。
//
// 人的消息落下后，这里判断会话里的每个机器人该不该回；该回的排成任务，调大模型
// 生成，再以机器人的身份走普通消息通道（落库 → 广播）发出去——所以机器人消息的
// 样子和其他人的完全一样，“思考中 / 已思考 N 秒”和打字机都是现成的。
//
//   - 同一个会话同时只有一个生成任务；生成期间新的触发先合并，当前这轮结束后
//     最多再补一轮（用最新历史）。并发名额按模型算：用同一个来源（llm.json，或者同一个供应商）的
//     机器人共用它的「同时生成数」，不同供应商之间互不占用。
//   - 生成期间每隔几秒以机器人身份广播一次 typing，前端的“思考中”就不会消失。
//   - 任务只在内存里：服务重启后不恢复。
//   - 机器人自己的消息不再触发任何机器人。
//   - 什么时候回：私聊里有问必答；群里被 @ 或者被引用才回。机器人是参与者，
//     没有专属的聊天规则开关。
//   - 一对一会话里只回用得了它的人的话：别人创建的机器人改回「私人」以后，对其他人不再回话
//     （生成做到一半被改回去，那条回复也不发）；群聊里不看这个，改回「私人」时它已经退群了。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"
)

var (
	botTypingInterval = 5 * time.Second        // 前端 30 秒没收到 typing 会自动收起“思考中”
	botQueueTTL       = 2 * time.Minute        // 排队超过这么久的触发直接丢弃
	botOpenDelay      = 600 * time.Millisecond // 开场白/进群介绍前停一下，等对方连上会话
	botMaxReplyRunes  = 2000                   // 单条机器人消息的长度上限
)

var (
	errBotGone    = errors.New("机器人已不可用")
	errBotExpired = errors.New("触发排队超时")
	// errBotNoModel 这个机器人现在没有能用的模型：自带的那个已经不在供应商的名单里，站点又没有默认模型
	errBotNoModel = errors.New("没有可用的模型")
)

type botTaskKind int

const (
	botTaskReply botTaskKind = iota // 回应会话里的新消息
	botTaskGreet                    // 有人打开和机器人的私聊、会话里还没有消息：开场白
	botTaskIntro                    // 被拉进群聊：自我介绍
)

type botTask struct {
	botID    string
	kind     botTaskKind
	enqueued time.Time
	// triggerID 触发这次回复的那条消息（合并后是最新的一条）：机器人刚进群的那一秒里，
	// 靠它把“加入之后”的消息和加入之前的区分开
	triggerID string
}

// botConv 一个会话的待办：同一机器人最多占一个位置。
type botConv struct {
	pending []*botTask
}

type botEngine struct {
	srv *server
	llm *llmSettings

	mu      sync.Mutex
	convs   map[string]*botConv // 有待办任务的会话
	pumping map[string]bool     // 正在跑任务的会话（每个会话一个协程）
	once    map[string]bool     // 做过开场白 / 进群介绍的 会话+机器人
	// sems 每个模型来源一个并发名额（键见 modelChoice.key）：llm.json 一个，界面里配的每个供应商各一个，互不占用
	sems map[string]chan struct{}
}

func newBotEngine(s *server) *botEngine {
	return &botEngine{
		srv: s, llm: s.llm,
		convs: map[string]*botConv{}, pumping: map[string]bool{}, once: map[string]bool{},
		sems: map[string]chan struct{}{},
	}
}

// enabled 这个站点现在有没有能用的模型（llm.json 在，或者有哪个模型供应商带着模型）。没有时机器人不回话。
func (e *botEngine) enabled() bool { return e.srv.botsAvailable() }

// ---- 触发 ----

// onMessage 每条消息落库并广播后调用：决定会话里的机器人谁该回。
// 发送者是机器人时什么都不做。
func (e *botEngine) onMessage(convID string, m *Message) {
	if !e.enabled() {
		return
	}
	s := e.srv.store
	bots := s.ConversationBots(convID)
	if len(bots) == 0 {
		return
	}
	for _, b := range bots {
		if b.ID == m.SenderID {
			return // 机器人永远不回应机器人
		}
	}
	text := m.Content
	hasText := strings.TrimSpace(text) != ""
	// 引用回复了谁
	repliedBot := ""
	if m.ReplyTo != "" {
		if sender, ok := s.MessageSender(convID, m.ReplyTo); ok {
			repliedBot = sender
		}
	}
	// 发送者眼里的会话：一对一的还是群聊。它刚发出消息，一定是现存的成员
	conv, err := s.GetConv(convID, m.SenderID)
	if err != nil {
		return
	}
	private := conv.Kind == 0
	any := false
	for i := range bots {
		b := &bots[i]
		if isSpeaker(b) {
			continue // 对话方不是大模型：引擎完全不管它，它说什么由插件经 say 接口交进来
		}
		// 一对一会话里只回用得了它的人的话：别人创建的机器人改回「私人」以后，那段旧对话还在，但它不再回话。
		// 群里不看这个——它只会在用得了它的人建的群里（改回「私人」的时候已经退群了）。
		if private && !botUsableBy(b, m.SenderID) {
			continue
		}
		if (hasText && mentionsName(text, b.Name)) || b.ID == repliedBot {
			any = true
			e.enqueue(convID, botTaskReply, b.ID, m.ID)
		}
	}
	if any {
		return
	}
	if !hasText && m.ImageID == "" {
		return
	}
	// 没点到任何人：私聊里有问必答
	if !private {
		return
	}
	for i := range bots {
		if !isSpeaker(&bots[i]) && botUsableBy(&bots[i], m.SenderID) {
			e.enqueue(convID, botTaskReply, bots[i].ID, m.ID)
		}
	}
}

// mentionsName 文本里有没有「@名字」。名字后面必须紧跟空白、标点或结尾，
// 这样“@小助手”不会被“@小助手2”误触发；全角的 ＠ 也认。
func mentionsName(text, name string) bool {
	if name == "" {
		return false
	}
	for from := 0; from < len(text); {
		i := strings.Index(text[from:], name)
		if i < 0 {
			return false
		}
		i += from
		from = i + len(name)
		if i == 0 {
			continue // 名字在开头，前面没有 @
		}
		before := []rune(text[:i])
		if last := before[len(before)-1]; last != '@' && last != '＠' {
			continue
		}
		rest := []rune(text[from:])
		// 形如 x@名字.com 的是邮箱或网址，不是在叫它
		if len(rest) >= 2 && rest[0] == '.' && unicode.IsLetter(rest[1]) {
			continue
		}
		if len(rest) == 0 || isMentionBreak(rest[0]) {
			return true
		}
	}
	return false
}

// isMentionBreak @ 提及前后允许出现的字符：空白、标点、符号（不含字母、数字、汉字）。
func isMentionBreak(r rune) bool {
	return unicode.IsSpace(r) || unicode.IsPunct(r) || unicode.IsSymbol(r)
}

// maybeGreet 有人打开与机器人的私聊、会话里还没有任何消息时，让机器人先开口。
// 谁打开都算——创建者，或者用这个机器人的其他人；每个会话只做一次。
func (e *botEngine) maybeGreet(convID, userID string, c convOut) {
	if !e.enabled() || c.Kind != 0 || !c.PeerBot || c.PeerBotDeleted || c.PeerID == "" {
		return
	}
	e.greet(convID, userID, c.PeerID)
}

// greet 在 userID 和机器人 botID 的私聊 convID 里打招呼。会话详情那一层用 maybeGreet；
// 从 /api/conversations/with、/new 打开时手头只有会话 id 和对方是谁，直接调这里。
// 真正开口之前还会再看一眼这个会话是不是真的还空着（见 buildPrompt）。
func (e *botEngine) greet(convID, userID, botID string) {
	if !e.enabled() {
		return
	}
	bot, ok := e.srv.store.BotByID(botID)
	if !ok || isSpeaker(bot) || !botUsableBy(bot, userID) {
		return // 别人改回「私人」的机器人：那段旧对话还在，但它不再对这个人开口。对话方永远不开口
	}
	if !e.markOnce(onceKey(convID, botTaskGreet, botID)) {
		return
	}
	e.enqueue(convID, botTaskGreet, bot.ID, "")
}

// intro 机器人被加进群聊后说一句自我介绍（每个会话只做一次）。对话方进不了群（邀请名单里挡了），
// 这里也守一道。
func (e *botEngine) intro(convID, botID string) {
	if !e.enabled() {
		return
	}
	if bot, ok := e.srv.store.BotByID(botID); ok && isSpeaker(bot) {
		return
	}
	if !e.markOnce(onceKey(convID, botTaskIntro, botID)) {
		return
	}
	e.enqueue(convID, botTaskIntro, botID, "")
}

// onceKey 一次性任务在登记里的名字：开场白按会话，进群介绍按会话加机器人。
func onceKey(convID string, kind botTaskKind, botID string) string {
	if kind == botTaskIntro {
		return "intro:" + convID + "|" + botID
	}
	return "greet:" + convID
}

func (e *botEngine) markOnce(key string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.once[key] {
		return false
	}
	e.once[key] = true
	return true
}

// forget 撤回一次性的登记：这次没能开口，下次还可以来。
func (e *botEngine) forget(key string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	delete(e.once, key)
}

// ---- 排队：每个会话一个协程，按先后跑任务 ----

func (e *botEngine) enqueue(convID string, kind botTaskKind, botID, triggerID string) {
	t := botTask{botID: botID, kind: kind, enqueued: time.Now(), triggerID: triggerID}
	e.mu.Lock()
	st := e.convs[convID]
	if st == nil {
		st = &botConv{}
		e.convs[convID] = st
	}
	merged := false
	for _, p := range st.pending {
		if p.botID == t.botID {
			// 这个机器人已经排着了：合并成一轮，等当前这轮结束后用最新历史补一次
			p.enqueued, p.triggerID = t.enqueued, t.triggerID
			if t.kind != botTaskReply {
				p.kind = t.kind
			}
			merged = true
			break
		}
	}
	if !merged {
		st.pending = append(st.pending, &t)
	}
	if !e.pumping[convID] {
		e.pumping[convID] = true
		go e.pump(convID)
	}
	e.mu.Unlock()
}

func (e *botEngine) pump(convID string) {
	for {
		e.mu.Lock()
		st := e.convs[convID]
		if st == nil || len(st.pending) == 0 {
			// 取任务、判定退出、注销协程都在这一次加锁里完成，enqueue 不会漏掉协程
			delete(e.convs, convID)
			delete(e.pumping, convID)
			e.mu.Unlock()
			return
		}
		t := st.pending[0]
		st.pending = st.pending[1:]
		e.mu.Unlock()
		e.run(convID, t)
	}
}

// idle 引擎是否没有任何待办或在跑的任务（测试用）。
func (e *botEngine) idle() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.convs) == 0
}

// waitIdle 等引擎把现有任务跑完（测试用）。
func (e *botEngine) waitIdle(timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if e.idle() {
			return true
		}
		time.Sleep(10 * time.Millisecond)
	}
	return e.idle()
}

// pause 睡一会儿；这段时间里触发过期了就返回 false。
func (e *botEngine) pause(d time.Duration, t *botTask) bool {
	remaining := botQueueTTL - time.Since(t.enqueued)
	if remaining <= 0 {
		return false
	}
	if d > remaining {
		d = remaining
	}
	time.Sleep(d)
	return time.Since(t.enqueued) < botQueueTTL
}

func (e *botEngine) run(convID string, t *botTask) {
	// 开场白和进群介绍稍等一下：对方通常是刚打开会话，等它连上再开始“思考中”
	if t.kind != botTaskReply && !e.pause(botOpenDelay, t) {
		e.forget(onceKey(convID, t.kind, t.botID)) // 排队太久没能开口：不算做过，下次打开会话时还会打招呼
		return
	}
	started := time.Now()
	stop := e.startTyping(convID, t.botID, started)
	text, err := e.generate(convID, t)
	stop()
	e.srv.typing.clear(convID, t.botID) // 回复马上发出（或者这一轮失败了）：侧栏里它不再是「处理中」
	if err != nil {
		e.abort(convID, t, err)
		return
	}
	e.say(convID, t.botID, text)
}

// abort 生成失败：不发消息。已经显示过“思考中”的要让它收起来。
func (e *botEngine) abort(convID string, t *botTask, err error) {
	if errors.Is(err, errBotGone) {
		e.errorEvent(convID, t.botID, "gone")
		return
	}
	if errors.Is(err, errBotNoModel) && t.kind == botTaskReply {
		// 它没有能用的模型了（自带的那一个不在名单里，站点又没有默认）：不发消息，思考行收起，不卡着。
		// 页面上照实说一句「它现在没有可用的模型」（nomodel，谁都看得到的是同一句中性的话）；
		// 创建者另在设置面板里看到提示和「重新选择」。开场白和进群介绍走下面那条固定文案
		e.errorEvent(convID, t.botID, "nomodel")
		return
	}
	if t.kind != botTaskReply {
		// 开场白 / 进群介绍在模型不可用时用固定文案
		if bot, ok := e.srv.store.BotByID(t.botID); ok {
			e.say(convID, t.botID, fmt.Sprintf("你好，我是%s。", bot.Name))
			return
		}
		e.errorEvent(convID, t.botID, "gone")
		return
	}
	log.Printf("bot %s in %s: %v", t.botID, convID, modelErrText(err))
	e.errorEvent(convID, t.botID, "unavailable")
}

// modelErrText 调模型失败的原因，写日志用。不带接口地址，只留最后一段原因：
// 关于模型供应商，日志里只写供应商的名称和模型名，别的东西（地址、那边回的原文）一律不进日志。
func modelErrText(err error) string {
	var se *llmStatusError
	if errors.As(err, &se) {
		return se.Error()
	}
	var ue *url.Error
	if errors.As(err, &ue) && ue.Err != nil {
		return ue.Err.Error()
	}
	return err.Error()
}

// errorEvent 让前端收起这个机器人的“思考中”，不发消息。
// reason：gone（它被删除或移出了会话，页面只收起不提示）、unavailable（提示稍后再试）、nomodel（提示它现在没有可用的模型）。
func (e *botEngine) errorEvent(convID, botID, reason string) {
	name := ""
	if bot, ok := e.srv.store.BotByID(botID); ok {
		name = bot.Name
	}
	payload, _ := json.Marshal(map[string]any{
		"type": "bot_error", "conv_id": convID, "sender_id": botID, "nickname": name, "reason": reason,
	})
	e.srv.hub.broadcast(convID, payload, nil)
}

// startTyping 立刻广播一次 typing，然后每隔 botTypingInterval 再广播一次，直到 stop。
// 返回的 stop 返回之后不会再有这个机器人的 typing 发出去。
func (e *botEngine) startTyping(convID, botID string, started time.Time) (stop func()) {
	done, exited := make(chan struct{}), make(chan struct{})
	e.typing(convID, botID, started)
	go func() {
		defer close(exited)
		ticker := time.NewTicker(botTypingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				e.typing(convID, botID, started)
			case <-done:
				return
			}
		}
	}()
	return func() {
		close(done)
		<-exited
	}
}

func (e *botEngine) typing(convID, botID string, started time.Time) {
	bot, ok := e.srv.store.BotByID(botID)
	if !ok {
		return
	}
	// elapsed_ms：前端用它还原“已思考 N 秒”，不依赖客户端时钟
	payload, _ := json.Marshal(map[string]any{
		"type": "typing", "sender_id": bot.ID, "nickname": bot.Name,
		"elapsed_ms": time.Since(started).Milliseconds(),
	})
	e.srv.hub.broadcast(convID, payload, nil)
	e.srv.typing.touch(convID, bot.ID, botTypingHold()) // 侧栏的会话列表靠它显示「处理中」
}

// ---- 生成 ----

// semaphore 这个模型来源的并发名额。上限变了就换一个新的通道：还在名额里的那几轮手里拿着旧的，放完就完了。
func (e *botEngine) semaphore(key string, n int) chan struct{} {
	e.mu.Lock()
	defer e.mu.Unlock()
	if sem, ok := e.sems[key]; ok && cap(sem) == n {
		return sem
	}
	sem := make(chan struct{}, n)
	e.sems[key] = sem
	return sem
}

// generate 等这个模型所属来源的并发名额、按最新历史拼提示词、调模型，返回要发送的文本。
// 这个机器人用哪个模型见 server.botModel：自己带的优先，没有就用站点默认。
func (e *botEngine) generate(convID string, t *botTask) (string, error) {
	bot, ok := e.srv.store.BotByID(t.botID)
	if !ok {
		return "", errBotGone
	}
	def, hasDef := e.srv.defaultModelChoice()
	choice, _, ok := e.srv.botModel(bot, def, hasDef)
	if !ok {
		// 一个能用的模型都没有：不卡着，交给 abort 收尾（开场白用固定文案，回复走出错事件）
		return "", errBotNoModel
	}
	cfg := choice.cfg

	sem := e.semaphore(choice.key, cfg.concurrency())
	// 等名额；排队超过 TTL 的触发直接丢弃
	if remaining := botQueueTTL - time.Since(t.enqueued); remaining > 0 {
		timer := time.NewTimer(remaining)
		select {
		case sem <- struct{}{}:
			timer.Stop()
		case <-timer.C:
			return "", errBotExpired
		}
	} else {
		return "", errBotExpired
	}
	defer func() { <-sem }()
	if !e.enabled() {
		return "", errBotGone // 等着等着站点一个能用的模型都没有了
	}
	// 排队期间创建者可能给它改了模型：轮到它了再看一眼现在用哪个
	if bot, ok = e.srv.store.BotByID(t.botID); !ok {
		return "", errBotGone
	}
	def, hasDef = e.srv.defaultModelChoice()
	if choice, _, ok = e.srv.botModel(bot, def, hasDef); !ok {
		return "", errBotNoModel
	}
	cfg = choice.cfg
	// 排队期间可能又有新消息：轮到它了才取历史
	prompt, err := e.buildPrompt(convID, bot, t, cfg)
	if err != nil {
		return "", err
	}

	ctx, cancel := context.WithTimeout(context.Background(), cfg.timeout())
	defer cancel()
	history := prompt.history
	if history[len(history)-1].Role == "assistant" {
		// 它上一条回复落下之后，又有人发了消息没来得及回（排队时合并进来的）
		history = append(history, llmMessage{Role: "user", Content: "（上面还有我没回复到的消息，请接着回应）"})
	}
	for attempt := 0; ; attempt++ {
		reply, err := cfg.complete(ctx, append([]llmMessage{{Role: "system", Content: prompt.system}}, history...))
		if err == nil {
			if out := cleanBotReply(reply); out != "" {
				return out, nil
			}
			err = errors.New("模型返回了空内容")
		}
		if !isContextOverflow(err) || attempt >= 2 || len(history) <= 1 {
			return "", err
		}
		// 模型嫌上下文太长（400）：历史减半再试，最多两次
		log.Printf("bot %s in %s: context too long, retrying with half the history", t.botID, convID)
		history = halveHistory(history)
	}
}

// halveHistory 只留最新的一半，并去掉开头孤零零的机器人发言。
func halveHistory(h []llmMessage) []llmMessage {
	out := h[len(h)/2:]
	for len(out) > 0 && out[0].Role == "assistant" {
		out = out[1:]
	}
	return out
}

type botPrompt struct {
	system  string
	history []llmMessage
}

func (e *botEngine) buildPrompt(convID string, bot *Bot, t *botTask, cfg *llmConfig) (*botPrompt, error) {
	s := e.srv.store
	// 从机器人自己的角度看这个会话：它还在不在里面、是什么类型、对方是谁
	d, err := s.ConvDetail(convID, bot.ID)
	if err != nil || !maySpeakIn(bot, d) {
		return nil, errBotGone
	}
	joinMark, ok := s.ConvMemberJoinMark(convID, bot.ID)
	if !ok {
		return nil, errBotGone
	}
	group := d.Kind == 1

	if t.kind != botTaskReply {
		ask := "（请发送你的开场白）"
		if t.kind == botTaskGreet {
			// 会话里已经有消息就不再打招呼：那条消息走普通回复
			if msgs, err := s.HistoryMessages(convID, bot.ID, 0, 0, "", 1); err != nil || len(msgs) > 0 {
				return nil, errBotGone
			}
			return &botPrompt{
				system: botSystemPrompt(bot, false) + "\n\n现在由你先开口：这是你和" + d.PeerNickname +
					"的第一次对话。发一句开场白——打个招呼，用一两句话说说你能帮上什么忙，带上你自己的语气。",
				history: []llmMessage{{Role: "user", Content: ask}},
			}, nil
		}
		return &botPrompt{
			system: botSystemPrompt(bot, true) + "\n\n你刚被邀请加入群聊「" + d.Title +
				"」。在群里发一条简短的自我介绍：一两句话，说说你是谁、能帮大家做什么。",
			history: []llmMessage{{Role: "user", Content: "（请发送你的自我介绍）"}},
		}, nil
	}

	msgs, err := s.HistoryMessages(convID, bot.ID, 0, 0, "", cfg.maxMessages())
	if err != nil {
		return nil, errBotGone
	}
	s.MarkConvRead(convID, bot.ID)
	history := renderHistory(msgs, joinMark, t.triggerID, bot, group, cfg.historyChars())
	if history == nil {
		return nil, errBotGone
	}
	return &botPrompt{system: botSystemPrompt(bot, group), history: history}, nil
}

// botSystemPrompt 人设（留空用默认）+ 对话说明。
// botClockLine 现在是什么时候（服务器本地时区）。模型自己不知道日期和时间，
// 回答「今天几号」这类问题靠的是这一行。
func botClockLine(at time.Time) string {
	weekdays := [...]string{"星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"}
	return "现在是 " + at.Format("2006年1月2日") + " " + weekdays[at.Weekday()] + " " + at.Format("15:04") + "。"
}

// botSystemPrompt 人设（留空用默认）+ 对话说明。每次请求都重新拼，所以带着当前时间。
func botSystemPrompt(bot *Bot, group bool) string {
	persona := bot.Persona
	if persona == "" {
		persona = "你性格友善、轻松，有一点幽默感，有自己的看法；关心对方的感受，说话直截了当。"
	}
	scope := "正在和别人一对一聊天"
	if group {
		scope = "正在一个多人群聊里和大家聊天"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "你叫「%s」，是聊天软件里的一个机器人，%s。%s\n\n%s\n\n请遵守：\n",
		bot.Name, scope, botClockLine(time.Unix(now(), 0)), persona)
	b.WriteString("1. 这是聊天，不是写文章：像真人发消息那样说话，简短、口语化，通常一到三句；对方明确要长内容时才展开。\n")
	b.WriteString("2. 只输出你要发送的那段话，用纯文本：不用 Markdown（不要 #、*、- 列表、表格、代码块），不写旁白和动作描写。\n")
	b.WriteString("3. 用对方使用的语言回答，可以像朋友一样称呼对方。\n")
	b.WriteString("4. 消息里的「[图片]」表示对方发了一张图片，你看不到图片内容，不要猜测或假装看过。\n")
	last := 6
	if group {
		b.WriteString("5. 群里每个人的消息写成「名字：内容」；「（回应某某的那条消息）」表示它引用回复了某某的那条消息。\n")
		b.WriteString("6. 一次可能连着看到好几个人发的多条消息：先看清谁在跟你说话，再回应，不必逐条回答。\n")
		last = 7
	} else {
		b.WriteString("5. 这是一对一聊天，对方的消息都是对你说的。\n")
	}
	fmt.Fprintf(&b, "%d. 不确定的事就说不确定，不要编造事实；被问到日期、时间时，以上面给出的“现在”为准。\n", last)
	return b.String()
}

type botTurn struct {
	self bool // 机器人自己说的话
	text string
}

// renderHistory 把会话消息整理成给模型看的对话：机器人的话是 assistant，其余合并成 user。
// 只取机器人加入之后的消息（joinMark 是它加入时会话里的最后一条消息），按字符预算从
// 最新往前截；返回 nil 表示没有任何可以回应的人的消息。
//
// “加入之后”按时间算而不是按列表位置算：数据库后端里同一秒内的消息先后不确定，
// 靠位置切会切错。代价是加入那一秒里、触发消息之外的消息看不到——只有一秒，可以接受。
func renderHistory(msgs []*Message, joinMark, triggerID string, bot *Bot, group bool, budget int) []llmMessage {
	byID := make(map[string]*Message, len(msgs))
	for _, m := range msgs {
		byID[m.ID] = m
	}
	joinedBefore := int64(-1) // -1 = 没有加入标记，或标记比这次取回来的范围还早
	if mk := byID[joinMark]; mk != nil {
		joinedBefore = mk.TS
	}
	turns := make([]botTurn, 0, len(msgs))
	for _, m := range msgs {
		if m.TS <= joinedBefore && m.ID != triggerID {
			continue // 加入之前（或加入那一秒里）的消息不看
		}
		if m.SenderID == bot.ID {
			if strings.TrimSpace(m.Content) != "" {
				turns = append(turns, botTurn{self: true, text: m.Content})
			}
			continue
		}
		text := m.Content
		if m.ImageID != "" {
			if text != "" {
				text = "[图片] " + text
			} else {
				text = "[图片]"
			}
		}
		if strings.TrimSpace(text) == "" || (m.Content == recalledMessageText && m.ImageID == "") {
			continue
		}
		if group {
			text = m.Nickname + "：" + text
		}
		if m.ReplyTo != "" {
			if src := byID[m.ReplyTo]; src != nil {
				if src.SenderID == bot.ID {
					text += "（回应你的那条消息）"
				} else {
					text += "（回应" + src.Nickname + "的那条消息）"
				}
			}
		}
		turns = append(turns, botTurn{text: text})
	}

	used, start := 0, len(turns)
	for i := len(turns) - 1; i >= 0; i-- {
		cost := len([]rune(turns[i].text)) + 8
		// 最新的一条无论如何都带上，再往前按预算截
		if i < len(turns)-1 && used+cost > budget {
			break
		}
		used += cost
		start = i
	}
	var history []llmMessage
	for i := start; i < len(turns); {
		if turns[i].self {
			history = append(history, llmMessage{Role: "assistant", Content: turns[i].text})
			i++
			continue
		}
		var parts []string
		for ; i < len(turns) && !turns[i].self; i++ {
			parts = append(parts, turns[i].text)
		}
		history = append(history, llmMessage{Role: "user", Content: strings.Join(parts, "\n")})
	}
	// 开头没有对应提问的机器人旧发言去掉，免得模型接着自说自话
	for len(history) > 0 && history[0].Role == "assistant" {
		history = history[1:]
	}
	for _, h := range history {
		if h.Role == "user" {
			return history
		}
	}
	return nil
}

// maySpeakIn 机器人此刻在这个会话里还能不能说话。d 是它自己读到的会话（读不到就不在会话里了）：
// 群聊里只要是成员就行；一对一会话里，对方得是用得了它的人——创建者本人，或者它是公开的。
func maySpeakIn(bot *Bot, d convOut) bool {
	return d.Kind != 0 || botUsableBy(bot, d.PeerID)
}

// say 以机器人的身份把回复发进会话。走的是和人发消息同一个函数。
func (e *botEngine) say(convID, botID, text string) {
	bot, ok := e.srv.store.BotByID(botID)
	if !ok || !e.enabled() {
		e.errorEvent(convID, botID, "gone")
		return
	}
	// 生成做到一半，可见范围被改回「私人」：对别人不再回话，这条不发
	if d, err := e.srv.store.ConvDetail(convID, bot.ID); err != nil || !maySpeakIn(bot, d) {
		e.errorEvent(convID, botID, "gone")
		return
	}
	if _, err := e.srv.deliverMessage(convID, bot.ID, bot.Name, text, "", "", "", ""); err != nil {
		// 生成期间它被移出了会话：这条回复丢掉
		e.errorEvent(convID, botID, "gone")
	}
}

// ---- HTTP：/api/bots ----

// botView 一个机器人给前端的样子。
// model_name 是它用的模型在界面上叫什么——别人只看得到这个：供应商的 id 和真正的模型名不出服务端，地址和密钥更不出。
// 头像两项总会带着：avatar_image 非空就用这张图（/api/images/{id}），否则看 avatar_preset（预设形象的编号），都没有就是还没选。
// def、hasDef 是站点默认模型：一次请求里算一遍就够，免得名册里每个机器人都去问一遍。
// 创建者另外拿到三样（和人设一样只给它自己看）：provider_id、model（它自带的模型，空 = 跟着站点默认）、
// model_ok（自带的那个还在不在供应商的名单里；不在了界面上提示「重新选择」）。
func (s *server) botView(b *Bot, actorID string, def modelChoice, hasDef bool) map[string]any {
	choice, usable, _ := s.botModel(b, def, hasDef)
	v := map[string]any{
		"id": b.ID, "name": b.Name, "emoji": b.Emoji, "bio": b.Bio,
		"public": b.Public, "owner_id": b.OwnerID,
		"avatar_preset": b.AvatarPreset, "avatar_image": b.AvatarImage,
		"model_name": modelNameOf(choice),
		"mine":       b.OwnerID == actorID, "created_at": b.CreatedAt,
		// kind：空 = 普通机器人；speaker = 插件提供的对话方（前端给它带插件的中性标签、不显示机器人设置）
		"kind": b.Kind,
	}
	if isSpeaker(b) {
		v["plugin"] = b.Plugin
		v["ref"] = b.Ref
	}
	if b.OwnerID == actorID {
		v["persona"] = b.Persona // 人设只给创建者看
		v["provider_id"], v["model"], v["model_ok"] = b.ProviderID, b.Model, usable
	}
	return v
}

// modelNameOf 这个模型在界面上叫什么。一个能用的模型都没有时（name 是空的）就是「本地模型」。
func modelNameOf(c modelChoice) string {
	if c.name == "" {
		return llmDefaultDisplayName
	}
	return c.name
}

// checkBotAvatar 头像图片得是这个人自己用 /api/images 传上来的（所以一定是验过的 WebP），
// 而且当头像用的限到 256 KB 以内：名册一次要列出好几个头像。
func (s *server) checkBotAvatar(actorID, imageID string) error {
	imageID = strings.TrimSpace(imageID)
	if imageID == "" {
		return nil
	}
	owner := s.store.ImageOwner(imageID)
	if owner != actorID {
		return errors.New("头像图片不存在，请先上传")
	}
	if st, err := os.Stat(filepath.Join(s.store.Dir(), "images", owner, imageID+".webp")); err != nil || st.Size() > botMaxAvatarBytes {
		return fmt.Errorf("头像图片不能超过 %d KB", botMaxAvatarBytes>>10)
	}
	return nil
}

// handleBots GET 列出我能用的机器人；POST 新建。
// GET 回的三样：enabled（这个人现在有没有能用的模型——语义收窄成「能不能建/用普通的 AI 机器人」：
// 没有能用的模型时，普通的机器人不出现、也建不了（TestBotFeatureDisabled 盯着），
// 但对话方（kind=speaker，「阅读」）不依赖任何模型，照样列出、照样能用）；
// has_default（站点有没有默认模型——没有的话新建机器人时「模型」就得选）；
// model_name（站点默认模型在界面上叫什么，只有显示名）。
func (s *server) handleBots(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	switch r.Method {
	case http.MethodGet:
		def, hasDef := s.defaultModelChoice()
		enabled := s.anyModelFor(u)
		list := s.store.ListBots(u.ID)
		out := make([]map[string]any, 0, len(list))
		for i := range list {
			b := &list[i]
			if !enabled && !isSpeaker(b) {
				continue
			}
			out = append(out, s.botView(b, u.ID, def, hasDef))
		}
		writeJSON(w, http.StatusOK, map[string]any{"enabled": enabled, "bots": out, "model_name": modelNameOf(def), "has_default": hasDef})
	case http.MethodPost:
		if !s.anyModelFor(u) {
			writeErr(w, http.StatusNotFound, ErrBotDisabled)
			return
		}
		var req struct {
			Name         string `json:"name"`
			Emoji        string `json:"emoji"`
			Bio          string `json:"bio"`
			Persona      string `json:"persona"`
			Public       bool   `json:"public"`
			AvatarPreset int    `json:"avatar_preset"`
			AvatarImage  string `json:"avatar_image"`
			// 自带的模型：供应商 id 和它名单里的一个模型名。都不传 = 不自带，用站点默认
			ProviderID string `json:"provider_id"`
			Model      string `json:"model"`
		}
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if err := s.checkBotAvatar(u.ID, req.AvatarImage); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if err := s.checkBotModel(u, req.ProviderID, req.Model, false); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		bot, err := s.store.CreateBot(u.ID, req.Name, BotProfile{
			Emoji: req.Emoji, Bio: req.Bio, Persona: req.Persona, Public: req.Public,
			AvatarPreset: req.AvatarPreset, AvatarImage: req.AvatarImage,
			ProviderID: req.ProviderID, Model: req.Model,
		})
		if err != nil {
			writeErr(w, statusOf(err), err)
			return
		}
		// 建好就有一条和它的私聊，创建者点进去机器人会先开口
		conv, err := s.store.NewConvWith(u.ID, bot.ID)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		def, hasDef := s.defaultModelChoice()
		writeJSON(w, http.StatusOK, map[string]any{"bot": s.botView(bot, u.ID, def, hasDef), "conversation": conv})
	default:
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
	}
}

// handleBotSub PATCH 修改、DELETE 删除（都只有创建者可以）。
// PATCH 可以带 provider_id + model 换掉它自带的模型：服务端核对供应商存在、模型在它的名单里、这个账号现在能选它。
func (s *server) handleBotSub(w http.ResponseWriter, r *http.Request) {
	u := s.authUser(r)
	if u == nil {
		writeErr(w, http.StatusUnauthorized, ErrUnauthorized)
		return
	}
	if !s.botsAvailable() {
		writeErr(w, http.StatusNotFound, ErrBotDisabled)
		return
	}
	id := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/bots/"), "/")
	if id == "" || strings.Contains(id, "/") {
		http.NotFound(w, r)
		return
	}
	switch r.Method {
	case http.MethodPatch:
		var req struct {
			Name         *string `json:"name"`
			Emoji        *string `json:"emoji"`
			Bio          *string `json:"bio"`
			Persona      *string `json:"persona"`
			Public       *bool   `json:"public"`
			AvatarPreset *int    `json:"avatar_preset"`
			AvatarImage  *string `json:"avatar_image"`
			// 两个一起给：换成这个供应商的这个模型；provider_id 给空串 = 不再自带，改用站点默认
			ProviderID *string `json:"provider_id"`
			Model      *string `json:"model"`
		}
		if err := readJSON(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if req.Name == nil && req.Emoji == nil && req.Bio == nil && req.Persona == nil && req.Public == nil &&
			req.AvatarPreset == nil && req.AvatarImage == nil && req.ProviderID == nil {
			writeErr(w, http.StatusBadRequest, errors.New("没有要修改的内容"))
			return
		}
		// 要改它，先得看得到它、而且是创建者（和存储层同一个规矩）：别人的一律当成不存在
		cur, ok := s.store.BotByID(id)
		if !ok || !botUsableBy(cur, u.ID) {
			writeErr(w, http.StatusNotFound, ErrNotFound)
			return
		}
		if cur.OwnerID != u.ID {
			writeErr(w, http.StatusForbidden, ErrNotBotOwner)
			return
		}
		if req.AvatarImage != nil {
			if err := s.checkBotAvatar(u.ID, *req.AvatarImage); err != nil {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
		}
		if req.ProviderID != nil {
			if req.Model == nil {
				empty := ""
				req.Model = &empty
			}
			// 和它现在带的是同一个就不重新核对：取消共享、移出名单只影响以后能不能选，已经在用的照常
			same := cur.ProviderID == *req.ProviderID && cur.Model == *req.Model
			if err := s.checkBotModel(u, *req.ProviderID, *req.Model, same); err != nil {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
		}
		patch := BotPatch{
			Name: req.Name, Emoji: req.Emoji, Bio: req.Bio, Persona: req.Persona, Public: req.Public,
			AvatarPreset: req.AvatarPreset, AvatarImage: req.AvatarImage,
			ProviderID: req.ProviderID, Model: req.Model,
		}
		// 头像只能是图片或预设形象之一：这次设了其中一个，另一个跟着清掉
		switch {
		case req.AvatarImage != nil && strings.TrimSpace(*req.AvatarImage) != "":
			zero := 0
			patch.AvatarPreset = &zero
		case req.AvatarPreset != nil && *req.AvatarPreset != 0:
			empty := ""
			patch.AvatarImage = &empty
		}
		bot, err := s.store.UpdateBot(id, u.ID, patch)
		if err != nil {
			writeErr(w, botStatusOf(err), err)
			return
		}
		def, hasDef := s.defaultModelChoice()
		writeJSON(w, http.StatusOK, map[string]any{"bot": s.botView(bot, u.ID, def, hasDef)})
	case http.MethodDelete:
		if err := s.store.DeleteBot(id, u.ID); err != nil {
			writeErr(w, botStatusOf(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
	}
}

// botStatusOf 别人的私有机器人当成不存在（404）；看得到但不是创建者才是无权（403）。
func botStatusOf(err error) int {
	switch err {
	case ErrNotBotOwner:
		return http.StatusForbidden
	}
	return statusOf(err)
}

// botFeatureOff 机器人功能关闭时（站点一个能用的模型都没有），“把机器人选进会话”的请求一律当作找不到。
func (s *server) botFeatureOff(botID string) bool {
	if s.botsAvailable() {
		return false
	}
	_, isBot := s.store.BotByID(botID)
	return isBot
}

func (s *server) botFeatureOffByName(name string) bool {
	if s.botsAvailable() {
		return false
	}
	_, isBot := s.store.BotByName(name)
	return isBot
}

// splitDisabledBots 机器人功能关闭时（站点一个能用的模型都没有），从邀请名单里拿出机器人：它们不该被拉进新群。
func (s *server) splitDisabledBots(names []string) (kept, dropped []string) {
	if s.botsAvailable() {
		return names, nil
	}
	kept, dropped = []string{}, []string{}
	for _, raw := range names {
		if _, isBot := s.store.BotByName(raw); isBot {
			dropped = append(dropped, strings.TrimSpace(raw))
			continue
		}
		kept = append(kept, raw)
	}
	return kept, dropped
}
