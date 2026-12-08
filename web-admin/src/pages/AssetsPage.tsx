/** 素材库：按插件和槽位分组；上传（先在浏览器里把大图缩小）、替换、删除、排序；备注和出处；zip 导入导出。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as AntApp, Alert, Button, Card, Empty, Image, Input, Popconfirm, Select, Space, Spin, Typography, Upload } from 'antd';
import { DownloadOutlined, ArrowDownOutlined, ArrowLeftOutlined, ArrowRightOutlined, ArrowUpOutlined, DeleteOutlined, ImportOutlined, UploadOutlined } from '@ant-design/icons';
import { api, apiRaw, type AdminPlugin, type Asset } from '../api';
import { ASSET_MAX_BYTES, fmtSize, prepareImage } from '../util';

/** antd 的 Upload 自定义请求：把文件交给我们的处理函数就行（不进它自己的上传状态，showUploadList 关着）。 */
const uploadRequest = (handler: (file: File) => void) => (opts: { file: unknown }) => handler(opts.file as File);

export function AssetsPage({ initial }: { initial?: { plugin?: string; slot?: string } }) {
  const { message } = AntApp.useApp();
  const [plugins, setPlugins] = useState<AdminPlugin[]>([]);
  const [plugin, setPlugin] = useState(initial?.plugin ?? '');
  const [slot, setSlot] = useState(initial?.slot ?? '');
  const [assets, setAssets] = useState<Asset[]>([]);
  const [loading, setLoading] = useState(false);
  const uploadRef = useRef<{ close: () => void } | null>(null);

  // 插件和槽位的候选：只有声明了素材槽位的插件
  useEffect(() => {
    api<{ plugins: AdminPlugin[] }>('/api/admin/plugins')
      .then(d => {
        const withSlots = (d.plugins ?? []).filter(p => (p.asset_slots ?? []).length > 0);
        setPlugins(withSlots);
        if (!plugin && withSlots.length > 0) {
          setPlugin(withSlots[0].name);
          setSlot(withSlots[0].asset_slots[0].key);
        }
      })
      .catch(e => message.error(e instanceof Error ? e.message : '加载失败'));
    // 只在第一次取一遍
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 从插件页跳过来的：那个插件刚挂上素材声明
  useEffect(() => {
    if (initial?.plugin) {
      setPlugin(initial.plugin);
      if (initial.slot) setSlot(initial.slot);
    }
  }, [initial?.plugin, initial?.slot]);

  const slotDef = useMemo(() => plugins.find(p => p.name === plugin)?.asset_slots.find(s => s.key === slot), [plugins, plugin, slot]);

  const load = useCallback(async () => {
    if (!plugin) return;
    setLoading(true);
    try {
      const d = await api<{ assets: Asset[] }>(`/api/admin/assets?plugin=${encodeURIComponent(plugin)}`);
      setAssets((d.assets ?? []).filter(a => (slot ? a.slot === slot : true)));
    } catch (e) {
      message.error(e instanceof Error ? e.message : '加载失败');
    } finally {
      setLoading(false);
    }
  }, [plugin, slot, message]);

  useEffect(() => {
    void load();
  }, [load]);

  const uploadOne = async (file: File) => {
    if (!plugin || !slot) return;
    uploadRef.current?.close();
    const hide = message.loading(`正在处理 ${file.name}…`, 0);
    try {
      const { blob, name } = await prepareImage(file);
      if (blob.size > ASSET_MAX_BYTES) {
        message.error(`${name} 缩完还是超过 1.5MB（${fmtSize(blob.size)}）`);
        return;
      }
      const form = new FormData();
      form.append('plugin', plugin);
      form.append('slot', slot);
      form.append('file', blob, name);
      await api('/api/admin/assets', { method: 'POST', form });
      message.success('已上传');
      void load();
    } catch (e) {
      message.error(e instanceof Error ? e.message : '上传失败');
    } finally {
      hide();
    }
  };

  const patch = async (id: string, fields: Record<string, string>, file?: File) => {
    try {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      if (file) {
        const { blob, name } = await prepareImage(file);
        if (blob.size > ASSET_MAX_BYTES) {
          message.error(`图缩完还是超过 1.5MB（${fmtSize(blob.size)}）`);
          return;
        }
        form.append('file', blob, name);
      }
      await api(`/api/admin/assets/${id}`, { method: 'PUT', form });
      void load();
    } catch (e) {
      message.error(e instanceof Error ? e.message : '操作失败');
    }
  };

  const remove = async (a: Asset) => {
    try {
      await api(`/api/admin/assets/${a.id}`, { method: 'DELETE' });
      message.success('已删除');
      void load();
    } catch (e) {
      message.error(e instanceof Error ? e.message : '删除失败');
    }
  };

  const move = async (index: number, dir: -1 | 1) => {
    const ids = assets.map(a => a.id);
    const to = index + dir;
    if (to < 0 || to >= ids.length) return;
    [ids[index], ids[to]] = [ids[to], ids[index]];
    try {
      await api('/api/admin/assets/order', { method: 'PUT', body: { plugin, slot, ids } });
      void load();
    } catch (e) {
      message.error(e instanceof Error ? e.message : '排序失败');
    }
  };

  const importZip = async (file: File) => {
    const hide = message.loading('正在导入素材包…', 0);
    try {
      const form = new FormData();
      form.append('file', file);
      const d = await api<{ imported: number }>('/api/admin/assets/import', { method: 'POST', form });
      message.success(`导入完成：${d.imported} 张`);
      void load();
    } catch (e) {
      message.error(e instanceof Error ? e.message : '导入失败');
    } finally {
      hide();
    }
  };

  const pluginDef = plugins.find(p => p.name === plugin);

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Space wrap>
        <Select
          style={{ minWidth: 200 }}
          placeholder="选插件"
          value={plugin || undefined}
          onChange={v => {
            setPlugin(v);
            const p = plugins.find(x => x.name === v);
            setSlot(p?.asset_slots?.[0]?.key ?? '');
          }}
          options={plugins.map(p => ({ value: p.name, label: `${p.icon ?? ''} ${p.title}` }))}
        />
        <Select
          style={{ minWidth: 160 }}
          placeholder="选素材槽位"
          value={slot || undefined}
          onChange={setSlot}
          options={(pluginDef?.asset_slots ?? []).map(s => ({ value: s.key, label: `${s.label}（${s.count}${s.max ? '/' + s.max : ''}）` }))}
        />
        <Upload
          accept="image/png,image/jpeg,image/webp,image/gif"
          showUploadList={false}
          customRequest={uploadRequest(f => void uploadOne(f))}
          disabled={!plugin || !slot}
        >
          <Button type="primary" icon={<UploadOutlined />}>上传图片</Button>
        </Upload>
        <Upload accept=".zip" showUploadList={false} customRequest={uploadRequest(f => void importZip(f))}>
          <Button icon={<ImportOutlined />}>导入素材包（zip）</Button>
        </Upload>
        <Button icon={<DownloadOutlined />} disabled={!plugin} onClick={() => window.open(`/api/admin/assets/export?plugin=${encodeURIComponent(plugin)}`, '_blank')}>
          导出素材包
        </Button>
      </Space>

      {slotDef?.desc ? <Alert type="info" showIcon message={`${slotDef.label}：${slotDef.desc}`} /> : null}

      {loading ? (
        <Spin />
      ) : assets.length === 0 ? (
        <Empty description="这个槽位还没有素材" />
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 16 }}>
          {assets.map((a, i) => (
            <AssetCard key={a.id} asset={a} index={i} total={assets.length} onPatch={patch} onRemove={remove} onMove={move} />
          ))}
        </div>
      )}
    </Space>
  );
}

