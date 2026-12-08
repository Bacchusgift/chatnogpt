package main

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	mysql "github.com/go-sql-driver/mysql"
)

// Store backs every API/WS handler with MariaDB. Image files stay on disk
// under dir/images/<userID>; the database only keeps their metadata.
type dbStore struct {
	db     *sql.DB
	dir    string
	mu     sync.Mutex
	lastNS int64 // 会话创建顺序的时间戳（纳秒），保证单调递增
}

const storeSchema = `
CREATE TABLE IF NOT EXISTS users (
  id CHAR(12) PRIMARY KEY,
  username VARCHAR(64) NOT NULL,
  username_lc VARCHAR(64) NOT NULL UNIQUE,
  nickname VARCHAR(64) NOT NULL,
  nickname_lc VARCHAR(64) NOT NULL UNIQUE,
  salt VARCHAR(64) NOT NULL,
  hash VARCHAR(128) NOT NULL,
  created_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS tokens (
  token CHAR(48) PRIMARY KEY,
  user_id CHAR(12) NOT NULL,
  KEY idx_tokens_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS convs (
  id CHAR(12) PRIMARY KEY,
  code VARCHAR(16) NOT NULL UNIQUE,
  title VARCHAR(120) NOT NULL,
  creator_id CHAR(12) NOT NULL,
  created_at BIGINT NOT NULL,
  created_ns BIGINT NOT NULL DEFAULT 0,
  kind TINYINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS projects (
  id CHAR(12) PRIMARY KEY,
  owner_id CHAR(12) NOT NULL,
  name VARCHAR(120) NOT NULL,
  created_at BIGINT NOT NULL,
  KEY idx_projects_owner (owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS conv_members (
  conv_id CHAR(12) NOT NULL,
  user_id CHAR(12) NOT NULL,
  project_id CHAR(12) NOT NULL DEFAULT '',
  title VARCHAR(120) NOT NULL DEFAULT '',
  joined_at BIGINT NOT NULL,
  unread_count INT NOT NULL DEFAULT 0,
  archived_at BIGINT NOT NULL DEFAULT 0,
  deleted_at BIGINT NOT NULL DEFAULT 0,
  pinned_at BIGINT NOT NULL DEFAULT 0,
  joined_after CHAR(12) NOT NULL DEFAULT '',
  PRIMARY KEY (conv_id, user_id),
  KEY idx_cm_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS messages (
  id CHAR(12) PRIMARY KEY,
  conv_id CHAR(12) NOT NULL,
  sender_id CHAR(12) NOT NULL,
  nickname VARCHAR(64) NOT NULL DEFAULT '',
  content MEDIUMTEXT,
  ts BIGINT NOT NULL,
  client_msg_id VARCHAR(64) DEFAULT NULL,
  image_id VARCHAR(12) DEFAULT NULL,
  reply_to VARCHAR(12) NOT NULL DEFAULT '',
  font_url VARCHAR(512) NOT NULL DEFAULT '',
  UNIQUE KEY uq_client (conv_id, client_msg_id),
  KEY idx_msg_conv_ts (conv_id, ts)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS message_reactions (
  conv_id CHAR(12) NOT NULL,
  msg_id CHAR(12) NOT NULL,
  user_id CHAR(12) NOT NULL,
  emoji VARCHAR(8) NOT NULL,
  created_at BIGINT NOT NULL,
  UNIQUE KEY uq_react (msg_id, user_id, emoji),
  KEY idx_react_conv (conv_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS images (
  id CHAR(12) PRIMARY KEY,
  owner_id CHAR(12) NOT NULL,
  KEY idx_img_owner (owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS custom_models (
  id CHAR(12) PRIMARY KEY,
  owner_id CHAR(12) NOT NULL,
  name VARCHAR(120) NOT NULL,
  url VARCHAR(2048) NOT NULL DEFAULT '',
  text MEDIUMTEXT NULL,
  position BIGINT NOT NULL DEFAULT 0,
  chapter_id VARCHAR(64) NOT NULL DEFAULT '',
  chapter_offset BIGINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  KEY idx_cm_owner (owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS bots (
  id CHAR(12) PRIMARY KEY,
  owner_id CHAR(12) NOT NULL,
  emoji VARCHAR(32) NOT NULL DEFAULT '',
  bio VARCHAR(255) NOT NULL DEFAULT '',
  persona TEXT NULL,
  is_public TINYINT NOT NULL DEFAULT 0,
  avatar_preset TINYINT NOT NULL DEFAULT 0,
  avatar_image CHAR(12) NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  deleted_at BIGINT NOT NULL DEFAULT 0,
  kind VARCHAR(16) NOT NULL DEFAULT '',
  plugin VARCHAR(64) NOT NULL DEFAULT '',
  ref VARCHAR(64) NOT NULL DEFAULT '',
  KEY idx_bots_owner (owner_id),
  KEY idx_bots_ref (plugin, ref)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS model_providers (
  id CHAR(12) PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  base_url VARCHAR(2048) NOT NULL,
  api_key TEXT NOT NULL,
  is_shared TINYINT NOT NULL DEFAULT 0,
  models MEDIUMTEXT NOT NULL,
  options MEDIUMTEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS site_settings (
  name VARCHAR(64) PRIMARY KEY,
  value MEDIUMTEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS admin_ops (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  admin_id CHAR(12) NOT NULL,
  admin_name VARCHAR(64) NOT NULL DEFAULT '',
  action VARCHAR(64) NOT NULL,
  target VARCHAR(120) NOT NULL DEFAULT '',
  detail VARCHAR(512) NOT NULL DEFAULT '',
  ok TINYINT NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  KEY idx_ops_time (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS plugin_plays (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  plugin VARCHAR(64) NOT NULL,
  user_id CHAR(12) NOT NULL DEFAULT '',
  conv_id CHAR(12) NOT NULL DEFAULT '',
  day CHAR(10) NOT NULL,
  created_at BIGINT NOT NULL,
  KEY idx_plays_day (day, plugin)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS assets (
  id CHAR(12) PRIMARY KEY,
  plugin VARCHAR(64) NOT NULL,
  slot VARCHAR(64) NOT NULL,
  ext VARCHAR(8) NOT NULL DEFAULT '',
  note VARCHAR(255) NOT NULL DEFAULT '',
  source VARCHAR(255) NOT NULL DEFAULT '',
  size BIGINT NOT NULL DEFAULT 0,
  sort BIGINT NOT NULL DEFAULT 0,
  created_by CHAR(12) NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  KEY idx_assets_slot (plugin, slot)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
`

// dbMigrations 老库升级用的语句。只有加列（新表在 storeSchema 里，用 CREATE TABLE IF NOT EXISTS 建），一律不减不改：
// 回到旧版本的程序带着这些列照常能跑——它写的语句都点名列，这些列又都有默认值。TestProviderMigrationOnlyAdds 盯着这一条。
var dbMigrations = []struct{ what, sql string }{
	{"未读计数", "ALTER TABLE conv_members ADD COLUMN unread_count INT NOT NULL DEFAULT 0"},
	{"插件开关", "ALTER TABLE users ADD COLUMN disabled_plugins TEXT NULL"},
	{"项目分组", "ALTER TABLE conv_members ADD COLUMN project_id CHAR(12) NOT NULL DEFAULT ''"},
	{"会话归档时间", "ALTER TABLE conv_members ADD COLUMN archived_at BIGINT NOT NULL DEFAULT 0"},
	{"会话删除时间", "ALTER TABLE conv_members ADD COLUMN deleted_at BIGINT NOT NULL DEFAULT 0"},
	{"引用回复", "ALTER TABLE messages ADD COLUMN reply_to VARCHAR(12) NOT NULL DEFAULT ''"},
	{"机器人标记", "ALTER TABLE users ADD COLUMN is_bot TINYINT NOT NULL DEFAULT 0"},
	{"成员加入位置", "ALTER TABLE conv_members ADD COLUMN joined_after CHAR(12) NOT NULL DEFAULT ''"},
	{"会话置顶", "ALTER TABLE conv_members ADD COLUMN pinned_at BIGINT NOT NULL DEFAULT 0"},
	{"机器人形象", "ALTER TABLE bots ADD COLUMN avatar_preset TINYINT NOT NULL DEFAULT 0"},
	{"机器人头像", "ALTER TABLE bots ADD COLUMN avatar_image CHAR(12) NOT NULL DEFAULT ''"},
	// v2.8.0：机器人自带哪个供应商的哪个模型（provider.go）
	{"机器人用的供应商", "ALTER TABLE bots ADD COLUMN provider_id CHAR(12) NOT NULL DEFAULT ''"},
	{"机器人用的模型", "ALTER TABLE bots ADD COLUMN model VARCHAR(200) NOT NULL DEFAULT ''"},
	// v2.8.0：第几个注册的。「最早注册的账号是管理员」靠它定（注册时间只记到秒）。自增：老程序插账号不点这一列，照样写
	{"注册顺序", "ALTER TABLE users ADD COLUMN signup_seq BIGINT NOT NULL AUTO_INCREMENT UNIQUE"},
	// v2.9.0：后台管理的封禁、注销、管理员标记（admin.go）
	{"封禁时刻", "ALTER TABLE users ADD COLUMN banned_at BIGINT NOT NULL DEFAULT 0"},
	{"注销时刻", "ALTER TABLE users ADD COLUMN deactivated_at BIGINT NOT NULL DEFAULT 0"},
	{"管理员标记", "ALTER TABLE users ADD COLUMN is_admin TINYINT NOT NULL DEFAULT 0"},
	// v2.8.2：插件提供的对话方（kind=speaker）——它属于哪个插件、对应插件存储里的哪个对象
	{"对话方类别", "ALTER TABLE bots ADD COLUMN kind VARCHAR(16) NOT NULL DEFAULT ''"},
	{"对话方属于哪个插件", "ALTER TABLE bots ADD COLUMN plugin VARCHAR(64) NOT NULL DEFAULT ''"},
	{"对话方对应的插件对象", "ALTER TABLE bots ADD COLUMN ref VARCHAR(64) NOT NULL DEFAULT ''"},
	// v2.8.2：这段消息的正文用哪个网络字体显示（对话方念混淆字体的章节时带）
	{"消息字体", "ALTER TABLE messages ADD COLUMN font_url VARCHAR(512) NOT NULL DEFAULT ''"},
}

