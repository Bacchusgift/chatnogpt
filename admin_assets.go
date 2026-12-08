package main

// 素材库：图片文件在数据目录 assets/<插件>/<素材id>.<扩展名>，清单在存储里（admin_store_*.go）。
// 第一版只收图片：png / jpg / webp / gif，单个不超过 1.5MB（assetMaxBytes，admin.go）；
// 后台页面在浏览器里先把大图缩到长边不超过 1600 再传。导入 / 导出是一个 zip：
// 若干图片加一份 manifest.json（导出的形状也是导入认的形状）。
// 仓库里不放任何图片；部署备份时把数据目录的 assets/ 一起备份（README 写明）。

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"chatnogpt/plugins/pluginbase"
)

// assetSlotOf 找一个插件声明的素材槽位。没声明的槽位不收素材。
func assetSlotOf(name, slot string) (pluginbase.AssetSlot, bool) {
	for _, pl := range pluginbase.All() {
		m := pl.Meta()
		if m.Name != name {
			continue
		}
		for _, s := range m.AssetSlots {
			if s.Key == slot {
				return s, true
			}
		}
	}
	return pluginbase.AssetSlot{}, false
}

// sniffImageExt 数文件头认图片类型。认不出的（包括改了扩展名的）一律拒收。
func sniffImageExt(b []byte) string {
	switch {
	case len(b) >= 8 && bytes.Equal(b[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}):
		return "png"
	case len(b) >= 3 && b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff:
		return "jpg"
	case len(b) >= 6 && (bytes.Equal(b[:6], []byte("GIF87a")) || bytes.Equal(b[:6], []byte("GIF89a"))):
		return "gif"
	case len(b) >= 12 && bytes.Equal(b[:4], []byte("RIFF")) && bytes.Equal(b[8:12], []byte("WEBP")):
		return "webp"
	}
	return ""
}

// assetPath 一个素材文件在数据目录里的位置。查清单拿扩展名；清单里没有的按不存在处理。
func (s *server) assetPath(plugin, id string) string {
	for _, a := range s.store.ListAssets(plugin) {
		if a.ID == id {
			return filepath.Join(s.store.Dir(), "assets", plugin, a.ID+"."+a.Ext)
		}
	}
	return filepath.Join(s.store.Dir(), "assets", plugin, id+".unknown")
}

// writeAssetFile 把图片字节写到数据目录（先建目录）。
func (s *server) writeAssetFile(plugin, id, ext string, data []byte) error {
	dir := filepath.Join(s.store.Dir(), "assets", plugin)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, id+"."+ext), data, 0o600)
}

// removeAssetFile 删素材文件。文件不在了不算错（清单才是准的）。
func (s *server) removeAssetFile(plugin, id, ext string) {
	_ = os.Remove(filepath.Join(s.store.Dir(), "assets", plugin, id+"."+ext))
}

// assetBriefs 给后台列表的素材行（清单加一个文件名）。
func assetBriefs(list []AssetRec) []map[string]any {
	out := make([]map[string]any, 0, len(list))
	for _, a := range list {
		out = append(out, map[string]any{
			"id": a.ID, "plugin": a.Plugin, "slot": a.Slot, "ext": a.Ext, "file": a.ID + "." + a.Ext,
			"note": a.Note, "source": a.Source, "size": a.Size, "sort": a.Sort,
			"created_by": a.CreatedBy, "created_at": a.CreatedAt,
		})
	}
	return out
}

// handleAdminAssets GET 列表（?plugin=）；POST 上传（multipart：plugin、slot、note、source、file）。
func (s *server) handleAdminAssets(w http.ResponseWriter, r *http.Request, u *User) {
	switch r.Method {
	case http.MethodGet:
		plugin := strings.TrimSpace(r.URL.Query().Get("plugin"))
		if plugin == "" {
			writeErr(w, http.StatusBadRequest, errors.New("要给出插件名（?plugin=）"))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"assets": assetBriefs(s.store.ListAssets(plugin))})
	case http.MethodPost:
		s.handleAdminAssetUpload(w, r, u)
	default:
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
	}
}

