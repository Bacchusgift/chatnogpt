package main

// fileStore keeps everything in data.json under the data directory: the
// zero-config fallback for personal use, tests and air-gapped machines.
// Rooms, images (files on disk) and custom reading models all work; only
// database-only capabilities (message search) are unavailable.

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

type fileStore struct {
	mu  sync.Mutex
	dir string
	d   *fileData
	// pv 模型供应商和站点默认模型，单独放在 providers.json 里（见 provider_file.go）；和 d 共用上面那把锁
	pv *fileProviders
}

type fileData struct {
	Users        map[string]*User        `json:"users"`
	ByName       map[string]string       `json:"users_by_name"`
	ByNick       map[string]string       `json:"users_by_nick"`
	Tokens       map[string]string       `json:"tokens"`
	ConvByCode   map[string]string       `json:"conv_by_code"`
	Convs        map[string]*fileConv    `json:"convs"`
	Images       map[string]imageRecord  `json:"images"`
	Projects     map[string]*Project     `json:"projects,omitempty"`
	CustomModels map[string]*CustomModel `json:"custom_models,omitempty"`
	Bots         map[string]*Bot         `json:"bots,omitempty"` // 键 = 机器人账号的 user id
	// ---- v2.9.0 后台管理（admin_store_file.go）：设置、素材清单、操作记录、插件用量，都跟着别的数据进 data.json ----
	Settings    map[string]string    `json:"settings,omitempty"`
	Assets      map[string]*AssetRec `json:"assets,omitempty"` // 键 = 素材 id；图片文件在数据目录 assets/<插件>/ 下
	AdminOps    []AdminOp            `json:"admin_ops,omitempty"`
	PluginPlays []filePluginPlay     `json:"plugin_plays,omitempty"`
	NextOpID    int64                `json:"next_op_id,omitempty"` // 操作记录的自增号（数据库模式交给 AUTO_INCREMENT）
}

// filePluginPlay 插件记下的一局（文件模式）；数据库模式里是 plugin_plays 表的一行。
type filePluginPlay struct {
	Plugin    string `json:"plugin"`
	UserID    string `json:"user_id"`
	ConvID    string `json:"conv_id,omitempty"`
	Day       string `json:"day"`
	CreatedAt int64  `json:"created_at"`
}

type fileConv struct {
	ID        string             `json:"id"`
	Code      string             `json:"code"`
	Title     string             `json:"title"`
	CreatorID string             `json:"creator_id"`
	CreatedAt int64              `json:"created_at"`
	CreatedNS int64              `json:"created_ns"`
	Kind      int                `json:"kind"`
	Members   map[string]*Member `json:"members"`
	Messages  []*Message         `json:"messages"`
	Reactions []*MsgReaction     `json:"reactions,omitempty"`
}

func newFileStore(dir string) (*fileStore, error) {
	// 数据目录不在就建出来（只给运行程序的那个人读写）：不然 data.json 是悄悄写不进去的，providers.json 直接保存不了
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	fs := &fileStore{dir: dir, d: &fileData{
		Users: map[string]*User{}, ByName: map[string]string{}, ByNick: map[string]string{},
		Tokens: map[string]string{}, ConvByCode: map[string]string{}, Convs: map[string]*fileConv{},
		Images: map[string]imageRecord{}, CustomModels: map[string]*CustomModel{},
		Projects: map[string]*Project{}, Bots: map[string]*Bot{},
	}}
	b, err := os.ReadFile(fs.jsonPath())
	if err == nil {
		if jerr := json.Unmarshal(b, fs.d); jerr != nil {
			return nil, jerr
		}
		for _, fix := range []struct{ mapPtr *map[string]*User }{} {
			_ = fix
		}
	}
	for k, v := range fs.d.Users {
		if v == nil {
			delete(fs.d.Users, k)
			continue
		}
		// 已删除的机器人不占用名字：它的名字可以被新账号重新使用
		// 注销了的账号相反：名字照旧占着（不让别人顶着老成员的名字注册）
		if v.IsBot && fs.botLiveLocked(v.ID) == nil {
			continue
		}
		fs.d.ByName[strings.ToLower(v.Username)] = v.ID
		fs.d.ByNick[strings.ToLower(v.Nickname)] = v.ID
	}
	if fs.d.Settings == nil {
		fs.d.Settings = map[string]string{}
	}
	if fs.d.Assets == nil {
		fs.d.Assets = map[string]*AssetRec{}
	}
	if fs.d.Users == nil {
		fs.d.Users = map[string]*User{}
	}
	if fs.d.Convs == nil {
		fs.d.Convs = map[string]*fileConv{}
	}
	if fs.d.CustomModels == nil {
		fs.d.CustomModels = map[string]*CustomModel{}
	}
	if fs.d.Bots == nil {
		fs.d.Bots = map[string]*Bot{}
	}
	if fs.d.Tokens == nil {
		fs.d.Tokens = map[string]string{}
	}
	if fs.d.ConvByCode == nil {
		fs.d.ConvByCode = map[string]string{}
	}
	if fs.d.Images == nil {
		fs.d.Images = map[string]imageRecord{}
	}
	if err := fs.loadProviders(); err != nil {
		return nil, err
	}
	return fs, nil
}

func (s *fileStore) Dir() string  { return s.dir }
func (s *fileStore) Close() error { return nil }

func (s *fileStore) jsonPath() string { return filepath.Join(s.dir, "data.json") }

func (s *fileStore) Fresh() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.d = &fileData{
		Users: map[string]*User{}, ByName: map[string]string{}, ByNick: map[string]string{},
		Tokens: map[string]string{}, ConvByCode: map[string]string{}, Convs: map[string]*fileConv{},
		Images: map[string]imageRecord{}, CustomModels: map[string]*CustomModel{},
		Projects: map[string]*Project{}, Bots: map[string]*Bot{},
		Settings: map[string]string{}, Assets: map[string]*AssetRec{},
	}
	s.saveLocked()
	// 供应商和站点默认模型一起清掉；文件也删掉（里面是密钥）
	s.pv = &fileProviders{Providers: map[string]*Provider{}}
	_ = os.Remove(s.providersPath())
	_ = os.Remove(s.providersPath() + ".tmp")
	return nil
}

func (s *fileStore) saveLocked() {
	b, err := json.Marshal(s.d)
	if err != nil {
		return
	}
	tmp := s.jsonPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return
	}
	_ = os.Rename(tmp, s.jsonPath())
}

func (s *fileStore) nextNS() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	ns := now()
	if s.d.Convs != nil {
		for _, c := range s.d.Convs {
			if c.CreatedNS >= ns {
				ns = c.CreatedNS + 1
			}
		}
	}
	return ns
}