// OpenStore connects to MariaDB and makes sure the schema exists.
func newDBStore(dsn, dir string) (*dbStore, error) {
	db, err := sql.Open("mysql", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(8)
	db.SetMaxIdleConns(4)
	db.SetConnMaxLifetime(time.Hour)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	for _, stmt := range strings.Split(storeSchema, ";") {
		if strings.TrimSpace(stmt) == "" {
			continue
		}
		if _, err := db.Exec(stmt); err != nil {
			db.Close()
			return nil, fmt.Errorf("初始化表结构: %w", err)
		}
	}
	// 老库升级：只往已有的表上加列。重复加列的错误（1060）说明早就加过了，不算错
	for _, m := range dbMigrations {
		if _, err := db.Exec(m.sql); err != nil && sqlErrCode(err) != 1060 {
			db.Close()
			return nil, fmt.Errorf("初始化%s: %w", m.what, err)
		}
	}
	return &dbStore{db: db, dir: dir}, nil
}

func (s *dbStore) Close() error { return s.db.Close() }

// DB exposes the raw connection (used by the one-shot JSON migrator).
func (s *dbStore) DB() *sql.DB { return s.db }

// Dir is the data directory holding image files.
func (s *dbStore) Dir() string { return s.dir }

// Fresh empties every table; used by the test harness between servers.
func (s *dbStore) Fresh() error {
	for _, table := range []string{"messages", "conv_members", "convs", "custom_models", "images", "tokens", "bots", "users", "model_providers", "site_settings", "admin_ops", "plugin_plays", "assets"} {
		if _, err := s.db.Exec("DELETE FROM " + table); err != nil {
			return err
		}
	}
	return nil
}

// nextNS returns a strictly increasing nanosecond stamp so conversation
// creation order survives identical wall-clock times and clock steps.
func (s *dbStore) nextNS() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	ns := time.Now().UnixNano()
	if ns <= s.lastNS {
		ns = s.lastNS + 1
	}
	s.lastNS = ns
	return ns
}

func nullStr(v string) any {
	if v == "" {
		return nil
	}
	return v
}

func sqlErrCode(err error) uint16 {
	var myErr *mysql.MySQLError
	if errors.As(err, &myErr) {
		return myErr.Number
	}
	return 0
}

// ---- users & auth ----

func (s *dbStore) CreateUser(username, nickname, password string) (*User, string, error) {
	username = strings.ToLower(strings.TrimSpace(username))
	nickname = strings.TrimSpace(nickname)
	if err := validateRegister(username, nickname, password); err != nil {
		return nil, "", err
	}
	if s.nicknameTaken(nickname) {
		return nil, "", ErrNickTaken
	}
	if s.usernameTaken(username) {
		return nil, "", ErrNameTaken
	}
	u := &User{ID: newID(), Username: username, Nickname: nickname, CreatedAt: now()}
	u.Salt, u.Hash = hashPassword(password)
	if _, err := s.db.Exec(`INSERT INTO users (id, username, username_lc, nickname, nickname_lc, salt, hash, created_at)
		VALUES (?,?,?,?,?,?,?,?)`,
		u.ID, u.Username, u.Username, u.Nickname, strings.ToLower(u.Nickname), u.Salt, u.Hash, u.CreatedAt); err != nil {
		if sqlErrCode(err) == 1062 {
			return nil, "", ErrNameTaken
		}
		return nil, "", err
	}
	token, err := s.insertToken(u.ID)
	if err != nil {
		return nil, "", err
	}
	return u, token, nil
}

func (s *dbStore) insertToken(userID string) (string, error) {
	token := newToken()
	if _, err := s.db.Exec("INSERT INTO tokens (token, user_id) VALUES (?,?)", token, userID); err != nil {
		return "", err
	}
	return token, nil
}

// usernameTaken 登录名是否被占用。机器人的名字也算：登录时先按名字找机器人，
// 真人若取了同名的登录名就再也登不进来。
func (s *dbStore) usernameTaken(name string) bool {
	name = strings.ToLower(name)
	var one int
	if err := s.db.QueryRow("SELECT 1 FROM users WHERE username_lc=? LIMIT 1", name).Scan(&one); err == nil {
		return true
	}
	err := s.db.QueryRow(`SELECT 1 FROM bots b JOIN users u ON u.id=b.id
		WHERE b.deleted_at=0 AND u.nickname_lc=? LIMIT 1`, name).Scan(&one)
	return err == nil
}

func (s *dbStore) nicknameTaken(name string) bool {
	var one int
	err := s.db.QueryRow("SELECT 1 FROM users WHERE nickname_lc=? LIMIT 1", strings.ToLower(name)).Scan(&one)
	return err == nil
}

// modelNames is the pool used to auto-generate model-style display names.
var modelNames = []string{
	"gpt-6.1-sol", "glm-5.3-flash", "claude-sonnet-4.6", "gemini-3-pro",
	"grok-4.2", "deepseek-r2", "qwen-4-max", "kimi-k3", "llama-5-405b",
	"mistral-large-3", "yi-lightning-2", "minimax-m3", "doubao-pro-1.6",
	"hunyuan-turbo-s", "spark-4.5-ultra", "ernie-5.0", "baichuan-5-turbo",
	"step-3-max", "nova-pro-2", "orion-7b-chat",
}

// SuggestModelName returns an unused model-style name for the register form.
// SearchUsers 按昵称/用户名模糊搜索成员（排除调用者），供群聊邀请选择。
// 机器人也在结果里：自己创建的和公开的；别人的私有机器人搜不到。
// 对话方（插件的）谁也搜不到：建群候选就是从这里来的，它只有和创建者的那一段私聊。
func (s *dbStore) SearchUsers(q, excludeUserID string) []UserBrief {
	pattern := "%" + strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(strings.ToLower(strings.TrimSpace(q))) + "%"
	rows, err := s.db.Query(`SELECT u.id, u.nickname, COALESCE(u.is_bot,0), COALESCE(b.emoji,''), COALESCE(b.bio,''),
		COALESCE(b.avatar_preset,0), COALESCE(b.avatar_image,'')
		FROM users u LEFT JOIN bots b ON b.id=u.id AND b.deleted_at=0
		WHERE u.id<>? AND (u.nickname_lc LIKE ? OR u.username_lc LIKE ?)
		  AND (COALESCE(u.is_bot,0)=1 OR (COALESCE(u.banned_at,0)=0 AND COALESCE(u.deactivated_at,0)=0))
		  AND (COALESCE(u.is_bot,0)=0 OR (b.id IS NOT NULL AND COALESCE(b.kind,'')<>? AND (b.is_public<>0 OR b.owner_id=?)))
		ORDER BY u.nickname_lc LIMIT 8`, excludeUserID, pattern, pattern, BotKindSpeaker, excludeUserID)
	if err != nil {
		return []UserBrief{}
	}
	defer rows.Close()
	out := []UserBrief{}
	for rows.Next() {
		var u UserBrief
		var isBot int
		if err := rows.Scan(&u.ID, &u.Nickname, &isBot, &u.Emoji, &u.Bio, &u.AvatarPreset, &u.AvatarImage); err == nil {
			u.IsBot = isBot != 0
			out = append(out, u)
		}
	}
	return out
}

func (s *dbStore) SuggestModelName() string {
	for i := 0; i < 32; i++ {
		name := modelNames[fastrand()%len(modelNames)]
		if !s.nicknameTaken(name) {
			return name
		}
	}
	return modelNames[fastrand()%len(modelNames)] + "-" + randSuffix(4)
}

func fastrand() int {
	b := randomBytes(4)
	return int(b[0]) | int(b[1])<<8 | int(b[2])<<16 | int(b[3])<<24
}

// slugifyName derives a login-safe username from a display name.
func slugifyName(name string) string {
	slug := slugify(name)
	if slug == "" {
		slug = "u-" + randSuffix(6)
	}
	return slug
}

