import { Badge, Button, Grid, Tooltip } from 'antd';
import { ArrowLeftOutlined, PlusOutlined, SettingOutlined } from '@ant-design/icons';
import { who } from '../../store/who';
import { app, openView, startChatWith } from '../../store/app';
import { lastLineOf, lastMessageOf } from '../chat/lastLine';
import { botAvatarTint } from '../../assets/avatars';
import { BotAvatar } from '../ui/BotAvatar';
import { BotTag } from '../ui/BotTag';

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/**
 * 名册里的一张卡片，照「伙伴」参考图的样子：左上一枚大的圆形插画头像，
 * 下面是名字、可见范围标签、一句话介绍、上一条消息的摘要。
 * 不是自己创建的，再带一句谁创建的。它背后用的模型只有名字（地址和密钥都在服务端）。
 */
function BotCard({ botId }: { botId: string }) {
  const bot = app.use(s => s.bots.find(b => b.id === botId));
  const me = app.use(s => s.me.id);
  // 我和它的那一段对话：摘要和未读都从这里取
  const chat = app.use(s => s.convs.find(c => c.kind === 'dm' && !c.archived && c.peerId === botId));
  const loaded = app.use(s => (chat ? s.messages[chat.id] : undefined));
  const covered = app.use(s => s.effort === 'max');
  if (!bot) return null;
  const mine = bot.ownerId === me;
  const owner = who(bot.ownerId)?.nickname;
  const last = chat ? lastMessageOf(loaded, chat) : undefined;
  const line = chat && last ? lastLineOf(last, chat, me, covered) : { text: '还没有聊过', time: '' };

  return (
    <article className="cx-bot-card" data-shot={'bot-' + bot.id} style={{ '--tint': botAvatarTint(bot.avatar) } as React.CSSProperties}>
      {/* 点卡片就进入「我和它的那一段对话」；已经有就打开它，不会每点一次新开一段 */}
      <button type="button" className="cx-bot-card-main" onClick={() => void startChatWith(bot.id)} aria-label={'打开和 ' + bot.name + ' 的对话'}>
        <BotAvatar avatar={bot.avatar} size={72} />
        <span className="cx-bot-card-name">
          {bot.name}
          <BotTag bot={bot} />
          {chat?.unread ? <Badge dot color="var(--cngp-accent)" /> : null}
        </span>
        <span className="cx-bot-card-bio">{bot.bio || '还没有介绍。'}</span>
      </button>
      <span className={cls('cx-bot-card-last', !!chat?.unread && 'is-unread')}>
        <span className="cngp-ellipsis">{line.text}</span>
        <span className="cx-bot-card-time cngp-tabular">{line.time}</span>
      </span>
      <span className="cx-bot-card-meta">
        <Tooltip title="它背后用的模型">
          <span className="cx-model-chip" data-shot={'model-' + bot.id}>{bot.model}</span>
        </Tooltip>
        {!mine ? <span className="cx-bot-card-owner">{owner} 创建</span> : null}
      </span>
      {mine && bot.kind !== 'speaker' ? (
        // 对话方（插件的）没有基座这一套「机器人设置」：它的资料在插件那边
        <Tooltip title="机器人设置">
          <Button
            type="text"
            shape="circle"
            className="cx-bot-card-gear"
            icon={<SettingOutlined />}
            aria-label="机器人设置"
            onClick={() => void startChatWith(bot.id, { botPanel: true })}
          />
        </Tooltip>
      ) : null}
    </article>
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
        <div className="cx-bot-cards">
          {ids.map(id => <BotCard key={id} botId={id} />)}
        </div>
      ) : (
        <div className="cx-roster-empty">{empty}</div>
      )}
    </section>
  );
}

/**
 * 机器人页：一本名册，一组卡片。「我的」是自己创建的；「团队的」是别人创建、设成了团队可见的。
 */
export function BotsPanel() {
  // 断点没量出来之前按桌面渲染
  const screens = Grid.useBreakpoint();
  const isMobile = Object.keys(screens).length > 0 && !screens.md;
  const bots = app.use(s => s.bots);
  const me = app.use(s => s.me.id);
  const botsEnabled = app.use(s => s.botsEnabled);
  const isAdmin = app.use(s => s.isAdmin);
  // 名册上有没有活着的东西：对话方（阅读的书）不依赖模型，没配模型时它也在
  const hasRoster = bots.some(b => !b.deleted);

  // 这个站点还没有能用的模型，名册上也什么都没有：管理员看到「还没有配置模型」和「去配置」；
  // 别人（其实到不了这一页，入口也不给）只看到一句中性的话，不引导任何人去配置。
  // 有对话方时名册照常画（见下面），「新建机器人」藏起来——建 AI 机器人要先有模型
  if (!botsEnabled && !hasRoster) {
    return (
      <div className="cx-page cx-roster-page" data-shot="bots-page">
        <header className="cx-page-head" data-app-drag>
          <Button type="text" shape="circle" icon={<ArrowLeftOutlined />} aria-label="返回聊天" onClick={() => openView('chat')} />
          <div className="cx-page-title">
            <h1>机器人</h1>
          </div>
        </header>
        <div className="cx-page-body cngp-scroll">
          {isAdmin ? (
            <div className="cx-roster-notice" data-shot="bots-no-model">
              <div className="cx-roster-notice-title">还没有配置模型</div>
              <p>机器人需要一个能用的模型。添加一个模型供应商（一处接口地址和密钥），机器人就能回复了。</p>
              <Button type="primary" data-shot="bots-configure" onClick={() => app.set({ modal: { kind: 'providers' } })}>去配置</Button>
            </div>
          ) : (
            <div className="cx-roster-notice is-quiet" data-shot="bots-unavailable">
              <div className="cx-roster-notice-title">这里还没有机器人</div>
              <p>机器人一有了，就会出现在这里。</p>
            </div>
          )}
        </div>
      </div>
    );
  }
  // 我能用的：自己创建的 + 团队可见的；别人设成「私人」的不会出现在这里
  const usable = bots.filter(b => !b.deleted && (b.ownerId === me || b.isPublic));
  const mine = usable.filter(b => b.ownerId === me).map(b => b.id);
  const team = usable.filter(b => b.ownerId !== me).map(b => b.id);

  return (
    <div className="cx-page cx-roster-page" data-shot="bots-page">
      <header className="cx-page-head" data-app-drag>
        <Button type="text" shape="circle" icon={<ArrowLeftOutlined />} aria-label="返回聊天" onClick={() => openView('chat')} />
        <div className="cx-page-title">
          <h1>机器人</h1>
          <p>可以私聊，也可以拉进群聊。你和它的对话只属于你自己。</p>
        </div>
        {botsEnabled ? (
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
        ) : null}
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
