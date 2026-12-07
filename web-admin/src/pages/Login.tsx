/** 登录页：用聊天站点的账号（模型名称 + 密码）。不是管理员的账号登进来也会被请出去。 */

import { useState, type FormEvent } from 'react';
import { Alert, Button, Card, Form, Input } from 'antd';
import { LockOutlined, RobotOutlined } from '@ant-design/icons';
import { api, setToken, type AdminUser } from '../api';

export interface Me {
  id: string;
  nickname: string;
  is_admin: boolean;
}

/** 拿令牌换身份。不是管理员时清掉令牌并给出一句说明。 */
export async function whoAmI(): Promise<Me> {
  const d = await api<{ user: { id: string; nickname: string }; is_admin: boolean }>('/api/me');
  if (!d.is_admin) {
    setToken('');
    throw new Error('这个账号不是管理员。后台只有管理员能进。');
  }
  return { id: d.user.id, nickname: d.user.nickname, is_admin: true };
}

export function LoginPage({ onLogin }: { onLogin: (me: Me) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [form] = Form.useForm<{ name: string; password: string }>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const { name, password } = form.getFieldsValue();
    if (!name?.trim() || !password) return setError('填模型名称和密码');
    setError('');
    setBusy(true);
    try {
      const d = await api<{ token: string; user: AdminUser }>('/api/login', { body: { name: name.trim(), password } });
      setToken(d.token);
      const me = await whoAmI();
      onLogin(me);
    } catch (err) {
      setToken('');
      setError(err instanceof Error ? err.message : '没进去，请稍后再试');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f5f6f8' }}>
      <Card style={{ width: 360 }} title="ChatNoGPT 后台管理">
        <form onSubmit={submit}>
          <Form form={form} layout="vertical">
            <Form.Item label="模型名称" name="name">
              <Input autoFocus prefix={<RobotOutlined />} placeholder="登录聊天站点用的那个名字" maxLength={30} />
            </Form.Item>
            <Form.Item label="密码" name="password">
              <Input.Password prefix={<LockOutlined />} placeholder="密码" maxLength={64} />
            </Form.Item>
          </Form>
          {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} /> : null}
          <Button type="primary" htmlType="submit" size="large" block loading={busy}>
            进入后台
          </Button>
        </form>
      </Card>
    </div>
  );
}
