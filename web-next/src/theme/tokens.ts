import { theme } from 'antd';
import type { XProvider } from '@ant-design/x';

/** 主题的类型：antd 的 ThemeConfig，再加上 Ant Design X 各组件的 token。 */
export type Theme = NonNullable<React.ComponentProps<typeof XProvider>['theme']>;

/**
 * ChatNoGPT 设计 token
 *
 * 原则：
 * - 中性色分三级（背景 / 侧栏 / 浮层），越靠上越亮；其余全部用透明度做层次。
 * - 强调色只跟「活的」东西走：发送键、正在思考、未读、机器人标识。静态元素一律中性色。
 * - 所有数值走 4 / 8 的节奏；圆角只有 6 / 10 / 16 / 20 四档加胶囊。
 */

export type AccentId = 'amber' | 'jade' | 'moon';

/** 强调色候选。默认琥珀，最终由项目所有者拍板。 */
export const ACCENTS: Record<AccentId, { label: string; color: string; note: string }> = {
  amber: { label: '琥珀', color: '#e3a55f', note: '暖、有人情味，延续旧版橙色按钮的记忆' },
  jade: { label: '青玉', color: '#45cba0', note: '呼应旧版头像绿和透视圆孔的薄荷色' },
  moon: { label: '月白', color: '#e9e8e2', note: '近乎无彩色，最克制，也最像通用 AI 产品' },
};

/** 中性色：带一点暖的炭黑。 */
export const neutral = {
  /** 侧栏：最靠后的一层 */
  n0: '#0b0b0a',
  /** 对话区背景 */
  n1: '#121211',
  /** 面：输入框、自己的气泡、卡片 */
  n2: '#191918',
  /** 浮层：下拉、弹窗、抽屉、气泡菜单 */
  n3: '#20201f',
  /** 浮层里的嵌套面：弹窗里的输入框、列表悬停 */
  n4: '#272726',
  /** 细描边 */
  line: 'rgba(255,255,255,0.07)',
  /** 需要读得出轮廓的描边 */
  lineStrong: 'rgba(255,255,255,0.13)',
};

/** 文字：暖白，按透明度分四级。 */
export const ink = {
  t1: '#f1f0ea',
  t2: 'rgba(241,240,234,0.66)',
  t3: 'rgba(241,240,234,0.46)',
  t4: 'rgba(241,240,234,0.30)',
};

/** 系统中文黑体栈：拉丁字母用各平台系统字体，中文落到苹方 / 雅黑，表情用系统彩色表情字体。 */
export const fontFamily =
  'system-ui, -apple-system, "Segoe UI", "PingFang SC", "HarmonyOS Sans SC", "MiSans", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", "Helvetica Neue", Arial, "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';

/** 字号层级：12 说明 / 13 次要 / 14 界面正文 / 16 消息正文与弹窗标题 / 20 页面标题 / 28 欢迎语。 */
export const fontSize = { xs: 12, sm: 13, base: 14, lg: 16, xl: 20, hero: 28 } as const;

/** 间距：8 为主节奏，4 为半步。 */
export const space = { xxs: 4, xs: 8, sm: 12, base: 16, lg: 24, xl: 32 } as const;

/** 圆角档位。 */
export const radius = { sm: 6, base: 10, lg: 16, xl: 20 } as const;

function hexToRgba(hex: string, alpha: number) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** 把 token 同步成 CSS 变量，给少量自写样式（动画、布局）用。 */
export function applyCssVars(accent: string) {
  const root = document.documentElement.style;
  root.setProperty('--cngp-n0', neutral.n0);
  root.setProperty('--cngp-n1', neutral.n1);
  root.setProperty('--cngp-n2', neutral.n2);
  root.setProperty('--cngp-n3', neutral.n3);
  root.setProperty('--cngp-n4', neutral.n4);
  root.setProperty('--cngp-line', neutral.line);
  root.setProperty('--cngp-line-strong', neutral.lineStrong);
  root.setProperty('--cngp-t1', ink.t1);
  root.setProperty('--cngp-t2', ink.t2);
  root.setProperty('--cngp-t3', ink.t3);
  root.setProperty('--cngp-t4', ink.t4);
  root.setProperty('--cngp-accent', accent);
  root.setProperty('--cngp-accent-soft', hexToRgba(accent, 0.14));
  root.setProperty('--cngp-accent-line', hexToRgba(accent, 0.38));
}

