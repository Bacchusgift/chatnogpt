import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App as AntApp, ConfigProvider, theme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { Root } from './App';

// 后台是给自己人用的工具：干净好用的普通管理界面，中文，亮色为主（跟随系统深色时用 antd 的暗色算法）。
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConfigProvider locale={zhCN} theme={{ algorithm: matchMedia('(prefers-color-scheme: dark)').matches ? [theme.darkAlgorithm] : [] }}>
      <AntApp>
        <Root />
      </AntApp>
    </ConfigProvider>
  </StrictMode>,
);
