/**
 * 模型供应商：管理员在「个人设置」里添加的模型来源，和站点默认模型。后端在 provider.go。
 *
 * 密钥只往服务端送（添加、修改、拉模型、测试连接），界面里不留：抽屉一关，表单里的密钥就跟着没了。
 * 从服务端拿回来的只有末四位（keyHint）。地址和密钥不出服务端，管理员的管理接口除外。
 */

import { api } from '../../api/http';
import { app, sessionId } from './state';
import { refreshBots } from './bots';
import { toProvider, type ApiProviderAdmin } from './format';
import type { Provider } from '../types';

/** 添加、修改供应商时填的内容。apiKey 不传（修改时）= 沿用存着的那个；extraBody 是一行 JSON 文本（可空）。 */
export interface ProviderInput {
  name: string;
  baseUrl: string;
  apiKey?: string;
  shared: boolean;
  models: { id: string; alias: string }[];
  options: { concurrency: number; timeoutSec: number; extraBody: string };
}

export interface ProbeOK {
  ok: true;
  elapsedMs: number;
  modelCount: number;
}
export interface ProbeFail {
  ok: false;
  error: string;
  elapsedMs?: number;
}

/** 管理员拿到的全貌写进状态；名册也跟着对一遍（「模型」下拉、站点默认的名字都从这里来）。 */
function applyAdmin(d: ApiProviderAdmin) {
  app.set({
    providers: (d.providers ?? []).map(toProvider),
    providerDefault: d.default ? { providerId: d.default.provider_id, model: d.default.model } : null,
    builtinModel: d.builtin?.name ?? null,
    hasDefaultModel: !!d.has_default,
  });
  void refreshBots();
}

/** 取一次我能看到的供应商：管理员是全部（带管理信息），别人只有被共享的。取不到不影响聊天，下一处用到再取。 */
export async function refreshProviders(): Promise<void> {
  const my = sessionId();
  try {
    const d = await api<ApiProviderAdmin | { providers: Provider[] }>('/api/providers');
    if (my !== sessionId()) return;
    if ('has_default' in d) applyAdmin(d as ApiProviderAdmin);
    else app.set({ providers: (d.providers ?? []).map(toProvider) });
  } catch {
    // 网络不好：下一处用到的时候再取
  }
}

/**
 * 新建（不给 id）或者修改（给 id）。失败时抛出来，message 是后端给的那句。
 * 返回它的 id，和后端有没有顺手把它设成站点默认（站点还没有默认模型时的头一个供应商）。
 */
export async function saveProvider(input: ProviderInput, id?: string): Promise<{ id: string; autoDefault: boolean }> {
  const body: Record<string, unknown> = {
    name: input.name.trim(),
    base_url: input.baseUrl.trim(),
    shared: input.shared,
    models: input.models.map(m => ({ id: m.id.trim(), alias: m.alias.trim() })),
    options: {
      concurrency: input.options.concurrency,
      timeout_sec: input.options.timeoutSec,
      extra_body: extraBodyOf(input.options.extraBody),
    },
  };
  // 修改时密钥留空就不传：后端沿用存着的那个（接口地址改了它会拒，要重填）
  if (input.apiKey !== undefined) body.api_key = input.apiKey;
  const my = sessionId();
  const d = await api<ApiProviderAdmin & { auto_default?: boolean; saved_id?: string }>(id ? `/api/providers/${encodeURIComponent(id)}` : '/api/providers', {
    method: id ? 'PATCH' : 'POST',
    body,
  });
  if (my === sessionId()) applyAdmin(d);
  return { id: d.saved_id || id || '', autoDefault: !!d.auto_default };
}

/** 「额外请求参数」那一栏的文字变成请求体里的对象；空着就是不带。不是 JSON 对象时抛出来（message 是给人看的那句）。 */
export function extraBodyOf(text: string): Record<string, unknown> | null {
  const t = text.trim();
  if (!t) return null;
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch {
    throw new Error('额外请求参数不是合法的 JSON');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('额外请求参数必须是一个 JSON 对象');
  return v as Record<string, unknown>;
}

/** 删除供应商。自带它的机器人改用站点默认；它要是站点默认，靠默认的那些机器人之后就没有模型了（返回里写明）。 */
export async function deleteProvider(id: string): Promise<{ moved: number; wasDefault: boolean; defaultless: number }> {
  const my = sessionId();
  const d = await api<{ bots_moved?: number; was_default?: boolean; defaultless?: number; has_default?: boolean }>(
    `/api/providers/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  if (my === sessionId()) {
    app.set(s => ({ providers: s.providers.filter(p => p.id !== id), hasDefaultModel: !!d.has_default }));
    void refreshProviders();
    void refreshBots();
  }
  return { moved: d.bots_moved ?? 0, wasDefault: !!d.was_default, defaultless: d.defaultless ?? 0 };
}

/** 把某个供应商的某个模型设成站点默认；model 传 null 是取消（之后退回 llm.json 这个内置来源）。 */
export async function setDefaultModel(providerId: string, model: string | null): Promise<void> {
  const my = sessionId();
  const d = model
    ? await api<ApiProviderAdmin>('/api/providers/default', { method: 'PUT', body: { provider_id: providerId, model } })
    : await api<ApiProviderAdmin>('/api/providers/default', { method: 'DELETE' });
  if (my === sessionId()) applyAdmin(d);
}

/**
 * 让服务端带着密钥去请求 {接口地址}/models。回模型名的列表（去重、排序）。
 * 成没成都回 ok，失败原因在后端已经脱敏（对方回的报错原文里带着密钥的话，已经被换掉）。
 * 编辑已有的供应商而密钥留空时，后端用存着的那个——前提是接口地址没变。
 */
export async function fetchProviderModels(input: { baseUrl: string; apiKey?: string; id?: string }): Promise<{ ok: true; models: string[] } | ProbeFail> {
  const body: Record<string, unknown> = { base_url: input.baseUrl.trim(), id: input.id ?? '' };
  if (input.apiKey !== undefined) body.api_key = input.apiKey;
  const d = await api<{ ok: true; models: string[] } | ProbeFail>('/api/providers/fetch-models', { method: 'POST', body });
  return d.ok ? { ok: true, models: d.models ?? [] } : d;
}

/** 「测试连接」：拉得到模型列表就算通。回成功与否、耗时、模型数，或者脱敏后的原因。 */
export async function testProvider(input: { baseUrl: string; apiKey?: string; id?: string }): Promise<ProbeOK | ProbeFail> {
  const body: Record<string, unknown> = { base_url: input.baseUrl.trim(), id: input.id ?? '' };
  if (input.apiKey !== undefined) body.api_key = input.apiKey;
  // 接口的字段是 snake_case（elapsed_ms、model_count），界面这边用 camelCase
  const d = await api<{ ok: boolean; elapsed_ms?: number; model_count?: number; error?: string }>('/api/providers/test', { method: 'POST', body });
  if (d.ok) return { ok: true, elapsedMs: d.elapsed_ms ?? 0, modelCount: d.model_count ?? 0 };
  return { ok: false, error: d.error ?? '没有连上', elapsedMs: d.elapsed_ms };
}
