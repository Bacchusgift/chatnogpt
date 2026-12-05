/**
 * 生成机器人的预设形象：一组插画风格的头像，生成好放进项目（src/assets/avatars/）。
 *
 *   node scripts/avatars.mjs
 *
 * 形象本身来自开源的 DiceBear「Bottts」风格（机器人头像，设计 Pablo Stanley，个人和商业都可以免费使用；
 * 代码 MIT），用 npm 包 @dicebear/core + @dicebear/bottts 在本地生成，不连任何外部服务。
 * 这里在外面包一圈：圆形裁切、一组柔和的双色渐变当底，像一枚头像。
 * 固定种子，所以每次生成的结果都一样；改 PRESETS 就能增减或更换。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAvatar } from '@dicebear/core';
import * as bottts from '@dicebear/bottts';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, '..', 'src', 'assets', 'avatars');

/** 十二个预设：种子决定机器人长什么样，bg 是底色的两头（浅的在左上，深的在右下）。 */
const PRESETS = [
  { seed: 'tangpomo', bg: ['#ffd9b8', '#ff8f6b'] },
  { seed: 'nightowl', bg: ['#c9b8ff', '#7c6bff'] },
  { seed: 'pondfrog', bg: ['#c8f1d6', '#5cc98a'] },
  { seed: 'wizard', bg: ['#c7d8ff', '#5f7dff'] },
  { seed: 'lighthouse', bg: ['#ffe7a8', '#f0b64c'] },
  { seed: 'teapot', bg: ['#ffd0e0', '#ef7fab'] },
  { seed: 'harbor', bg: ['#c5ecf5', '#54b4d6'] },
  { seed: 'mechanic', bg: ['#e0d6c8', '#b39b7d'] },
  { seed: 'stargazer', bg: ['#d2c4ff', '#9a6bff'] },
  { seed: 'ricecake', bg: ['#e6f0c8', '#a3c25a'] },
  { seed: 'ferry', bg: ['#cfe0ff', '#7f95e8'] },
  { seed: 'ember', bg: ['#ffd2c2', '#e8734f'] },
];

/**
 * 机器人本体的颜色：四种很接近的蓝黑色，和界面的「面」是一个色系——本体压暗，靠底色的渐变、五官的亮色和造型区分彼此。
 * 试过浅色的本体（蓝、青、黄、粉）：缩小到二十几像素时和柔和的底色糊在一起，也和深色的界面不搭。
 * 颜色不带 #：DiceBear 自己会补上。带了的话写出来就是「##1b1c22」，是无效的颜色，浏览器当成黑色（第一版就是这样，碰巧也是深的）。
 */
const BASE_COLORS = ['1b1c22', '20222b', '1d2030', '23201c'];

/** 生成一枚头像的 SVG 文本。 */
function presetSvg({ seed, bg }) {
  const inner = createAvatar(bottts, {
    seed,
    baseColor: BASE_COLORS,
    backgroundColor: ['transparent'],
    // 迷彩纹太花，缩小到头像里像一团脏点；其余几种纹理（圆点、电路、划痕）保留
    texture: ['circuits', 'dirty01', 'dirty02', 'dots', 'grunge01', 'grunge02'],
  }).toString();
  // 只保留 <svg …>…</svg> 本体，去掉开头的 XML 声明之类（如果有）。
  // 机器人放大到占满中间：DiceBear 自己的图在 120 的方框里四周留白很多，按原样放进去，缩到 40 像素时就只剩一个小点
  const at = inner.indexOf('<svg');
  const robot = inner.slice(at).replace(/^<svg /, '<svg x="12" y="12" width="96" height="96" ');
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120">',
    '  <defs>',
    `    <linearGradient id="bg" x1="0" y1="0" x2="0.9" y2="1"><stop offset="0" stop-color="${bg[0]}"/><stop offset="1" stop-color="${bg[1]}"/></linearGradient>`,
    '    <radialGradient id="hi" cx="0.3" cy="0.18" r="0.75"><stop offset="0" stop-color="#fff" stop-opacity="0.38"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>',
    // 边缘压暗一点：浅色的圆放在深色界面上，有这一圈才看得出是个圆，不是一块色斑
    '    <radialGradient id="sh" cx="0.5" cy="0.45" r="0.6"><stop offset="0.74" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.22"/></radialGradient>',
    '    <clipPath id="c"><circle cx="60" cy="60" r="60"/></clipPath>',
    '  </defs>',
    '  <g clip-path="url(#c)">',
    '    <rect width="120" height="120" fill="url(#bg)"/>',
    '    <rect width="120" height="120" fill="url(#hi)"/>',
    `    ${robot}`,
    '    <rect width="120" height="120" fill="url(#sh)"/>',
    '  </g>',
    '</svg>',
    '',
  ].join('\n');
}

const idOf = i => 'bot-' + String(i + 1).padStart(2, '0');

fs.mkdirSync(outDir, { recursive: true });
let total = 0;
const lines = [
  '// 由 scripts/avatars.mjs 生成，不要手改；要增减或更换预设，改那个脚本里的 PRESETS 再跑一遍。',
  '// 形象来自开源的 DiceBear「Bottts」（设计 Pablo Stanley，个人和商业都可以免费使用；代码 MIT）。',
  '',
];
PRESETS.forEach((p, i) => {
  const id = idOf(i);
  const svg = presetSvg(p);
  fs.writeFileSync(path.join(outDir, id + '.svg'), svg);
  total += Buffer.byteLength(svg);
  lines.push(`import ${id.replace('-', '_')} from './${id}.svg';`);
});
lines.push(
  '',
  'export interface BotAvatar {',
  '  id: string;',
  '  src: string;',
  '  /** 形象的主色（底色深的那一头）。界面上跟着形象走的点缀用它，比如名片角落里那一团淡淡的光。 */',
  '  tint: string;',
  '}',
  '',
  '/** 机器人的预设形象。第一个是默认的。 */',
  'export const BOT_AVATARS: BotAvatar[] = [',
);
PRESETS.forEach((p, i) => {
  const id = idOf(i);
  lines.push(`  { id: '${id}', src: ${id.replace('-', '_')}, tint: '${p.bg[1]}' },`);
});
lines.push(
  '];',
  '',
  "export const DEFAULT_BOT_AVATAR = BOT_AVATARS[0].id;",
  '',
  'const findAvatar = (id: string) => BOT_AVATARS.find(a => a.id === id) ?? BOT_AVATARS[0];',
  '',
  'export const botAvatarSrc = (id: string) => findAvatar(id).src;',
  '',
  'export const botAvatarTint = (id: string) => findAvatar(id).tint;',
  '',
);

fs.writeFileSync(path.join(outDir, 'index.ts'), lines.join('\n'));

console.log(`生成了 ${PRESETS.length} 枚头像，放在 ${outDir}，合计 ${(total / 1024).toFixed(1)} KB`);
