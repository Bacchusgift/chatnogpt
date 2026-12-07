package main

// 数据库模式下的模型供应商：model_providers 一张表，站点默认模型放在 site_settings 里（一行）。
// 机器人自带的 provider_id / model 是 bots 表上的两列。
// 这几样都只加不减：v2.7.0 的旧程序带着这些表和列照常能跑（见 newDBStore 里的说明）。
// 表里是明文密钥：数据库导出和备份要当密钥对待（README 里写明）。

import (
	"database/sql"
	"encoding/json"
)

const settingDefaultModel = "default_model"

// scanProvider 读一行供应商。models、options 两列是 JSON 文本。
func scanProvider(row interface{ Scan(dest ...any) error }) (*Provider, error) {
	var p Provider
	var models, options string
	if err := row.Scan(&p.ID, &p.Name, &p.BaseURL, &p.APIKey, &p.Shared, &models, &options, &p.CreatedAt, &p.UpdatedAt); err != nil {
		return nil, err
	}
	// 两列解析不了（手工改过库）：当成没有模型，别让整个名册读不出来
	_ = json.Unmarshal([]byte(models), &p.Models)
	_ = json.Unmarshal([]byte(options), &p.Options)
	if p.Models == nil {
		p.Models = []ProviderModel{}
	}
	return &p, nil
}

const providerCols = `id, name, base_url, api_key, is_shared, models, options, created_at, updated_at`

func (s *dbStore) ListProviders() []Provider {
	rows, err := s.db.Query(`SELECT ` + providerCols + ` FROM model_providers ORDER BY created_at, id`)
	if err != nil {
		return []Provider{}
	}
	defer rows.Close()
	out := []Provider{}
	for rows.Next() {
		if p, err := scanProvider(rows); err == nil {
			out = append(out, *p)
		}
	}
	return out
}

func (s *dbStore) ProviderByID(id string) (*Provider, bool) {
	p, err := scanProvider(s.db.QueryRow(`SELECT `+providerCols+` FROM model_providers WHERE id=?`, id))
	if err != nil {
		return nil, false
	}
	return p, true
}

func (s *dbStore) SaveProvider(p *Provider) error {
	models, err := json.Marshal(p.Models)
	if err != nil {
		return err
	}
	options, err := json.Marshal(p.Options)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`INSERT INTO model_providers (id, name, base_url, api_key, is_shared, models, options, created_at, updated_at)
		VALUES (?,?,?,?,?,?,?,?,?)
		ON DUPLICATE KEY UPDATE name=VALUES(name), base_url=VALUES(base_url), api_key=VALUES(api_key), is_shared=VALUES(is_shared),
			models=VALUES(models), options=VALUES(options), updated_at=VALUES(updated_at)`,
		p.ID, p.Name, p.BaseURL, p.APIKey, p.Shared, string(models), string(options), p.CreatedAt, p.UpdatedAt)
	return err
}

// DeleteProvider 删供应商；自带它的机器人改成用站点默认；它要是站点默认，默认一起取消。一个事务里做完。
func (s *dbStore) DeleteProvider(id string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.Exec("DELETE FROM model_providers WHERE id=?", id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	if _, err := tx.Exec("UPDATE bots SET provider_id='', model='' WHERE provider_id=? AND deleted_at=0", id); err != nil {
		return err
	}
	// 它是站点默认的话，默认一起取消。先在 Go 这边看清默认指向谁，不靠 JSON 函数（MariaDB 和 MySQL 的写法、行为不一样）
	if def, ok := s.DefaultModel(); ok && def.ProviderID == id {
		if _, err := tx.Exec("DELETE FROM site_settings WHERE name=?", settingDefaultModel); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *dbStore) BotsUsingProvider(id string) int {
	var n int
	_ = s.db.QueryRow("SELECT COUNT(*) FROM bots WHERE provider_id=? AND deleted_at=0", id).Scan(&n)
	return n
}

func (s *dbStore) BotsWithoutModel() int {
	var n int
	_ = s.db.QueryRow("SELECT COUNT(*) FROM bots WHERE provider_id='' AND deleted_at=0").Scan(&n)
	return n
}

func (s *dbStore) DefaultModel() (DefaultModel, bool) {
	var raw sql.NullString
	err := s.db.QueryRow("SELECT value FROM site_settings WHERE name=?", settingDefaultModel).Scan(&raw)
	if err != nil || !raw.Valid {
		return DefaultModel{}, false
	}
	var d DefaultModel
	if json.Unmarshal([]byte(raw.String), &d) != nil || d.ProviderID == "" || d.Model == "" {
		return DefaultModel{}, false
	}
	return d, true
}

func (s *dbStore) SetDefaultModel(d *DefaultModel) error {
	if d == nil {
		_, err := s.db.Exec("DELETE FROM site_settings WHERE name=?", settingDefaultModel)
		return err
	}
	raw, err := json.Marshal(d)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`INSERT INTO site_settings (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value)`, settingDefaultModel, string(raw))
	return err
}

// EarliestUser 最早注册的真人账号：先看注册时间（秒），同一秒里看第几个注册的（signup_seq），都一样才比 id。
// 升级以前的老账号：升级那一刻数据库给它们按行序补了编号——同一秒里注册的老账号，先后只能按那个编号算。
func (s *dbStore) EarliestUser() *User {
	var u User
	var disabled sql.NullString
	err := s.db.QueryRow(`SELECT id, username, nickname, salt, hash, created_at, COALESCE(disabled_plugins,''), COALESCE(is_bot,0)
		FROM users WHERE COALESCE(is_bot,0)=0 ORDER BY created_at, signup_seq, id LIMIT 1`).
		Scan(&u.ID, &u.Username, &u.Nickname, &u.Salt, &u.Hash, &u.CreatedAt, &disabled, &u.IsBot)
	if err != nil {
		return nil
	}
	u.DisabledPlugins = decodeDisabled(disabled)
	return &u
}
