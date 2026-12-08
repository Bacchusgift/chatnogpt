/**
 * 后台和后端打交道的一层：同一个登录接口拿令牌，令牌放在 localStorage，
 * 请求带 Authorization 头。不是管理员的账号在登录时就被拦下。
 */

const TOKEN_KEY = 'cngp-admin-token';

export const token = () => localStorage.getItem(TOKEN_KEY) ?? '';
export const setToken = (t: string) => {
  if (t) localStorage.setItem(TOKEN_KEY, t);
  else localStorage.removeItem(TOKEN_KEY);
};

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; form?: FormData } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (token()) headers.Authorization = 'Bearer ' + token();
  let body: BodyInit | undefined;
  if (opts.form) {
    body = opts.form;
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const resp = await fetch(path, { method: opts.method ?? (body !== undefined ? 'POST' : 'GET'), headers, body });
  const text = await resp.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON（比如 zip）就不解析 */
  }
  if (!resp.ok) {
    const msg = (data as { error?: string } | null)?.error ?? `请求失败（${resp.status}）`;
    if (resp.status === 401) {
      setToken('');
      location.hash = '#/login';
    }
    throw new ApiError(resp.status, msg);
  }
  return data as T;
}

/** 取二进制（素材图、导出的 zip）：带登录头，回 Blob。 */
export async function apiRaw(path: string): Promise<Blob> {
  const headers: Record<string, string> = {};
  if (token()) headers.Authorization = 'Bearer ' + token();
  const resp = await fetch(path, { headers });
  if (!resp.ok) {
    if (resp.status === 401) {
      setToken('');
      location.hash = '#/login';
    }
    throw new ApiError(resp.status, `请求失败（${resp.status}）`);
  }
  return resp.blob();
}

// ---- 后台接口的形状（和 admin.go 一一对应）----

export interface Overview {
  accounts: number;
  bots: number;
  messages_today: number;
  active_today: number;
  plugin_plays: { name: string; title: string; plays: number }[];
  version: string;
  started_at: number;
}

export interface AdminUser {
  id: string;
  username: string;
  nickname: string;
  created_at: number;
  last_seen_at?: number;
  is_admin?: boolean;
  banned_at?: number;
  deactivated_at?: number;
}

export interface SettingItem {
  key: string;
  label: string;
  type: 'switch' | 'number' | 'text' | 'textarea' | 'select';
  default?: unknown;
  options?: { value: string; label: string }[];
  desc?: string;
}

export interface AssetSlot {
  key: string;
  label: string;
  kind: string;
  max?: number;
  desc?: string;
  count: number;
}

export interface AdminPlugin {
  name: string;
  title: string;
  desc: string;
  icon?: string;
  enabled: boolean;
  plays_today: number;
  settings: SettingItem[];
  values: Record<string, unknown>;
  asset_slots: AssetSlot[];
}

export interface Asset {
  id: string;
  plugin: string;
  slot: string;
  ext: string;
  file: string;
  note?: string;
  source?: string;
  size: number;
  sort: number;
  created_by?: string;
  created_at: number;
}

export interface SiteSettings {
  register_open: boolean;
  announcement: { on: boolean; text: string };
}

export interface AdminOp {
  id: number;
  admin_name: string;
  action: string;
  target?: string;
  detail?: string;
  ok: boolean;
  created_at: number;
}