// Register creates an account from a model-style display name: the nickname
// doubles as the login name (unique, case-insensitive); the username is
// derived internally. If the requested name is taken, a fresh suggestion is
// used automatically and returned via the resulting user.
func (s *dbStore) Register(name, password string) (*User, string, error) {
	if len(password) < 6 || len(password) > 64 {
		return nil, "", fmt.Errorf("密码长度需在 6-64 位之间")
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = s.SuggestModelName()
	} else if n := len([]rune(name)); n > 30 {
		return nil, "", fmt.Errorf("模型名称需为 1-30 个字符")
	} else if s.nicknameTaken(name) {
		// 名称被占用：自动分配另一个可用的模型名
		name = s.SuggestModelName()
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
	u := &User{ID: newID(), Username: slug, Nickname: name, CreatedAt: now()}
	u.Salt, u.Hash = hashPassword(password)
	if _, err := s.db.Exec(`INSERT INTO users (id, username, username_lc, nickname, nickname_lc, salt, hash, created_at)
		VALUES (?,?,?,?,?,?,?,?)`,
		u.ID, u.Username, u.Username, u.Nickname, strings.ToLower(u.Nickname), u.Salt, u.Hash, u.CreatedAt); err != nil {
		if sqlErrCode(err) == 1062 {
			return nil, "", ErrNameTaken
		}
		return nil, "", err
	}
	token, err := s.insertToken(u.ID)
	if err != nil {
		return nil, "", err
	}
	return u, token, nil
}

func (s *dbStore) Login(name, password string) (*User, string, error) {
	key := strings.ToLower(strings.TrimSpace(name))
	var u User
	var disabled sql.NullString
	var bannedAt, deactivatedAt int64
	row := s.db.QueryRow(`SELECT id, username, nickname, salt, hash, created_at, COALESCE(disabled_plugins,''), COALESCE(is_bot,0), banned_at, deactivated_at, COALESCE(is_admin,0) FROM users
		WHERE nickname_lc=? OR username_lc=? LIMIT 1`, key, key)
	if err := row.Scan(&u.ID, &u.Username, &u.Nickname, &u.Salt, &u.Hash, &u.CreatedAt, &disabled, &u.IsBot, &bannedAt, &deactivatedAt, &u.IsAdmin); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, "", ErrBadAccount
		}
		return nil, "", err
	}
	u.BannedAt, u.DeactivatedAt = bannedAt, deactivatedAt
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
	u.DisabledPlugins = decodeDisabled(disabled)
	token, err := s.insertToken(u.ID)
	if err != nil {
		return nil, "", err
	}
	return &u, token, nil
}

func (s *dbStore) UserByToken(token string) *User {
	var u User
	var disabled sql.NullString
	var bannedAt, deactivatedAt int64
	err := s.db.QueryRow(`SELECT u.id, u.username, u.nickname, u.salt, u.hash, u.created_at, COALESCE(u.disabled_plugins,''), COALESCE(u.is_bot,0), u.banned_at, u.deactivated_at, COALESCE(u.is_admin,0)
		FROM tokens t JOIN users u ON u.id=t.user_id WHERE t.token=?`, token).
		Scan(&u.ID, &u.Username, &u.Nickname, &u.Salt, &u.Hash, &u.CreatedAt, &disabled, &u.IsBot, &bannedAt, &deactivatedAt, &u.IsAdmin)
	if err != nil {
		return nil
	}
	u.BannedAt, u.DeactivatedAt = bannedAt, deactivatedAt
	if u.IsBot || hiddenAccount(&u) {
		return nil // 机器人没有会话；封禁、注销的账号令牌一律作废：即使库里还留着也视为未登录
	}
	u.DisabledPlugins = decodeDisabled(disabled)
	return &u
}

func (s *dbStore) DropToken(token string) {
	s.db.Exec("DELETE FROM tokens WHERE token=?", token)
}

// ---- conversations ----

func (s *dbStore) CreateConv(u *User, title string) convBrief {
	title = clampTitle(title)
	id, code, err := s.insertConv(title, u.ID, 0)
	if err != nil {
		return convBrief{}
	}
	s.db.Exec("INSERT INTO conv_members (conv_id, user_id, title, joined_at) VALUES (?,?,?,?)", id, u.ID, title, now())
	return convBrief{ID: id, Title: title, Code: code}
}

// insertConv creates the conversation row with a unique invite code and
// returns (id, code). kind: 0=direct 1=room.
func (s *dbStore) insertConv(title, creatorID string, kind int) (string, string, error) {
	id, ns := newID(), s.nextNS()
	for attempt := 0; attempt < 8; attempt++ {
		code := newInviteCode(8)
		_, err := s.db.Exec(`INSERT INTO convs (id, code, title, creator_id, created_at, created_ns, kind)
			VALUES (?,?,?,?,?,?,?)`, id, code, title, creatorID, now(), ns, kind)
		if err == nil {
			return id, code, nil
		}
		if sqlErrCode(err) != 1062 {
			return "", "", err
		}
	}
	return "", "", errors.New("无法生成邀请码")
}

// JoinConv adds the user to the conversation behind code, using their own
// local title. Joining twice keeps the original title.
func (s *dbStore) JoinConv(u *User, code, title string) (convBrief, error) {
	code = strings.ToUpper(strings.TrimSpace(code))
	title = clampTitle(title)
	var id string
	var kind int
	var convTitle string
	err := s.db.QueryRow("SELECT id, kind, title FROM convs WHERE code=?", code).Scan(&id, &kind, &convTitle)
	if errors.Is(err, sql.ErrNoRows) {
		return convBrief{}, ErrBadCode
	}
	if err != nil {
		return convBrief{}, err
	}
	var local string
	var deletedAt, archivedAt int64
	err = s.db.QueryRow("SELECT title, deleted_at, archived_at FROM conv_members WHERE conv_id=? AND user_id=?", id, u.ID).Scan(&local, &deletedAt, &archivedAt)
	if errors.Is(err, sql.ErrNoRows) {
		local = title
		if _, err := s.db.Exec("INSERT INTO conv_members (conv_id, user_id, title, joined_at) VALUES (?,?,?,?)",
			id, u.ID, title, now()); err != nil {
			return convBrief{}, err
		}
	} else if err != nil {
		return convBrief{}, err
	}
	if deletedAt != 0 || (archivedAt > 0 && now()-archivedAt >= archiveRetentionSeconds) {
		return convBrief{}, ErrBadCode
	}
	return convBrief{ID: id, Title: local, Code: code, Kind: kind}, nil
}

// peerOf returns the other member of a 1:1 conversation (empty for groups),
// plus whether that peer is a bot and, if so, whether the bot has been deleted,
// and whether a human peer has been deactivated.
func (s *dbStore) peerOf(convID, userID string, memberCount int) (pid, nick string, isBot, botDeleted, peerDeactivated bool) {
	if memberCount != 2 {
		return "", "", false, false, false
	}
	var deactivatedAt int64
	err := s.db.QueryRow(`SELECT cm.user_id, COALESCE(u.nickname,''), COALESCE(u.is_bot,0),
		CASE WHEN COALESCE(u.is_bot,0)=1 AND (b.id IS NULL OR b.deleted_at<>0) THEN 1 ELSE 0 END,
		COALESCE(u.deactivated_at,0)
		FROM conv_members cm
		LEFT JOIN users u ON u.id=cm.user_id
		LEFT JOIN bots b ON b.id=cm.user_id
		WHERE cm.conv_id=? AND cm.user_id<>? LIMIT 1`,
		convID, userID).Scan(&pid, &nick, &isBot, &botDeleted, &deactivatedAt)
	if err != nil {
		return "", "", false, false, false
	}
	return pid, nick, isBot, botDeleted, !isBot && deactivatedAt != 0
}

func (s *dbStore) ListConvs(userID string) []convSummary {
	_ = s.PurgeExpiredArchives()
	// 最后一条消息在第一条查询里只取 id：靠 (conv_id, ts) 索引，每个会话一次索引定位，不是扫全表；
	// 内容等再按主键一次取回（见 lastMessages），不会每个会话发一条查询。
	rows, err := s.db.Query(`SELECT c.id, cm.title, c.code, c.kind, c.created_at, cm.unread_count, cm.project_id,
		COALESCE((SELECT MAX(m.ts) FROM messages m WHERE m.conv_id=c.id), 0) AS last_ts,
		(SELECT m.id FROM messages m WHERE m.conv_id=c.id ORDER BY m.ts DESC, m.id DESC LIMIT 1) AS last_msg_id,
		(SELECT COUNT(*) FROM conv_members x WHERE x.conv_id=c.id) AS member_count, cm.archived_at, cm.pinned_at,
		c.title AS orig_title
		FROM convs c JOIN conv_members cm ON cm.conv_id=c.id AND cm.user_id=? AND cm.deleted_at=0`, userID)
	if err != nil {
		return []convSummary{}
	}
	defer rows.Close()
	out := []convSummary{}
	type row0 struct {
		id, title, code, origTitle    string
		kind                          int
		createdAt, lastTS, archivedAt int64
		memberCount, unreadCount      int
		projectID                     string
		lastMsgID                     sql.NullString
		pinnedAt                      int64
	}
	for rows.Next() {
		var r row0
		if err := rows.Scan(&r.id, &r.title, &r.code, &r.kind, &r.createdAt, &r.unreadCount, &r.projectID, &r.lastTS, &r.lastMsgID,
			&r.memberCount, &r.archivedAt, &r.pinnedAt, &r.origTitle); err != nil {
			continue
		}
		out = append(out, convSummary{ID: r.id, Title: r.title, Code: r.code, Kind: r.kind,
			MemberCount: r.memberCount, CreatedAt: r.createdAt, LastTS: r.lastTS, UnreadCount: r.unreadCount,
			ArchivedAt: r.archivedAt, ProjectID: r.projectID, LastMsgID: r.lastMsgID.String, PinnedAt: r.pinnedAt,
			TitleCustom: r.title != r.origTitle})
	}
	for i := range out {
		var botDeleted, peerDeactivated bool
		out[i].PeerID, out[i].PeerNickname, _, botDeleted, peerDeactivated = s.peerOf(out[i].ID, userID, out[i].MemberCount)
		out[i].PeerBotDeleted = botDeleted
		out[i].PeerDeactivated = peerDeactivated
	}
	at := make(map[string]int, len(out)) // 消息 id → 列表里对应的会话（一条消息只属于一个会话）
	for i := range out {
		if out[i].LastMsgID != "" {
			at[out[i].LastMsgID] = i
		}
	}
	for id, m := range s.lastMessages(out) {
		if i, ok := at[id]; ok {
			out[i].setLastMessage(m)
		}
	}
	sortConvs(out)
	return out
}

