/**
 * 思考伪装：最高档下别人看到的技术文稿（与 web/cover.go 同源，取前 8 条）。
 *
 * 界面一开始先用这 8 条，登录以后再从 /api/cover-lines 取站点配好的那一批
 * （自己往 cover.d/ 里放过的文稿也在里面）。同一条消息取哪一段只由它的 id 决定，
 * 所以换一批文稿之前，已经显示出来的密文不会变。
 */

export const COVER_LINES: string[] = [
  '先梳理请求从入口到存储层的完整调用链，再给各段标注超时预算。当前重试发生在两个层级，同一次故障可能被放大成多次下游调用；把重试收敛到边界层，并让幂等键贯穿整条链路，才能准确统计失败率。',
  '缓存失效不能只看平均命中率，还要看高峰时段的回源并发。对热点键增加短暂的请求合并，过期时间保留随机抖动；即使缓存不可用，也应限制回源数量，而不是把全部流量直接转交数据库。',
  '数据库索引的顺序要和实际查询条件一起验证。先用执行计划确认过滤字段的选择性，再观察排序和分页是否触发额外扫描；如果读路径变快却显著增加写入成本，应把索引调整与业务查询改造放在同一次评审里。',
  '消息发送可以允许网络层重复投递，但落库必须保证幂等。客户端生成请求标识，服务端在同一会话内做唯一性校验；重连后的补拉按消息标识去重，这样不会因为一次短暂断线在页面上出现两条相同的回复。',
  '异步任务进入队列之前，先定义积压上限和失败后的处理方式。无限排队只会把故障延迟到更晚的时间点；设置最大重试次数、指数退避和可查询的失败记录，排查时才能区分暂时超时与永久无效的数据。',
  '版本切换期间，新旧实例会同时读写同一批数据。字段变更先保证旧版能够忽略新增字段，再逐步切换读取路径；确认所有实例升级完成后才能清理兼容逻辑，否则一次紧急回滚就可能遇到无法解析的记录。',
  '性能分析先确定瓶颈所在的阶段，不要只依据总耗时判断。分别记录排队、序列化、网络往返和存储操作的时间；如果长尾主要出现在排队阶段，增加缓存未必有效，应先检查并发上限和工作线程的占用情况。',
  '接口鉴权要在查询具体资源之前完成，同时核对资源归属关系。对无权限与不存在的会话返回相同的外部响应，避免暴露内部标识是否有效；日志仍可保留不同的内部错误码，便于定位配置错误和异常请求。',
];

/** 服务端给的文稿池。空的或不合法的就不用，继续用内置的那 8 条。 */
export function setCoverLines(lines: unknown) {
  if (!Array.isArray(lines)) return;
  const clean = lines.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  if (clean.length) COVER_LINES.splice(0, COVER_LINES.length, ...clean);
}

function coverKeyHash(s: string) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h;
}

/** 按消息 id 确定性地取一段技术文稿：同一条消息在任何一次刷新下密文都一样。 */
export const coverTextFor = (key: string) => COVER_LINES[coverKeyHash(String(key)) % COVER_LINES.length];

/** 自己发的消息：密文按原文字符数截取，气泡的位置和大小保持不变。 */
export function ownCoverText(content: string) {
  const length = Array.from(content).length;
  if (!length) return '';
  const source = Array.from(coverTextFor(content) + coverTextFor(content + '-more'));
  return Array.from({ length }, (_, i) => source[i % source.length]).join('');
}