func (s *fileStore) insertToken(userID string) (string, error) {
	token := newToken()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.d.Tokens[token] = userID
	s.saveLocked()
	return token, nil
}

// usernameTaken 登录名是否被占用。机器人的名字也占一个登录名的位置：
// 登录时先按名字找机器人，真人若取了同名的登录名就再也登不进来。
func (s *fileStore) usernameTaken(name string) bool {
	name = strings.ToLower(name)
	if _, ok := s.d.ByName[name]; ok {
		return true
	}
	for _, b := range s.d.Bots {
		if b.DeletedAt == 0 && strings.ToLower(s.botNameLocked(b.ID)) == name {
			return true
		}
	}
	return false
}

func (s *fileStore) nicknameTaken(name string) bool {
	_, ok := s.d.ByNick[strings.ToLower(name)]
	return ok
}

// ---- users & auth ----

// nextSignupSeqLocked 下一个注册序号：到目前为止最大的那个加一（需持锁）。老账号没有序号（0），不碍事。
func (s *fileStore) nextSignupSeqLocked() int64 {
	maxSeq := int64(0)
	for _, u := range s.d.Users {
		if u != nil && u.SignupSeq > maxSeq {
			maxSeq = u.SignupSeq
		}
	}
	return maxSeq + 1
}

func (s *fileStore) CreateUser(username, nickname, password string) (*User, string, error) {
	username = strings.ToLower(strings.TrimSpace(username))
	nickname = strings.TrimSpace(nickname)
	if err := validateRegister(username, nickname, password); err != nil {
		return nil, "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.usernameTaken(username) {
		return nil, "", ErrNameTaken
	}
	if s.nicknameTaken(nickname) {
		return nil, "", ErrNickTaken
	}
	u := &User{ID: newID(), Username: username, Nickname: nickname, CreatedAt: now(), SignupSeq: s.nextSignupSeqLocked()}
	u.Salt, u.Hash = hashPassword(password)
	s.d.Users[u.ID] = u
	s.d.ByName[username] = u.ID
	s.d.ByNick[strings.ToLower(nickname)] = u.ID
	token := newToken()
	s.d.Tokens[token] = u.ID
	s.saveLocked()
	return u, token, nil
}

// ToggleReaction 对某条消息切换表情回应，返回是否为新增。
func (s *fileStore) ToggleReaction(convID, msgID, userID, emoji string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.d.Convs[convID]
	if !ok {
		return false, ErrNotFound
	}
	found := false
	for _, prev := range c.Messages {
		if prev.ID == msgID {
			found = true
			break
		}
	}
	if !found {
		return false, ErrNotFound
	}
	for i, r := range c.Reactions {
		if r.MsgID == msgID && r.UserID == userID && r.Emoji == emoji {
			c.Reactions = append(c.Reactions[:i], c.Reactions[i+1:]...)
			return false, nil
		}
	}
	c.Reactions = append(c.Reactions, &MsgReaction{MsgID: msgID, Emoji: emoji, UserID: userID, Nickname: s.nicknameOf(userID)})
	return true, nil
}

// ListReactions 汇总会话内全部表情回应。
func (s *fileStore) ListReactions(convID string) ([]MsgReaction, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.d.Convs[convID]
	if !ok {
		return nil, ErrNotFound
	}
	out := []MsgReaction{}
	for _, r := range c.Reactions {
		out = append(out, *r)
	}
	return out, nil
}

// nicknameOf 按用户 id 取昵称（未命中返回空串）。
func (s *fileStore) nicknameOf(userID string) string {
	if u := s.d.Users[userID]; u != nil {
		return u.Nickname
	}
	return ""
}

// SearchUsers // SearchUsers 按昵称/用户名模糊搜索成员（排除调用者），供群聊邀请选择。
// SetConvDeleted 软删除/恢复会话（仅影响调用者自己的成员行，对端不受影响）。
func (s *fileStore) SetConvDeleted(convID, userID string, deleted bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.d.Convs[convID]
	if c == nil {
		return ErrNotFound
	}
	m, exists := c.Members[userID]
	if !exists {
		return ErrNotFound
	}
	if deleted {
		m.DeletedAt = now()
	} else {
		m.DeletedAt = 0
	}
	m.ArchivedAt = 0
	m.UnreadCount = 0
	m.PinnedAt = 0 // 删掉（还原回来）以后不再置顶
	s.saveLocked()
	return nil
}

// SearchUsers 按昵称/用户名模糊搜索成员（排除调用者），供群聊邀请选择。
// 机器人也在结果里：自己创建的和公开的；别人的私有机器人搜不到。
func (s *fileStore) SearchUsers(q, excludeUserID string) []UserBrief {
	s.mu.Lock()
	defer s.mu.Unlock()
	needle := strings.ToLower(strings.TrimSpace(q))
	out := []UserBrief{}
	for _, u := range s.d.Users {
		if u.ID == excludeUserID {
			continue
		}
		if !u.IsBot && hiddenAccount(u) {
			continue // 封禁、注销的账号不在建群候选里
		}
		brief := UserBrief{ID: u.ID, Nickname: u.Nickname}
		if u.IsBot {
			b := s.botLiveLocked(u.ID)
			if b == nil || !botUsableBy(b, excludeUserID) || isSpeaker(b) {
				// 对话方不进搜索结果（建群候选就是从这里来的）：它只有和创建者的那一段私聊
				continue
			}
			brief.IsBot, brief.Emoji, brief.Bio = true, b.Emoji, b.Bio
			brief.AvatarPreset, brief.AvatarImage = b.AvatarPreset, b.AvatarImage
		}
		if needle == "" ||
			strings.Contains(strings.ToLower(u.Nickname), needle) ||
			strings.Contains(strings.ToLower(u.Username), needle) {
			out = append(out, brief)
		}
	}
	// 先排序再截断，和数据库后端（ORDER BY ... LIMIT 8）一致
	sort.Slice(out, func(i, j int) bool {
		if out[i].Nickname != out[j].Nickname {
			return out[i].Nickname < out[j].Nickname
		}
		return out[i].ID < out[j].ID
	})
	if len(out) > 8 {
		out = out[:8]
	}
	return out
}

func (s *fileStore) SuggestModelName() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.suggestLocked()
}

// suggestLocked picks an unused model-style name (call with lock held).
func (s *fileStore) suggestLocked() string {
	for i := 0; i < 32; i++ {
		name := modelNames[fastrand()%len(modelNames)]
		if !s.nicknameTaken(name) {
			return name
		}
	}
	return modelNames[fastrand()%len(modelNames)] + "-" + randSuffix(4)
}

