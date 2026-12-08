/** 插件：全站启用 / 停用、目录排序、每个插件自己的设置（照声明生成的表单）和素材槽位的入口。 */

import { useCallback, useEffect, useState } from 'react';
import { App as AntApp, Alert, Button, Card, Empty, Input, InputNumber, Select, Space, Switch, Tag, Typography } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, PictureOutlined, SettingOutlined } from '@ant-design/icons';
import { api, type AdminPlugin, type SettingItem } from '../api';

export function PluginsPage({ onOpenAssets }: { onOpenAssets: (plugin: string, slot?: string) => void }) {
  const { message } = AntApp.useApp();
  const [list, setList] = useState<AdminPlugin[]>([]);
  const [loading, setLoading] = useState(true);
  const [saved, setSaved] = useState<string | null>(null); // 刚保存过设置的插件：给一条提示

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await api<{ plugins: AdminPlugin[] }>('/api/admin/plugins');
      setList(d.plugins ?? []);
    } catch (e) {
      message.error(e instanceof Error ? e.message : '加载失败');
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (p: AdminPlugin, enabled: boolean) => {
    try {
      await api(`/api/admin/plugins/${p.name}/${enabled ? 'enable' : 'disable'}`, { body: {} });
      message.success(enabled ? `「${p.title}」已全站启用` : `「${p.title}」已全站停用`);
      void load();
    } catch (e) {
      message.error(e instanceof Error ? e.message : '操作失败');
    }
  };

  const move = async (index: number, dir: -1 | 1) => {
    const names = list.map(p => p.name);
    const to = index + dir;
    if (to < 0 || to >= names.length) return;
    [names[index], names[to]] = [names[to], names[index]];
    try {
      await api('/api/admin/plugins/order', { method: 'PUT', body: { names } });
      void load();
    } catch (e) {
      message.error(e instanceof Error ? e.message : '排序失败');
    }
  };

  if (loading) return <Card loading />;
  if (!list.length) return <Empty description="没有已注册的插件" />;

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      {saved ? <Alert type="success" showIcon message={`设置已保存（${saved}）`} closable onClose={() => setSaved(null)} /> : null}
      {list.map((p, i) => (
        <Card
          key={p.name}
          title={
            <Space>
              <span>{p.icon}</span>
              <span>{p.title}</span>
              <Typography.Text code style={{ fontSize: 12 }}>{p.name}</Typography.Text>
              {p.enabled ? <Tag color="success">全站启用</Tag> : <Tag color="error">全站停用</Tag>}
              <Tag>今天 {p.plays_today} 局</Tag>
            </Space>
          }
          extra={
            <Space>
              <Button size="small" icon={<ArrowUpOutlined />} disabled={i === 0} onClick={() => void move(i, -1)} />
              <Button size="small" icon={<ArrowDownOutlined />} disabled={i === list.length - 1} onClick={() => void move(i, 1)} />
              <Switch checked={p.enabled} checkedChildren="启用" unCheckedChildren="停用" onChange={v => void toggle(p, v)} />
            </Space>
          }
        >
          <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>{p.desc}</Typography.Paragraph>

          {(p.settings ?? []).length > 0 ? (
            <SettingsForm
              plugin={p}
              onSaved={name => {
                setSaved(name);
                void load();
              }}
            />
          ) : (
            <Typography.Text type="secondary">这个插件没有要管的东西。</Typography.Text>
          )}

          {p.asset_slots.length > 0 ? (
            <div style={{ marginTop: 12 }}>
              <Space wrap>
                {p.asset_slots.map(s => (
                  <Button key={s.key} icon={<PictureOutlined />} onClick={() => onOpenAssets(p.name, s.key)}>
                    素材：{s.label}（{s.count}
                    {s.max ? `/${s.max}` : ''} 张）
                  </Button>
                ))}
              </Space>
            </div>
          ) : null}
        </Card>
      ))}
    </Space>
  );
}

/** 照插件的声明生成设置表单：开关 / 数字 / 单行 / 多行 / 单选，五类。 */
function SettingsForm({ plugin, onSaved }: { plugin: AdminPlugin; onSaved: (name: string) => void }) {
  const { message } = AntApp.useApp();
  const [values, setValues] = useState<Record<string, unknown>>({ ...plugin.values });
  const [busy, setBusy] = useState(false);
  const dirty = JSON.stringify(values) !== JSON.stringify(plugin.values);

  const save = async () => {
    setBusy(true);
    try {
      await api(`/api/admin/plugins/${plugin.name}/settings`, { method: 'PUT', body: { values } });
      message.success('设置已保存');
      onSaved(plugin.title);
    } catch (e) {
      message.error(e instanceof Error ? e.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ maxWidth: 560 }}>
      <Space direction="vertical" size="small" style={{ width: '100%' }}>
        {(plugin.settings ?? []).map(item => (
          <SettingInput key={item.key} item={item} value={values[item.key]} onChange={v => setValues(s => ({ ...s, [item.key]: v }))} />
        ))}
        <Space>
          <Button type="primary" size="small" icon={<SettingOutlined />} loading={busy} disabled={!dirty} onClick={() => void save()}>
            保存设置
          </Button>
          {dirty ? (
            <Button size="small" onClick={() => setValues({ ...plugin.values })}>
              还原
            </Button>
          ) : null}
        </Space>
      </Space>
    </div>
  );
}

function SettingInput({ item, value, onChange }: { item: SettingItem; value: unknown; onChange: (v: unknown) => void }) {
  const control = (() => {
    switch (item.type) {
      case 'switch':
        return <Switch size="small" checked={!!value} onChange={onChange} />;
      case 'number':
        return <InputNumber size="small" style={{ width: 140 }} value={Number(value ?? 0)} onChange={v => onChange(v ?? 0)} />;
      case 'text':
        return <Input size="small" value={String(value ?? '')} maxLength={500} onChange={e => onChange(e.target.value)} />;
      case 'textarea':
        return <Input.TextArea rows={3} value={String(value ?? '')} maxLength={5000} onChange={e => onChange(e.target.value)} />;
      case 'select':
        return (
          <Select
            size="small"
            style={{ minWidth: 180 }}
            value={String(value ?? '')}
            options={(item.options ?? []).map(o => ({ value: o.value, label: o.label }))}
            onChange={onChange}
          />
        );
      default:
        return null;
    }
  })();
  return (
    <Space align="start">
      <div style={{ width: 220, textAlign: 'right' }}>
        <Typography.Text strong>{item.label}</Typography.Text>
      </div>
      <div style={{ paddingTop: item.type === 'textarea' ? 0 : 2 }}>
        {control}
        {item.desc ? (
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>{item.desc}</Typography.Text>
          </div>
        ) : null}
      </div>
    </Space>
  );
}
