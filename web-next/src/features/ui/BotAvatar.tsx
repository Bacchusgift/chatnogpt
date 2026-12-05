import type { CSSProperties } from 'react';
import { botAvatarSrc } from '../../assets/avatars';

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/**
 * 机器人的头像：一枚插画形象，裁成圆形。
 * live 为真时（它正在思考或输出）外面有一圈呼吸的光环——「在场感」。
 * 尺寸随位置变：侧栏 56、顶栏 40、名册卡片 72、设置面板和名片 96、各个选择器里 16–28。
 * 不给 size 就跟着外面的框走（「选一个形象」里每一格多大它就多大）。
 */
export function BotAvatar({
  avatar, size, live = false, style, muted = false,
}: {
  avatar: string;
  /** 像素。不给就撑满外面的框 */
  size?: number;
  live?: boolean;
  style?: CSSProperties;
  /** 已删除的机器人：变灰 */
  muted?: boolean;
}) {
  return (
    <span
      className={cls('cx-bot-avatar', live && 'is-live', muted && 'is-muted')}
      style={size ? { width: size, height: size, ...style } : style}
    >
      <img src={botAvatarSrc(avatar)} alt="" width={size ? size * 2 : undefined} height={size ? size * 2 : undefined} draggable={false} />
    </span>
  );
}
