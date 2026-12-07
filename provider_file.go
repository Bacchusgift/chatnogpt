package main

// 文件模式下的模型供应商：数据目录下单独一个 providers.json，权限 0600。
// 和 data.json 用同一把锁（fileStore.mu）、同一种「先写临时文件再改名」的写法。
// 里面是明文密钥：备份要当密钥对待（README 里写明）。
// 机器人的 provider_id / model 存在 data.json 的机器人档案里，和别的字段在一起。

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
)

type fileProviders struct {
	Providers map[string]*Provider `json:"providers"`
	Default   *DefaultModel        `json:"default,omitempty"` // 管理员设的站点默认模型
}

func (s *fileStore) providersPath() string { return filepath.Join(s.dir, "providers.json") }

// loadProviders 启动时读 providers.json。没有这个文件 = 还没有供应商；文件坏了就报错，不悄悄用一份空的盖掉它。
func (s *fileStore) loadProviders() error {
	s.pv = &fileProviders{Providers: map[string]*Provider{}}
	b, err := os.ReadFile(s.providersPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var pv fileProviders
	if err := json.Unmarshal(b, &pv); err != nil {
		return err
	}
	if pv.Providers == nil {
		pv.Providers = map[string]*Provider{}
	}
	for id, p := range pv.Providers {
		if p == nil {
			delete(pv.Providers, id)
			continue
		}
		p.ID = id
	}
	s.pv = &pv
	return nil
}

// saveProvidersLocked 把供应商写回文件（需持锁）。先写临时文件再改名，和 data.json 一样；
// 权限 0600：里面是密钥，只给运行程序的那个人读。
func (s *fileStore) saveProvidersLocked() error {
	b, err := json.Marshal(s.pv)
	if err != nil {
		return err
	}
	tmp := s.providersPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o600) // 临时文件已经存在过的话 WriteFile 不改它的权限
	return os.Rename(tmp, s.providersPath())
}

func (s *fileStore) ListProviders() []Provider {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Provider, 0, len(s.pv.Providers))
	for _, p := range s.pv.Providers {
		out = append(out, *p)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt < out[j].CreatedAt
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func (s *fileStore) ProviderByID(id string) (*Provider, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.pv.Providers[id]
	if p == nil {
		return nil, false
	}
	out := *p
	return &out, true
}

func (s *fileStore) SaveProvider(p *Provider) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := *p
	s.pv.Providers[p.ID] = &c
	return s.saveProvidersLocked()
}

func (s *fileStore) DeleteProvider(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.pv.Providers[id]; !ok {
		return ErrNotFound
	}
	delete(s.pv.Providers, id)
	// 自带这个供应商的机器人改用站点默认
	for _, b := range s.d.Bots {
		if b.DeletedAt == 0 && b.ProviderID == id {
			b.ProviderID, b.Model = "", ""
		}
	}
	if s.pv.Default != nil && s.pv.Default.ProviderID == id {
		s.pv.Default = nil
	}
	s.saveLocked()
	return s.saveProvidersLocked()
}

func (s *fileStore) BotsUsingProvider(id string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, b := range s.d.Bots {
		if b.DeletedAt == 0 && b.ProviderID == id {
			n++
		}
	}
	return n
}

func (s *fileStore) BotsWithoutModel() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, b := range s.d.Bots {
		if b.DeletedAt == 0 && b.ProviderID == "" {
			n++
		}
	}
	return n
}

func (s *fileStore) DefaultModel() (DefaultModel, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pv.Default == nil {
		return DefaultModel{}, false
	}
	return *s.pv.Default, true
}

func (s *fileStore) SetDefaultModel(d *DefaultModel) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if d == nil {
		s.pv.Default = nil
	} else {
		c := *d
		s.pv.Default = &c
	}
	return s.saveProvidersLocked()
}

// EarliestUser 最早注册的真人账号。注册时间只记到秒：同一秒里注册的两个按 id 的先后定。
func (s *fileStore) EarliestUser() *User {
	s.mu.Lock()
	defer s.mu.Unlock()
	var first *User
	for _, u := range s.d.Users {
		if u == nil || u.IsBot {
			continue
		}
		if first == nil || u.CreatedAt < first.CreatedAt || (u.CreatedAt == first.CreatedAt && u.ID < first.ID) {
			first = u
		}
	}
	if first == nil {
		return nil
	}
	out := *first
	return &out
}
