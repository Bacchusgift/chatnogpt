/**
 * 插件目录：按账号启停；启用着的插件，把它的脚本注进页面（门面在 compat/cngp.ts）。
 * 基座不认任何一个插件：脚本地址、群聊模式都从 /api/plugins 的目录里来，插件自己往 window.CNGP 上登记。
 * 要装浏览器扩展才能用的插件（Meta 里 browserOnly）：桌面端（html 上的 is-desktop 类）里
 * 目录不显示、脚本不注入——桌面端装不了扩展，插件和它提供的对话方一起藏起来（服务器上的数据不动）。
 */

import { api, errMsg } from '../../api/http';
import { toast } from '../../lib/toast';
import { app, sessionId, OK, FAIL } from './state';
import { bumpActions, cngpReady, emitPluginsLoaded, noteInjecting, noteLoaded } from '../../compat/cngp';
import { isDesktop } from '../../lib/desktop';
import type { ApiPlugin } from './format';
import type { Gate, PluginMeta } from '../types';

const toPlugin = (p: ApiPlugin): PluginMeta => ({
  name: p.name,
  title: p.title,
  icon: p.icon || '🧩',
  desc: p.desc,
  enabled: !!p.enabled,
  detail: (p.detail ?? [])
    .filter(x => x && (x.type === 'step' || x.type === 'note') && typeof x.text === 'string')
    .map(x => ({ type: x.type as 'step' | 'note', text: x.text })),
  modes: p.room_modes?.length ? p.room_modes.map(m => ({ id: m.id, label: m.label })) : undefined,
  script: p.script || undefined,
  download: p.download || undefined,
  action: p.action?.label ? { label: p.action.label } : undefined,
  speakerTag: p.speaker_tag || undefined,
  browserOnly: !!p.browser_only || undefined,
});

export async function loadPlugins(): Promise<void> {
  const my = sessionId();
  try {
    const d = await api<{ plugins: ApiPlugin[] }>('/api/plugins');
    if (my !== sessionId()) return;
    app.set({
      plugins: (d.plugins ?? [])
        .filter(p => !(isDesktop() && p.browser_only))
        .map(toPlugin),
    });
    await loadPluginScripts();
  } catch {
    // 目录取不到不影响聊天
  }
}

/** 已经注进页面的脚本 */
const injected = new Set<string>();

/**
 * 把启用着的插件的脚本注进页面（没注过的才注）。一个注完再注下一个，顺序照目录来。
 * 要浏览器扩展的插件在桌面端已经从目录里滤掉了（loadPlugins），走到这里的都该注入。
 * 都注完以后告诉插件「脚本都到齐了」：已经开着会话的话再补发一次「会话打开」，它们这才开始干活。
 */
export async function loadPluginScripts(): Promise<void> {
  const my = sessionId();
  await cngpReady;
  for (const p of app.get().plugins) {
    if (!p.enabled || !p.script || injected.has(p.name)) continue;
    injected.add(p.name);
    noteInjecting(p.name);
    try {
      await new Promise<void>(resolve => {
        const s = document.createElement('script');
        s.src = p.script as string;
        s.onload = () => resolve();
        s.onerror = () => resolve();
        document.head.appendChild(s);
      });
      noteLoaded(p.name);
    } catch (e) {
      console.warn('[CNGP] 插件脚本没有注进来：' + p.name, e);
    }
    noteInjecting(null);
    if (my !== sessionId()) return;
  }
  bumpActions();
  emitPluginsLoaded();
}

export async function togglePlugin(name: string): Promise<Gate> {
  const plugin = app.get().plugins.find(p => p.name === name);
  if (!plugin) return FAIL('');
  try {
    await api('/api/plugins', { body: { action: plugin.enabled ? 'disable' : 'enable', name } });
    // 目录变了再取一次：脚本地址只有启用着才给
    app.set(s => ({ plugins: s.plugins.map(p => (p.name === name ? { ...p, enabled: !p.enabled } : p)) }));
    if (!plugin.enabled) {
      await loadPlugins();
      toast.info(`${plugin.title} 已启用`);
    } else {
      // 和旧版一致：脚本已经注进页面的，刷新以后才完全停掉
      toast.info(`${plugin.title} 已停用，刷新页面后完全生效`);
    }
    return OK;
  } catch (e) {
    toast.error(errMsg(e));
    return FAIL(errMsg(e));
  }
}
