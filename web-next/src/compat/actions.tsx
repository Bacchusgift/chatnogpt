/**
 * 插件登记的按钮怎么并进操作条（CNGP.actions.register 的 placement：append / replace:<能力> / hide:<能力>）。
 *
 * 规则照旧版的 applyActionSpecs：按登记的先后来；match(ctx) 不成立的不画；
 * replace:换掉基座里那个能力的按钮；hide:拿掉；append:接在最后。后登记的又去换同一个能力时在控制台告警。
 * 插件按钮点下去出的错变成一条提示，不让它把整条操作条弄坏。
 *
 * 旧版操作条有六个按钮（复制、刷新、赞、踩、回复、表情），新界面把赞和踩并成了一个。
 * 插件要换掉「赞」或「踩」（海龟汤就是这样）：第一个换掉那个合并的按钮，第二个跟在它后面——
 * 画出来的顺序和旧版一样。
 */

import type { ComponentProps } from 'react';
import type { Actions } from '@ant-design/x';
import { toast } from '../lib/toast';
import { actionSpecs, emit, type ActionSpec } from './cngp';

export type ActionItem = ComponentProps<typeof Actions>['items'][number];

/** 旧版的能力 id → 新界面操作条里对应的那个按钮 */
const BASE_KEY: Record<string, string> = {
  copy: 'copy',
  refresh: 'refresh',
  'vote-up': 'feedback',
  'vote-down': 'feedback',
  reply: 'reply',
  react: 'react',
};

const iconOf = (spec: ActionSpec) => (
  // 图标是插件给的 SVG 字符串（和旧版一样直接当 HTML 放进去）。插件给的类名原样挂上（海龟汤靠 thumb-down 把大拇指倒过来）。
  // 读屏软件念的是 title，和旧版按钮上的 aria-label 一样
  <span
    role={spec.title ? 'img' : undefined}
    aria-label={spec.title || undefined}
    className={cls('cx-svg-icon cx-plug-icon', spec.className)}
    dangerouslySetInnerHTML={{ __html: spec.icon ?? '' }}
  />
);

const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/** 把登记的按钮并进 base（基座自己的那一排），返回新的一排。 */
export function applyPluginActions(base: ActionItem[], ctx: Record<string, unknown>): ActionItem[] {
  const specs = actionSpecs();
  if (!specs.length) return base;
  const out = base.slice();
  const at = (key: string) => out.findIndex(it => it.key === key);
  /** 基座的哪个按钮已经被哪个插件按钮换掉了，或者被拿掉了（值是空串） */
  const taken = new Map<string, string>();
  for (const spec of specs) {
    try {
      if (spec.match && !spec.match(ctx)) continue;
      const key = 'plug:' + spec.id;
      const item: ActionItem = {
        key,
        icon: iconOf(spec),
        label: spec.title ?? '',
        onItemClick: () => {
          try {
            spec.onClick?.(ctx);
          } catch (e) {
            toast.error(e instanceof Error && e.message ? e.message : String(e));
          }
        },
      };
      const placement = spec.placement || 'append';
      if (placement === 'append') {
        out.push(item);
      } else if (placement.startsWith('replace:')) {
        const baseKey = BASE_KEY[placement.slice(8)] ?? placement.slice(8);
        const mine = taken.get(baseKey);
        if (mine === '') continue; // 这个按钮已经被别的插件拿掉了，没地方换
        if (mine) {
          // 同一个基座按钮又被换一次：跟在上一个插件按钮后面（旧版「赞」「踩」是两个按钮，所以那边是并排两个）
          console.warn('[CNGP] 按钮 ' + placement.slice(8) + ' 已被其他插件覆盖：' + spec.id);
          const after = at(mine);
          if (after < 0) continue;
          out.splice(after + 1, 0, item);
        } else {
          const i = at(baseKey);
          if (i < 0) continue;
          out.splice(i, 1, item);
          taken.set(baseKey, key);
        }
      } else if (placement.startsWith('hide:')) {
        const baseKey = BASE_KEY[placement.slice(5)] ?? placement.slice(5);
        const mine = taken.get(baseKey);
        const i = mine ? at(mine) : at(baseKey);
        if (i >= 0) out.splice(i, 1);
        taken.set(baseKey, '');
      }
    } catch (e) {
      console.warn('[CNGP] 按钮注册应用失败', spec?.id, e);
    }
  }
  return out;
}

/** 操作条渲染时给插件看的上下文（和旧版 addAIActions 里的那个 ctx 同形）。 */
export function actionContextOf(conv: unknown, msg: { id: string; nickname: string; text: string }): Record<string, unknown> {
  return { conv, msgId: msg.id, nickname: msg.nickname, content: msg.text, isOwn: false };
}

/**
 * 操作条上留给插件的一小块地方（cngp:message-actions 事件，别人消息的操作条画完时发一次）。
 * 插件往这里追加的节点 React 不碰。现在的五个插件都不走这条路，留着是为了和旧版的契约一致。
 */
export function PluginActionSlot({ content }: { content: string }) {
  return (
    <span
      className="msg-actions-plugin"
      ref={el => {
        if (!el || el.dataset.sent) return;
        el.dataset.sent = '1';
        emit('message-actions', { row: el.closest('.cx-msg'), actions: el, content });
      }}
    />
  );
}
