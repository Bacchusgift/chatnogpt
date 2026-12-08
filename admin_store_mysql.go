package main

// 数据库模式的后台管理存储：封禁 / 注销 / 管理员标记是 users 表上的三列（迁移在 store_mysql.go），
// 站点设置沿用 site_settings 表，操作记录、插件用量、素材清单各一张新表。
// 都只加不减：回滚到旧版本不用动数据（旧程序点名列，新列带默认值）。

import (
	"database/sql"
	"encoding/json"
	"strings"
	"time"
)

func scanAdminUser(row interface{ Scan(dest ...any) error }) (*AdminUserRow, error) {
	var u AdminUserRow
	var isAdmin int
	var bannedAt, deactivatedAt, lastSeen sql.NullInt64
	if err := row.Scan(&u.ID, &u.Username, &u.Nickname, &u.CreatedAt, &isAdmin, &bannedAt, &deactivatedAt, &lastSeen); err != nil {
		return nil, err
	}
	u.IsAdmin, u.BannedAt, u.DeactivatedAt, u.LastSeenAt = isAdmin != 0, bannedAt.Int64, deactivatedAt.Int64, lastSeen.Int64
	return &u, nil
}

// adminUserCols 用户列；last_seen 是「全部会话里自己发的最后一条消息的时刻」（LEFT JOIN 一次聚合带出来）。
const adminUserCols = `u.id, u.username, u.nickname, u.created_at, COALESCE(u.is_admin,0), COALESCE(u.banned_at,0), COALESCE(u.deactivated_at,0),
	COALESCE(ls.last_seen, 0)`

const adminUserFrom = `FROM users u
	LEFT JOIN (SELECT sender_id, MAX(ts) AS last_seen FROM messages GROUP BY sender_id) ls ON ls.sender_id=u.id
	WHERE COALESCE(u.is_bot,0)=0`

func (s *dbStore) AdminListUsers(q string, limit int) []AdminUserRow {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	query := `SELECT ` + adminUserCols + ` ` + adminUserFrom
	args := []any{}
	if needle := strings.TrimSpace(q); needle != "" {
		pattern := "%" + strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(strings.ToLower(needle)) + "%"
		query += ` AND (u.nickname_lc LIKE ? OR u.username_lc LIKE ?)`
		args = append(args, pattern, pattern)
	}
	query += ` ORDER BY u.created_at DESC, u.signup_seq DESC, u.id DESC LIMIT ?`
	args = append(args, limit)
	rows, err := s.db.Query(query, args...)
	if err != nil {
		return []AdminUserRow{}
	}
	defer rows.Close()
	out := []AdminUserRow{}
	for rows.Next() {
		if u, err := scanAdminUser(rows); err == nil {
			out = append(out, *u)
		}
	}
	return out
}

func (s *dbStore) SetUserBanned(id string, banned bool) error {
	res, err := s.db.Exec(`UPDATE users SET banned_at=? WHERE id=? AND COALESCE(is_bot,0)=0`, boolStamp(banned), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrUserNotFound
	}
	if banned {
		return s.DropUserTokens(id)
	}
	return nil
}

func (s *dbStore) DeactivateUser(id string) error {
	// 名字照旧占着（机主 2026-12-09 定的）：查重键 nickname_lc / username_lc 不动，
	// 注销的账号它的模型名称和昵称都不让别人拿去注册，否则有人可以顶着老成员的名字冒充他。
	res, err := s.db.Exec(`UPDATE users SET deactivated_at=?, banned_at=0
		WHERE id=? AND COALESCE(is_bot,0)=0 AND COALESCE(deactivated_at,0)=0`, now(), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		// 要么不存在，要么已经注销过（再注销一次：无事发生）
		var one, deactivated int
		if err := s.db.QueryRow("SELECT 1, COALESCE(deactivated_at,0) FROM users WHERE id=? AND COALESCE(is_bot,0)=0", id).Scan(&one, &deactivated); err != nil {
			return ErrUserNotFound
		}
		if deactivated == 0 {
			return ErrUserNotFound
		}
	}
	return s.DropUserTokens(id)
}

func (s *dbStore) SetUserAdmin(id string, admin bool) error {
	res, err := s.db.Exec(`UPDATE users SET is_admin=? WHERE id=? AND COALESCE(is_bot,0)=0 AND COALESCE(deactivated_at,0)=0`, boolInt(admin), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrUserNotFound
	}
	return nil
}