// Register creates an account from a model-style display name; duplicate
// names are auto-reassigned instead of rejected.
func (s *fileStore) Register(name, password string) (*User, string, error) {
	if len(password) < 6 || len(password) > 64 {
		return nil, "", errors.New("密码长度需在 6-64 位之间")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	name = strings.TrimSpace(name)
	if name == "" {
		name = s.suggestLocked()
	} else if n := len([]rune(name)); n > 30 {
		return nil, "", errors.New("模型名称需为 1-30 个字符")
	} else if s.nicknameTaken(name) {
		name = s.suggestLocked()
	}
	slug := slugifyName(name)
	for i := 0; i < 8; i++ {
		if !s.usernameTaken(slug) {
			break
		}
		cut := len(slug)
		if cut > 20 {
			cut = 20
		}
		slug = slug[:cut] + "-" + randSuffix(4)
	}
	u := &User{ID: newID(), Username: slug, Nickname: name, CreatedAt: now(), SignupSeq: s.nextSignupSeqLocked()}
	u.Salt, u.Hash = hashPassword(password)
	s.d.Users[u.ID] = u
	s.d.ByName[slug] = u.ID
	s.d.ByNick[strings.ToLower(name)] = u.ID
	token := newToken()
	s.d.Tokens[token] = u.ID
	s.saveLocked()
	return u, token, nil
}

func (s *fileStore) Login(name, password string) (*User, string, error) {
	key := strings.ToLower(strings.TrimSpace(name))
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.d.ByNick[key]
	if !ok {
		id, ok = s.d.ByName[key]
	}
	if !ok {
		return nil, "", ErrBadAccount
	}
	u := s.d.Users[id]
	if u == nil {
		return nil, "", ErrBadAccount
	}
	if u.IsBot {
		return nil, "", ErrIsBot
	}
	if !verifyPassword(password, u.Salt, u.Hash) {
		return nil, "", ErrBadAccount
	}
	// 密码对了才说账号的状态：封禁、注销各有一句（不让拿密码试账号状态的人探出来）
	switch {
	case u.DeactivatedAt != 0:
		return nil, "", ErrDeactivated
	case u.BannedAt != 0:
		return nil, "", ErrBanned
	}
	token := newToken()
	s.d.Tokens[token] = u.ID
	s.saveLocked()
	return u, token, nil
}

func (s *fileStore) UserByToken(token string) *User {
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.d.Tokens[token]
	if !ok {
		return nil
	}
	u := s.d.Users[id]
	if u == nil || u.IsBot || hiddenAccount(u) {
		return nil // 机器人没有会话；封禁、注销的账号令牌一律作废：即使库里还留着也视为未登录
	}
	return u
}

func (s *fileStore) DropToken(token string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.d.Tokens, token)
	s.saveLocked()
}

// ---- conversations ----

func (s *fileStore) CreateConv(u *User, title string) convBrief {
	title = clampTitle(title)
	s.mu.Lock()
	defer s.mu.Unlock()
	c := &fileConv{
		ID: newID(), Title: title, CreatorID: u.ID, CreatedAt: now(), CreatedNS: s.nextNSLocked(), Kind: 0,
		Members: map[string]*Member{}, Messages: []*Message{},
	}
	for {
		c.Code = newInviteCode(8)
		if _, clash := s.d.ConvByCode[c.Code]; !clash {
			break
		}
	}
	c.Members[u.ID] = &Member{UserID: u.ID, Title: title, JoinedAt: now()}
	s.d.Convs[c.ID] = c
	s.d.ConvByCode[c.Code] = c.ID
	s.saveLocked()
	return convBrief{ID: c.ID, Title: title, Code: c.Code}
}

// nextNSLocked derives a monotonic stamp from existing conversations.
func (s *fileStore) nextNSLocked() int64 {
	ns := now()
	for _, c := range s.d.Convs {
		if c.CreatedNS >= ns {
			ns = c.CreatedNS + 1
		}
	}
	return ns
}

func (s *fileStore) JoinConv(u *User, code, title string) (convBrief, error) {
	code = strings.ToUpper(strings.TrimSpace(code))
	title = clampTitle(title)
	s.mu.Lock()
	defer s.mu.Unlock()
	cid, ok := s.d.ConvByCode[code]
	if !ok {
		return convBrief{}, ErrBadCode
	}
	c := s.d.Convs[cid]
	local := title
	if m, exists := c.Members[u.ID]; exists {
		if m.DeletedAt != 0 || (m.ArchivedAt > 0 && now()-m.ArchivedAt >= archiveRetentionSeconds) {
			return convBrief{}, ErrBadCode
		}
		local = m.Title
	} else {
		c.Members[u.ID] = &Member{UserID: u.ID, Title: title, JoinedAt: now()}
		s.saveLocked()
	}
	return convBrief{ID: c.ID, Title: local, Code: c.Code, Kind: c.Kind}, nil
}

// peerOf returns the other member of a 1:1 conversation (empty for groups).
func (s *fileStore) peerOf(c *fileConv, userID string) (string, string) {
	if len(c.Members) != 2 {
		return "", ""
	}
	for mid := range c.Members {
		if mid != userID {
			return mid, ""
		}
	}
	return "", ""
}

func (s *fileStore) ListConvs(userID string) []convSummary {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeExpiredArchivesLocked()
	out := []convSummary{}
	for _, c := range s.d.Convs {
		m, ok := c.Members[userID]
		if !ok || m.DeletedAt != 0 {
			continue
		}
		// 消息是按先后追加的，最后一个就是最新的一条
		var lastMsg *Message
		if n := len(c.Messages); n > 0 {
			lastMsg = c.Messages[n-1]
		}
		peerID, _ := s.peerOf(c, userID)
		peerNick := ""
		if peerID != "" && s.d.Users[peerID] != nil {
			peerNick = s.d.Users[peerID].Nickname
		}
		_, peerBotDeleted := s.peerBotFlagsLocked(peerID)
		peerDeactivated := false
		if peerID != "" {
			if pu := s.d.Users[peerID]; pu != nil && !pu.IsBot && pu.DeactivatedAt != 0 {
				peerDeactivated = true
			}
		}
		row := convSummary{
			ID: c.ID, Title: m.Title, Code: c.Code, Kind: c.Kind,
			MemberCount: len(c.Members), CreatedAt: c.CreatedAt, UnreadCount: m.UnreadCount, ArchivedAt: m.ArchivedAt,
			PeerID: peerID, PeerNickname: peerNick, ProjectID: m.ProjectID, PeerBotDeleted: peerBotDeleted,
			PeerDeactivated: peerDeactivated, PinnedAt: m.PinnedAt,
			TitleCustom: m.Title != c.Title,
		}
		if lastMsg != nil {
			row.LastTS = lastMsg.TS
			row.setLastMessage(lastMsg)
		}
		out = append(out, row)
	}
	sortConvs(out)
	return out
}

