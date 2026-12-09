/**
 * 右侧抽屉：插件面板的壳子由基座提供，内容以海龟汤为例。
 * 真实迁移时这里是「非模态的 antd Drawer + 一块不受 React 管理的挂载点」，
 * 插件用自己的 render(el) 往里画；设计稿里先用 antd 组件把理想形态画出来。
 */

import { Button, Drawer, Tag, Tooltip } from 'antd';
import { CloseOutlined, EyeOutlined, LockOutlined, ReloadOutlined, StopOutlined } from '@ant-design/icons';
import { ME, SOUP_GAME, who } from '../../mock/data';
import { app, sendQuoteReply, toggleDrawer } from '../../store/app';
import { CoverStack, coverTextFor } from '../chat/MessageParts';
import { PersonAvatar } from '../ui/PersonAvatar';
import { BotTag } from '../ui/BotTag';

const VERDICTS = ['是', '不是', '是也不是', '无关'];

function Label({ icon, children, count }: { icon?: React.ReactNode; children: React.ReactNode; count?: number }) {
  return (
    <div className="cx-soup-label">
      {icon}
      <span>{children}</span>
      {typeof count === 'number' ? <span className="cx-soup-count cngp-tabular">{count}</span> : null}
    </div>
  );
}

export function SoupDrawer({ isMobile }: { isMobile: boolean }) {
  const open = app.use(s => s.drawerOpen);
  const conv = app.use(s => s.convs.find(c => c.id === 'soup'));
  const players = (conv?.memberIds ?? [])
    .filter(id => id !== ME.id)
    .map(id => ({ id, who: who(id) }))
    .filter((p): p is { id: string; who: NonNullable<typeof p.who> } => !!p.who);
  const g = SOUP_GAME;

  return (
    <Drawer
      open={open}
      getContainer={false}
      mask={isMobile ? { blur: true } : false}
      push={false}
      placement="right"
      size={isMobile ? '100%' : 340}
      onClose={() => toggleDrawer(false)}
      closable={false}
      rootClassName="cx-plugin-drawer"
      classNames={{ header: 'cx-drawer-head', body: 'cx-drawer-body' }}
      styles={{ mask: { background: 'rgba(8,8,7,0.5)' } }}
      title={
        <span className="cx-drawer-title">
          <span className="cx-drawer-icon" aria-hidden>🍲</span>
          海龟汤
          <Tag variant="filled" className="cx-mini-tag is-accent">进行中</Tag>
        </span>
      }
      extra={
        // 收起按钮固定在这一行最右边（和正式界面 PluginDrawer 一致）
        <span className="cx-drawer-extra">
          <Tooltip title="刷新面板">
            <Button type="text" size="small" shape="circle" icon={<ReloadOutlined />} aria-label="刷新面板" />
          </Tooltip>
          <Tooltip title="收起插件面板">
            <Button type="text" size="small" shape="circle" className="cx-drawer-close" icon={<CloseOutlined />} aria-label="收起插件面板" onClick={() => toggleDrawer(false)} />
          </Tooltip>
        </span>
      }
      footer={
        <Button block icon={<StopOutlined />} data-shot="soup-end">
          结束游戏并揭晓
        </Button>
      }
    >
      <div className="cx-soup" data-shot="soup-panel">
        <section className="cx-soup-sec">
          <Label>谜面</Label>
          <p className="cx-soup-riddle">{g.riddle}</p>
        </section>

        <section className="cx-soup-sec">
          <Label icon={<LockOutlined />}>谜底 · 仅主持人可见</Label>
          <CoverStack
            real={<p className="cx-soup-answer">{g.answer}</p>}
            fake={<p className="cx-soup-cipher">{coverTextFor('ts-ans-rainy-hotel')}</p>}
          />
          <div className="cx-soup-hint"><EyeOutlined /> {isMobile ? '按住谜底，圆孔里短暂显示原文' : '把鼠标移上去，用圆孔看原文'}</div>
        </section>

        <section className="cx-soup-sec">
          <Label count={g.questions}>提问进度</Label>
          <div className="cx-soup-tally">
            <span className="cx-soup-tally-item"><b>是</b><span className="cngp-tabular">{g.tally.yes}</span></span>
            <span className="cx-soup-tally-item"><b>不是</b><span className="cngp-tabular">{g.tally.no}</span></span>
            <span className="cx-soup-tally-item"><b>是也不是</b><span className="cngp-tabular">{g.tally.both}</span></span>
            <span className="cx-soup-tally-item"><b>无关</b><span className="cngp-tabular">{g.tally.none}</span></span>
          </div>
        </section>

        <section className="cx-soup-sec">
          <Label count={g.pending.length}>待回答</Label>
          <div className="cx-soup-pending">
            {g.pending.map(q => (
              <div className="cx-soup-q" key={q.id}>
                <div className="cx-soup-q-text">
                  <b>{q.nickname}</b>
                  <span className="cngp-ellipsis">{q.text}</span>
                </div>
                <div className="cx-soup-q-btns">
                  {VERDICTS.map(v => (
                    <Button key={v} size="small" onClick={() => sendQuoteReply('soup', q.id, v)}>{v}</Button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="cx-soup-sec">
          <Label count={players.length}>玩家</Label>
          <div className="cx-soup-players">
            {players.map(p => (
              <div className="cx-soup-player" key={p.id}>
                <PersonAvatar id={p.id} size={22} />
                <span className="cngp-ellipsis">{p.who.nickname}</span>
                {p.who.isBot ? <BotTag bot={{ isPublic: !!p.who.isTeam }} withTip={false} /> : null}
              </div>
            ))}
          </div>
        </section>

        <p className="cx-soup-tip">
          对成员的消息悬停，用快捷按钮回复「是 / 不是 / 是也不是 / 无关」，回复会以引用的形式发到群里。
        </p>
      </div>
    </Drawer>
  );
}
