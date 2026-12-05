import { Avatar, Badge, Button, Grid, Tooltip } from 'antd';
import { ArrowLeftOutlined, PlusOutlined, RightOutlined, SettingOutlined } from '@ant-design/icons';
import { botModelName, ME, who } from '../../mock/data';
import { app, openView, startChatWith } from '../../store/app';
import { BotTag } from '../ui/BotTag';

/**
 * 机器人名册里的一行：大头像、名字、可见范围标签、用的哪个模型、一句话介绍；
 * 不是自己创建的，再带一句谁创建的。
 */
function RosterRow({ botId }: { botId: string }) {
  const bot = app.use(s => s.bots.find(b => b.id === botId));
  const chat = app.use(s => s.convs.find(c => c.kind === 'dm' && !c.archived && c.peerId === botId));
  if (!bot) return null;
  const mine = bot.ownerId === ME.id;
  const owner = who(bot.ownerId)?.nickname;

  return (
    <div className="cx-roster-row" data-shot={'bot-' + bot.id}>
      {/* 点这一行就进入「我和它的那一段对话」；已经有就打开它，不会每点一次新开一段 */}
      <button type="button" className="cx-roster-main" onClick={() => startChatWith(bot.id)}>
        <Avatar size={48} className="cx-bot-avatar">{bot.emoji}</Avatar>
        <span className="cx-roster-text">
          <span className="cx-roster-name">
            {bot.name}
            <BotTag bot={bot} />
            {/* 它背后用的模型：只有名字，地址和密钥都在服务端 */}
            <Tooltip title="它背后用的模型">
              <span className="cx-model-chip" data-shot={'model-' + bot.id}>{botModelName(bot)}</span>
            </Tooltip>
            {chat?.unread ? <Badge dot color="var(--cngp-accent)" /> : null}
          </span>
          <span className="cx-roster-bio cngp-ellipsis">{bot.bio || '还没有介绍。'}</span>
          {!mine ? <span className="cx-roster-owner">{owner} 创建</span> : null}
        </span>
      </button>
      {mine ? (
        <Tooltip title="机器人设置">
          <Button
            type="text"
            shape="circle"
            className="cx-roster-gear"
            icon={<SettingOutlined />}
            aria-label="机器人设置"
            onClick={() => startChatWith(bot.id, { botPanel: true })}
          />
        </Tooltip>
      ) : null}
      <RightOutlined className="cx-roster-go" />
    </div>
  );
}

function RosterGroup({ title, ids, empty }: { title: string; ids: string[]; empty?: React.ReactNode }) {
  return (
    <section className="cx-roster-group">
      <div className="cx-roster-head">
        <span>{title}</span>
        <span className="cx-roster-count cngp-tabular">{ids.length}</span>
      </div>
      {ids.length ? (
        <div className="cx-roster-list">
          {ids.map(id => <RosterRow key={id} botId={id} />)}
        </div>
      ) : (
        <div className="cx-roster-empty">{empty}</div>
      )}
    </section>
  );
}

/**
 * 机器人页：一本名册。像即时通讯软件里的联系人列表，不是后台的卡片墙。
 * 「我的」是自己创建的；「团队的」是别人创建、设成了团队可见的。
 */
export function BotsPanel() {
  // 断点没量出来之前按桌面渲染
  const screens = Grid.useBreakpoint();
  const isMobile = Object.keys(screens).length > 0 && !screens.md;
  const bots = app.use(s => s.bots);
  // 我能用的：自己创建的 + 团队可见的；别人设成「私人」的不会出现在这里
  const usable = bots.filter(b => !b.deleted && (b.ownerId === ME.id || b.isPublic));
  const mine = usable.filter(b => b.ownerId === ME.id).map(b => b.id);
  const team = usable.filter(b => b.ownerId !== ME.id).map(b => b.id);

  return (
    <div className="cx-page cx-roster-page" data-shot="bots-page">
      <header className="cx-page-head">
        <Button type="text" shape="circle" icon={<ArrowLeftOutlined />} aria-label="返回聊天" onClick={() => openView('chat')} />
        <div className="cx-page-title">
          <h1>机器人</h1>
          <p>可以私聊，也可以拉进群聊。你和它的对话只属于你自己。</p>
        </div>
        <Button
          type="primary"
          icon={<PlusOutlined />}
          className="cx-roster-new"
          aria-label="新建机器人"
          data-shot="new-bot"
          onClick={() => app.set({ modal: { kind: 'botNew' } })}
        >
          {isMobile ? null : '新建机器人'}
        </Button>
      </header>

      <div className="cx-page-body cngp-scroll">
        <RosterGroup title="我的" ids={mine} />
        <RosterGroup
          title="团队的"
          ids={team}
          empty={<>还没有团队可见的机器人。把自己的机器人设成「团队」，其他人就能在这里看到它。</>}
        />
      </div>
    </div>
  );
}