const archiveRetentionSeconds = 30 * 24 * 60 * 60

func (s *fileStore) purgeExpiredArchivesLocked() {
	changed := false
	for _, c := range s.d.Convs {
		for _, m := range c.Members {
			if m.DeletedAt == 0 && m.ArchivedAt > 0 && now()-m.ArchivedAt >= archiveRetentionSeconds {
				m.DeletedAt = now()
				m.ArchivedAt = 0
				changed = true
			}
		}
	}
	if changed {
		s.saveLocked()
	}
}

func (s *fileStore) PurgeExpiredArchives() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeExpiredArchivesLocked()
	return nil
}

func (s *fileStore) SetConvArchived(convID, userID string, archived bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeExpiredArchivesLocked()
	c := s.d.Convs[convID]
	if c == nil {
		return ErrNotFound
	}
	m := c.Members[userID]
	if m == nil || m.DeletedAt != 0 {
		return ErrNotFound
	}
	if archived {
		m.ArchivedAt = now()
		m.UnreadCount = 0
		m.PinnedAt = 0 // 归档的同时取消置顶
	} else {
		m.ArchivedAt = 0
	}
	s.saveLocked()
	return nil
}

func (s *fileStore) SetConvPinned(convID, userID string, pinned bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeExpiredArchivesLocked()
	c := s.d.Convs[convID]
	if c == nil {
		return ErrNotFound
	}
	m := c.Members[userID]
	if m == nil || m.DeletedAt != 0 {
		return ErrNotFound
	}
	at := int64(0)
	if pinned {
		at = now()
	}
	if m.PinnedAt != at {
		m.PinnedAt = at
		s.saveLocked()
	}
	return nil
}

func (s *fileStore) MarkConvRead(convID, userID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeExpiredArchivesLocked()
	c, ok := s.d.Convs[convID]
	if !ok {
		return ErrNotFound
	}
	m, ok := c.Members[userID]
	if !ok || m.DeletedAt != 0 {
		return ErrForbidden
	}
	if m.UnreadCount != 0 {
		m.UnreadCount = 0
		s.saveLocked()
	}
	return nil
}

// GetConv only checks membership; details come from ConvDetail.
func (s *fileStore) GetConv(convID, userID string) (*Conv, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeExpiredArchivesLocked()
	c, ok := s.d.Convs[convID]
	if !ok {
		return nil, ErrNotFound
	}
	if m, member := c.Members[userID]; !member || m.DeletedAt != 0 {
		return nil, ErrForbidden
	}
	return &Conv{ID: c.ID, Code: c.Code, Title: c.Title, CreatorID: c.CreatorID,
		CreatedAt: c.CreatedAt, CreatedNS: c.CreatedNS, Kind: c.Kind}, nil
}

func (s *fileStore) ConvDetail(convID, userID string) (convOut, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeExpiredArchivesLocked()
	c, ok := s.d.Convs[convID]
	if !ok {
		return convOut{}, ErrNotFound
	}
	m, member := c.Members[userID]
	if !member || m.DeletedAt != 0 {
		return convOut{}, ErrForbidden
	}
	members := make([]publicMember, 0, len(c.Members))
	for _, mm := range c.Members {
		nick := ""
		if u := s.d.Users[mm.UserID]; u != nil {
			nick = u.Nickname
		}
		pm := publicMember{ID: mm.UserID, Nickname: nick, JoinedAt: mm.JoinedAt,
			IsBot: s.d.Users[mm.UserID] != nil && s.d.Users[mm.UserID].IsBot}
		if b := s.botLiveLocked(mm.UserID); b != nil {
			pm.AvatarPreset, pm.AvatarImage = b.AvatarPreset, b.AvatarImage
		}
		members = append(members, pm)
	}
	sort.Slice(members, func(i, j int) bool { return members[i].JoinedAt < members[j].JoinedAt })
	peerID, _ := s.peerOf(c, userID)
	peerNick := ""
	if peerID != "" && s.d.Users[peerID] != nil {
		peerNick = s.d.Users[peerID].Nickname
	}
	peerBot, peerBotDeleted := s.peerBotFlagsLocked(peerID)
	peerDeactivated := false
	if peerID != "" {
		if pu := s.d.Users[peerID]; pu != nil && !pu.IsBot && pu.DeactivatedAt != 0 {
			peerDeactivated = true
		}
	}
	return convOut{
		ID: c.ID, Title: m.Title, Code: c.Code, Kind: c.Kind, CreatorID: c.CreatorID,
		CreatedAt: c.CreatedAt, MemberCount: len(c.Members),
		PeerID: peerID, PeerNickname: peerNick, Members: members,
		PeerBot: peerBot, PeerBotDeleted: peerBotDeleted, PeerDeactivated: peerDeactivated,
	}, nil
}

// NewConvWith always creates a separate 1:1 conversation.
func (s *fileStore) NewConvWith(aID, bID string) (convBrief, error) {
	return s.convWith(aID, bID, true)
}

// ConvWith reuses the most recently created matching 1:1 conversation.
func (s *fileStore) ConvWith(aID, bID string) (convBrief, error) {
	return s.convWith(aID, bID, false)
}

// botPickAllowedLocked 能不能把 peer 选进会话：真人总是可以；机器人必须是
// 未删除的，并且是自己创建的或公开的（需持锁）。对话方不在这里挡——它的私聊
// 由 say 接口建，别处一律选不到它（名册、搜索里都不出现，群聊的邀请名单另有检查）。
func (s *fileStore) botPickAllowedLocked(actorID, peerID string) error {
	u := s.d.Users[peerID]
	if u == nil {
		return ErrUserNotFound
	}
	if !u.IsBot {
		return nil
	}
	b := s.botLiveLocked(peerID)
	if b == nil || !botUsableBy(b, actorID) {
		return ErrUserNotFound
	}
	return nil
}