/** 素材图只能登录以后取（接口认 Authorization 头，令牌不进地址）：<img> 带不了头，先 fetch 成 blob 再给 src。 */
function useAssetURL(id: string) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let alive = true;
    let made: string | null = null;
    apiRaw(`/api/admin/assets/${id}/file`)
      .then(b => {
        if (!alive) return;
        made = URL.createObjectURL(b);
        setUrl(made);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [id]);
  return url;
}

function AssetCard({
  asset,
  index,
  total,
  onPatch,
  onRemove,
  onMove,
}: {
  asset: Asset;
  index: number;
  total: number;
  onPatch: (id: string, fields: Record<string, string>, file?: File) => Promise<void>;
  onRemove: (a: Asset) => Promise<void>;
  onMove: (index: number, dir: -1 | 1) => Promise<void>;
}) {
  const [note, setNote] = useState(asset.note ?? '');
  const [source, setSource] = useState(asset.source ?? '');
  const dirty = note !== (asset.note ?? '') || source !== (asset.source ?? '');
  const src = useAssetURL(asset.id);
  return (
    <Card
      size="small"
      cover={
        <div style={{ padding: 8, background: '#fafafa', textAlign: 'center', minHeight: 90 }}>
          {src ? <Image src={src} alt={asset.file} style={{ maxHeight: 140, objectFit: 'contain' }} /> : <Spin size="small" />}
        </div>
      }
      actions={[
        <Button key="up" size="small" type="text" icon={<ArrowUpOutlined />} disabled={index === 0} onClick={() => void onMove(index, -1)} />,
        <Button key="down" size="small" type="text" icon={<ArrowDownOutlined />} disabled={index === total - 1} onClick={() => void onMove(index, 1)} />,
        <Upload key="replace" accept="image/png,image/jpeg,image/webp,image/gif" showUploadList={false} customRequest={uploadRequest(f => void onPatch(asset.id, {}, f))}>
          <Button size="small" type="text" icon={<ArrowLeftOutlined />} />
        </Upload>,
        <Popconfirm key="del" title="删除这张素材？" onConfirm={() => void onRemove(asset)}>
          <Button size="small" type="text" danger icon={<DeleteOutlined />} />
        </Popconfirm>,
      ]}
    >
      <Space direction="vertical" size={4} style={{ width: '100%' }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          #{index + 1} · {asset.ext.toUpperCase()} · {fmtSize(asset.size)} · {asset.created_by || ''}
        </Typography.Text>
        <Input size="small" placeholder="一句备注" value={note} onChange={e => setNote(e.target.value)} />
        <Input size="small" placeholder="出处 / 授权" value={source} onChange={e => setSource(e.target.value)} />
        {dirty ? (
          <Button size="small" type="primary" icon={<ArrowRightOutlined />} onClick={() => void onPatch(asset.id, { note, source })}>
            保存备注
          </Button>
        ) : null}
      </Space>
    </Card>
  );
}
