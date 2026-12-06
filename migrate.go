package main

import (
	"database/sql"
	"encoding/json"
	"os"
	"strings"
)

// migrateFromJSON imports a legacy data.json store (pre-database format)
// into the MySQL schema, preserving every id, timestamp and token so users
// stay logged in and history keeps its order.
func migrateFromJSON(path string, db *sql.DB) error {
	type legacyMember struct {
		UserID   string `json:"user_id"`
		Title    string `json:"title"`
		JoinedAt int64  `json:"joined_at"`
		PinnedAt int64  `json:"pinned_at,omitempty"`
	}
	type legacyMessage struct {
		ID          string `json:"id"`
		SenderID    string `json:"sender_id"`
		Nickname    string `json:"nickname"`
		Content     string `json:"content"`
		TS          int64  `json:"ts"`
		ClientMsgID string `json:"client_msg_id"`
		ImageID     string `json:"image_id"`
	}
	type legacyConv struct {
		ID        string                   `json:"id"`
		Code      string                   `json:"code"`
		Title     string                   `json:"title"`
		CreatorID string                   `json:"creator_id"`
		CreatedAt int64                    `json:"created_at"`
		CreatedNS int64                    `json:"created_ns"`
		Members   map[string]*legacyMember `json:"members"`
		Messages  []*legacyMessage         `json:"messages"`
	}
	var d struct {
		Users        map[string]*User        `json:"users"`
		Tokens       map[string]string       `json:"tokens"`
		Convs        map[string]*legacyConv  `json:"convs"`
		Images       map[string]imageRecord  `json:"images"`
		CustomModels map[string]*CustomModel `json:"custom_models"`
		Bots         map[string]*Bot         `json:"bots"`
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(b, &d); err != nil {
		return err
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	// 已删除的机器人在文件里不占名字（nickname_lc 留一个占位），迁移时保持一致
	botDeleted := map[string]bool{}
	for id, b := range d.Bots {
		if b != nil && b.DeletedAt != 0 {
			botDeleted[id] = true
		}
	}
	for _, u := range d.Users {
		if u == nil {
			continue
		}
		nickLC := strings.ToLower(u.Nickname)
		if botDeleted[u.ID] {
			nickLC = "@deleted-bot@" + u.ID
		}
		if _, err := tx.Exec(`INSERT INTO users (id, username, username_lc, nickname, nickname_lc, salt, hash, created_at, is_bot)
			VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE nickname=VALUES(nickname)`,
			u.ID, u.Username, strings.ToLower(u.Username), u.Nickname, nickLC, u.Salt, u.Hash, u.CreatedAt, u.IsBot); err != nil {
			return err
		}
	}
	for _, b := range d.Bots {
		if b == nil {
			continue
		}
		if _, err := tx.Exec(`INSERT INTO bots (id, owner_id, emoji, bio, persona, is_public, avatar_preset, avatar_image, created_at, deleted_at)
			VALUES (?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE owner_id=VALUES(owner_id)`,
			b.ID, b.OwnerID, b.Emoji, b.Bio, nullStr(b.Persona), b.Public, b.AvatarPreset, b.AvatarImage, b.CreatedAt, b.DeletedAt); err != nil {
			return err
		}
	}
	for token, uid := range d.Tokens {
		if uid == "" {
			continue
		}
		if _, err := tx.Exec("INSERT IGNORE INTO tokens (token, user_id) VALUES (?,?)", token, uid); err != nil {
			return err
		}
	}
	for _, c := range d.Convs {
		if c == nil {
			continue
		}
		if _, err := tx.Exec(`INSERT INTO convs (id, code, title, creator_id, created_at, created_ns, kind)
			VALUES (?,?,?,?,?,?,0) ON DUPLICATE KEY UPDATE title=VALUES(title)`,
			c.ID, c.Code, c.Title, c.CreatorID, c.CreatedAt, c.CreatedNS); err != nil {
			return err
		}
		for _, m := range c.Members {
			if m == nil {
				continue
			}
			if _, err := tx.Exec(`INSERT IGNORE INTO conv_members (conv_id, user_id, title, joined_at, pinned_at)
				VALUES (?,?,?,?,?)`, c.ID, m.UserID, m.Title, m.JoinedAt, m.PinnedAt); err != nil {
				return err
			}
		}
		for _, msg := range c.Messages {
			if msg == nil {
				continue
			}
			if _, err := tx.Exec(`INSERT IGNORE INTO messages (id, conv_id, sender_id, nickname, content, ts, client_msg_id, image_id)
				VALUES (?,?,?,?,?,?,?,?)`,
				msg.ID, c.ID, msg.SenderID, msg.Nickname, msg.Content, msg.TS, nullStr(msg.ClientMsgID), nullStr(msg.ImageID)); err != nil {
				return err
			}
		}
	}
	for id, rec := range d.Images {
		if _, err := tx.Exec("INSERT IGNORE INTO images (id, owner_id) VALUES (?,?)", id, rec.OwnerID); err != nil {
			return err
		}
	}
	for _, m := range d.CustomModels {
		if m == nil {
			continue
		}
		if _, err := tx.Exec(`INSERT INTO custom_models (id, owner_id, name, url, text, position, chapter_id, chapter_offset, created_at)
			VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name)`,
			m.ID, m.OwnerID, m.Name, m.URL, nullStr(m.Text), m.Position, m.ChapterID, m.ChapterOffset, m.CreatedAt); err != nil {
			return err
		}
	}
	return tx.Commit()
}
