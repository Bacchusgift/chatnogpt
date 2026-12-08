package main

// 文件模式的后台管理存储：账号的封禁 / 注销 / 管理员标记是 users 行上的字段（见 store.go），
// 站点设置、素材清单、操作记录、插件用量跟着别的数据一起进 data.json（fileData 上的四个字段）。
// 写法沿用全仓库的口径：全程持 fileStore.mu，先写临时文件再改名。

import (
	"sort"
	"strings"
	"time"
)

// adminOpsKeep 操作记录最多留多少条（文件模式：data.json 会整份重写，不掐着点会越长越大）。
const adminOpsKeep = 1000

// pluginPlaysKeepDays 插件用量的留存天数：概览只要「今天」，留多了没用。
const pluginPlaysKeepDays = 90

// adminTrimPlaysLocked 掐掉太老的用量记录（需持锁）。随写入顺带做，不单独起清扫。
func (s *fileStore) adminTrimPlaysLocked() {
	cut := time.Now().AddDate(0, 0, -pluginPlaysKeepDays).Unix()
	kept := s.d.PluginPlays[:0]
	for _, p := range s.d.PluginPlays {
		if p.CreatedAt >= cut {
			kept = append(kept, p)
		}
	}
	s.d.PluginPlays = kept
}

func (s *fileStore) AdminListUsers(q string, limit int) []AdminUserRow {
	s.mu.Lock()
	defer s.mu.Unlock()
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	needle := strings.ToLower(strings.TrimSpace(q))
	// 最近发言时间：扫一遍全部会话，记下每个发送者最后一条消息的时刻
	lastSeen := map[string]int64{}
	for _, c := range s.d.Convs {
		for _, m := range c.Messages {
			if m.TS > lastSeen[m.SenderID] {
				lastSeen[m.SenderID] = m.TS
			}
		}
	}
	out := []AdminUserRow{}
	for _, u := range s.d.Users {
		if u == nil || u.IsBot {
			continue
		}
		if needle != "" &&
			!strings.Contains(strings.ToLower(u.Nickname), needle) &&
			!strings.Contains(strings.ToLower(u.Username), needle) {
			continue
		}
		out = append(out, AdminUserRow{
			ID: u.ID, Username: u.Username, Nickname: u.Nickname, CreatedAt: u.CreatedAt,
			LastSeenAt: lastSeen[u.ID], IsAdmin: u.IsAdmin, BannedAt: u.BannedAt, DeactivatedAt: u.DeactivatedAt,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt > out[j].CreatedAt // 后注册的在前
		}
		return out[i].ID > out[j].ID
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

func (s *fileStore) SetUserBanned(id string, banned bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.d.Users[id]
	if u == nil || u.IsBot {
		return ErrUserNotFound
	}
	at := int64(0)
	if banned {
		at = now()
	}
	u.BannedAt = at
	// 封禁立刻掉线：令牌全删。解封不动令牌（本来就没了，重新登录就好）
	if banned {
		s.dropUserTokensLocked(id)
	}
	s.saveLocked()
	return nil
}

func (s *fileStore) DeactivateUser(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.d.Users[id]
	if u == nil || u.IsBot {
		return ErrUserNotFound
	}
	if u.DeactivatedAt != 0 {
		return nil // 已注销的再注销一次：无事发生
	}
	u.DeactivatedAt = now()
	u.BannedAt = 0
	// 名字照旧占着（机主 2026-12-09 定的）：注销的账号它的模型名称和昵称都不让别人拿去注册，
	// 否则有人可以顶着老成员的名字冒充他。查重索引不动，注册时照常提示「已被使用」。
	s.dropUserTokensLocked(id)
	s.saveLocked()
	return nil
}

func (s *fileStore) SetUserAdmin(id string, admin bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.d.Users[id]
	if u == nil || u.IsBot {
		return ErrUserNotFound
	}
	if u.DeactivatedAt != 0 {
		return ErrUserNotFound
	}
	u.IsAdmin = admin
	s.saveLocked()
	return nil
}

// dropUserTokensLocked 删掉一个账号的全部令牌（需持锁）。
func (s *fileStore) dropUserTokensLocked(userID string) {
	for token, uid := range s.d.Tokens {
		if uid == userID {
			delete(s.d.Tokens, token)
		}
	}
}

func (s *fileStore) DropUserTokens(userID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dropUserTokensLocked(userID)
	s.saveLocked()
	return nil
}

// ---- 站点设置 ----

func (s *fileStore) GetSetting(name string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.d.Settings[name]
	return v, ok
}

func (s *fileStore) SetSetting(name, value string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.d.Settings[name] = value
	s.saveLocked()
	return nil
}

// ---- 概览统计 ----

func (s *fileStore) CountAccounts() (accounts, bots int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, u := range s.d.Users {
		if u == nil {
			continue
		}
		if u.IsBot {
			// 只数普通机器人（kind 为空）；「阅读」那些对话方不算（概览口径，机主定的）
			if b := s.botLiveLocked(u.ID); b != nil && !isSpeaker(b) {
				bots++
			}
			continue
		}
		if u.DeactivatedAt == 0 {
			accounts++
		}
	}
	return accounts, bots
}

func (s *fileStore) MessagesSince(ts int64) (count, senders int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	seen := map[string]bool{}
	for _, c := range s.d.Convs {
		for _, m := range c.Messages {
			if m.TS < ts {
				continue
			}
			count++
			if u := s.d.Users[m.SenderID]; u != nil && !u.IsBot && !seen[m.SenderID] {
				seen[m.SenderID] = true
			}
		}
	}
	return count, len(seen)
}

// ---- 操作记录 ----

func (s *fileStore) AddAdminOp(op AdminOp) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	op.ID = s.d.NextOpID
	s.d.NextOpID++
	op.CreatedAt = now()
	s.d.AdminOps = append(s.d.AdminOps, op)
	if n := len(s.d.AdminOps); n > adminOpsKeep {
		s.d.AdminOps = append([]AdminOp(nil), s.d.AdminOps[n-adminOpsKeep:]...)
	}
	s.saveLocked()
	return nil
}

func (s *fileStore) ListAdminOps(limit int) []AdminOp {
	s.mu.Lock()
	defer s.mu.Unlock()
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	out := []AdminOp{}
	// 存的时候是正序，读出来倒序（最新的在前）
	for i := len(s.d.AdminOps) - 1; i >= 0 && len(out) < limit; i-- {
		out = append(out, s.d.AdminOps[i])
	}
	return out
}

// ---- 插件用量 ----

func (s *fileStore) AddPluginPlay(plugin, userID, convID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.d.PluginPlays = append(s.d.PluginPlays, filePluginPlay{
		Plugin: plugin, UserID: userID, ConvID: convID, Day: time.Now().Format("2006-01-02"), CreatedAt: now(),
	})
	s.adminTrimPlaysLocked()
	s.saveLocked()
	return nil
}

func (s *fileStore) PluginPlaysOnDay(day string) map[string]int {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]int{}
	for _, p := range s.d.PluginPlays {
		if p.Day == day {
			out[p.Plugin]++
		}
	}
	return out
}

// ---- 素材清单 ----

func (s *fileStore) ListAssets(plugin string) []AssetRec {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []AssetRec{}
	for _, a := range s.d.Assets {
		if a.Plugin == plugin {
			out = append(out, *a)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Slot != out[j].Slot {
			return out[i].Slot < out[j].Slot
		}
		if out[i].Sort != out[j].Sort {
			return out[i].Sort < out[j].Sort
		}
		return out[i].CreatedAt < out[j].CreatedAt
	})
	return out
}

func (s *fileStore) SaveAsset(a *AssetRec) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := *a
	s.d.Assets[a.ID] = &cp
	s.saveLocked()
	return nil
}

func (s *fileStore) DeleteAsset(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.d.Assets[id]; !ok {
		return ErrNotFound
	}
	delete(s.d.Assets, id)
	s.saveLocked()
	return nil
}

func (s *fileStore) SetAssetsOrder(plugin, slot string, ids []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	// 只动属于这个槽位的：顺序表里出现别的槽位的 id 不报错也不生效
	pos := map[string]int64{}
	for i, id := range ids {
		pos[id] = int64(i)
	}
	for _, a := range s.d.Assets {
		if a.Plugin == plugin && a.Slot == slot {
			if p, ok := pos[a.ID]; ok {
				a.Sort = p
			}
		}
	}
	s.saveLocked()
	return nil
}