/** 生成 antd 主题（暗色算法 + token 定制）。组件不逐个硬改样式，差异都收敛在这里。 */
export function buildTheme(accent: string): Theme {
  const shadow =
    '0 12px 32px rgba(0,0,0,0.42), 0 2px 8px rgba(0,0,0,0.28), 0 0 0 1px rgba(255,255,255,0.05)';
  return {
    algorithm: [theme.darkAlgorithm],
    cssVar: { key: 'cngp' },
    hashed: false,
    token: {
      // 颜色
      colorPrimary: accent,
      colorInfo: accent,
      colorSuccess: '#5fcf97',
      colorWarning: '#dfb35c',
      colorError: '#e8696f',
      colorBgBase: neutral.n2,
      colorBgLayout: neutral.n1,
      colorBgContainer: neutral.n2,
      colorBgElevated: neutral.n3,
      colorBgSpotlight: neutral.n4,
      colorBgContainerDisabled: neutral.n2,
      colorBorder: neutral.lineStrong,
      colorBorderSecondary: neutral.line,
      colorText: ink.t1,
      colorTextSecondary: ink.t2,
      colorTextTertiary: ink.t3,
      colorTextQuaternary: ink.t4,
      colorTextPlaceholder: 'rgba(241,240,234,0.32)',
      colorFill: 'rgba(255,255,255,0.14)',
      colorFillSecondary: 'rgba(255,255,255,0.10)',
      colorFillTertiary: 'rgba(255,255,255,0.07)',
      colorFillQuaternary: 'rgba(255,255,255,0.05)',
      colorBgMask: 'rgba(8,8,7,0.62)',

      // 字体
      fontFamily,
      fontSize: fontSize.base,
      fontSizeSM: fontSize.sm,
      fontSizeLG: fontSize.lg,
      fontSizeXL: fontSize.xl,
      fontSizeHeading3: fontSize.hero,
      fontSizeHeading4: fontSize.xl,
      fontSizeHeading5: fontSize.lg,
      lineHeight: 1.6,

      // 形状与尺寸
      borderRadius: radius.base,
      borderRadiusLG: radius.lg,
      borderRadiusSM: radius.sm,
      borderRadiusXS: 4,
      controlHeight: 36,
      controlHeightSM: 28,
      controlHeightLG: 40,
      padding: space.base,
      paddingSM: space.sm,
      paddingXS: space.xs,
      paddingXXS: space.xxs,
      margin: space.base,
      marginSM: space.sm,
      marginXS: space.xs,
      marginXXS: space.xxs,

      // 阴影与动效
      boxShadow: shadow,
      boxShadowSecondary: '0 16px 44px rgba(0,0,0,0.52), 0 0 0 1px rgba(255,255,255,0.06)',
      boxShadowTertiary: '0 1px 2px rgba(0,0,0,0.28), 0 6px 20px rgba(0,0,0,0.22)',
      motionDurationFast: '0.12s',
      motionDurationMid: '0.18s',
      motionDurationSlow: '0.24s',
    },
    components: {
      Button: {
        primaryShadow: '0 0 0 0 transparent',
        defaultShadow: '0 0 0 0 transparent',
        dangerShadow: '0 0 0 0 transparent',
        paddingInline: 14,
        paddingInlineSM: 10,
        contentFontSizeSM: fontSize.sm,
      },
      Modal: {
        titleFontSize: fontSize.lg,
        titleLineHeight: 1.5,
        contentBg: neutral.n3,
        headerBg: neutral.n3,
        footerBg: 'transparent',
      },
      Drawer: {
        colorBgElevated: neutral.n3,
      },
      Input: {
        activeBg: neutral.n2,
        hoverBg: neutral.n2,
        paddingInline: 12,
      },
      Tooltip: {
        colorBgSpotlight: '#2c2c2a',
        borderRadius: 8,
      },
      Card: {
        colorBgContainer: neutral.n2,
        headerBg: 'transparent',
      },
      Select: {
        optionActiveBg: 'rgba(255,255,255,0.06)',
        optionSelectedBg: 'rgba(255,255,255,0.08)',
        optionSelectedColor: ink.t1,
      },
      Segmented: {
        trackBg: neutral.n1,
        itemColor: ink.t2,
        itemSelectedBg: neutral.n3,
        itemSelectedColor: ink.t1,
      },
      Tag: {
        defaultBg: 'rgba(255,255,255,0.06)',
        defaultColor: ink.t2,
      },
      Divider: {
        colorSplit: neutral.line,
      },
      // Ant Design X 的组件 token：发送键没内容时保持中性，不要半透明的强调色
      Sender: {
        colorBgActionsDisabled: 'rgba(255,255,255,0.08)',
        colorTextActionsDisabled: 'rgba(241,240,234,0.32)',
        colorBorderInput: neutral.lineStrong,
      },
      Conversations: {
        controlHeightLG: 36,
      },
    },
  };
}
