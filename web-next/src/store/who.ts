/**
 * 「这个人是谁」：界面上凡是画头像、写名字的地方都从这里问。
 *
 * 正式界面从状态里的名单（store/real 维护：模型列表、机器人、群成员、搜到的人）查；
 * 设计稿加载时把自己的假名单交进来（见 store/demo/app.ts），之后就一直用它。
 */

import type { Person } from './types';

let lookup: ((id: string) => Person | null) | null = null;

export function bindDirectory(fn: (id: string) => Person | null) {
  lookup = fn;
}

export function who(id: string): Person | null {
  return lookup ? lookup(id) : null;
}