func (s *fileStore) convWith(aID, bID string, createNew bool) (convBrief, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.d.Users[aID] == nil || s.d.Users[bID] == nil {
		return convBrief{}, ErrUserNotFound
	}
	// 注销、封禁的真人当它不存在：跟它开不了新对话（老对话按 peer_deactivated / 名册不出现各自处理）
	if !s.d.Users[bID].IsBot && hiddenAccount(s.d.Users[bID]) {
		return convBrief{}, ErrUserNotFound
	}
	if aID == bID {
		return convBrief{}, ErrSelfPeer
	}
	if s.d.Users[aID].IsBot {
		return convBrief{}, ErrForbidden // 机器人不会自己发起会话
	}
	if err := s.botPickAllowedLocked(aID, bID); err != nil {
		return convBrief{}, err
	}
	var latest *fileConv
	if !createNew {
		for _, c := range s.d.Convs {
			if c.Kind == 0 && len(c.Members) == 2 && c.Members[aID] != nil && c.Members[aID].DeletedAt == 0 && c.Members[aID].ArchivedAt == 0 && c.Members[bID] != nil &&
				(latest == nil || c.CreatedNS > latest.CreatedNS || c.CreatedNS == latest.CreatedNS && (c.CreatedAt > latest.CreatedAt || c.CreatedAt == latest.CreatedAt && c.ID > latest.ID)) {
				latest = c
			}
		}
	}
	if latest != nil {
		return convBrief{ID: latest.ID, Title: latest.Members[aID].Title, Code: latest.Code, Kind: latest.Kind}, nil
	}
	title := conversationTitles[fastrand()%len(conversationTitles)] + " · " + randSuffix(4)
	c := &fileConv{
		ID: newID(), Title: title, CreatorID: aID, CreatedAt: now(), CreatedNS: s.nextNSLocked(), Kind: 0,
		Members: map[string]*Member{}, Messages: []*Message{},
	}
	for {
		c.Code = newInviteCode(8)
		if _, clash := s.d.ConvByCode[c.Code]; !clash {
			break
		}
	}
	c.Members[aID] = &Member{UserID: aID, Title: title, JoinedAt: now()}
	c.Members[bID] = &Member{UserID: bID, Title: title, JoinedAt: now()}
	s.d.Convs[c.ID] = c
	s.d.ConvByCode[c.Code] = c.ID
	s.saveLocked()
	return convBrief{ID: c.ID, Title: title, Code: c.Code}, nil
}

func (s *fileStore) RenameConv(convID, userID, title string) (convOut, error) {
	title = strings.TrimSpace(title)
	if title == "" || len([]rune(title)) > 60 {
		return convOut{}, errors.New("标题需为 1-60 个字符")
	}
	s.mu.Lock()
	c, ok := s.d.Convs[convID]
	if !ok {
		s.mu.Unlock()
		return convOut{}, ErrNotFound
	}
	m := c.Members[userID]
	if m == nil {
		s.mu.Unlock()
		return convOut{}, ErrForbidden
	}
	m.Title = title
	s.saveLocked()
	s.mu.Unlock()
	return s.ConvDetail(convID, userID)
}

func (s *fileStore) RecordImage(id, owner string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.d.Images[id] = imageRecord{OwnerID: owner}
	s.saveLocked()
}

func (s *fileStore) ImageOwner(id string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.d.Images[id].OwnerID
}

func (s *fileStore) CanReadImage(id, userID string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec, ok := s.d.Images[id]
	if !ok {
		return "", false
	}
	if rec.OwnerID == userID {
		return rec.OwnerID, true
	}
	for _, c := range s.d.Convs {
		if c.Members[userID] == nil || c.Members[userID].DeletedAt != 0 {
			continue
		}
		for _, m := range c.Messages {
			if m.ImageID == id {
				return rec.OwnerID, true
			}
		}
	}
	return "", false
}

// ---- models ----

