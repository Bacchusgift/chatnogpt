import { Button, Card, Collapse, Steps, Switch, Tag } from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';
import type { PluginMeta } from '../../store/types';
import { app, openView, togglePlugin } from '../../store/app';

function PluginCard({ plugin }: { plugin: PluginMeta }) {
  const steps = plugin.detail.filter(d => d.type === 'step').map(d => d.text);
  const notes = plugin.detail.filter(d => d.type === 'note').map(d => d.text);
  return (
    <Card
      hoverable
      className="cx-plugin-card"
      data-shot={'plugin-' + plugin.name}
      title={
        <span className="cx-plugin-title">
          <span className="cx-plugin-icon" aria-hidden>{plugin.icon}</span>
          {plugin.title}
        </span>
      }
      extra={<Switch size="small" checked={plugin.enabled} onChange={() => togglePlugin(plugin.name)} aria-label={'启用' + plugin.title} />}
    >
      <p className="cx-plugin-desc">{plugin.desc}</p>
      {plugin.modes?.length ? (
        <div className="cx-plugin-modes">
          <span className="cx-plugin-modes-label">对话模式</span>
          {plugin.modes.map(m => (
            <Tag key={m.id} variant="filled" className="cx-mini-tag">{m.label}</Tag>
          ))}
        </div>
      ) : null}
      {plugin.detail.length ? (
        <Collapse
          ghost
          size="small"
          className="cx-plugin-detail"
          items={[{
            key: 'detail',
            label: '查看详情',
            children: (
              <>
                <Steps
                  direction="vertical"
                  size="small"
                  progressDot
                  className="cx-steps"
                  items={steps.map(text => ({ title: text }))}
                />
                {notes.map(text => (
                  <p key={text} className="cx-plugin-note">{text}</p>
                ))}
              </>
            ),
          }]}
        />
      ) : null}
    </Card>
  );
}

/** 插件面板：按账号独立启停，停用后零残留。 */
export function PluginsPanel() {
  const plugins = app.use(s => s.plugins);

  return (
    <div className="cx-page" data-shot="plugins-page">
      <header className="cx-page-head" data-app-drag>
        <Button type="text" shape="circle" icon={<ArrowLeftOutlined />} aria-label="返回聊天" onClick={() => openView('chat')} />
        <div className="cx-page-title">
          <h1>插件</h1>
          <p>扩展 ChatNoGPT 能力的功能模块，按账号独立启停。</p>
        </div>
      </header>
      <div className="cx-page-body cngp-scroll">
        <div className="cx-plugin-grid">
          {plugins.map(p => (
            <PluginCard key={p.name} plugin={p} />
          ))}
        </div>
      </div>
    </div>
  );
}