// saveOneAsset 校验并落一个素材（文件 + 清单）：插件注册着、槽位声明过、字节真是图片、
// 大小在上限里、槽位没满。返回清单记录。
func (s *server) saveOneAsset(u *User, plugin, slot, note, source string, data []byte) (*AssetRec, error) {
	if !pluginRegistered(plugin) {
		return nil, fmt.Errorf("插件 %s 没有注册", plugin)
	}
	slotDef, ok := assetSlotOf(plugin, slot)
	if !ok {
		return nil, fmt.Errorf("插件 %s 没有声明素材槽位 %s", plugin, slot)
	}
	ext := sniffImageExt(data)
	if ext == "" {
		return nil, errors.New("只收图片：png / jpg / webp / gif（按文件内容认，不看扩展名）")
	}
	if len(data) > assetMaxBytes {
		return nil, fmt.Errorf("图片超过 %.1fMB 上限（后台页面上传前会自动把大图缩小）", float64(assetMaxBytes)/(1<<20))
	}
	count := 0
	for _, a := range s.store.ListAssets(plugin) {
		if a.Slot == slot {
			count++
		}
	}
	if slotDef.Max > 0 && count >= slotDef.Max {
		return nil, fmt.Errorf("槽位 %s 最多 %d 个素材", slot, slotDef.Max)
	}
	if count >= assetMaxCount {
		return nil, fmt.Errorf("一个插件最多 %d 个素材", assetMaxCount)
	}
	id := newID()
	if err := s.writeAssetFile(plugin, id, ext, data); err != nil {
		return nil, err
	}
	rec := &AssetRec{
		ID: id, Plugin: plugin, Slot: slot, Ext: ext,
		Note: strings.TrimSpace(note), Source: strings.TrimSpace(source),
		Size: int64(len(data)), Sort: int64(count), CreatedBy: u.Nickname, CreatedAt: now(),
	}
	if err := s.store.SaveAsset(rec); err != nil {
		s.removeAssetFile(plugin, id, ext)
		return nil, err
	}
	return rec, nil
}

func (s *server) handleAdminAssetUpload(w http.ResponseWriter, r *http.Request, u *User) {
	r.Body = http.MaxBytesReader(w, r.Body, assetMaxBytes+(1<<20))
	if err := r.ParseMultipartForm(assetMaxBytes + (1 << 20)); err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("收不下这份上传：图片要在 1.5MB 以内"))
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}
	plugin := strings.TrimSpace(r.FormValue("plugin"))
	slot := strings.TrimSpace(r.FormValue("slot"))
	note := r.FormValue("note")
	source := r.FormValue("source")
	files := r.MultipartForm.File["file"]
	if len(files) != 1 {
		writeErr(w, http.StatusBadRequest, errors.New("一次传一张图片"))
		return
	}
	f, err := files[0].Open()
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, assetMaxBytes+1))
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	rec, err := s.saveOneAsset(u, plugin, slot, note, source, data)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		s.adminLog(u, "asset_upload", plugin+"/"+slot, "失败："+err.Error(), false)
		return
	}
	s.adminLog(u, "asset_upload", plugin+"/"+slot, "上传 "+rec.ID, true)
	writeJSON(w, http.StatusOK, map[string]any{"asset": assetBriefs([]AssetRec{*rec})[0]})
}

