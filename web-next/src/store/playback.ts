/**
 * 伪装播放队列：别人（或机器人）发来的消息不直接出现，而是排队播放——
 * 「思考中 · Ns」→「已思考 N 秒」→ 逐字打字机。同一时刻只播放一条。
 *
 * 对应原 app.js 的 enqueueAI / pumpQueue / animateAI / showTyping / hideTyping。
 * 这里只是假数据的演示；真实迁移时把 playIncoming 接到 WebSocket 的 msg / typing 事件上即可。
 */

import { who, type ImageRef } from '../mock/data';
import { app, finishTyping, newId, tick, type AppState, type Thinking } from './app';

interface Queued {
  convId: string;
  senderId: string;
  text: string;
  image?: ImageRef;
  replyTo?: string;
  gen: number;
}

let queue: Queued[] = [];
let animating = false;
let gen = 0;
let timer: number | undefined;

export const defaultTypingRate = () => ({ step: 1, interval: 26 });

/** 打字机的节奏：长消息每次多吐几个字，总步数封顶，再长的消息也不会让人干等。 */
export function typingRateFor(text: string) {
  const override = app.get().typingRate;
  if (override) return override;
  const total = Array.from(text).length;
  return { step: Math.max(1, Math.ceil(total / 230)), interval: 26 };
}

/** 有一条别人发来的新消息。 */
export function playIncoming(
  convId: string,
  senderId: string,
  text: string,
  opts: { image?: ImageRef; replyTo?: string } = {},
) {
  queue.push({ convId, senderId, text, ...opts, gen });
  pump();
}

/** 正在打字的那条写完了：落定，接着播下一条。 */
export function onTyped(convId: string, msgId: string) {
  finishTyping(convId, msgId);
  animating = false;
  pump();
}

function pump() {
  if (animating) return;
  const item = queue.shift();
  if (!item) return;
  const s = app.get();
  const w = who(item.senderId);
  const base = {
    id: newId(),
    senderId: item.senderId,
    nickname: w?.nickname ?? item.senderId,
    isBot: !!w?.isBot,
    text: item.text,
    image: item.image,
    ts: tick(),
    replyTo: item.replyTo,
  };
  // 不在眼前的会话：不打扰，直接落成静态消息（没有「已思考」，也不重放打字机）
  if (item.convId !== s.activeId) {
    const conv = s.convs.find(c => c.id === item.convId);
    app.set({
      messages: { ...s.messages, [item.convId]: [...(s.messages[item.convId] ?? []), { ...base, typing: false }] },
      convs: conv ? s.convs.map(c => (c.id === item.convId ? { ...c, unread: (c.unread ?? 0) + 1 } : c)) : s.convs,
    });
    pump();
    return;
  }
  animating = true;
  const myGen = item.gen;
  const thinking: Thinking = { convId: item.convId, senderId: item.senderId, nickname: base.nickname, isBot: base.isBot, since: Date.now() };
  app.set({ thinking });
  const wait = 1400 + Math.random() * 1800;
  timer = window.setTimeout(() => {
    if (myGen !== gen) return;
    const cur = app.get().thinking;
    const thoughtSec = Math.max(1, Math.round((Date.now() - (cur?.since ?? Date.now())) / 1000));
    app.set(st => ({
      thinking: null,
      messages: { ...st.messages, [item.convId]: [...(st.messages[item.convId] ?? []), { ...base, thoughtSec, typing: true }] },
    }));
  }, wait);
}

/** 切换会话 / 登出：作废未完成的播放。正在打字的那条和排队的都直接落定，不丢消息。 */
export function resetPlayback() {
  gen++;
  queue = [];
  if (timer) window.clearTimeout(timer);
  timer = undefined;
  if (!animating) return;
  animating = false;
  app.set((s: AppState) => {
    const messages: Record<string, typeof s.messages[string]> = {};
    let touched = false;
    for (const id of Object.keys(s.messages)) {
      const list = s.messages[id];
      if (list.some(m => m.typing)) {
        messages[id] = list.map(m => (m.typing ? { ...m, typing: false } : m));
        touched = true;
      }
    }
    return touched ? { messages: { ...s.messages, ...messages }, thinking: null } : { thinking: null };
  });
}
