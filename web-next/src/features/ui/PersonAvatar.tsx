import { Avatar } from 'antd';
import { who } from '../../mock/data';
import { BotAvatar } from './BotAvatar';

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/** 某个成员的小头像：机器人是它的插画形象，真人是昵称首字。 */
export function PersonAvatar({ id, size = 24 }: { id: string; size?: number }) {
  const w = who(id);
  if (!w) return <Avatar size={size} />;
  if (w.isBot) return <BotAvatar avatar={w.avatar ?? ''} size={size} />;
  return (
    <Avatar size={size} className="cx-user-avatar" style={{ backgroundColor: w.color }}>
      {w.nickname.slice(0, 1)}
    </Avatar>
  );
}

/** 最多拼四个成员。每个的位置和大小都按「几个」定，保证拼完还是一枚圆。 */
const TILES: Record<number, { at: [number, number]; scale: number }[]> = {
  1: [{ at: [0.5, 0.5], scale: 0.64 }],
  2: [
    { at: [0.3, 0.5], scale: 0.46 },
    { at: [0.7, 0.5], scale: 0.46 },
  ],
  3: [
    { at: [0.5, 0.29], scale: 0.4 },
    { at: [0.29, 0.67], scale: 0.4 },
    { at: [0.71, 0.67], scale: 0.4 },
  ],
  4: [
    { at: [0.3, 0.3], scale: 0.42 },
    { at: [0.7, 0.3], scale: 0.42 },
    { at: [0.3, 0.7], scale: 0.42 },
    { at: [0.7, 0.7], scale: 0.42 },
  ],
};

/**
 * 群聊的头像：一枚圆里拼着成员的小头像（像 Discord、Slack 的群头像）。
 * 成员里既有真人又有机器人时，一眼就能看出来这个群里有谁。
 */
export function RoomAvatar({ memberIds, size = 56 }: { memberIds?: string[]; size?: number }) {
  const shown = (memberIds ?? []).filter(id => who(id)).slice(0, 4);
  const tiles = TILES[shown.length] ?? TILES[1];
  return (
    <span className="cx-room-avatar" style={{ width: size, height: size }} aria-hidden>
      {tiles.map((t, i) => {
        const id = shown[i];
        if (!id) return null;
        const w = who(id);
        const d = Math.round(size * t.scale);
        const style = {
          width: d,
          height: d,
          left: Math.round(size * t.at[0] - d / 2),
          top: Math.round(size * t.at[1] - d / 2),
        };
        return (
          <span key={id} className={cls('cx-room-tile', i > 0 && 'has-ring')} style={style}>
            {w?.isBot ? (
              <BotAvatar avatar={w.avatar ?? ''} size={d} />
            ) : (
              <Avatar size={d} className="cx-user-avatar" style={{ backgroundColor: w?.color }}>
                {w?.nickname.slice(0, 1)}
              </Avatar>
            )}
          </span>
        );
      })}
    </span>
  );
}
