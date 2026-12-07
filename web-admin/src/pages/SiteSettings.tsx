/** 站点设置：注册开关、公告。模型供应商第一版只给一个入口（去聊天站点的「个人设置」里管）。 */

import { useEffect, useState } from 'react';
import { App as AntApp, Alert, Button, Card, Input, Space, Switch, Typography } from 'antd';
import { api, type SiteSettings as SiteSettingsData } from '../api';

export function SiteSettingsPage({ onLogout }: { onLogout: () => void }) {
  const { message } = AntApp.useApp();
  const [data, setData] = useState<SiteSettingsData | null>(null);
  const [registerOpen, setRegisterOpen] = useState(true);
  const [annOn, setAnnOn] = useState(false);
  const [annText, setAnnText] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<SiteSettingsData>('/api/admin/site')
      .then(d => {
        setData(d);
        setRegisterOpen(d.register_open);
        setAnnOn(d.announcement?.on ?? false);
        setAnnText(d.announcement?.text ?? '');
      })
      .catch(e => message.error(e instanceof Error ? e.message : '加载失败'));
  }, [message]);

  const save = async () => {
    setBusy(true);
    try {
      const body: Record<string, unknown> = { register_open: registerOpen, announcement: { on: annOn, text: annText } };
      const d = await api<SiteSettingsData>('/api/admin/site', { method: 'PUT', body });
      setData(d);
      setRegisterOpen(d.register_open);
      setAnnOn(d.announcement?.on ?? false);
      message.success('已保存');
    } catch (e) {
      message.error(e instanceof Error ? e.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const dirty =
    !!data && (data.register_open !== registerOpen || (data.announcement?.on ?? false) !== annOn || (data.announcement?.text ?? '') !== annText);

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%', maxWidth: 640 }}>
      <Card title="注册" size="small">
        <Space>
          <Switch checked={registerOpen} onChange={setRegisterOpen} checkedChildren="开放" unCheckedChildren="关闭" />
          <Typography.Text>
            {registerOpen ? '新访客可以注册账号。' : '注册接口拒绝新注册，登录页会照实提示「站点已关闭注册」；已注册的账号不受影响。'}
          </Typography.Text>
        </Space>
      </Card>

      <Card title="公告" size="small">
        <Space direction="vertical" size="small" style={{ width: '100%' }}>
          <Space>
            <Switch checked={annOn} onChange={setAnnOn} checkedChildren="开着" unCheckedChildren="关着" />
            <Typography.Text>开着时，聊天界面最上面有一条安静的提示条，成员可以自己关掉。</Typography.Text>
          </Space>
          <Input.TextArea
            rows={3}
            maxLength={2000}
            placeholder="公告的内容（开着时必填，最多 2000 字）"
            value={annText}
            onChange={e => setAnnText(e.target.value)}
          />
        </Space>
      </Card>

      <Card title="模型供应商" size="small">
        <Alert
          type="info"
          showIcon
          message="第一版不在这里管理。模型供应商在聊天站点的「个人设置 → 模型供应商」里添加和管理（只有管理员看得到那一项）。"
        />
      </Card>

      <Space>
        <Button type="primary" loading={busy} disabled={!dirty} onClick={() => void save()}>
          保存设置
        </Button>
        <Button danger type="primary" ghost onClick={onLogout}>
          退出登录
        </Button>
      </Space>
    </Space>
  );
}
