'use strict';

// 验收用的最小 WebSocket 客户端：握手、发一条文本消息、断开。
// 只够用来扮演“对方”，给本地 Go 服务发一条消息。

const crypto = require('crypto');
const http = require('http');

function sendWS(url, message) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const request = http.request({
      host: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    });
    request.on('upgrade', (res, socket) => {
      const payload = Buffer.from(JSON.stringify(message), 'utf8');
      const mask = crypto.randomBytes(4);
      let header;
      if (payload.length < 126) {
        header = Buffer.from([0x81, 0x80 | payload.length]);
      } else {
        header = Buffer.alloc(4);
        header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2);
      }
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
      socket.write(Buffer.concat([header, mask, masked]));
      // 给服务端一点时间把消息广播出去
      setTimeout(() => { socket.destroy(); resolve(); }, 400);
    });
    request.on('response', res => reject(new Error(`没有升级成 WebSocket（HTTP ${res.statusCode}）`)));
    request.on('error', reject);
    request.end();
  });
}

module.exports = { sendWS };
