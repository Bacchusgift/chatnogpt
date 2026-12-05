import { Tag, Tooltip } from 'antd';
import { BOT_VISIBILITY, type Bot } from '../../mock/data';

/**
 * 机器人旁边的可见范围小标签：「团队」是强调色，「私人」是中性色。
 * 名册、侧栏、对话顶栏、成员列表、模型菜单里都用它，样式只有这一处。
 */
export function BotTag({ bot, withTip = true }: { bot: Pick<Bot, 'isPublic'> | undefined; withTip?: boolean }) {
  if (!bot) return null;
  const team = bot.isPublic;
  const tag = (
    <Tag variant="outlined" className={team ? 'cx-bot-tag is-team' : 'cx-bot-tag is-private'}>
      {team ? BOT_VISIBILITY.team.label : BOT_VISIBILITY.private.label}
    </Tag>
  );
  if (!withTip) return tag;
  return (
    <Tooltip title={team ? BOT_VISIBILITY.team.desc : BOT_VISIBILITY.private.desc}>
      <span className="cx-bot-tag-wrap">{tag}</span>
    </Tooltip>
  );
}
