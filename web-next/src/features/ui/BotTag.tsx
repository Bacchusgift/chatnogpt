import { Tag, Tooltip } from 'antd';
import { BOT_VISIBILITY, type Bot } from '../../store/types';

/**
 * 机器人旁边的可见范围小标签：「团队」和「私人」都是中性色的描边——
 * 它是在说明这个机器人谁能用，不是「活的」东西，强调色不往它身上落。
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
