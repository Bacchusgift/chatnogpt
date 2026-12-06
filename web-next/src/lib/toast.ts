/**
 * 不在 React 组件里的代码（状态、网络请求）也要弹轻提示。
 * 界面最外层把 antd 的 message 接进来（见 App.tsx），这里只管转交。
 */

type Kind = 'info' | 'success' | 'error' | 'warning';

let push: ((kind: Kind, text: string) => void) | null = null;

export function bindToast(fn: (kind: Kind, text: string) => void) {
  push = fn;
}

function say(kind: Kind, text: unknown) {
  const message = text instanceof Error ? text.message : String(text ?? '');
  if (message) push?.(kind, message);
}

export const toast = {
  info: (text: unknown) => say('info', text),
  success: (text: unknown) => say('success', text),
  warning: (text: unknown) => say('warning', text),
  error: (text: unknown) => say('error', text),
};
