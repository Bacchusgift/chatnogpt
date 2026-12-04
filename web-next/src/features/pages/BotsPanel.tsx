import { Button } from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';
import { openView } from '../../store/app';

export function BotsPanel() {
  return (
    <div className="cx-page">
      <header className="cx-page-head">
        <Button type="text" shape="circle" icon={<ArrowLeftOutlined />} aria-label="返回聊天" onClick={() => openView('chat')} />
        <div>
          <h1>机器人</h1>
          <p>由大模型回答的机器人：可以私聊，也可以拉进群聊。</p>
        </div>
      </header>
    </div>
  );
}
