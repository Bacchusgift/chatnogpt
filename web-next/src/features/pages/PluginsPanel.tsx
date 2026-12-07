import { Button, Card, Collapse, Steps, Switch, Tag } from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';
import type { PluginMeta } from '../../store/types';
import { app, openView, togglePlugin } from '../../store/app';

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/** 在新界面里暂时不能用的插件，卡片上怎么说（插件名 → 那一句） */
const UPGRADING_NOTE: Record<string, string> = {
  'novel-reader': '阅读功能升级中：这一版在新界面里先不能用，以后以「阅读」插件的形式回来。',
};

function PluginCard({ plugin }: { plugin: PluginMeta }) {
  const steps = plugin.detail.filter(d => d.type === 'step').map(d => d.text);
  const notes = plugin.detail.filter(d => d.type === 'note').map(d => d.text);
  return (
    <Card
      hoverable={!plugin.upgrading}
      className={cls('cx-plugin-card', plugin.upgrading && 'is-upgrading')}
      data-shot={'plugin-' + plugin.name}
      title={
        <span className="cx-plugin-title">
          <span className="cx-plugin-icon" aria-hidden>{plugin.icon}</span>
          {plugin.title}
          {plugin.upgrading ? <Tag variant="filled" className="cx-mini-tag">升级中</Tag> : null}
        </span>
      }
      extra={
        <Switch
          size="small"
          checked={plugin.enabled}
          disabled={!!plugin.upgrading}
          onChange={() => togglePlugin(plugin.name)}
          aria-label={'启用' + plugin.title}
        />
      }
    >
      <p className="cx-plugin-desc">{plugin.desc}</p>
      {plugin.upgrading ? (
        // 这个插件没有走门面，直接读写以前旧界面的内部（已经删掉了），这里没法原样跑。以后另做一个走门面的新插件
        <p className="cx-plugin-upgrading">{UPGRADING_NOTE[plugin.name] || '正在按新界面重做，这一版先不能用。'}</p>
      ) : null}
      {plugin.modes?.length && !plugin.upgrading ? (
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
