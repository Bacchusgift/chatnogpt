import { Button, Card, Collapse, Steps, Switch, Tag } from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';
import type { PluginMeta } from '../../store/types';
import { app, openView, togglePlugin } from '../../store/app';

function PluginCard({ plugin }: { plugin: PluginMeta }) {
  const steps = plugin.detail.filter(d => d.type === 'step').map(d => d.text);
  const notes = plugin.detail.filter(d => d.type === 'note').map(d => d.text);
  // 详情页的动作按钮（Meta 里的 Action，比如「添加书目」）：基座只渲染，点了发 cngp:plugin-action
  // （detail 带插件名），做什么由插件的脚本决定。插件没启用时点不了——它的脚本根本不在页面上。
  const fire = () => window.dispatchEvent(new CustomEvent('cngp:plugin-action', { detail: { plugin: plugin.name } }));
  return (
    <Card
      hoverable
      className="cx-plugin-card"
      data-shot={'plugin-' + plugin.name}
      title={
        <span className="cx-plugin-title">
          <span className="cx-plugin-icon" aria-hidden>{plugin.icon}</span>
          {plugin.title}
          {plugin.browserOnly ? <Tag variant="filled" className="cx-mini-tag">需浏览器扩展</Tag> : null}
        </span>
      }
      extra={
        <Switch
          size="small"
          checked={plugin.enabled}
          onChange={() => togglePlugin(plugin.name)}
          aria-label={'启用' + plugin.title}
        />
      }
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
      {plugin.action ? (
        <div className="cx-plugin-action">
          <Button size="small" data-shot={'plugin-action-' + plugin.name} disabled={!plugin.enabled} onClick={fire}>
            {plugin.action.label}
          </Button>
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
                {plugin.download ? (
                  // 浏览器扩展 / 资源的下载地址（目录里有才给）
                  <p className="cx-plugin-note">
                    <a href={plugin.download} download target="_blank" rel="noreferrer">⬇ 下载扩展 / 资源</a>
                  </p>
                ) : null}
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
