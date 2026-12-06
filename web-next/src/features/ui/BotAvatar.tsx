import { useEffect, useState, type CSSProperties } from 'react';
import { botAvatarSrc } from '../../assets/avatars';
import { useImageUrl } from '../../api/images';

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/** 头像是不是一张上传的图片（「image:图片id」），而不是预设形象里的一个。 */
const imageIdOf = (avatar: string) => (avatar.startsWith('image:') ? avatar.slice('image:'.length) : '');

/**
 * 机器人的头像：一枚插画形象，裁成圆形。
 * live 为真时（它正在思考或输出）外面有一圈呼吸的光环——「在场感」。
 * 尺寸随位置变：侧栏 56、顶栏 40、名册卡片 72、设置面板和名片 96、各个选择器里 16–28。
 * 不给 size 就跟着外面的框走（「选一个形象」里每一格多大它就多大）。
 *
 * 上传的图片（创建者在后端接口上传的）取回来要带登录头，所以走图片缓存换一个 blob: 地址；
 * 同一张图在名册、侧栏、模型菜单里只取一次。取不到就退回默认的插画。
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
  const imageId = imageIdOf(avatar);
  const url = useImageUrl(imageId);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setBroken(false);
  }, [imageId]);
  const src = imageId ? (broken ? botAvatarSrc('') : url ?? '') : botAvatarSrc(avatar);
  return (
    <span
      className={cls('cx-bot-avatar', live && 'is-live', muted && 'is-muted')}
      style={size ? { width: size, height: size, ...style } : style}
    >
      {src ? (
        <img
          src={src}
          alt=""
          width={size ? size * 2 : undefined}
          height={size ? size * 2 : undefined}
          draggable={false}
          onError={() => setBroken(true)}
        />
      ) : null}
    </span>
  );
}
