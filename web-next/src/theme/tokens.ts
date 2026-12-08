import { theme } from 'antd';
import wallpaperUrl from '../assets/wallpaper-space.webp';
import type { XProvider } from '@ant-design/x';

/** 主题的类型：antd 的 ThemeConfig，再加上 Ant Design X 各组件的 token。 */
export type Theme = NonNullable<React.ComponentProps<typeof XProvider>['theme']>;

/**
 * ChatNoGPT 设计 token：方向 C「深空光晕」
 *
 * 原则：
 * - 蓝黑色的底分四层（画布 / 侧栏 / 面 / 浮层），每层明度差拉开；其余层次用白色透明度。
 * - 文字只用一种颜色，按透明度分四档。前三档在四层底上都不低于 4.5:1；第四档只给禁用和装饰。
 * - 强调色只跟「活的」东西走：自己的气泡、发送键、正在思考、未读、机器人的描边标签。
 * - 字号只有五档；圆角一种组件一种；间距走 4 / 8 的节奏；动效不超过 300ms。
 */

export type AccentId = 'electric' | 'violet';

/** 强调色。默认电蓝；紫色留在「强调色」切换入口里供比较。 */
export const ACCENTS: Record<
  AccentId,
  { label: string; color: string; note: string; bubbleBg: string; bubbleText: string; haloCore: string; haloEdge: string }
> = {
  electric: {
    label: '电蓝',
    color: '#5b8cff',
    note: '默认。清楚、利落，和蓝黑的底是一个色系',
    bubbleBg: '#1d3a86',
    bubbleText: '#dbe6ff',
    haloCore: '91, 140, 255',
    haloEdge: '139, 123, 255',
  },
  violet: {
    label: '紫',
    color: '#8b7bff',
    note: '备选。更柔和、更梦幻，光晕偏紫',
    bubbleBg: '#3a2f86',
    bubbleText: '#e4dfff',
    haloCore: '139, 123, 255',
    haloEdge: '91, 140, 255',
  },
};

/** 中性色：蓝黑，四层。 */
export const neutral = {
  /** 侧栏：最靠后的一层 */
  n0: '#14151b',
  /** 画布：对话区背景 */
  n1: '#0e0f14',
  /** 面：输入框、卡片 */
  n2: '#1b1c22',
  /** 浮层：下拉、弹窗、抽屉 */
  n3: '#262730',
  /** 分隔线：8% 白 */
  line: 'rgba(255,255,255,0.08)',
  /** 轮廓：14% 白 */
  lineStrong: 'rgba(255,255,255,0.14)',
  /** 顶部内高光：浮起的东西都带一道 */
  highlight: 'inset 0 1px 0 rgba(255,255,255,0.07)',
} as const;

/**
 * 文字：一种冷白，按透明度分四档。
 * 手册草案是 100 / 66 / 50 / 34。这里第二档 78%、第三档 62%：用 scripts/contrast.mjs 逐屏量过，
 * 62% 是「浮层底 + 一层悬停填充」这种最亮的底上还能保住 4.5:1 的下限（50% 只有 4.2 左右）。
 * 第四档（38%）对比度约 3.2:1，只用于禁用态和纯装饰，不承载要读的信息。
 */
export const ink = {
  t1: '#eceef2',
  t2: 'rgba(236,238,242,0.78)',
  t3: 'rgba(236,238,242,0.62)',
  t4: 'rgba(236,238,242,0.38)',
};

/** 字体栈：自带的 Inter 管西文和数字，思源黑体（Noto Sans SC）管中文，最后才轮到系统字体。 */
export const fontFamily =
  '"Inter Variable", "Noto Sans SC Variable", "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';

/** 字号五档：12 说明 / 14 界面正文 / 16 消息正文与弹窗标题 / 20 页面标题 / 28 问候语。 */
export const fontSize = { xs: 12, base: 14, lg: 16, xl: 20, hero: 28 } as const;

