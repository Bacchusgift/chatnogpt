import { Avatar } from 'antd';
import { who } from '../../mock/data';

/** 某个成员的小头像：机器人用 emoji，真人用昵称首字。 */
export function PersonAvatar({ id, size = 24 }: { id: string; size?: number }) {
  const w = who(id);
  if (!w) return <Avatar size={size} />;
  if (w.isBot) {
    return (
      <Avatar size={size} className="cx-bot-avatar">
        {w.emoji}
      </Avatar>
    );
  }
  return (
    <Avatar size={size} className="cx-user-avatar" style={{ backgroundColor: w.color }}>
      {w.nickname.slice(0, 1)}
    </Avatar>
  );
}
