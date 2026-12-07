/**
 * 网络字体（woff2）：一条地址注册成一个字体族，返回族名给消息正文用。
 * 同一条地址只注册一次；地址基座收消息时验过（https 的 .woff2、不带用户信息），
 * 这里再守一道，认不出的地址返回空串（用界面自己的字体）。
 * 只登记 @font-face，不缓存任何正文内容（隐私边界见 plugins/README.md）。
 */
const cache = new Map<string, string>();

export function familyFor(url: string | undefined | null): string {
  if (!url) return '';
  const known = cache.get(url);
  if (known) return known;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password || !u.pathname.endsWith('.woff2')) return '';
  } catch {
    return '';
  }
  const family = 'cngp-font-' + cache.size;
  const style = document.createElement('style');
  style.textContent = `@font-face{font-family:"${family}";src:url("${url}") format("woff2");font-weight:400}`;
  document.head.appendChild(style);
  cache.set(url, family);
  return family;
}
