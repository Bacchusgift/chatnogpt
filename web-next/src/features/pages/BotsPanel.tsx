import { Avatar, Button, Card, Tag } from 'antd';
import { ArrowLeftOutlined, EditOutlined, MessageOutlined, PlusOutlined } from '@ant-design/icons';
import { ME, who } from '../../mock/data';
import { app, openView, startChatWith } from '../../store/app';

/** 机器人面板：一页卡片，点名字进私聊，创建者可以改设置。 */
export function BotsPanel() {
  const bots = app.use(s => s.bots);
  const visible = bots.filter(b => !b.deleted);

  return (
    <div className="cx-page" data-shot="bots-page">
      <header className="cx-page-head">
        <Button type="text" shape="circle" icon={<ArrowLeftOutlined />} aria-label="返回聊天" onClick={() => openView('chat')} />
        <div className="cx-page-title">
          <h1>机器人</h1>
          <p>由大模型回答的机器人：可以私聊，也可以拉进群聊。点名字进入会话。</p>
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => app.set({ modal: { kind: 'botNew' } })}>
          新建机器人
        </Button>
      </header>

      <div className="cx-page-body cngp-scroll">
        <div className="cx-bot-grid">
          {visible.map(b => {
            const mine = b.ownerId === ME.id;
            return (
              <Card key={b.id} hoverable className="cx-bot-card" data-shot={'bot-' + b.id}>
                <div className="cx-bot-card-head">
                  <Avatar size={44} className="cx-bot-avatar">{b.emoji}</Avatar>
                  <div className="cx-bot-card-main">
                    <button type="button" className="cx-bot-card-name" onClick={() => startChatWith(b.id)}>
                      {b.name}
                      <Tag variant="filled" className="cx-bot-tag">机器人</Tag>
                    </button>
                    <div className="cx-bot-card-owner">{mine ? '我创建的' : `由 ${who(b.ownerId)?.nickname ?? '其他人'} 创建`}</div>
                  </div>
                </div>
                <p className="cx-bot-card-bio">{b.bio || '还没有介绍。'}</p>
                <div className="cx-bot-meta">
                  <Tag variant="filled" className="cx-mini-tag">{b.isPublic ? '所有人可用' : '仅自己可用'}</Tag>
                  <Tag variant="filled" className="cx-mini-tag">{b.replyAll ? '群里每条都回' : '被 @ 或引用时才回'}</Tag>
                </div>
                <div className="cx-bot-card-actions">
                  <Button icon={<MessageOutlined />} onClick={() => startChatWith(b.id)}>对话</Button>
                  {mine ? (
                    <Button icon={<EditOutlined />} onClick={() => app.set({ modal: { kind: 'botEdit', botId: b.id } })}>设置</Button>
                  ) : null}
                </div>
              </Card>
            );
          })}
          <button type="button" className="cx-bot-new" onClick={() => app.set({ modal: { kind: 'botNew' } })}>
            <PlusOutlined />
            <span>新建机器人</span>
          </button>
        </div>
      </div>
    </div>
  );
}
