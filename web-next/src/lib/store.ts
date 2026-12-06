import { useSyncExternalStore } from 'react';

/**
 * 极简的全局状态：一个对象 + 订阅。
 * 组件用 useApp(s => s.xxx) 只订阅自己关心的那一格；
 * 选择器要返回稳定的引用（直接取 state 里的字段），派生数据请在组件里 useMemo。
 */
export function createStore<T extends object>(initial: T) {
  let state = initial;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const set = (patch: Partial<T> | ((s: T) => Partial<T>)) => {
    const next = typeof patch === 'function' ? (patch as (s: T) => Partial<T>)(state) : patch;
    let changed = false;
    for (const key of Object.keys(next) as (keyof T)[]) {
      if (!Object.is(next[key], state[key])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    state = { ...state, ...next };
    listeners.forEach(l => l());
  };
  const use = <U,>(selector: (s: T) => U): U =>
    useSyncExternalStore(
      subscribe,
      () => selector(state),
      () => selector(state),
    );
  return { get: () => state, set, subscribe, use };
}