func (s *dbStore) DropUserTokens(userID string) error {
	_, err := s.db.Exec("DELETE FROM tokens WHERE user_id=?", userID)
	return err
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func boolStamp(b bool) int64 {
	if b {
		return now()
	}
	return 0
}

// ---- 站点设置（site_settings 一行一个名字）----

func (s *dbStore) GetSetting(name string) (string, bool) {
	var v string
	err := s.db.QueryRow("SELECT value FROM site_settings WHERE name=?", name).Scan(&v)
	if err != nil {
		return "", false
	}
	return v, true
}

func (s *dbStore) SetSetting(name, value string) error {
	_, err := s.db.Exec(`INSERT INTO site_settings (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value)`, name, value)
	return err
}

// ---- 概览统计 ----

func (s *dbStore) CountAccounts() (accounts, bots int) {
	var a, b int
	// 账号数不含已注销；封禁的照算。机器人数不含已删除的，也只数普通机器人
	// （kind 为空；「阅读」那些对话方 kind=speaker，不算——概览口径，机主定的）
	_ = s.db.QueryRow(`SELECT
		(SELECT COUNT(*) FROM users WHERE COALESCE(is_bot,0)=0 AND COALESCE(deactivated_at,0)=0),
		(SELECT COUNT(*) FROM bots WHERE deleted_at=0 AND COALESCE(kind,'')='')`).Scan(&a, &b)
	return a, b
}

func (s *dbStore) MessagesSince(ts int64) (count, senders int) {
	var c, sn int
	// 发过消息的「人数」只算真人账号
	_ = s.db.QueryRow(`SELECT COUNT(*), COUNT(DISTINCT CASE WHEN COALESCE(u.is_bot,0)=0 THEN m.sender_id END)
		FROM messages m LEFT JOIN users u ON u.id=m.sender_id WHERE m.ts>=?`, ts).Scan(&c, &sn)
	return c, sn
}

// ---- 操作记录 ----

func (s *dbStore) AddAdminOp(op AdminOp) error {
	op.CreatedAt = now()
	res, err := s.db.Exec(`INSERT INTO admin_ops (admin_id, admin_name, action, target, detail, ok, created_at)
		VALUES (?,?,?,?,?,?,?)`, op.AdminID, op.AdminName, op.Action, op.Target, op.Detail, boolInt(op.OK), op.CreatedAt)
	if err != nil {
		return err
	}
	if id, err := res.LastInsertId(); err == nil {
		op.ID = id
	}
	return nil
}

func (s *dbStore) ListAdminOps(limit int) []AdminOp {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := s.db.Query(`SELECT id, admin_id, admin_name, action, target, detail, ok, created_at
		FROM admin_ops ORDER BY id DESC LIMIT ?`, limit)
	if err != nil {
		return []AdminOp{}
	}
	defer rows.Close()
	out := []AdminOp{}
	for rows.Next() {
		var op AdminOp
		var ok int
		if err := rows.Scan(&op.ID, &op.AdminID, &op.AdminName, &op.Action, &op.Target, &op.Detail, &ok, &op.CreatedAt); err == nil {
			op.OK = ok != 0
			out = append(out, op)
		}
	}
	return out
}

// ---- 插件用量 ----

func (s *dbStore) AddPluginPlay(plugin, userID, convID string) error {
	// 概览只要「今天」，顺带掐掉 90 天以前的，表不越长越大
	day := time.Now().Format("2006-01-02")
	if _, err := s.db.Exec(`INSERT INTO plugin_plays (plugin, user_id, conv_id, day, created_at) VALUES (?,?,?,?,?)`,
		plugin, userID, convID, day, now()); err != nil {
		return err
	}
	_, _ = s.db.Exec("DELETE FROM plugin_plays WHERE created_at<?", now()-90*24*3600)
	return nil
}

func (s *dbStore) PluginPlaysOnDay(day string) map[string]int {
	rows, err := s.db.Query(`SELECT plugin, COUNT(*) FROM plugin_plays WHERE day=? GROUP BY plugin`, day)
	if err != nil {
		return map[string]int{}
	}
	defer rows.Close()
	out := map[string]int{}
	for rows.Next() {
		var name string
		var n int
		if rows.Scan(&name, &n) == nil {
			out[name] = n
		}
	}
	return out
}

// ---- 素材清单（图片文件在数据目录 assets/<插件>/ 下，这里只记清单）----

const assetCols = `id, plugin, slot, ext, note, source, size, sort, created_by, created_at`

func scanAsset(row interface{ Scan(dest ...any) error }) (*AssetRec, error) {
	var a AssetRec
	if err := row.Scan(&a.ID, &a.Plugin, &a.Slot, &a.Ext, &a.Note, &a.Source, &a.Size, &a.Sort, &a.CreatedBy, &a.CreatedAt); err != nil {
		return nil, err
	}
	return &a, nil
}

func (s *dbStore) ListAssets(plugin string) []AssetRec {
	rows, err := s.db.Query(`SELECT `+assetCols+` FROM assets WHERE plugin=? ORDER BY slot, sort, created_at, id`, plugin)
	if err != nil {
		return []AssetRec{}
	}
	defer rows.Close()
	out := []AssetRec{}
	for rows.Next() {
		if a, err := scanAsset(rows); err == nil {
			out = append(out, *a)
		}
	}
	return out
}

func (s *dbStore) SaveAsset(a *AssetRec) error {
	_, err := s.db.Exec(`INSERT INTO assets (`+assetCols+`) VALUES (?,?,?,?,?,?,?,?,?,?)
		ON DUPLICATE KEY UPDATE plugin=VALUES(plugin), slot=VALUES(slot), ext=VALUES(ext), note=VALUES(note),
			source=VALUES(source), size=VALUES(size), sort=VALUES(sort), created_by=VALUES(created_by)`,
		a.ID, a.Plugin, a.Slot, a.Ext, a.Note, a.Source, a.Size, a.Sort, a.CreatedBy, a.CreatedAt)
	return err
}

func (s *dbStore) DeleteAsset(id string) error {
	res, err := s.db.Exec("DELETE FROM assets WHERE id=?", id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *dbStore) SetAssetsOrder(plugin, slot string, ids []string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for i, id := range ids {
		if _, err := tx.Exec(`UPDATE assets SET sort=? WHERE id=? AND plugin=? AND slot=?`, int64(i), id, plugin, slot); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// adminSettingJSON 读一个 JSON 编码的站点设置（插件停用名单、排序、插件设置都用这个形状）。
func adminSettingJSON(store Store, name string, out any) {
	raw, ok := store.GetSetting(name)
	if !ok {
		return
	}
	_ = json.Unmarshal([]byte(raw), out)
}
