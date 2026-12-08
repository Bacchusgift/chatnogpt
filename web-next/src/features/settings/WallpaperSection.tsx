/**
 * 个人设置里的「壁纸」一节：内置几套同一风格的深空壁纸（点缩略图就换，立即生效），
 * 也可以用自己的图（缩到 2560、转成 WebP，存在这台浏览器的 IndexedDB 里，不传服务器）。
 * 安静的一块：缩略图圆角、选中一道细描边、上传是一格虚线小方块，「恢复默认」是一枚小字按钮。
 * 具体的存取和生效都在 theme/wallpaper.ts。
 */

import { useEffect, useRef, useState } from 'react';
import { App as AntApp, Button } from 'antd';
import { CloseOutlined, PictureOutlined } from '@ant-design/icons';
import {
  BUILTIN_WALLPAPERS, getCustomWallpaperUrl, getWallpaperId, onWallpaperChange, removeCustom, select, uploadCustom,
} from '../../theme/wallpaper';

export function WallpaperSection() {
  const { message } = AntApp.useApp();
  const [id, setId] = useState(getWallpaperId);
  const [customUrl, setCustomUrl] = useState(getCustomWallpaperUrl);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(
    () =>
      onWallpaperChange(() => {
        setId(getWallpaperId());
        setCustomUrl(getCustomWallpaperUrl());
      }),
    [],
  );

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    // 清掉 value：连续选同一张也能再触发一次 change
    e.target.value = '';
    if (!f || busy) return;
    setBusy(true);
    try {
      const res = await uploadCustom(f);
      if (res.ok) message.success('壁纸已换，图片只保存在这台设备上');
      else message.warning(res.reason);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="cx-setting-row" data-shot="setting-wallpaper">
        <span className="cx-setting-main">
          <span className="cx-setting-name">壁纸</span>
          <span className="cx-setting-desc">换一套内置的，或用自己的图。壁纸只保存在这台设备上。</span>
        </span>
        {id !== 'space' ? (
          <Button size="small" onClick={() => void select('space')} data-shot="wallpaper-reset">
            恢复默认
          </Button>
        ) : null}
      </div>
      <div className="cx-wallpaper-row" data-shot="wallpaper-thumbs">
        {BUILTIN_WALLPAPERS.map(w => (
          <button
            key={w.id}
            type="button"
            className={`cx-wallpaper-thumb${id === w.id ? ' is-on' : ''}`}
            style={{ backgroundImage: `url(${w.thumb})` }}
            title={w.label}
            aria-label={`壁纸：${w.label}`}
            aria-pressed={id === w.id}
            data-shot={`wallpaper-${w.id}`}
            onClick={() => void select(w.id)}
          />
        ))}
        {customUrl ? (
          <div className="cx-wallpaper-item">
            <button
              type="button"
              className={`cx-wallpaper-thumb${id === 'custom' ? ' is-on' : ''}`}
              style={{ backgroundImage: `url(${customUrl})` }}
              title="自己的壁纸"
              aria-label="壁纸：自己的"
              aria-pressed={id === 'custom'}
              data-shot="wallpaper-custom"
              onClick={() => void select('custom')}
            />
            <button
              type="button"
              className="cx-wallpaper-remove"
              aria-label="删掉自己的壁纸"
              title="删掉这张"
              data-shot="wallpaper-custom-remove"
              onClick={() => void removeCustom()}
            >
              <CloseOutlined />
            </button>
          </div>
        ) : null}
        <button
          type="button"
          className="cx-wallpaper-add"
          title="用自己的图（只保存在这台设备上）"
          aria-label="上传自定义壁纸"
          data-shot="wallpaper-upload"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
        >
          <PictureOutlined />
        </button>
        <input ref={fileRef} type="file" accept="image/*" hidden data-shot="wallpaper-upload-input" onChange={e => void onFile(e)} />
      </div>
    </>
  );
}
