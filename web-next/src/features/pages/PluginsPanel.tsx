import { Button } from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';
import { openView } from '../../store/app';

export function PluginsPanel() {
  return (
    <div className="cx-page">
      <header className="cx-page-head">
        <Button type="text" shape="circle" icon={<ArrowLeftOutlined />} aria-label="返回聊天" onClick={() => openView('chat')} />
        <div>
          <h1>插件</h1>
          <p>扩展 ChatNoGPT 能力的功能模块，按账号独立启停。</p>
        </div>
      </header>
    </div>
  );
}
