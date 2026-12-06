/**
 * 和后端打交道的底子：带登录头的请求。
 * 接口和旧界面（web/app.js）用的是同一套。
 */

import { prefs } from '../lib/settings';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** 登录状态失效了（接口回 401）。由登录那一层接手：清掉令牌、回到登录页。 */
let onExpired: (() => void) | null = null;
export const onAuthExpired = (fn: () => void) => {
  onExpired = fn;
};

export function authHeaders(): Record<string, string> {
  const token = prefs.token();
  return token ? { Authorization: 'Bearer ' + token } : {};
}

interface Options {
  method?: string;
  body?: unknown;
  /** 登录、注册这类还没登录时发的请求：401 只说明账号或密码不对，不代表登录失效 */
  anonymous?: boolean;
  /** 不弹「登录失效」、不抛成统一的错，交给调用方处理（比如取图片） */
  quiet401?: boolean;
}

/**
 * 发一个请求，返回解析好的 JSON。
 * 失败时抛 ApiError，message 就是后端给的那句人话（{error: "..."}）。
 */
export async function api<T = any>(path: string, opts: Options = {}): Promise<T> {
  const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
  const headers: Record<string, string> = opts.body !== undefined ? { 'Content-Type': 'application/json' } : {};
  if (!opts.anonymous) Object.assign(headers, authHeaders());
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  } catch {
    throw new ApiError(0, '网络连接不上，请检查后再试');
  }
  if (res.status === 401 && !opts.anonymous) {
    if (!opts.quiet401) onExpired?.();
    throw new ApiError(401, '登录状态已失效，请重新登录');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data?.error || `请求失败（${res.status}）`);
  return data as T;
}

export const errMsg = (e: unknown, fallback = '操作失败，请稍后再试') =>
  e instanceof Error && e.message ? e.message : fallback;
