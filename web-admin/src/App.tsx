/** 后台的壳：登录守卫 + 左侧菜单的布局。路由用 location.hash（#/accounts 这种），不引路由库。 */

import { useEffect, useState } from 'react';
import { App as AntApp, Layout, Menu, Typography } from 'antd';
import {
  AppstoreOutlined,
  DashboardOutlined,
  FileTextOutlined,
  PictureOutlined,
  SettingOutlined,
  TeamOutlined,
} from '@ant-design/icons';
import { api, token, setToken } from './api';
import { LoginPage, whoAmI, type Me } from './pages/Login';
import { OverviewPage } from './pages/Overview';
import { AccountsPage } from './pages/Accounts';
import { PluginsPage } from './pages/Plugins';
import { AssetsPage } from './pages/AssetsPage';
import { SiteSettingsPage } from './pages/SiteSettings';
import { OpsLogPage } from './pages/OpsLog';

type PageKey = 'overview' | 'accounts' | 'plugins' | 'assets' | 'site' | 'ops';

const MENU = [
  { key: 'overview', icon: <DashboardOutlined />, label: '概览' },
  { key: 'accounts', icon: <TeamOutlined />, label: '账号' },
  { key: 'plugins', icon: <AppstoreOutlined />, label: '插件' },
  { key: 'assets', icon: <PictureOutlined />, label: '素材库' },
  { key: 'site', icon: <SettingOutlined />, label: '站点设置' },
  { key: 'ops', icon: <FileTextOutlined />, label: '操作记录' },
];

const PAGE_TITLE: Record<PageKey, string> = {
  overview: '概览',
  accounts: '账号',
  plugins: '插件',
  assets: '素材库',
  site: '站点设置',
  ops: '操作记录',
};

const readHash = (): PageKey => {
  const key = (location.hash.replace(/^#\//, '') || 'overview') as PageKey;
  return key in PAGE_TITLE ? key : 'overview';
};

export function Root() {
  const { message } = AntApp.useApp();
  const [me, setMe] = useState<Me | null>(null);
  const [checking, setChecking] = useState(() => !!token());
  const [page, setPage] = useState<PageKey>(readHash);
  const [assetsTarget, setAssetsTarget] = useState<{ plugin?: string; slot?: string } | undefined>(undefined);

  // 有旧令牌就先问一遍身份；不是管理员的会被 whoAmI 请出去（清令牌）
  useEffect(() => {
    if (!token()) return;
    whoAmI()
      .then(setMe)
      .catch(() => undefined)
      .finally(() => setChecking(false));
  }, []);

  useEffect(() => {
    const onHash = () => setPage(readHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const goto = (key: string) => {
    location.hash = '#/' + key;
    setPage(readHash());
  };

  if (checking) return null;
  if (!me) return <LoginPage onLogin={m => { setMe(m); goto('overview'); }} />;

  const logout = () => {
    setToken('');
    void api('/api/logout', { method: 'POST', body: {} }).catch(() => undefined);
    setMe(null);
    message.success('已退出');
  };

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Layout.Sider theme="light" width={200} style={{ borderRight: '1px solid #f0f0f0' }}>
        <div style={{ padding: '18px 16px 10px' }}>
          <Typography.Text strong style={{ fontSize: 16 }}>后台管理</Typography.Text>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>ChatNoGPT · {me.nickname}</Typography.Text>
          </div>
        </div>
        <Menu mode="inline" selectedKeys={[page]} items={MENU} onClick={({ key }) => goto(key)} style={{ borderInlineEnd: 'none' }} />
      </Layout.Sider>
      <Layout style={{ padding: 24 }}>
        <Typography.Title level={4} style={{ marginTop: 0 }}>{PAGE_TITLE[page]}</Typography.Title>
        {page === 'overview' ? <OverviewPage /> : null}
        {page === 'accounts' ? <AccountsPage selfId={me.id} /> : null}
        {page === 'plugins' ? (
          <PluginsPage
            onOpenAssets={(plugin, slot) => {
              setAssetsTarget({ plugin, slot });
              goto('assets');
            }}
          />
        ) : null}
        {page === 'assets' ? <AssetsPage key={assetsTarget?.plugin + '/' + assetsTarget?.slot} initial={assetsTarget} /> : null}
        {page === 'site' ? <SiteSettingsPage onLogout={logout} /> : null}
        {page === 'ops' ? <OpsLogPage /> : null}
      </Layout>
    </Layout>
  );
}
