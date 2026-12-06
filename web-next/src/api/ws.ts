/**
 * 当前会话的那一条 WebSocket：收消息、谁在输入、机器人没回上话这些事件，也用它发消息。
 * 地址和事件格式与旧界面相同：/ws?conv=会话，再带上线令牌。
 */

export interface WsEvent {
  type: string;
  conv_id?: string;
  [key: string]: unknown;
}

interface Handlers {
  onOpen: () => void;
  onEvent: (ev: WsEvent) => void;
  /** 连接断了（不是自己关的）。重连由外面安排 */
  onClose: () => void;
}

export class ChatSocket {
  readonly convId: string;
  private ws: WebSocket;

  constructor(convId: string, handlers: Handlers) {
    this.convId = convId;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    this.ws = new WebSocket(`${proto}://${location.host}/ws?conv=${encodeURIComponent(convId)}&token=${encodeURIComponent(token())}`);
    this.ws.onopen = () => handlers.onOpen();
    this.ws.onmessage = e => {
      let ev: WsEvent | null = null;
      try {
        ev = JSON.parse(e.data);
      } catch {
        return;
      }
      if (ev && typeof ev.type === 'string') handlers.onEvent(ev);
    };
    this.ws.onclose = () => handlers.onClose();
    // 握手失败（比如已经不是这个群的成员）会先来一个 error 再来 close，等 close 就够了
    this.ws.onerror = () => undefined;
  }

  get open() {
    return this.ws.readyState === WebSocket.OPEN;
  }

  /** 发一帧。连接没开好就返回 false，调用方改走 HTTP。 */
  send(payload: unknown): boolean {
    if (!this.open) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  /** 自己关掉（切换会话、退出登录）：之后不再回调 onClose。 */
  close() {
    // 先把回调摘掉：接下来那次 close 事件是自己的选择，不该再触发重连
    this.ws.onopen = null;
    this.ws.onmessage = null;
    this.ws.onclose = null;
    this.ws.onerror = null;
    try {
      this.ws.close();
    } catch {
      /* 已经断了 */
    }
  }
}

let token = () => '';
export const setTokenReader = (fn: () => string) => {
  token = fn;
};