func (s *fileStore) ListModels(exceptUserID string) []modelInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []modelInfo{}
	for _, u := range s.d.Users {
		if u.ID == exceptUserID {
			continue
		}
		if !u.IsBot && hiddenAccount(u) {
			continue // 封禁、注销的账号不在名册里
		}
		mi := modelInfo{ID: u.ID, Name: u.Nickname}
		if u.IsBot {
			b := s.botLiveLocked(u.ID)
			if b == nil || !botUsableBy(b, exceptUserID) || isSpeaker(b) {
				// 已删除的不出现；别人创建的私有机器人也不出现；对话方（插件的）谁的名册里都不出现
				continue
			}
			mi.IsBot, mi.Emoji, mi.Bio = true, b.Emoji, b.Bio
			mi.AvatarPreset, mi.AvatarImage = b.AvatarPreset, b.AvatarImage
		}
		out = append(out, mi)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// ---- messages ----

func (s *fileStore) AddMessage(convID, senderID, nickname, content, clientMsgID string) (*Message, error) {
	return s.AddMessageWithImage(convID, senderID, nickname, content, clientMsgID, "", "", "")
}

func (s *fileStore) AddMessageWithImage(convID, senderID, nickname, content, clientMsgID, imageID, replyTo, fontURL string) (*Message, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeExpiredArchivesLocked()
	c, ok := s.d.Convs[convID]
	if !ok {
		return nil, ErrNotFound
	}
	if member, ok := c.Members[senderID]; !ok || member.DeletedAt != 0 {
		return nil, ErrForbidden
	}
	// 一对一的会话对方注销了：这段对话只读（消息保留）
	if c.Kind == 0 && len(c.Members) == 2 {
		for pid := range c.Members {
			if pid != senderID {
				if u := s.d.Users[pid]; u != nil && !u.IsBot && u.DeactivatedAt != 0 {
					return nil, ErrConvReadOnly
				}
			}
		}
	}
	if imageID != "" {
		if s.d.Images[imageID].OwnerID != senderID {
			return nil, ErrForbidden
		}
		if _, err := os.Stat(filepath.Join(s.dir, "images", senderID, imageID+".webp")); err != nil {
			return nil, ErrNotFound
		}
	}
	if replyTo != "" {
		found := false
		for _, prev := range c.Messages {
			if prev.ID == replyTo {
				found = true
				break
			}
		}
		if !found {
			return nil, ErrNotFound
		}
	}
	m := &Message{
		ID: newID(), SenderID: senderID, Nickname: nickname, Content: content, TS: now(),
		ClientMsgID: clientMsgID, ImageID: imageID, ReplyTo: replyTo, FontURL: fontURL,
	}
	if clientMsgID != "" {
		for _, prev := range c.Messages {
			if prev.ClientMsgID == clientMsgID {
				return prev, nil
			}
		}
	}
	c.Messages = append(c.Messages, m)
	for userID, member := range c.Members {
		if userID != senderID {
			member.UnreadCount++
		}
	}
	const maxHistory = 5000
	if len(c.Messages) > maxHistory {
		c.Messages = c.Messages[len(c.Messages)-maxHistory:]
	}
	s.saveLocked()
	return m, nil
}

func (s *fileStore) UpdateOwnMessage(convID, senderID, msgID, content string, recall bool) (*Message, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeExpiredArchivesLocked()
	c, ok := s.d.Convs[convID]
	if !ok {
		return nil, ErrNotFound
	}
	if member, ok := c.Members[senderID]; !ok || member.DeletedAt != 0 {
		return nil, ErrForbidden
	}
	for _, m := range c.Messages {
		if m.ID != msgID {
			continue
		}
		if m.SenderID != senderID {
			return nil, ErrForbidden
		}
		if m.Content == recalledMessageText && m.ImageID == "" {
			return nil, ErrForbidden
		}
		if recall {
			m.Content = recalledMessageText
			m.ImageID = ""
		} else {
			m.Content = content
		}
		s.saveLocked()
		copy := *m
		return &copy, nil
	}
	return nil, ErrNotFound
}

func (s *fileStore) HistoryMessages(convID, userID string, afterTS, beforeTS int64, beforeID string, limit int) ([]*Message, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeExpiredArchivesLocked()
	c, ok := s.d.Convs[convID]
	if !ok {
		return nil, ErrNotFound
	}
	if member, ok := c.Members[userID]; !ok || member.DeletedAt != 0 {
		return nil, ErrForbidden
	}
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	msgs := c.Messages
	if afterTS > 0 {
		idx := sort.Search(len(msgs), func(i int) bool { return msgs[i].TS > afterTS })
		msgs = msgs[idx:]
	}
	if beforeTS > 0 {
		end, found := len(msgs), false
		if beforeID != "" {
			// 给了游标那一条：按存着的先后取它前面的那一段。同一秒里的消息是按先后存的，拿（时间、id）去比会把它们打散——
			// 游标那一秒里消息一多，更早的就挤不进这一页；按 id 排在游标后面的那几条更是永远取不到（TestHistoryPaging）。
			// 数据库后端没有先后可依，照旧按（时间、id）；两边各是一种从头到尾一致的顺序，翻页才取得全。
			for i := len(msgs) - 1; i >= 0; i-- {
				if msgs[i].ID == beforeID {
					end, found = i, true
					break
				}
			}
		}
		if !found {
			// 没给游标那一条（或者它已经不在了）：按时间往前取
			for i := len(msgs) - 1; i >= 0; i-- {
				if msgs[i].TS < beforeTS || (msgs[i].TS == beforeTS && (beforeID == "" || msgs[i].ID < beforeID)) {
					end = i + 1
					break
				}
				if i == 0 {
					end = 0
				}
			}
		}
		msgs = msgs[:end]
	}
	if len(msgs) > limit {
		msgs = msgs[len(msgs)-limit:]
	}
	// 交出去的是副本：表情回应是读的时候才拼上去的，不能写到存着的消息上
	out := make([]*Message, len(msgs))
	for i, m := range msgs {
		cp := *m
		cp.Reactions = nil
		// 发送者后来注销了：带上标记，前端把发送者显示成「已注销的模型」
		if u := s.d.Users[m.SenderID]; u != nil && !u.IsBot && u.DeactivatedAt != 0 {
			cp.SenderDeactivated = true
		}
		out[i] = &cp
	}
	// 拼上表情回应（和数据库后端一样）。以前文件后端读历史时不带这个，刷新以后已点的表情就没了
	if len(c.Reactions) > 0 {
		byMsg := make(map[string][]MsgReaction)
		for _, r := range c.Reactions {
			byMsg[r.MsgID] = append(byMsg[r.MsgID], *r)
		}
		for _, m := range out {
			m.Reactions = byMsg[m.ID]
		}
	}
	return out, nil
}

// ---- rooms ----

func (s *fileStore) CreateRoom(ownerID, title string, inviteNames []string) (convBrief, []string, error) {
	title = clampTitle(title)
	s.mu.Lock()
	defer s.mu.Unlock()
	invited := map[string]bool{ownerID: true}
	missing := []string{}
	members := []string{}
	for _, raw := range inviteNames {
		name := strings.ToLower(strings.TrimSpace(raw))
		if name == "" {
			continue
		}
		id, ok := s.d.ByNick[name]
		if !ok {
			id, ok = s.d.ByName[name]
		}
		// 封禁、注销的真人当它不存在：名字进 missing，拉不进群
		if u := s.d.Users[id]; !ok || invited[id] || (u != nil && !u.IsBot && hiddenAccount(u)) || s.botPickAllowedLocked(ownerID, id) != nil {
			missing = append(missing, strings.TrimSpace(raw))
			continue
		}
		if b := s.botLiveLocked(id); isSpeaker(b) {
			// 对话方不进群聊（谁邀请都一样，创建者也不行）
			missing = append(missing, strings.TrimSpace(raw))
			continue
		}
		invited[id] = true
		members = append(members, id)
	}
	c := &fileConv{
		ID: newID(), Title: title, CreatorID: ownerID, CreatedAt: now(), CreatedNS: s.nextNSLocked(), Kind: 1,
		Members: map[string]*Member{}, Messages: []*Message{},
	}
	for {
		c.Code = newInviteCode(8)
		if _, clash := s.d.ConvByCode[c.Code]; !clash {
			break
		}
	}
	for _, member := range append([]string{ownerID}, members...) {
		c.Members[member] = &Member{UserID: member, Title: title, JoinedAt: now()}
	}
	s.d.Convs[c.ID] = c
	s.d.ConvByCode[c.Code] = c.ID
	s.saveLocked()
	return convBrief{ID: c.ID, Title: title, Code: c.Code, Kind: 1}, missing, nil
}

func (s *fileStore) AddRoomMember(convID, actorID, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.d.Convs[convID]
	if !ok {
		return ErrNotFound
	}
	if c.Kind != 1 || c.CreatorID != actorID || c.Members[actorID] == nil || c.Members[actorID].DeletedAt != 0 {
		return ErrForbidden
	}
	name = strings.ToLower(strings.TrimSpace(name))
	id := s.d.ByNick[name]
	if id == "" {
		id = s.d.ByName[name]
	}
	// 封禁、注销的真人当它不存在
	if u := s.d.Users[id]; id == "" || (u != nil && !u.IsBot && hiddenAccount(u)) || s.botPickAllowedLocked(actorID, id) != nil {
		return ErrNotFound
	}
	if b := s.botLiveLocked(id); isSpeaker(b) {
		// 对话方不进群聊：它只对创建者念它自己的那一段
		return ErrNotFound
	}
	if m := c.Members[id]; m != nil && m.DeletedAt == 0 {
		return errors.New("该成员已在群聊中")
	}
	mark := ""
	if n := len(c.Messages); n > 0 {
		mark = c.Messages[n-1].ID // 加入之前的消息，机器人不看
	}
	c.Members[id] = &Member{UserID: id, Title: c.Title, JoinedAt: now(), JoinedAfter: mark}
	s.saveLocked()
	return nil
}
func (s *fileStore) RemoveRoomMember(convID, actorID, memberID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.d.Convs[convID]
	if !ok {
		return ErrNotFound
	}
	if c.Kind != 1 || c.CreatorID != actorID || c.Members[actorID] == nil || c.Members[actorID].DeletedAt != 0 {
		return ErrForbidden
	}
	if memberID == c.CreatorID {
		return errors.New("不能移除群主")
	}
	if c.Members[memberID] == nil {
		return ErrNotFound
	}
	delete(c.Members, memberID)
	s.saveLocked()
	return nil
}

func (s *fileStore) RoomMembers(convID, userID string) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.d.Convs[convID]
	if !ok {
		return nil, ErrNotFound
	}
	if _, member := c.Members[userID]; !member {
		return nil, ErrForbidden
	}
	members := make([]publicMember, 0, len(c.Members))
	for _, mm := range c.Members {
		nick := ""
		if u := s.d.Users[mm.UserID]; u != nil {
			nick = u.Nickname
		}
		members = append(members, publicMember{ID: mm.UserID, Nickname: nick, JoinedAt: mm.JoinedAt})
	}
	sort.Slice(members, func(i, j int) bool { return members[i].JoinedAt < members[j].JoinedAt })
	out := []string{}
	for _, pm := range members {
		out = append(out, pm.Nickname)
	}
	return out, nil
}

