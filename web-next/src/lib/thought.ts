/**
 * 「已思考 N 秒」记在这个浏览器里：刷新以后，历史消息上还能带着这一行，更像推理模型。
 * 只存消息 id 和秒数，不存内容；按账号分开存（和登录态、那几项设置一样放 localStorage）。
 */

const PREFIX = 'cngp_thought_';
/** 每段会话最多记这么多条，多了丢最早的 */
const PER_CONV = 300;
/** 最多记这么多段会话，多了丢最久没动过的 */
const MAX_CONVS = 60;

/** 会话 id → （消息 id → 秒数）。每段会话里后写的排在后面。 */
type ThoughtStore = Record<string, Record<string, number>>;

function read(meId: string): ThoughtStore {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(PREFIX + meId) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as ThoughtStore) : {};
  } catch {
    return {};
  }
}

function write(meId: string, store: ThoughtStore) {
  try {
    localStorage.setItem(PREFIX + meId, JSON.stringify(store));
  } catch {
    /* 写不进去（隐私模式、或者满了）：这次会话里照常用，刷新以后历史消息上就没有这一行了 */
  }
}

/** 记下一条消息「想了多久」。不到一秒的不记。 */
export function rememberThought(meId: string, convId: string, msgId: string, sec: number) {
  if (!meId || !convId || !msgId || !(sec >= 1)) return;
  const store = read(meId);
  const map = store[convId] ? { ...store[convId] } : {};
  delete store[convId]; // 重新放到最后：它是最久没动过的那一段的反面
  map[msgId] = Math.round(sec);
  for (const id of Object.keys(map).slice(0, Math.max(0, Object.keys(map).length - PER_CONV))) delete map[id];
  store[convId] = map;
  for (const id of Object.keys(store).slice(0, Math.max(0, Object.keys(store).length - MAX_CONVS))) delete store[id];
  write(meId, store);
}

/** 这个会话里记过的「已思考」：消息 id → 秒数。没有就是空对象。 */
export function thoughtsOf(meId: string, convId: string): Record<string, number> {
  const map = read(meId)[convId];
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
  const out: Record<string, number> = {};
  for (const [id, sec] of Object.entries(map)) {
    if (typeof sec === 'number' && sec >= 1) out[id] = sec;
  }
  return out;
}
