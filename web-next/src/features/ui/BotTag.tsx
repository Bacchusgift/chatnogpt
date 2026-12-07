import { Tag, Tooltip } from 'antd';
import { app } from '../../store/app';
import { BOT_VISIBILITY, type Bot } from '../../store/types';

/**
 * 机器人旁边的可见范围小标签：「团队」和「私人」都是中性色的描边——
 * 它是在说明这个机器人谁能用，不是「活的」东西，强调色不往它身上落。
 * 名册、侧栏、对话顶栏、成员列表、模型菜单里都用它，样式只有这一处。
 *
 * 对话方（插件的，kind=speaker）不写可见范围，写插件给的中性文案（比如「阅读」）——
 * 它不是机器人功能里的一员，别让它看着像谁都能拉进群的机器人。
 */
export function BotTag({ bot, withTip = true }: { bot: Pick<Bot, 'isPublic'> & Partial<Pick<Bot, 'kind' | 'plugin' | 'id'>> | undefined; withTip?: boolean }) {
  const speakerText = app.use(s => {
    if (!bot || bot.kind !== 'speaker') return null;
    const known = bot.plugin ? s.plugins.find(p => p.name === bot.plugin) : undefined;
    if (known?.speakerTag) return known.speakerTag;
    // 目录里没有（插件被停用了之类）：用全量名册里那份资料兜底
    const full = bot.id ? s.bots.find(b => b.id === bot.id) : undefined;
    return s.plugins.find(p => p.name === full?.plugin)?.speakerTag || '插件';
  });
  if (!bot) return null;
  if (bot.kind === 'speaker') {
    const tag = <Tag variant="outlined" className="cx-bot-tag is-private">{speakerText}</Tag>;
    if (!withTip) return tag;
    return (
      <Tooltip title="来自插件的对象，只有你看得到。">
        <span className="cx-bot-tag-wrap">{tag}</span>
      </Tooltip>
    );
  }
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
