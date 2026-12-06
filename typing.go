package main

// 「谁正在哪个会话里输入」的登记。会话列表是 5 秒轮询一次的，侧栏靠它知道别的会话里有人在输入、
// 或者有机器人正在生成回答（「处理中」），不用开着那个会话。
//
// 只在内存里，每条登记带一个过期时刻：过期就当没人输入了。客户端断线、页面被关掉、程序卡住，
// 都不会留下一个永远亮着的点。
//   - 人：连着会话的 WebSocket 时一边输入一边发 typing（旧界面是每 1.8 秒一次），登记给 typingTTL。
//   - 机器人：生成期间每隔一阵广播一次 typing（见 bot.go 的 startTyping），登记跟着续；回复发出去、
//     或者这一轮失败时立刻清掉。
//   - 谁发出了消息，他在这个会话里的登记立刻清掉。

import (
	"sort"
	"sync"
	"time"
)

// typingTTL 多久没再收到 typing 就当这个人不输入了。
var typingTTL = 5 * time.Second

type typingRegistry struct {
	mu     sync.Mutex
	byConv map[string]map[string]time.Time // 会话 → 正在输入的人 → 过期时刻
	pruned time.Time                       // 上一次 prune 的时刻（会话列表 5 秒轮一次，不用每次都扫）
	now    func() time.Time                // 测试里替换
}

func newTypingRegistry() *typingRegistry {
	return &typingRegistry{byConv: map[string]map[string]time.Time{}, now: time.Now}
}

// touch 记下（或续上）「userID 正在 convID 里输入」，ttl 之内没人续就自动作废。
func (r *typingRegistry) touch(convID, userID string, ttl time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	m := r.byConv[convID]
	if m == nil {
		m = map[string]time.Time{}
		r.byConv[convID] = m
	}
	m[userID] = r.now().Add(ttl)
}

// clear 这个人不输入了：消息发了出去，或者机器人的这一轮结束了。
func (r *typingRegistry) clear(convID, userID string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.clearLocked(convID, userID)
}

func (r *typingRegistry) clearLocked(convID, userID string) {
	m := r.byConv[convID]
	if m == nil {
		return
	}
	delete(m, userID)
	if len(m) == 0 {
		delete(r.byConv, convID)
	}
}

// inConv 这个会话里现在正在输入的人（不含 except），按 user id 排好；没人输入时是 nil。
func (r *typingRegistry) inConv(convID, except string) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	m := r.byConv[convID]
	if len(m) == 0 {
		return nil
	}
	at := r.now()
	var out []string
	for uid, until := range m {
		switch {
		case !until.After(at):
			delete(m, uid)
		case uid != except:
			out = append(out, uid)
		}
	}
	if len(m) == 0 {
		delete(r.byConv, convID)
	}
	sort.Strings(out)
	return out
}

// prune 把过期的登记真正删掉。读的时候只会顺手清被读的那几个会话，
// 再也没人看的会话（成员都下线了）靠这里收，省得越攒越多。隔 typingTTL 才真正扫一次。
func (r *typingRegistry) prune() {
	r.mu.Lock()
	defer r.mu.Unlock()
	at := r.now()
	if at.Sub(r.pruned) < typingTTL {
		return
	}
	r.pruned = at
	for convID, m := range r.byConv {
		for uid, until := range m {
			if !until.After(at) {
				delete(m, uid)
			}
		}
		if len(m) == 0 {
			delete(r.byConv, convID)
		}
	}
}

// botTypingHold 机器人的登记给多长：它的 typing 是每隔 botTypingInterval 广播一次的，
// 登记要比这个间隔长一点，才不会在两次广播之间先过期。
func botTypingHold() time.Duration { return botTypingInterval + 3*time.Second }
