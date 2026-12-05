import { useEffect, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import { App as AntApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { XProvider } from '@ant-design/x';
import xZhCN from '@ant-design/x/locale/zh_CN';
import './theme/global.css';
import './theme/app.css';
import './theme/overlays.css';
import { App } from './App';
import { app } from './store/app';
import { ACCENTS, applyCssVars, buildTheme } from './theme/tokens';
import { applyScenario } from './mock/scenarios';
import './size-probe';

dayjs.locale('zh-cn');

// 设计稿的「场景」：用 ?s=xxx 直接摆好某个界面状态，方便截图和逐个查看。
applyScenario(new URLSearchParams(location.search).get('s'));

function Root() {
  const accent = app.use(s => s.accent);
  const color = ACCENTS[accent].color;
  const theme = useMemo(() => buildTheme(color), [color]);
  useEffect(() => {
    applyCssVars(color);
  }, [color]);

  return (
    <XProvider
      locale={xZhCN}
      theme={theme}
      conversations={{ styles: { root: { padding: 0, gap: 2 } } }}
      sender={{ styles: { input: { fontSize: 15, lineHeight: 1.6 } } }}
      bubble={{ styles: { root: { paddingBlock: 12 } } }}
    >
      <ConfigProvider locale={zhCN}>
        <AntApp>
          <App />
        </AntApp>
      </ConfigProvider>
    </XProvider>
  );
}

createRoot(document.getElementById('root')!).render(<Root />);