/** 间距：8 为主节奏，4 为半步。 */
export const space = { xxs: 4, xs: 8, sm: 12, base: 16, lg: 24, xl: 32 } as const;

/**
 * 圆角：一种组件一种。
 * 8 小标签和小方块；12 按钮、输入框、列表项、菜单容器；20 气泡、卡片、弹窗、抽屉；999 胶囊。
 * 输入框外壳单独用 24。
 */
export const radius = { sm: 8, base: 12, lg: 20, shell: 24, pill: 999 } as const;

function hexToRgba(hex: string, alpha: number) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** 两个十六进制颜色按比例混在一起。 */
function mix(from: string, to: string, ratio: number) {
  const pick = (hex: string, shift: number) => parseInt(hex.replace('#', '').slice(shift, shift + 2), 16);
  const ch = (shift: number) => Math.round(pick(from, shift) * (1 - ratio) + pick(to, shift) * ratio);
  return `#${[0, 2, 4].map(shift => ch(shift).toString(16).padStart(2, '0')).join('')}`;
}

/** 把 token 同步成 CSS 变量，给自写样式（布局、动效、光晕、玻璃）用。 */
export function applyCssVars(accent: AccentId) {
  const a = ACCENTS[accent] ?? ACCENTS.electric;
  const root = document.documentElement.style;
  root.setProperty('--cngp-n0', neutral.n0);
  root.setProperty('--cngp-n1', neutral.n1);
  root.setProperty('--cngp-n2', neutral.n2);
  root.setProperty('--cngp-n3', neutral.n3);
  root.setProperty('--cngp-line', neutral.line);
  root.setProperty('--cngp-line-strong', neutral.lineStrong);
  root.setProperty('--cngp-t1', ink.t1);
  root.setProperty('--cngp-t2', ink.t2);
  root.setProperty('--cngp-t3', ink.t3);
  root.setProperty('--cngp-t4', ink.t4);
  root.setProperty('--cngp-accent', a.color);
  root.setProperty('--cngp-accent-soft', hexToRgba(a.color, 0.14));
  root.setProperty('--cngp-accent-line', hexToRgba(a.color, 0.42));
  // 强调色的字（机器人的描边标签、链接）：比强调色本身亮 26% 的白。
  // 侧栏是盖在壁纸上的玻璃，比原来那块实色的面亮；强调色自己的字压在上面只有 3.8:1，提亮以后不低于 4.9:1
  root.setProperty('--cngp-accent-text', mix(a.color, '#ffffff', 0.26));
  root.setProperty('--cngp-bubble-bg', a.bubbleBg);
  root.setProperty('--cngp-bubble-text', a.bubbleText);
  // 壁纸的地址。Vite 对写在 CSS 变量里的 url() 改写不对，所以这里在 JS 里 import 这张图，再把地址写进变量
  root.setProperty('--cngp-wallpaper-src', `url("${wallpaperUrl}")`);
  // 光晕的两个颜色（只写 R, G, B，透明度在样式里给）
  root.setProperty('--cngp-halo-core', a.haloCore);
  root.setProperty('--cngp-halo-edge', a.haloEdge);
}

