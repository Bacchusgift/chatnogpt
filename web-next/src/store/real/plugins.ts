/**
 * 插件目录：按账号启停。插件的脚本和它们的面板是「插件」那一步的事，这里只接目录和开关。
 */

import { api, errMsg } from '../../api/http';
import { toast } from '../../lib/toast';
import { app, sessionId, OK, FAIL } from './state';
import type { ApiPlugin } from './format';
import type { Gate, PluginMeta } from '../types';

export async function loadPlugins(): Promise<void> {
  const my = sessionId();
  try {
    const d = await api<{ plugins: ApiPlugin[] }>('/api/plugins');
    if (my !== sessionId()) return;
    app.set({
      plugins: (d.plugins ?? []).map((p): PluginMeta => ({
        name: p.name,
        title: p.title,
        icon: p.icon || '🧩',
        desc: p.desc,
        enabled: !!p.enabled,
        detail: (p.detail ?? [])
          .filter(x => x && (x.type === 'step' || x.type === 'note') && typeof x.text === 'string')
          .map(x => ({ type: x.type as 'step' | 'note', text: x.text })),
        modes: p.room_modes?.length ? p.room_modes.map(m => ({ id: m.id, label: m.label })) : undefined,
      })),
    });
  } catch {
    // 目录取不到不影响聊天
  }
}

export async function togglePlugin(name: string): Promise<Gate> {
  const plugin = app.get().plugins.find(p => p.name === name);
  if (!plugin) return FAIL('');
  try {
    await api('/api/plugins', { body: { action: plugin.enabled ? 'disable' : 'enable', name } });
    app.set(s => ({ plugins: s.plugins.map(p => (p.name === name ? { ...p, enabled: !p.enabled } : p)) }));
    return OK;
  } catch (e) {
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}