// ---- custom reading models ----

// SearchConversation searches the complete retained history of one authorized conversation.
func (s *fileStore) SearchConversation(convID, userID, query string, limit int) ([]SearchHit, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.d.Convs[convID]
	if !ok {
		return nil, ErrNotFound
	}
	member := c.Members[userID]
	if member == nil || member.DeletedAt != 0 {
		return nil, ErrForbidden
	}
	if limit <= 0 || limit > 100 {
		limit = 100
	}
	query = strings.ToLower(query)
	out := []SearchHit{}
	for i := len(c.Messages) - 1; i >= 0 && len(out) < limit; i-- {
		m := c.Messages[i]
		if strings.Contains(strings.ToLower(m.Content), query) {
			out = append(out, SearchHit{ConvID: convID, Title: member.Title, Message: *m})
		}
	}
	return out, nil
}

// ---- search (database-only capability) ----

func (s *fileStore) SearchMessages(userID, query string, limit int) ([]SearchHit, error) {
	return nil, ErrNoDatabase
}

// SetPluginDisabled 按用户记录插件停用集合。
func (s *fileStore) SetPluginDisabled(userID, plugin string, disabled bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.d.Users[userID]
	if u == nil {
		return ErrUserNotFound
	}
	contains := false
	out := make([]string, 0, len(u.DisabledPlugins)+1)
	for _, name := range u.DisabledPlugins {
		if name == plugin {
			contains = true
			if !disabled {
				continue
			}
		}
		out = append(out, name)
	}
	if disabled && !contains {
		out = append(out, plugin)
	}
	u.DisabledPlugins = out
	s.saveLocked()
	return nil
}

// ---- 项目分组（按用户独立的会话分组） ----

func (s *fileStore) CreateProject(ownerID, name string) (Project, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := Project{ID: newID(), OwnerID: ownerID, Name: clampTitle(name), CreatedAt: now()}
	if p.Name == "" {
		p.Name = "新建项目"
	}
	s.d.Projects[p.ID] = &p
	s.saveLocked()
	return p, nil
}

func (s *fileStore) ListProjects(ownerID string) []Project {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []Project{}
	for _, p := range s.d.Projects {
		if p.OwnerID == ownerID {
			out = append(out, *p)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt < out[j].CreatedAt })
	return out
}

func (s *fileStore) RenameProject(userID, projectID, name string) (Project, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.d.Projects[projectID]
	if p == nil || p.OwnerID != userID {
		return Project{}, ErrNotFound
	}
	p.Name = strings.TrimSpace(name)
	s.saveLocked()
	return *p, nil
}

func (s *fileStore) DeleteProject(userID, projectID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.d.Projects[projectID]
	if p == nil || p.OwnerID != userID {
		return ErrNotFound
	}
	delete(s.d.Projects, projectID)
	for _, c := range s.d.Convs {
		if cm := c.Members[userID]; cm != nil && cm.ProjectID == projectID {
			cm.ProjectID = ""
		}
	}
	s.saveLocked()
	return nil
}

func (s *fileStore) SetConvProject(convID, userID, projectID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.d.Convs[convID]
	if !ok {
		return ErrNotFound
	}
	cm := c.Members[userID]
	if cm == nil {
		return ErrForbidden
	}
	if projectID != "" {
		p := s.d.Projects[projectID]
		if p == nil || p.OwnerID != userID {
			return ErrNotFound
		}
	}
	cm.ProjectID = projectID
	s.saveLocked()
	return nil
}

// ---- 机器人 ----

// botLiveLocked 未删除的机器人档案（需持锁）。
func (s *fileStore) botLiveLocked(id string) *Bot {
	b := s.d.Bots[id]
	if b == nil || b.DeletedAt != 0 {
		return nil
	}
	return b
}

func (s *fileStore) botNameLocked(id string) string {
	if u := s.d.Users[id]; u != nil {
		return u.Nickname
	}
	return ""
}

func (s *fileStore) withName(b *Bot) *Bot {
	out := *b
	out.Name = s.botNameLocked(b.ID)
	return &out
}

// peerBotFlagsLocked 一对一会话的对方是不是机器人、是否已删除（需持锁）。
func (s *fileStore) peerBotFlagsLocked(peerID string) (isBot, deleted bool) {
	u := s.d.Users[peerID]
	if u == nil || !u.IsBot {
		return false, false
	}
	return true, s.botLiveLocked(peerID) == nil
}