/** 生成 antd 主题（暗色算法 + token 定制）。组件不逐个硬改样式，差异都收敛在这里。 */
export function buildTheme(accent: AccentId): Theme {
  const a = ACCENTS[accent] ?? ACCENTS.electric;
  // 阴影三层，都是半透明的：光环、贴地、环境
  const ring = '0 0 0 1px rgba(255,255,255,0.10)';
  const ground = '0 1px 2px rgba(0,0,0,0.24)';
  const ambient = '0 24px 48px -12px rgba(0,0,0,0.60)';
  return {
    // antd 的暗色算法会自己把强调色调暗一档（电蓝会变成 #507adc），链接色和错误色也换成它默认的蓝和红。
    // 这里在它算完之后再改回来：强调色、链接、错误三组都用我们自己定的值，组件里的强调色和光晕、气泡是同一个颜色。
    algorithm: seed => {
      const dark = theme.darkAlgorithm(seed);
      const light = mix(a.color, '#ffffff', 0.12);
      const dark2 = mix(a.color, '#000000', 0.12);
      const link = mix(a.color, '#ffffff', 0.26);
      return {
        ...dark,
        colorPrimary: a.color,
        colorPrimaryHover: light,
        colorPrimaryActive: dark2,
        colorPrimaryBg: hexToRgba(a.color, 0.16),
        colorPrimaryBgHover: hexToRgba(a.color, 0.24),
        colorPrimaryBorder: hexToRgba(a.color, 0.42),
        colorPrimaryBorderHover: hexToRgba(a.color, 0.6),
        colorPrimaryText: a.color,
        colorPrimaryTextHover: light,
        colorPrimaryTextActive: dark2,
        colorInfo: a.color,
        colorInfoHover: light,
        colorInfoActive: dark2,
        // 链接色的字会落在光晕上（消息流末尾的「开启」），所以比强调色再亮一些；和描边标签里的字是同一个颜色
        colorLink: link,
        colorLinkHover: mix(a.color, '#ffffff', 0.4),
        colorLinkActive: link,
        colorError: '#f07178',
        colorErrorHover: '#f6a0a4',
        colorErrorActive: '#f07178',
        colorErrorBg: 'rgba(240, 113, 120, 0.16)',
        colorErrorBgHover: 'rgba(240, 113, 120, 0.24)',
        colorErrorBorder: 'rgba(240, 113, 120, 0.5)',
        colorErrorBorderHover: 'rgba(240, 113, 120, 0.66)',
        colorErrorText: '#f6a6a6',
        colorErrorTextHover: '#fbc3c3',
        colorErrorTextActive: '#f6a6a6',
      };
    },
    cssVar: { key: 'cngp' },
    hashed: false,
    token: {
      // 颜色
      colorPrimary: a.color,
      colorInfo: a.color,
      colorSuccess: '#5fcf97',
      colorWarning: '#e2b45c',
      colorError: '#f07178',
      colorBgBase: neutral.n2,
      colorBgLayout: neutral.n1,
      colorBgContainer: neutral.n2,
      colorBgElevated: neutral.n3,
      colorBgSpotlight: neutral.n3,
      colorBgContainerDisabled: neutral.n2,
      colorBorder: neutral.lineStrong,
      colorBorderSecondary: neutral.line,
      colorText: ink.t1,
      colorTextSecondary: ink.t2,
      colorTextTertiary: ink.t3,
      colorTextQuaternary: ink.t4,
      colorTextPlaceholder: ink.t3,
      colorFill: 'rgba(255,255,255,0.12)',
      colorFillSecondary: 'rgba(255,255,255,0.09)',
      colorFillTertiary: 'rgba(255,255,255,0.06)',
      colorFillQuaternary: 'rgba(255,255,255,0.04)',
      colorBgMask: 'rgba(3,4,9,0.62)',
      // 菜单、下拉里选中和悬停的底色：白色透明度，不用强调色
      controlItemBgActive: 'rgba(255,255,255,0.12)',
      controlItemBgActiveHover: 'rgba(255,255,255,0.18)',
      controlItemBgActiveDisabled: 'rgba(255,255,255,0.04)',

      // 字体与字号
      fontFamily,
      fontSize: fontSize.base,
      fontSizeSM: fontSize.xs,
      fontSizeLG: fontSize.lg,
      fontSizeXL: fontSize.xl,
      fontSizeHeading1: fontSize.hero,
      fontSizeHeading2: fontSize.hero,
      fontSizeHeading3: fontSize.hero,
      fontSizeHeading4: fontSize.xl,
      fontSizeHeading5: fontSize.lg,
      fontWeightStrong: 600,
      lineHeight: 1.6,
      lineHeightLG: 1.6,

      // 形状与尺寸
      borderRadius: radius.base,
      borderRadiusLG: radius.lg,
      borderRadiusSM: radius.sm,
      borderRadiusXS: 4,
      controlHeight: 36,
      controlHeightSM: 32,
      controlHeightLG: 44,
      padding: space.base,
      paddingSM: space.sm,
      paddingXS: space.xs,
      paddingXXS: space.xxs,
      margin: space.base,
      marginSM: space.sm,
      marginXS: space.xs,
      marginXXS: space.xxs,

      // 阴影与动效
      boxShadow: `${ring}, ${ground}, ${ambient}`,
      boxShadowSecondary: `${ring}, 0 2px 6px rgba(0,0,0,0.32), 0 12px 32px -8px rgba(0,0,0,0.56)`,
      boxShadowTertiary: ground,
      motionDurationFast: '0.12s',
      motionDurationMid: '0.18s',
      motionDurationSlow: '0.26s',
    },
    components: {
      // 按钮一律胶囊，全站同一种形状；主按钮是强调色底配深色字（对比度 6:1）
      Button: {
        borderRadius: radius.pill,
        primaryShadow: '0 0 0 0 transparent',
        defaultShadow: '0 0 0 0 transparent',
        dangerShadow: '0 0 0 0 transparent',
        paddingInline: 16,
        paddingInlineSM: 12,
        paddingInlineLG: 20,
        // v2.8.1 字号审查：small 按钮的字也是「可点击文字」，跟界面档走 14，不再用 12；
        // 行里放不下靠减内边距（paddingInlineSM 12）解决，不缩字号
        contentFontSizeSM: 14,
        primaryColor: '#0b1020',
        // 危险按钮同理：红底配深色字（白字在红底上只有 3.7:1）
        dangerColor: '#0b1020',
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
        paddingInline: 12,
      },
      Tooltip: {
        colorBgSpotlight: '#31323d',
        borderRadius: radius.sm,
      },
      Popover: {
        colorBgElevated: neutral.n3,
      },
      Card: {
        headerBg: 'transparent',
      },
      Select: {
        optionActiveBg: 'rgba(255,255,255,0.06)',
        optionSelectedBg: 'rgba(255,255,255,0.10)',
        optionSelectedColor: ink.t1,
      },
      Segmented: {
        trackBg: 'rgba(255,255,255,0.06)',
        itemColor: ink.t2,
        itemSelectedBg: 'rgba(255,255,255,0.14)',
        itemSelectedColor: ink.t1,
      },
      Tag: {
        defaultBg: 'rgba(255,255,255,0.06)',
        defaultColor: ink.t2,
        // v2.8.1 字号审查：antd Tag 默认带 -0.3px 字距，「私人/团队」这类中文标签不要；
        // antd 6 的 Tag 组件 token 里没有 letterSpacing 这一格，改在 app.css 的 .cx-*-tag 上清零
      },
      Divider: {
        colorSplit: neutral.line,
      },
      // 菜单和浮层：内边距 6、项高 36、图标 16
      Menu: {
        itemHeight: 36,
        itemPaddingInline: 10,
        itemMarginInline: 6,
        itemMarginBlock: 2,
        itemBorderRadius: radius.sm,
        iconSize: 16,
        groupTitleFontSize: fontSize.xs,
        groupTitleColor: ink.t3,
        activeBarBorderWidth: 0,
        itemSelectedBg: 'rgba(255,255,255,0.10)',
        itemSelectedColor: ink.t1,
        itemHoverColor: ink.t1,
      },
      Dropdown: {
        paddingBlock: 4,
      },
      // Ant Design X 的组件 token：发送键没内容时保持中性
      Sender: {
        colorBgActionsDisabled: 'rgba(255,255,255,0.08)',
        colorTextActionsDisabled: ink.t4,
        colorBorderInput: neutral.lineStrong,
      },
      Conversations: {
        controlHeightLG: 36,
      },
    },
  };
}