// handleAdminAssetOne PUT 替换（换图片 / 改备注 / 改出处）；DELETE 删除。
func (s *server) handleAdminAssetOne(w http.ResponseWriter, r *http.Request, u *User, id string) {
	// 清单里找到它（素材 id 是哪个插件的：挨个插件的清单里查）
	var rec *AssetRec
	for _, pl := range pluginbase.All() {
		for _, a := range s.store.ListAssets(pl.Meta().Name) {
			if a.ID == id {
				cp := a
				rec = &cp
			}
		}
	}
	if rec == nil {
		http.NotFound(w, r)
		return
	}
	switch r.Method {
	case http.MethodDelete:
		if err := s.store.DeleteAsset(id); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		s.removeAssetFile(rec.Plugin, rec.ID, rec.Ext)
		s.adminLog(u, "asset_delete", rec.Plugin+"/"+rec.Slot, "删除 "+id, true)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case http.MethodPut:
		r.Body = http.MaxBytesReader(w, r.Body, assetMaxBytes+(1<<20))
		if err := r.ParseMultipartForm(assetMaxBytes + (1 << 20)); err != nil && !errors.Is(err, http.ErrNotMultipart) {
			writeErr(w, http.StatusBadRequest, errors.New("收不下这份上传：图片要在 1.5MB 以内"))
			return
		}
		if r.MultipartForm != nil {
			defer r.MultipartForm.RemoveAll()
		}
		// 备注和出处：表单里给了这一栏就改（含改成空串）
		if _, given := r.Form["note"]; given {
			rec.Note = strings.TrimSpace(r.FormValue("note"))
		}
		if _, given := r.Form["source"]; given {
			rec.Source = strings.TrimSpace(r.FormValue("source"))
		}
		// 文件：给了就替换（类型和大小重新校验）
		if r.MultipartForm != nil && len(r.MultipartForm.File["file"]) == 1 {
			f, err := r.MultipartForm.File["file"][0].Open()
			if err != nil {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
			data, err := io.ReadAll(io.LimitReader(f, assetMaxBytes+1))
			f.Close()
			if err != nil {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
			ext := sniffImageExt(data)
			if ext == "" {
				writeErr(w, http.StatusBadRequest, errors.New("只收图片：png / jpg / webp / gif"))
				return
			}
			if len(data) > assetMaxBytes {
				writeErr(w, http.StatusBadRequest, fmt.Errorf("图片超过 %.1fMB 上限", float64(assetMaxBytes)/(1<<20)))
				return
			}
			if err := s.writeAssetFile(rec.Plugin, rec.ID, ext, data); err != nil {
				writeErr(w, http.StatusInternalServerError, err)
				return
			}
			if ext != rec.Ext {
				s.removeAssetFile(rec.Plugin, rec.ID, rec.Ext)
				rec.Ext = ext
			}
			rec.Size = int64(len(data))
		}
		if err := s.store.SaveAsset(rec); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		s.adminLog(u, "asset_update", rec.Plugin+"/"+rec.Slot, "更新 "+id, true)
		writeJSON(w, http.StatusOK, map[string]any{"asset": assetBriefs([]AssetRec{*rec})[0]})
	default:
		writeErr(w, http.StatusMethodNotAllowed, errors.New("method not allowed"))
	}
}

// handleAdminAssetFile 取一张素材的字节（后台页面显示缩略图用；管理员才能取，令牌在请求头里不在地址里）。
func (s *server) handleAdminAssetFile(w http.ResponseWriter, r *http.Request, u *User, id string) {
	var rec *AssetRec
	for _, pl := range pluginbase.All() {
		for _, a := range s.store.ListAssets(pl.Meta().Name) {
			if a.ID == id {
				cp := a
				rec = &cp
			}
		}
	}
	if rec == nil {
		http.NotFound(w, r)
		return
	}
	data, err := os.ReadFile(s.assetPath(rec.Plugin, rec.ID))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	ctype := "application/octet-stream"
	switch rec.Ext {
	case "png":
		ctype = "image/png"
	case "jpg":
		ctype = "image/jpeg"
	case "gif":
		ctype = "image/gif"
	case "webp":
		ctype = "image/webp"
	}
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// id 定死内容（替换会换内容不换 id）：后台里可以缓存一天
	w.Header().Set("Cache-Control", "private, max-age=86400")
	_, _ = w.Write(data)
}

func (s *server) handleAdminAssetsOrder(w http.ResponseWriter, r *http.Request, u *User) {
	var req struct {
		Plugin string   `json:"plugin"`
		Slot   string   `json:"slot"`
		IDs    []string `json:"ids"`
	}
	if err := readJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if _, ok := assetSlotOf(req.Plugin, req.Slot); !ok {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("插件 %s 没有声明素材槽位 %s", req.Plugin, req.Slot))
		return
	}
	if err := s.store.SetAssetsOrder(req.Plugin, req.Slot, req.IDs); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.adminLog(u, "asset_order", req.Plugin+"/"+req.Slot, fmt.Sprintf("排序（%d 张）", len(req.IDs)), true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---- 素材包：zip 导入 / 导出 ----

// importManifest 素材包里的 manifest.json。导出的也是这个形状；导入时 file 指包内文件名。
type importManifest struct {
	Assets []struct {
		Plugin string `json:"plugin"`
		Slot   string `json:"slot"`
		File   string `json:"file"`
		Note   string `json:"note"`
		Source string `json:"source"`
	} `json:"assets"`
}

func (s *server) handleAdminAssetsImport(w http.ResponseWriter, r *http.Request, u *User) {
	r.Body = http.MaxBytesReader(w, r.Body, importMaxZip+(1<<20))
	if err := r.ParseMultipartForm(importMaxZip); err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("收不下这个素材包（上限 64MB）"))
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}
	files := r.MultipartForm.File["file"]
	if len(files) != 1 {
		writeErr(w, http.StatusBadRequest, errors.New("要给出一个 zip 素材包"))
		return
	}
	f, err := files[0].Open()
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, importMaxZip+1))
	if err != nil || len(data) > importMaxZip {
		writeErr(w, http.StatusBadRequest, errors.New("收不下这个素材包（上限 64MB）"))
		return
	}
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("这不是一个能读的 zip 包"))
		return
	}
	// 包内文件按名字索引；带路径分隔符、隐藏文件一律不认：素材包是平铺的。
	// 注意不能把下划线开头当垃圾过滤——素材 id 是 base64url，可能以下划线开头（_build-manifest.json 这类
	// 构建残留只在仓库里有，素材包是我们自己导出的，不经过那条规则）。
	byName := map[string]*zip.File{}
	for _, zf := range zr.File {
		name := filepath.ToSlash(zf.Name)
		if strings.Contains(name, "/") || strings.HasPrefix(name, ".") {
			continue
		}
		byName[name] = zf
	}
	mf, ok := byName["manifest.json"]
	if !ok {
		writeErr(w, http.StatusBadRequest, errors.New(`素材包里要有 manifest.json（{"assets":[{plugin, slot, file, note, source}]}）`))
		return
	}
	rc, err := mf.Open()
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var manifest importManifest
	err = json.NewDecoder(io.LimitReader(rc, 4<<20)).Decode(&manifest)
	rc.Close()
	if err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("manifest.json 不是合法的 JSON"))
		return
	}
	// 全部先校验，一个不对就整个不导（回包里说清是哪一项）
	type pending struct {
		plugin, slot, note, source string
		data                       []byte
	}
	todo := []pending{}
	for i, item := range manifest.Assets {
		zf := byName[item.File]
		if zf == nil {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("manifest 第 %d 项指向的 %s 不在包里", i+1, item.File))
			return
		}
		if !pluginRegistered(item.Plugin) {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("manifest 第 %d 项的插件 %s 没有注册", i+1, item.Plugin))
			return
		}
		if _, ok := assetSlotOf(item.Plugin, item.Slot); !ok {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("manifest 第 %d 项：插件 %s 没有声明素材槽位 %s", i+1, item.Plugin, item.Slot))
			return
		}
		rc, err := zf.Open()
		if err != nil {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("包里的 %s 读不出来", item.File))
			return
		}
		img, err := io.ReadAll(io.LimitReader(rc, assetMaxBytes+1))
		rc.Close()
		if err != nil {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("包里的 %s 读不出来", item.File))
			return
		}
		if sniffImageExt(img) == "" {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("包里的 %s 不是收的图片类型（png / jpg / webp / gif）", item.File))
			return
		}
		if len(img) > assetMaxBytes {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("包里的 %s 超过 1.5MB", item.File))
			return
		}
		todo = append(todo, pending{plugin: item.Plugin, slot: item.Slot, note: item.Note, source: item.Source, data: img})
	}
	imported := 0
	for _, p := range todo {
		if _, err := s.saveOneAsset(u, p.plugin, p.slot, p.note, p.source, p.data); err == nil {
			imported++
		}
	}
	s.adminLog(u, "asset_import", "", fmt.Sprintf("导入素材包 %d 张", imported), true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "imported": imported})
}