func (s *fileStore) CreateBot(ownerID, name string, p BotProfile) (*Bot, error) {
	name, err := validateBotName(name)
	if err != nil {
		return nil, err
	}
	if err := validateBotProfile(&p); err != nil {
		return nil, err
	}
	if err := validateBotKind(&p); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	owner := s.d.Users[ownerID]
	if owner == nil || owner.IsBot {
		return nil, ErrUserNotFound
	}
	if s.nicknameTaken(name) || s.usernameTaken(strings.ToLower(name)) {
		return nil, ErrBotNameTaken
	}
	id := newID()
	// 没有口令：盐和哈希都是随机值，任何密码都验不过；Login 另外直接拒绝机器人
	u := &User{ID: id, Username: "bot-" + randSuffix(9), Nickname: name, CreatedAt: now(), IsBot: true}
	u.Salt = base64.StdEncoding.EncodeToString(randomBytes(16))
	u.Hash = base64.StdEncoding.EncodeToString(randomBytes(32))
	b := &Bot{ID: id, OwnerID: ownerID, Emoji: p.Emoji, Bio: p.Bio, Persona: p.Persona,
		Public: p.Public, AvatarPreset: p.AvatarPreset, AvatarImage: p.AvatarImage, CreatedAt: u.CreatedAt,
		ProviderID: p.ProviderID, Model: p.Model, Kind: p.Kind, Plugin: p.Plugin, Ref: p.Ref}
	s.d.Users[id] = u
	s.d.ByName[u.Username] = id
	s.d.ByNick[strings.ToLower(name)] = id
	s.d.Bots[id] = b
	s.saveLocked()
	return s.withName(b), nil
}

func (s *fileStore) UpdateBot(botID, actorID string, patch BotPatch) (*Bot, error) {
	var name string
	var err error
	if patch.Name != nil {
		if name, err = validateBotName(*patch.Name); err != nil {
			return nil, err
		}
	}
	prof := BotProfile{}
	if patch.Emoji != nil {
		prof.Emoji = *patch.Emoji
	}
	if patch.Bio != nil {
		prof.Bio = *patch.Bio
	}
	if patch.Persona != nil {
		prof.Persona = *patch.Persona
	}
	if patch.AvatarPreset != nil {
		prof.AvatarPreset = *patch.AvatarPreset
	}
	if patch.AvatarImage != nil {
		prof.AvatarImage = *patch.AvatarImage
	}
	if err := validateBotProfile(&prof); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.botLiveLocked(botID)
	if b == nil || !botUsableBy(b, actorID) {
		return nil, ErrNotFound
	}
	if b.OwnerID != actorID {
		return nil, ErrNotBotOwner
	}
	if patch.Name != nil {
		u := s.d.Users[botID]
		key := strings.ToLower(name)
		if key != strings.ToLower(u.Nickname) {
			if s.nicknameTaken(name) || s.usernameTaken(key) {
				return nil, ErrBotNameTaken
			}
			delete(s.d.ByNick, strings.ToLower(u.Nickname))
			s.d.ByNick[key] = botID
			u.Nickname = name
		}
	}
	if patch.Emoji != nil {
		b.Emoji = prof.Emoji
	}
	if patch.Bio != nil {
		b.Bio = prof.Bio
	}
	if patch.Persona != nil {
		b.Persona = prof.Persona
	}
	if patch.AvatarPreset != nil || patch.AvatarImage != nil {
		// 两个一起写：头像只能是图片或预设形象之一，设了一个另一个就清掉
		b.AvatarPreset, b.AvatarImage = prof.AvatarPreset, prof.AvatarImage
	}
	if patch.Public != nil {
		if b.Public && !*patch.Public {
			s.botLeaveGroupsLocked(botID)
		}
		b.Public = *patch.Public
	}
	if patch.ProviderID != nil {
		// 自带的模型：两个一起换；都是空串 = 不再自带，改用站点默认
		b.ProviderID, b.Model = *patch.ProviderID, ""
		if patch.Model != nil {
			b.Model = *patch.Model
		}
	}
	s.saveLocked()
	return s.withName(b), nil
}

// botLeaveGroupsLocked 从所有群聊里退出：成员列表和人数里不再有它。一对一的会话不动，
// 历史消息都还在（需持锁）。删除机器人、把可见范围改回「私人」时都走这里。
func (s *fileStore) botLeaveGroupsLocked(botID string) {
	for _, c := range s.d.Convs {
		if c.Kind == 1 {
			delete(c.Members, botID)
		}
	}
}

func (s *fileStore) DeleteBot(botID, actorID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.botLiveLocked(botID)
	if b == nil || !botUsableBy(b, actorID) {
		return ErrNotFound
	}
	if b.OwnerID != actorID {
		return ErrNotBotOwner
	}
	b.DeletedAt = now()
	// 名字释放；一对一 会话和历史消息原样保留，只是它再也不说话
	delete(s.d.ByNick, strings.ToLower(s.botNameLocked(botID)))
	s.botLeaveGroupsLocked(botID)
	s.saveLocked()
	return nil
}

func (s *fileStore) ListBots(actorID string) []Bot {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []Bot{}
	for _, b := range s.d.Bots {
		if b.DeletedAt == 0 && botUsableBy(b, actorID) {
			out = append(out, *s.withName(b))
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt < out[j].CreatedAt
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func (s *fileStore) BotByID(id string) (*Bot, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.botLiveLocked(id)
	if b == nil {
		return nil, false
	}
	return s.withName(b), true
}

func (s *fileStore) BotByName(name string) (*Bot, bool) {
	key := strings.ToLower(strings.TrimSpace(name))
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.d.ByNick[key]
	if !ok {
		id, ok = s.d.ByName[key]
	}
	if !ok {
		return nil, false
	}
	b := s.botLiveLocked(id)
	if b == nil {
		return nil, false
	}
	return s.withName(b), true
}

// SpeakerByRef 找 kind=speaker、属于 plugin、对应插件对象 ref 的对话方（需持锁逐个看）。
// 已删除的也算数：补建入口要靠它分辨「这个对话方被创建者删过，不该复活」。
func (s *fileStore) SpeakerByRef(plugin, ref string) (*Bot, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, b := range s.d.Bots {
		if isSpeaker(b) && b.Plugin == plugin && b.Ref == ref {
			return s.withName(b), true
		}
	}
	return nil, false
}

func (s *fileStore) ConversationBots(convID string) []Bot {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []Bot{}
	c := s.d.Convs[convID]
	if c == nil {
		return out
	}
	for id := range c.Members {
		if b := s.botLiveLocked(id); b != nil {
			out = append(out, *s.withName(b))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (s *fileStore) ConvMemberJoinMark(convID, userID string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.d.Convs[convID]
	if c == nil {
		return "", false
	}
	m := c.Members[userID]
	if m == nil || m.DeletedAt != 0 {
		return "", false
	}
	return m.JoinedAfter, true
}

func (s *fileStore) MessageSender(convID, msgID string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.d.Convs[convID]
	if c == nil {
		return "", false
	}
	for i := len(c.Messages) - 1; i >= 0; i-- {
		if c.Messages[i].ID == msgID {
			return c.Messages[i].SenderID, true
		}
	}
	return "", false
}