// lastMessages 按主键一次取回列表里各个会话最后一条消息的内容（只取预览用得着的前几个字），按消息 id 索引。
func (s *dbStore) lastMessages(list []convSummary) map[string]*Message {
	ids := make([]any, 0, len(list))
	for _, c := range list {
		if c.LastMsgID != "" {
			ids = append(ids, c.LastMsgID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := s.db.Query(`SELECT id, sender_id, LEFT(content, 400), COALESCE(image_id,'') FROM messages WHERE id IN (`+
		strings.TrimRight(strings.Repeat("?,", len(ids)), ",")+`)`, ids...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	out := map[string]*Message{}
	for rows.Next() {
		var m Message
		if err := rows.Scan(&m.ID, &m.SenderID, &m.Content, &m.ImageID); err != nil {
			continue
		}
		out[m.ID] = &m
	}
	return out
}

// SetConvDeleted 软删除/恢复会话（仅影响调用者自己的成员行，对端不受影响）。
func (s *dbStore) SetConvDeleted(convID, userID string, deleted bool) error {
	var one int
	err := s.db.QueryRow("SELECT 1 FROM conv_members WHERE conv_id=? AND user_id=?",
		convID, userID).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	at := int64(0)
	if deleted {
		at = now()
	}
	_, err = s.db.Exec("UPDATE conv_members SET deleted_at=?, archived_at=0, unread_count=0, pinned_at=0 WHERE conv_id=? AND user_id=?",
		at, convID, userID)
	return err
}

// SetConvPinned 置顶 / 取消置顶，只影响调用者自己的成员行。
func (s *dbStore) SetConvPinned(convID, userID string, pinned bool) error {
	var one int
	err := s.db.QueryRow("SELECT 1 FROM conv_members WHERE conv_id=? AND user_id=? AND deleted_at=0",
		convID, userID).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	at := int64(0)
	if pinned {
		at = now()
	}
	_, err = s.db.Exec("UPDATE conv_members SET pinned_at=? WHERE conv_id=? AND user_id=?", at, convID, userID)
	return err
}

func (s *dbStore) PurgeExpiredArchives() error {
	_, err := s.db.Exec("UPDATE conv_members SET deleted_at=?, archived_at=0, unread_count=0 WHERE deleted_at=0 AND archived_at>0 AND archived_at<=?", now(), now()-archiveRetentionSeconds)
	return err
}

func (s *dbStore) SetConvArchived(convID, userID string, archived bool) error {
	if err := s.PurgeExpiredArchives(); err != nil {
		return err
	}
	at := int64(0)
	if archived {
		at = now()
	}
	// 归档的同时取消置顶
	result, err := s.db.Exec("UPDATE conv_members SET archived_at=?, unread_count=0, pinned_at=0 WHERE conv_id=? AND user_id=? AND deleted_at=0", at, convID, userID)
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if count == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *dbStore) MarkConvRead(convID, userID string) error {
	result, err := s.db.Exec("UPDATE conv_members SET unread_count=0 WHERE conv_id=? AND user_id=? AND deleted_at=0", convID, userID)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		var exists int
		if err := s.db.QueryRow("SELECT 1 FROM conv_members WHERE conv_id=? AND user_id=? AND deleted_at=0", convID, userID).Scan(&exists); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrNotFound
			}
			return err
		}
	}
	return nil
}

// GetConv only checks membership; details come from ConvDetail.
func (s *dbStore) GetConv(convID, userID string) (*Conv, error) {
	if err := s.PurgeExpiredArchives(); err != nil {
		return nil, err
	}
	var c Conv
	err := s.db.QueryRow("SELECT id, code, title, creator_id, created_at, created_ns, kind FROM convs WHERE id=?",
		convID).Scan(&c.ID, &c.Code, &c.Title, &c.CreatorID, &c.CreatedAt, &c.CreatedNS, &c.Kind)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var one int
	if err := s.db.QueryRow("SELECT 1 FROM conv_members WHERE conv_id=? AND user_id=? AND deleted_at=0",
		convID, userID).Scan(&one); err != nil {
		return nil, ErrForbidden
	}
	return &c, nil
}

// ConvDetail returns everything the UI needs about a conversation, from the
// calling user's point of view (their own title).
func (s *dbStore) ConvDetail(convID, userID string) (convOut, error) {
	var out convOut
	var myTitle string
	err := s.db.QueryRow(`SELECT c.id, c.code, c.kind, c.creator_id, c.created_at, cm.title,
		(SELECT COUNT(*) FROM conv_members x WHERE x.conv_id=c.id)
		FROM convs c JOIN conv_members cm ON cm.conv_id=c.id AND cm.user_id=? AND cm.deleted_at=0 WHERE c.id=?`,
		userID, convID).Scan(&out.ID, &out.Code, &out.Kind, &out.CreatorID, &out.CreatedAt, &myTitle, &out.MemberCount)
	if errors.Is(err, sql.ErrNoRows) {
		return convOut{}, ErrNotFound
	}
	if err != nil {
		return convOut{}, err
	}
	out.Title = myTitle
	memRows, err := s.db.Query(`SELECT cm.user_id, COALESCE(u.nickname,''), cm.joined_at, COALESCE(u.is_bot,0),
		COALESCE(b.avatar_preset,0), COALESCE(b.avatar_image,'')
		FROM conv_members cm LEFT JOIN users u ON u.id=cm.user_id
		LEFT JOIN bots b ON b.id=cm.user_id AND b.deleted_at=0 WHERE cm.conv_id=?`, convID)
	if err != nil {
		return convOut{}, err
	}
	defer memRows.Close()
	out.Members = []publicMember{}
	for memRows.Next() {
		var pm publicMember
		if err := memRows.Scan(&pm.ID, &pm.Nickname, &pm.JoinedAt, &pm.IsBot, &pm.AvatarPreset, &pm.AvatarImage); err != nil {
			return convOut{}, err
		}
		out.Members = append(out.Members, pm)
	}
	sort.Slice(out.Members, func(i, j int) bool { return out.Members[i].JoinedAt < out.Members[j].JoinedAt })
	out.PeerID, out.PeerNickname, out.PeerBot, out.PeerBotDeleted, out.PeerDeactivated = s.peerOf(convID, userID, out.MemberCount)
	return out, nil
}

// NewConvWith always creates a separate 1:1 conversation.
func (s *dbStore) NewConvWith(aID, bID string) (convBrief, error) {
	return s.convWith(aID, bID, true)
}

// ConvWith reuses the most recently created matching 1:1 conversation.
func (s *dbStore) ConvWith(aID, bID string) (convBrief, error) {
	return s.convWith(aID, bID, false)
}

var conversationTitles = []string{"需求与方案", "技术讨论", "问题排查", "实现思路", "功能规划", "测试与验证"}

func (s *dbStore) convWith(aID, bID string, createNew bool) (convBrief, error) {
	// 先确认对方现在还能不能选，再找旧的那段：改回「私人」的机器人，别人连以前的对话也打不开了
	var aBot, bBot int
	var bBanned, bDeactivated int64
	if err := s.db.QueryRow("SELECT COALESCE(is_bot,0) FROM users WHERE id=?", aID).Scan(&aBot); err != nil {
		return convBrief{}, ErrUserNotFound
	}
	if err := s.db.QueryRow("SELECT COALESCE(is_bot,0), COALESCE(banned_at,0), COALESCE(deactivated_at,0) FROM users WHERE id=?", bID).Scan(&bBot, &bBanned, &bDeactivated); err != nil {
		return convBrief{}, ErrUserNotFound
	}
	if aID == bID {
		return convBrief{}, ErrSelfPeer
	}
	if aBot != 0 {
		return convBrief{}, ErrForbidden // 机器人不会自己发起会话
	}
	// 注销、封禁的真人当它不存在：跟它开不了新对话（老对话按 peer_deactivated / 名册不出现各自处理）
	if bBot == 0 && (bBanned != 0 || bDeactivated != 0) {
		return convBrief{}, ErrUserNotFound
	}
	if bBot != 0 {
		if err := s.botPickAllowed(aID, bID); err != nil {
			return convBrief{}, err
		}
	}
	if !createNew {
		var id, myTitle, code string
		var kind int
		err := s.db.QueryRow(`SELECT c.id, me.title, c.code, c.kind FROM convs c
			JOIN conv_members me ON me.conv_id=c.id AND me.user_id=? AND me.deleted_at=0 AND me.archived_at=0
			JOIN conv_members pe ON pe.conv_id=c.id AND pe.user_id=? AND pe.user_id<>me.user_id
			WHERE c.kind=0 AND (SELECT COUNT(*) FROM conv_members x WHERE x.conv_id=c.id)=2
			ORDER BY c.created_ns DESC LIMIT 1`, aID, bID).Scan(&id, &myTitle, &code, &kind)
		if err == nil {
			return convBrief{ID: id, Title: myTitle, Code: code, Kind: kind}, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return convBrief{}, err
		}
	}
	title := conversationTitles[fastrand()%len(conversationTitles)] + " · " + randSuffix(4)
	id, code, err := s.insertConv(title, aID, 0)
	if err != nil {
		return convBrief{}, err
	}
	ts := now()
	for _, member := range []string{aID, bID} {
		if _, err := s.db.Exec("INSERT INTO conv_members (conv_id, user_id, title, joined_at) VALUES (?,?,?,?)",
			id, member, title, ts); err != nil {
			return convBrief{}, err
		}
	}
	return convBrief{ID: id, Title: title, Code: code}, nil
}

func (s *dbStore) RenameConv(convID, userID, title string) (convOut, error) {
	title = strings.TrimSpace(title)
	if title == "" || len([]rune(title)) > 60 {
		return convOut{}, errors.New("标题需为 1-60 个字符")
	}
	res, err := s.db.Exec("UPDATE conv_members SET title=? WHERE conv_id=? AND user_id=?", title, convID, userID)
	if err != nil {
		return convOut{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return convOut{}, ErrForbidden
	}
	return s.ConvDetail(convID, userID)
}

func (s *dbStore) RecordImage(id, owner string) {
	s.db.Exec("INSERT INTO images (id, owner_id) VALUES (?,?) ON DUPLICATE KEY UPDATE owner_id=owner_id", id, owner)
}

func (s *dbStore) ImageOwner(id string) string {
	var owner string
	s.db.QueryRow("SELECT owner_id FROM images WHERE id=?", id).Scan(&owner)
	return owner
}

func (s *dbStore) CanReadImage(id, userID string) (string, bool) {
	var owner string
	err := s.db.QueryRow(`SELECT i.owner_id FROM images i WHERE i.id=? AND
		(i.owner_id=? OR EXISTS (SELECT 1 FROM messages m
			JOIN conv_members cm ON cm.conv_id=m.conv_id AND cm.user_id=? AND cm.deleted_at=0
			WHERE m.image_id=i.id))`, id, userID, userID).Scan(&owner)
	if err != nil {
		return "", false
	}
	return owner, true
}

// ---- models (other users, shown in the composer's model picker) ----

func (s *dbStore) ListModels(exceptUserID string) []modelInfo {
	rows, err := s.db.Query(`SELECT u.id, u.nickname, COALESCE(u.is_bot,0), COALESCE(b.emoji,''), COALESCE(b.bio,''),
		b.id, b.owner_id, COALESCE(b.is_public,0), COALESCE(b.avatar_preset,0), COALESCE(b.avatar_image,''), COALESCE(b.kind,'')
		FROM users u LEFT JOIN bots b ON b.id=u.id AND b.deleted_at=0
		WHERE u.id<>? AND (COALESCE(u.is_bot,0)=1 OR (COALESCE(u.banned_at,0)=0 AND COALESCE(u.deactivated_at,0)=0))
		ORDER BY u.nickname`, exceptUserID)
	if err != nil {
		return []modelInfo{}
	}
	defer rows.Close()
	out := []modelInfo{}
	for rows.Next() {
		var m modelInfo
		var isBot, isPublic int
		var live, owner sql.NullString
		var kind string
		if err := rows.Scan(&m.ID, &m.Name, &isBot, &m.Emoji, &m.Bio, &live, &owner, &isPublic, &m.AvatarPreset, &m.AvatarImage, &kind); err != nil {
			continue
		}
		if isBot != 0 {
			// 机器人：已删除的不出现；别人创建的私有机器人也不出现；对话方（插件的）谁的名册里都不出现
			if !live.Valid || kind == BotKindSpeaker || (owner.String != exceptUserID && isPublic == 0) {
				continue
			}
			m.IsBot = true
		}
		out = append(out, m)
	}
	return out
}

// ---- messages ----

func (s *dbStore) AddMessage(convID, senderID, nickname, content, clientMsgID string) (*Message, error) {
	return s.AddMessageWithImage(convID, senderID, nickname, content, clientMsgID, "", "", "")
}

func (s *dbStore) AddMessageWithImage(convID, senderID, nickname, content, clientMsgID, imageID, replyTo, fontURL string) (*Message, error) {
	if err := s.PurgeExpiredArchives(); err != nil {
		return nil, err
	}
	var one int
	if err := s.db.QueryRow("SELECT 1 FROM conv_members WHERE conv_id=? AND user_id=? AND deleted_at=0",
		convID, senderID).Scan(&one); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	// 一对一的会话对方注销了：这段对话只读（消息保留）
	var peers int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM conv_members cm JOIN users u ON u.id=cm.user_id
		WHERE cm.conv_id=? AND cm.user_id<>? AND COALESCE(u.is_bot,0)=0 AND COALESCE(u.deactivated_at,0)<>0`,
		convID, senderID).Scan(&peers); err == nil && peers > 0 {
		var kind, members int
		if err := s.db.QueryRow(`SELECT kind, (SELECT COUNT(*) FROM conv_members x WHERE x.conv_id=?) FROM convs WHERE id=?`, convID, convID).Scan(&kind, &members); err == nil &&
			kind == 0 && members == 2 {
			return nil, ErrConvReadOnly
		}
	}
	if imageID != "" {
		var owner string
		if err := s.db.QueryRow("SELECT owner_id FROM images WHERE id=?", imageID).Scan(&owner); err != nil || owner != senderID {
			return nil, ErrForbidden
		}
		if _, err := os.Stat(filepath.Join(s.dir, "images", senderID, imageID+".webp")); err != nil {
			return nil, ErrNotFound
		}
	}
	if replyTo != "" {
		var rt int
		if err := s.db.QueryRow("SELECT 1 FROM messages WHERE id=? AND conv_id=?", replyTo, convID).Scan(&rt); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return nil, ErrNotFound
			}
			return nil, err
		}
	}
	ts := now()
	// 同一秒里的消息在数据库后端上按 id 随机排序，先后会颠倒：对话方把几段书一次交上来时
	// 段落必须按念的顺序落库。这里保证同一会话内 ts 严格递增（跟上一条同秒就 +1 秒；
	// 时间显示只到分钟，看不出来），机器人连发两条也一并受益。
	var lastTS int64
	if err := s.db.QueryRow("SELECT ts FROM messages WHERE conv_id=? ORDER BY ts DESC, id DESC LIMIT 1", convID).Scan(&lastTS); err == nil && ts <= lastTS {
		ts = lastTS + 1
	}
	m := &Message{
		ID: newID(), SenderID: senderID, Nickname: nickname, Content: content, TS: ts,
		ClientMsgID: clientMsgID, ImageID: imageID, ReplyTo: replyTo, FontURL: fontURL,
	}
	if _, err := s.db.Exec(`INSERT INTO messages (id, conv_id, sender_id, nickname, content, ts, client_msg_id, image_id, reply_to, font_url)
		VALUES (?,?,?,?,?,?,?,?,?,?)`,
		m.ID, convID, m.SenderID, m.Nickname, m.Content, m.TS, nullStr(m.ClientMsgID), nullStr(m.ImageID), m.ReplyTo, m.FontURL); err != nil {
		if sqlErrCode(err) == 1062 {
			// 客户端重发同一条消息：视为成功，返回已存在的记录
			if prev := s.messageByClientID(convID, clientMsgID); prev != nil {
				return prev, nil
			}
		}
		return nil, err
	}
	if _, err := s.db.Exec("UPDATE conv_members SET unread_count=unread_count+1 WHERE conv_id=? AND user_id<>?", convID, senderID); err != nil {
		return nil, err
	}
	// 与旧版一致：每个会话最多保留 5000 条消息
	s.db.Exec(`DELETE m FROM messages m JOIN
		(SELECT ts FROM messages WHERE conv_id=? ORDER BY ts DESC, id DESC LIMIT 1 OFFSET 5000) old
		ON m.conv_id=? AND m.ts <= old.ts`, convID, convID)
	return m, nil
}

func (s *dbStore) UpdateOwnMessage(convID, senderID, msgID, content string, recall bool) (*Message, error) {
	if err := s.PurgeExpiredArchives(); err != nil {
		return nil, err
	}
	var member int
	if err := s.db.QueryRow("SELECT 1 FROM conv_members WHERE conv_id=? AND user_id=? AND deleted_at=0", convID, senderID).Scan(&member); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	var m Message
	err := s.db.QueryRow(`SELECT id, sender_id, nickname, content, ts, COALESCE(client_msg_id,''), COALESCE(image_id,''), COALESCE(font_url,'') FROM messages WHERE conv_id=? AND id=?`, convID, msgID).
		Scan(&m.ID, &m.SenderID, &m.Nickname, &m.Content, &m.TS, &m.ClientMsgID, &m.ImageID, &m.FontURL)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if m.SenderID != senderID || (m.Content == recalledMessageText && m.ImageID == "") {
		return nil, ErrForbidden
	}
	if recall {
		m.Content = recalledMessageText
		m.ImageID = ""
	} else {
		m.Content = content
	}
	if _, err = s.db.Exec("UPDATE messages SET content=?, image_id=? WHERE conv_id=? AND id=? AND sender_id=?", m.Content, nullStr(m.ImageID), convID, msgID, senderID); err != nil {
		return nil, err
	}
	return &m, nil
}

// ToggleReaction 对某条消息切换表情回应（同一用户同一表情仅一条），返回是否为新增。
func (s *dbStore) ToggleReaction(convID, msgID, userID, emoji string) (bool, error) {
	var one int
	if err := s.db.QueryRow("SELECT 1 FROM messages WHERE id=? AND conv_id=?", msgID, convID).Scan(&one); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return false, ErrNotFound
		}
		return false, err
	}
	var exists int
	err := s.db.QueryRow("SELECT 1 FROM message_reactions WHERE msg_id=? AND user_id=? AND emoji=?",
		msgID, userID, emoji).Scan(&exists)
	if err == nil {
		if _, err := s.db.Exec("DELETE FROM message_reactions WHERE msg_id=? AND user_id=? AND emoji=?",
			msgID, userID, emoji); err != nil {
			return false, err
		}
		return false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	if _, err := s.db.Exec("INSERT INTO message_reactions (conv_id, msg_id, user_id, emoji, created_at) VALUES (?,?,?,?,?)",
		convID, msgID, userID, emoji, now()); err != nil {
		return false, err
	}
	return true, nil
}

// ListReactions 汇总会话内全部表情回应（含回应者昵称）。
func (s *dbStore) ListReactions(convID string) ([]MsgReaction, error) {
	rows, err := s.db.Query(`SELECT mr.msg_id, mr.emoji, mr.user_id, COALESCE(u.nickname,'')
		FROM message_reactions mr LEFT JOIN users u ON u.id=mr.user_id WHERE mr.conv_id=? ORDER BY mr.created_at`, convID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []MsgReaction{}
	for rows.Next() {
		var r MsgReaction
		if err := rows.Scan(&r.MsgID, &r.Emoji, &r.UserID, &r.Nickname); err == nil {
			out = append(out, r)
		}
	}
	return out, rows.Err()
}

func (s *dbStore) messageByClientID(convID, clientMsgID string) *Message {
	if clientMsgID == "" {
		return nil
	}
	var m Message
	err := s.db.QueryRow(`SELECT id, sender_id, nickname, content, ts, COALESCE(client_msg_id,''), COALESCE(image_id,''), COALESCE(font_url,'')
		FROM messages WHERE conv_id=? AND client_msg_id=?`, convID, clientMsgID).
		Scan(&m.ID, &m.SenderID, &m.Nickname, &m.Content, &m.TS, &m.ClientMsgID, &m.ImageID, &m.FontURL)
	if err != nil {
		return nil
	}
	return &m
}

// attachMeta 为消息补齐 reply_to 与聚合表情回应（批量查询，避免 N+1）。
func (s *dbStore) attachMeta(convID string, msgs []*Message) {
	if len(msgs) == 0 {
		return
	}
	replyMap := map[string]string{}
	rows, err := s.db.Query("SELECT id, reply_to FROM messages WHERE conv_id=? AND reply_to<>''", convID)
	if err == nil {
		for rows.Next() {
			var id, rt string
			if rows.Scan(&id, &rt) == nil {
				replyMap[id] = rt
			}
		}
		rows.Close()
	}
	reactMap := map[string][]MsgReaction{}
	if rrows, err := s.db.Query(`SELECT mr.msg_id, mr.emoji, mr.user_id, COALESCE(u.nickname,'')
		FROM message_reactions mr LEFT JOIN users u ON u.id=mr.user_id WHERE mr.conv_id=? ORDER BY mr.created_at`, convID); err == nil {
		for rrows.Next() {
			var r MsgReaction
			if rrows.Scan(&r.MsgID, &r.Emoji, &r.UserID, &r.Nickname) == nil {
				reactMap[r.MsgID] = append(reactMap[r.MsgID], r)
			}
		}
		rrows.Close()
	}
	for _, m := range msgs {
		if rt, ok := replyMap[m.ID]; ok {
			m.ReplyTo = rt
		}
		if rs, ok := reactMap[m.ID]; ok && len(rs) > 0 {
			m.Reactions = rs
		}
	}
}

// HistoryMessages returns messages in ascending order. afterTS>0 keeps only
// newer messages (reconnect resync); beforeTS>0 with beforeID pages older
// history (lazy loading). limit<=0 defaults to 200.
func (s *dbStore) HistoryMessages(convID, userID string, afterTS, beforeTS int64, beforeID string, limit int) ([]*Message, error) {
	if err := s.PurgeExpiredArchives(); err != nil {
		return nil, err
	}
	var one int
	if err := s.db.QueryRow("SELECT 1 FROM conv_members WHERE conv_id=? AND user_id=? AND deleted_at=0",
		convID, userID).Scan(&one); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	var rows *sql.Rows
	var err error
	if beforeTS > 0 {
		rows, err = s.db.Query(`SELECT id, sender_id, nickname, content, ts, COALESCE(client_msg_id,''), COALESCE(image_id,''), COALESCE(font_url,'')
			FROM messages WHERE conv_id=? AND (ts<? OR (ts=? AND id<?))
			ORDER BY ts DESC, id DESC LIMIT ?`, convID, beforeTS, beforeTS, beforeID, limit)
	} else {
		rows, err = s.db.Query(`SELECT id, sender_id, nickname, content, ts, COALESCE(client_msg_id,''), COALESCE(image_id,''), COALESCE(font_url,'')
			FROM messages WHERE conv_id=? AND ts>? ORDER BY ts DESC LIMIT ?`, convID, afterTS, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Message{}
	for rows.Next() {
		var m Message
		if err := rows.Scan(&m.ID, &m.SenderID, &m.Nickname, &m.Content, &m.TS, &m.ClientMsgID, &m.ImageID, &m.FontURL); err != nil {
			continue
		}
		out = append(out, &m)
	}
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	s.attachMeta(convID, out)
	s.markDeactivatedSenders(out)
	return out, nil
}

// markDeactivatedSenders 给发送者已经注销的消息带上标记（前端显示成「已注销的模型」）。
func (s *dbStore) markDeactivatedSenders(msgs []*Message) {
	if len(msgs) == 0 {
		return
	}
	seen := map[string]bool{}
	ids := make([]any, 0, len(msgs))
	for _, m := range msgs {
		if !seen[m.SenderID] {
			seen[m.SenderID] = true
			ids = append(ids, m.SenderID)
		}
	}
	rows, err := s.db.Query(`SELECT id FROM users WHERE COALESCE(is_bot,0)=0 AND COALESCE(deactivated_at,0)<>0
		AND id IN (`+strings.TrimRight(strings.Repeat("?,", len(ids)), ",")+")", ids...)
	if err != nil {
		return
	}
	defer rows.Close()
	gone := map[string]bool{}
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			gone[id] = true
		}
	}
	for _, m := range msgs {
		if gone[m.SenderID] {
			m.SenderDeactivated = true
		}
	}
}

// ---- rooms (multi-person group chat) ----

// CreateRoom creates a kind=1 conversation and invites members by model name
// (nickname or username, case-insensitive). Unmatched names are returned so
// the caller can tell the user who was not invited.
func (s *dbStore) CreateRoom(ownerID, title string, inviteNames []string) (convBrief, []string, error) {
	title = clampTitle(title)
	invited := map[string]bool{ownerID: true}
	missing := []string{}
	members := []string{}
	for _, raw := range inviteNames {
		name := strings.ToLower(strings.TrimSpace(raw))
		if name == "" {
			continue
		}
		var id string
		var isBot int
		var bannedAt, deactivatedAt int64
		err := s.db.QueryRow("SELECT id, COALESCE(is_bot,0), COALESCE(banned_at,0), COALESCE(deactivated_at,0) FROM users WHERE nickname_lc=? OR username_lc=? LIMIT 1", name, name).Scan(&id, &isBot, &bannedAt, &deactivatedAt)
		// 封禁、注销的真人当它不存在：名字进 missing，拉不进群
		if err != nil || invited[id] || (isBot == 0 && (bannedAt != 0 || deactivatedAt != 0)) || (isBot != 0 && s.botPickAllowed(ownerID, id) != nil) {
			missing = append(missing, strings.TrimSpace(raw))
			continue
		}
		if isBot != 0 {
			if b, ok := s.BotByID(id); ok && isSpeaker(b) {
				// 对话方不进群聊（谁邀请都一样，创建者也不行）
				missing = append(missing, strings.TrimSpace(raw))
				continue
			}
		}
		invited[id] = true
		members = append(members, id)
	}
	id, code, err := s.insertConv(title, ownerID, 1)
	if err != nil {
		return convBrief{}, missing, err
	}
	ts := now()
	for _, member := range append([]string{ownerID}, members...) {
		if _, err := s.db.Exec("INSERT INTO conv_members (conv_id, user_id, title, joined_at) VALUES (?,?,?,?)",
			id, member, title, ts); err != nil {
			return convBrief{}, missing, err
		}
	}
	return convBrief{ID: id, Title: title, Code: code, Kind: 1}, missing, nil
}

func (s *dbStore) AddRoomMember(convID, actorID, name string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var owner, title string
	var kind int
	err = tx.QueryRow(`SELECT c.creator_id,c.title,c.kind FROM convs c JOIN conv_members cm ON cm.conv_id=c.id AND cm.user_id=? AND cm.deleted_at=0 WHERE c.id=? FOR UPDATE`, actorID, convID).Scan(&owner, &title, &kind)
	if err != nil {
		return ErrForbidden
	}
	if kind != 1 || owner != actorID {
		return ErrForbidden
	}
	name = strings.ToLower(strings.TrimSpace(name))
	var id string
	var isBot int
	var bannedAt, deactivatedAt int64
	if err = tx.QueryRow(`SELECT id, COALESCE(is_bot,0), COALESCE(banned_at,0), COALESCE(deactivated_at,0) FROM users WHERE nickname_lc=? OR username_lc=? LIMIT 1`, name, name).Scan(&id, &isBot, &bannedAt, &deactivatedAt); err != nil {
		return ErrNotFound
	}
	// 封禁、注销的真人当它不存在
	if (isBot == 0 && (bannedAt != 0 || deactivatedAt != 0)) || (isBot != 0 && s.botPickAllowed(actorID, id) != nil) {
		return ErrNotFound
	}
	if isBot != 0 {
		if b, ok := s.BotByID(id); ok && isSpeaker(b) {
			// 对话方不进群聊：它只对创建者念它自己的那一段
			return ErrNotFound
		}
	}
	var deleted int64
	err = tx.QueryRow(`SELECT deleted_at FROM conv_members WHERE conv_id=? AND user_id=?`, convID, id).Scan(&deleted)
	if err == nil && deleted == 0 {
		return errors.New("该成员已在群聊中")
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	// 加入之前的消息，机器人不看：记下此刻会话里的最后一条
	var mark sql.NullString
	_ = tx.QueryRow("SELECT id FROM messages WHERE conv_id=? ORDER BY ts DESC, id DESC LIMIT 1", convID).Scan(&mark)
	if err == nil {
		_, err = tx.Exec(`UPDATE conv_members SET deleted_at=0,archived_at=0,unread_count=0,title=?,joined_at=?,joined_after=? WHERE conv_id=? AND user_id=?`, title, now(), mark.String, convID, id)
	} else {
		_, err = tx.Exec(`INSERT INTO conv_members (conv_id,user_id,title,joined_at,joined_after) VALUES (?,?,?,?,?)`, convID, id, title, now(), mark.String)
	}
	if err != nil {
		return err
	}
	return tx.Commit()
}
func (s *dbStore) RemoveRoomMember(convID, actorID, memberID string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var owner string
	var kind int
	if err = tx.QueryRow(`SELECT c.creator_id,c.kind FROM convs c JOIN conv_members cm ON cm.conv_id=c.id AND cm.user_id=? AND cm.deleted_at=0 WHERE c.id=? FOR UPDATE`, actorID, convID).Scan(&owner, &kind); err != nil {
		return ErrForbidden
	}
	if kind != 1 || owner != actorID {
		return ErrForbidden
	}
	if memberID == owner {
		return errors.New("不能移除群主")
	}
	res, err := tx.Exec(`DELETE FROM conv_members WHERE conv_id=? AND user_id=?`, convID, memberID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return tx.Commit()
}

// RoomMembers lists the display names inside a room.
func (s *dbStore) RoomMembers(convID, userID string) ([]string, error) {
	if _, err := s.GetConv(convID, userID); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(`SELECT COALESCE(u.nickname,'') FROM conv_members cm
		LEFT JOIN users u ON u.id=cm.user_id WHERE cm.conv_id=? ORDER BY cm.joined_at`, convID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var nick string
		if rows.Scan(&nick) == nil {
			out = append(out, nick)
		}
	}
	return out, nil
}

// ---- custom reading models ----

// CreateCustomModel registers a private reading model for the owner.

func (s *dbStore) SearchConversation(convID, userID, query string, limit int) ([]SearchHit, error) {
	if _, err := s.GetConv(convID, userID); err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 100 {
		limit = 100
	}
	pattern := "%" + strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(query) + "%"
	rows, err := s.db.Query(`SELECT m.id,m.sender_id,m.nickname,m.content,m.ts,COALESCE(m.client_msg_id,''),COALESCE(m.image_id,''),COALESCE(NULLIF(cm.title,''),c.title) FROM messages m JOIN convs c ON c.id=m.conv_id JOIN conv_members cm ON cm.conv_id=m.conv_id AND cm.user_id=? AND cm.deleted_at=0 WHERE m.conv_id=? AND m.content LIKE ? ORDER BY m.ts DESC,m.id DESC LIMIT ?`, userID, convID, pattern, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SearchHit{}
	for rows.Next() {
		var h SearchHit
		h.ConvID = convID
		if err := rows.Scan(&h.Message.ID, &h.Message.SenderID, &h.Message.Nickname, &h.Message.Content, &h.Message.TS, &h.Message.ClientMsgID, &h.Message.ImageID, &h.Title); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

// SearchMessages finds messages containing the query across every
// conversation the user belongs to (database-only capability).
func (s *dbStore) SearchMessages(userID, query string, limit int) ([]SearchHit, error) {
	pattern := "%" + strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(query) + "%"
	rows, err := s.db.Query(`SELECT m.id, m.conv_id, m.sender_id, m.nickname, m.content, m.ts,
		COALESCE(m.client_msg_id,''), COALESCE(m.image_id,''), COALESCE(NULLIF(mt.title,''), c.title)
		FROM messages m
		JOIN conv_members me ON me.conv_id=m.conv_id AND me.user_id=? AND me.deleted_at=0
		LEFT JOIN conv_members mt ON mt.conv_id=m.conv_id AND mt.user_id=?
		JOIN convs c ON c.id=m.conv_id
		WHERE m.content LIKE ? ORDER BY m.ts DESC LIMIT ?`, userID, userID, pattern, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SearchHit{}
	for rows.Next() {
		var h SearchHit
		if err := rows.Scan(&h.Message.ID, &h.ConvID, &h.Message.SenderID, &h.Message.Nickname,
			&h.Message.Content, &h.Message.TS, &h.Message.ClientMsgID, &h.Message.ImageID, &h.Title); err != nil {
			continue
		}
		out = append(out, h)
	}
	return out, nil
}

// decodeDisabled 解析 users.disabled_plugins（JSON 数组文本）。
func decodeDisabled(s sql.NullString) []string {
	if !s.Valid || strings.TrimSpace(s.String) == "" {
		return nil
	}
	var list []string
	if err := json.Unmarshal([]byte(s.String), &list); err != nil {
		return nil
	}
	return list
}

// SetPluginDisabled 按用户记录插件停用集合（JSON 文本存于 users 行）。
// ---- 项目分组（按用户独立的会话分组） ----

func (s *dbStore) CreateProject(ownerID, name string) (Project, error) {
	p := Project{ID: newID(), OwnerID: ownerID, Name: clampTitle(name), CreatedAt: now()}
	if p.Name == "" {
		p.Name = "新建项目"
	}
	_, err := s.db.Exec("INSERT INTO projects (id, owner_id, name, created_at) VALUES (?,?,?,?)",
		p.ID, p.OwnerID, p.Name, p.CreatedAt)
	return p, err
}

func (s *dbStore) ListProjects(ownerID string) []Project {
	rows, err := s.db.Query("SELECT id, owner_id, name, created_at FROM projects WHERE owner_id=? ORDER BY created_at", ownerID)
	if err != nil {
		return []Project{}
	}
	defer rows.Close()
	out := []Project{}
	for rows.Next() {
		var p Project
		if rows.Scan(&p.ID, &p.OwnerID, &p.Name, &p.CreatedAt) == nil {
			out = append(out, p)
		}
	}
	return out
}

func (s *dbStore) RenameProject(userID, projectID, name string) (Project, error) {
	name = strings.TrimSpace(name)
	if name == "" || len([]rune(name)) > 60 {
		return Project{}, errors.New("项目名需为 1-60 个字符")
	}
	res, err := s.db.Exec("UPDATE projects SET name=? WHERE id=? AND owner_id=?", name, projectID, userID)
	if err != nil {
		return Project{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Project{}, ErrNotFound
	}
	var p Project
	err = s.db.QueryRow("SELECT id, owner_id, name, created_at FROM projects WHERE id=?", projectID).
		Scan(&p.ID, &p.OwnerID, &p.Name, &p.CreatedAt)
	return p, err
}

func (s *dbStore) DeleteProject(userID, projectID string) error {
	if _, err := s.db.Exec("UPDATE conv_members SET project_id='' WHERE user_id=? AND project_id=?", userID, projectID); err != nil {
		return err
	}
	_, err := s.db.Exec("DELETE FROM projects WHERE id=? AND owner_id=?", projectID, userID)
	return err
}

func (s *dbStore) SetConvProject(convID, userID, projectID string) error {
	if projectID != "" {
		var owner string
		if err := s.db.QueryRow("SELECT owner_id FROM projects WHERE id=?", projectID).Scan(&owner); err != nil {
			return ErrNotFound
		}
		if owner != userID {
			return ErrForbidden
		}
	}
	res, err := s.db.Exec("UPDATE conv_members SET project_id=? WHERE conv_id=? AND user_id=?", projectID, convID, userID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrForbidden
	}
	return nil
}

func (s *dbStore) SetPluginDisabled(userID, plugin string, disabled bool) error {
	var cur sql.NullString
	if err := s.db.QueryRow("SELECT COALESCE(disabled_plugins,'') FROM users WHERE id=?", userID).Scan(&cur); err != nil {
		return err
	}
	list := decodeDisabled(cur)
	contains := false
	out := make([]string, 0, len(list)+1)
	for _, name := range list {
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
	b, err := json.Marshal(out)
	if err != nil {
		return err
	}
	payload := string(b)
	if len(out) == 0 {
		payload = ""
	}
	_, err = s.db.Exec("UPDATE users SET disabled_plugins=? WHERE id=?", payload, userID)
	return err
}

// ---- 机器人 ----

// botCols 机器人档案的查询列（b = bots，u = 对应的 users 行）。
const botCols = `b.id, b.owner_id, COALESCE(u.nickname,''), COALESCE(b.emoji,''), COALESCE(b.bio,''),
	COALESCE(b.persona,''), b.is_public, COALESCE(b.avatar_preset,0), COALESCE(b.avatar_image,''), b.created_at,
	COALESCE(b.provider_id,''), COALESCE(b.model,''), COALESCE(b.kind,''), COALESCE(b.plugin,''), COALESCE(b.ref,'')`

func scanBot(row interface{ Scan(dest ...any) error }) (*Bot, error) {
	var b Bot
	err := row.Scan(&b.ID, &b.OwnerID, &b.Name, &b.Emoji, &b.Bio, &b.Persona, &b.Public, &b.AvatarPreset, &b.AvatarImage, &b.CreatedAt,
		&b.ProviderID, &b.Model, &b.Kind, &b.Plugin, &b.Ref)
	if err != nil {
		return nil, err
	}
	return &b, nil
}

// botPickAllowed 能不能把 peer 选进会话：真人总可以；机器人须未删除，
// 并且是自己创建的或公开的。
func (s *dbStore) botPickAllowed(actorID, peerID string) error {
	var isBot int
	err := s.db.QueryRow("SELECT COALESCE(is_bot,0) FROM users WHERE id=?", peerID).Scan(&isBot)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrUserNotFound
	}
	if err != nil {
		return err
	}
	if isBot == 0 {
		return nil
	}
	b, ok := s.BotByID(peerID)
	if !ok || !botUsableBy(b, actorID) {
		return ErrUserNotFound
	}
	return nil
}

func (s *dbStore) CreateBot(ownerID, name string, p BotProfile) (*Bot, error) {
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
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var one int
	if err := tx.QueryRow("SELECT 1 FROM users WHERE id=? AND COALESCE(is_bot,0)=0", ownerID).Scan(&one); err != nil {
		return nil, ErrUserNotFound
	}
	if s.nicknameTaken(name) || s.usernameTaken(strings.ToLower(name)) {
		return nil, ErrBotNameTaken
	}
	// 没有口令：盐和哈希都是随机值，任何密码都验不过；Login 另外直接拒绝机器人
	id := newID()
	u := &User{ID: id, Username: "bot-" + randSuffix(9), Nickname: name, CreatedAt: now(), IsBot: true}
	u.Salt = base64.StdEncoding.EncodeToString(randomBytes(16))
	u.Hash = base64.StdEncoding.EncodeToString(randomBytes(32))
	if _, err := tx.Exec(`INSERT INTO users (id, username, username_lc, nickname, nickname_lc, salt, hash, created_at, is_bot)
		VALUES (?,?,?,?,?,?,?,?,1)`,
		u.ID, u.Username, u.Username, u.Nickname, strings.ToLower(u.Nickname), u.Salt, u.Hash, u.CreatedAt); err != nil {
		if sqlErrCode(err) == 1062 {
			return nil, ErrBotNameTaken
		}
		return nil, err
	}
	b := &Bot{ID: id, OwnerID: ownerID, Name: name, Emoji: p.Emoji, Bio: p.Bio, Persona: p.Persona,
		Public: p.Public, AvatarPreset: p.AvatarPreset, AvatarImage: p.AvatarImage, CreatedAt: u.CreatedAt,
		ProviderID: p.ProviderID, Model: p.Model, Kind: p.Kind, Plugin: p.Plugin, Ref: p.Ref}
	if _, err := tx.Exec(`INSERT INTO bots (id, owner_id, emoji, bio, persona, is_public, avatar_preset, avatar_image, created_at, provider_id, model, kind, plugin, ref)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		b.ID, b.OwnerID, b.Emoji, b.Bio, nullStr(b.Persona), b.Public, b.AvatarPreset, b.AvatarImage, b.CreatedAt, b.ProviderID, b.Model, b.Kind, b.Plugin, b.Ref); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return b, nil
}

func (s *dbStore) UpdateBot(botID, actorID string, patch BotPatch) (*Bot, error) {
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
	b, ok := s.BotByID(botID)
	if !ok || !botUsableBy(b, actorID) {
		return nil, ErrNotFound
	}
	if b.OwnerID != actorID {
		return nil, ErrNotBotOwner
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if patch.Name != nil {
		key := strings.ToLower(name)
		if key != strings.ToLower(b.Name) {
			if s.nicknameTaken(name) || s.usernameTaken(key) {
				return nil, ErrBotNameTaken
			}
			if _, err := tx.Exec("UPDATE users SET nickname=?, nickname_lc=? WHERE id=?", name, key, botID); err != nil {
				if sqlErrCode(err) == 1062 {
					return nil, ErrBotNameTaken
				}
				return nil, err
			}
		}
	}
	sets, args := []string{}, []any{}
	if patch.Emoji != nil {
		sets, args = append(sets, "emoji=?"), append(args, prof.Emoji)
	}
	if patch.Bio != nil {
		sets, args = append(sets, "bio=?"), append(args, prof.Bio)
	}
	if patch.Persona != nil {
		sets, args = append(sets, "persona=?"), append(args, nullStr(prof.Persona))
	}
	if patch.Public != nil {
		// 可见范围改回「私人」：退出它所在的全部群聊（一对一的会话不动）
		if b.Public && !*patch.Public {
			if err := botLeaveGroups(tx, botID); err != nil {
				return nil, err
			}
		}
		sets, args = append(sets, "is_public=?"), append(args, *patch.Public)
	}
	if patch.AvatarPreset != nil || patch.AvatarImage != nil {
		// 两个一起写：头像只能是图片或预设形象之一，设了一个另一个就清掉
		sets, args = append(sets, "avatar_preset=?", "avatar_image=?"), append(args, prof.AvatarPreset, prof.AvatarImage)
	}
	if patch.ProviderID != nil {
		// 自带的模型：两个一起换；都是空串 = 不再自带，改用站点默认
		model := ""
		if patch.Model != nil {
			model = *patch.Model
		}
		sets, args = append(sets, "provider_id=?", "model=?"), append(args, *patch.ProviderID, model)
	}
	if len(sets) > 0 {
		args = append(args, botID)
		if _, err := tx.Exec("UPDATE bots SET "+strings.Join(sets, ", ")+" WHERE id=?", args...); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	out, ok := s.BotByID(botID)
	if !ok {
		return nil, ErrNotFound
	}
	return out, nil
}

func (s *dbStore) DeleteBot(botID, actorID string) error {
	b, ok := s.BotByID(botID)
	if !ok || !botUsableBy(b, actorID) {
		return ErrNotFound
	}
	if b.OwnerID != actorID {
		return ErrNotBotOwner
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec("UPDATE bots SET deleted_at=? WHERE id=?", now(), botID); err != nil {
		return err
	}
	// 名字释放：nickname 列原样保留给历史看，只把查重用的 lowercase 列换成不会撞车的占位
	if _, err := tx.Exec("UPDATE users SET nickname_lc=? WHERE id=?", "@deleted-bot@"+botID, botID); err != nil {
		return err
	}
	// 从所有群聊里退出：成员列表和人数里不再有它（一对一 会话保留）
	if err := botLeaveGroups(tx, botID); err != nil {
		return err
	}
	return tx.Commit()
}

// botLeaveGroups 让机器人从所有群聊里退出：成员列表和人数里不再有它。一对一的会话不动，
// 历史消息都还在。删除机器人、把可见范围改回「私人」时都走这里。
func botLeaveGroups(tx *sql.Tx, botID string) error {
	_, err := tx.Exec(`DELETE cm FROM conv_members cm JOIN convs c ON c.id=cm.conv_id
		WHERE cm.user_id=? AND c.kind=1`, botID)
	return err
}

func (s *dbStore) ListBots(actorID string) []Bot {
	rows, err := s.db.Query(`SELECT `+botCols+` FROM bots b JOIN users u ON u.id=b.id
		WHERE b.deleted_at=0 AND (b.is_public<>0 OR b.owner_id=?) ORDER BY b.created_at, b.id`, actorID)
	if err != nil {
		return []Bot{}
	}
	defer rows.Close()
	out := []Bot{}
	for rows.Next() {
		if b, err := scanBot(rows); err == nil {
			out = append(out, *b)
		}
	}
	return out
}

func (s *dbStore) BotByID(id string) (*Bot, bool) {
	b, err := scanBot(s.db.QueryRow(`SELECT `+botCols+` FROM bots b JOIN users u ON u.id=b.id
		WHERE b.id=? AND b.deleted_at=0`, id))
	if err != nil {
		return nil, false
	}
	return b, true
}

func (s *dbStore) BotByName(name string) (*Bot, bool) {
	key := strings.ToLower(strings.TrimSpace(name))
	b, err := scanBot(s.db.QueryRow(`SELECT `+botCols+` FROM bots b JOIN users u ON u.id=b.id
		WHERE b.deleted_at=0 AND (u.nickname_lc=? OR u.username_lc=?) LIMIT 1`, key, key))
	if err != nil {
		return nil, false
	}
	return b, true
}

// SpeakerByRef 找 kind=speaker、属于 plugin、对应插件对象 ref 的对话方。
// 已删除的也算数：补建入口要靠它分辨「这个对话方被创建者删过，不该复活」。
func (s *dbStore) SpeakerByRef(plugin, ref string) (*Bot, bool) {
	b, err := scanBot(s.db.QueryRow(`SELECT `+botCols+` FROM bots b JOIN users u ON u.id=b.id
		WHERE b.kind=? AND b.plugin=? AND b.ref=? LIMIT 1`, BotKindSpeaker, plugin, ref))
	if err != nil {
		return nil, false
	}
	return b, true
}

func (s *dbStore) ConversationBots(convID string) []Bot {
	rows, err := s.db.Query(`SELECT `+botCols+` FROM conv_members cm
		JOIN bots b ON b.id=cm.user_id AND b.deleted_at=0
		JOIN users u ON u.id=cm.user_id WHERE cm.conv_id=? ORDER BY cm.joined_at`, convID)
	if err != nil {
		return []Bot{}
	}
	defer rows.Close()
	out := []Bot{}
	for rows.Next() {
		if b, err := scanBot(rows); err == nil {
			out = append(out, *b)
		}
	}
	return out
}

func (s *dbStore) ConvMemberJoinMark(convID, userID string) (string, bool) {
	var mark string
	err := s.db.QueryRow("SELECT joined_after FROM conv_members WHERE conv_id=? AND user_id=?", convID, userID).Scan(&mark)
	if err != nil {
		return "", false
	}
	return mark, true
}

func (s *dbStore) MessageSender(convID, msgID string) (string, bool) {
	var sender string
	err := s.db.QueryRow("SELECT sender_id FROM messages WHERE conv_id=? AND id=?", convID, msgID).Scan(&sender)
	if err != nil {
		return "", false
	}
	return sender, true
}