func (s *server) handleAdminAssetsExport(w http.ResponseWriter, r *http.Request, u *User) {
	plugin := strings.TrimSpace(r.URL.Query().Get("plugin"))
	if plugin == "" {
		writeErr(w, http.StatusBadRequest, errors.New("要给出插件名（?plugin=）"))
		return
	}
	list := s.store.ListAssets(plugin)
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	manifest := importManifest{}
	var total int64
	for _, a := range list {
		data, err := os.ReadFile(s.assetPath(plugin, a.ID))
		if err != nil {
			continue // 文件丢了（手工删过数据目录）：清单里跳过它，导出继续
		}
		total += int64(len(data))
		if total > exportMaxZip {
			writeErr(w, http.StatusBadRequest, errors.New("素材太多，导出包太大了"))
			return
		}
		fw, err := zw.Create(a.ID + "." + a.Ext)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		if _, err := fw.Write(data); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		manifest.Assets = append(manifest.Assets, struct {
			Plugin string `json:"plugin"`
			Slot   string `json:"slot"`
			File   string `json:"file"`
			Note   string `json:"note"`
			Source string `json:"source"`
		}{Plugin: a.Plugin, Slot: a.Slot, File: a.ID + "." + a.Ext, Note: a.Note, Source: a.Source})
	}
	mf, err := zw.Create("manifest.json")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	raw, _ := json.MarshalIndent(manifest, "", "  ")
	if _, err := mf.Write(raw); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if err := zw.Close(); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.adminLog(u, "asset_export", plugin, fmt.Sprintf("导出素材包 %d 张", len(list)), true)
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="assets-%s-%s.zip"`, plugin, time.Now().Format("20060102")))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(buf.Bytes())
}

// pluginRegistered 这个名字的插件现在注册着吗。
func pluginRegistered(name string) bool {
	for _, pl := range pluginbase.All() {
		if pl.Meta().Name == name {
			return true
		}
	}
	return false
}
