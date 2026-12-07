/**
 * 验收脚本共用的小工具：构建并起一个临时服务端、起一个假的模型接口、找本机的 Chrome。
 *
 * 这些脚本都会自己 `go build`（也可以用环境变量 BIN 指定一个现成的二进制），数据目录是系统临时目录里
 * 新建的一个，跑完就删——不会碰仓库里的 data/，也不连真实的模型和数据库。
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 本机装的 Chrome 或 Edge（和截图脚本一样，不另外下载浏览器）。 */
export function findChrome() {
  const chrome = [
    process.env.CHROME,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(p => p && fs.existsSync(p));
  if (!chrome) throw new Error('没有找到 Chrome 或 Edge（可以用环境变量 CHROME 指定）');
  return chrome;
}

function portFree(port) {
  return new Promise(res => {
    const s = net.connect(port, '127.0.0.1');
    s.on('connect', () => { s.destroy(); res(false); });
    s.on('error', () => res(true));
  });
}

/** pickPort 想用 preferred；被占了就随便要一个空闲的。 */
export async function pickPort(preferred) {
  if (await portFree(preferred)) return preferred;
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
  });
}

async function waitPort(port) {
  for (let i = 0; i < 600; i++) {
    if (!(await portFree(port))) return;
    await sleep(50);
  }
  throw new Error(`端口 ${port} 一直没起来`);
}

/**
 * 假的模型接口（OpenAI 兼容的 chat/completions）。reply 收到请求体，返回要回复的文本；
 * 也可以返回 { status, content, delay }：status 不是 200 就照那个状态码回（看「模型没回上话」），
 * delay 是这一次「生成」要多久（毫秒）。
 * delay 是默认的「生成」时长，用来看「处理中」这类中间状态。
 * models 是 GET …/models 回的名单（「模型供应商」那一页的「获取模型」「测试连接」要用；默认只有一个 fake-model-id）。
 * 请求要带的密钥是 key（默认 sk-test-fake）；带错了回 401，并把它原样写回报错——真的网关有时会这样，看服务端会不会把密钥带回页面。
 */
export async function startFakeLLM({ delay = 0, reply, models = ['fake-model-id'], key = 'sk-test-fake' } = {}) {
  let calls = 0;
  let probes = 0; // …/models 被问了几次（「获取模型」「测试连接」各一次）
  /** 到目前为止每个 chat/completions 请求用的是哪个模型、带的是哪把密钥 */
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url.replace(/\/+$/, '').endsWith('/models')) {
        probes++;
        res.setHeader('Content-Type', 'application/json');
        if (req.headers.authorization !== `Bearer ${key}`) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${String(req.headers.authorization ?? '').replace(/^Bearer /, '')}` } }));
          return;
        }
        res.end(JSON.stringify({ object: 'list', data: models.map(id => ({ id })) }));
        return;
      }
      calls++;
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      seen.push({ model: body.model, auth: req.headers.authorization ?? '', at: Date.now() });
      let text = '这是假模型的回复';
      let status = 200;
      let wait = typeof delay === 'function' ? delay(calls) : delay;
      if (reply) {
        const out = reply(body, calls);
        if (out && typeof out === 'object') {
          status = out.status ?? 200;
          text = out.content ?? '';
          wait = out.delay ?? wait;
        } else {
          text = out;
        }
      }
      setTimeout(() => {
        res.setHeader('Content-Type', 'application/json');
        if (status !== 200) {
          res.statusCode = status;
          res.end(JSON.stringify({ error: { message: 'fake model failed on purpose' } }));
          return;
        }
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
      }, wait);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { baseURL: `http://127.0.0.1:${port}/v1`, key, calls: () => calls, modelProbes: () => probes, requests: () => seen.slice(), close: () => server.close() };
}

/**
 * 起一个临时服务端。binary 为空时先 go build 一个（放在临时目录里）。
 * llm 是 startFakeLLM 的返回值；给了它机器人才开得起来，display_name 是界面上显示的模型名字。
 */
export async function startApp({ binary, llm, displayName, extraArgs = [], port } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cngp-verify-'));
  if (!binary) {
    binary = path.join(dir, process.platform === 'win32' ? 'chatnogpt.exe' : 'chatnogpt');
    execFileSync('go', ['build', '-o', binary, '.'], { cwd: REPO, stdio: 'inherit' });
  }
  const args = ['-addr', '', '-data', path.join(dir, 'data'), '-open=false', ...extraArgs];
  if (llm) {
    const llmJSON = path.join(dir, 'llm.json');
    fs.writeFileSync(llmJSON, JSON.stringify({ base_url: llm.baseURL, model: 'fake-model-id', display_name: displayName }));
    args.push('-llm', llmJSON);
  }
  port = await pickPort(port || 18850);
  args[1] = `127.0.0.1:${port}`;
  // 服务端的输出默认不要。APP_LOG=文件 时把它追加写进去：服务端要是中途崩了，崩在哪一行只有这里看得到
  const logFd = process.env.APP_LOG ? fs.openSync(path.resolve(process.env.APP_LOG), 'a') : null;
  const proc = spawn(binary, args, { stdio: logFd === null ? 'ignore' : ['ignore', logFd, logFd] });
  /** 服务端进程退出了没有；退出了是几点几分、退出码多少 */
  const exited = { at: null, code: null, signal: null };
  proc.on('exit', (code, signal) => Object.assign(exited, { at: new Date().toTimeString().slice(0, 8), code, signal }));
  const stop = () => {
    try { proc.kill(); } catch {}
    try { if (logFd !== null) fs.closeSync(logFd); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  };
  process.on('exit', stop);
  await waitPort(port);
  return { base: `http://127.0.0.1:${port}`, port, dir, binary, stop, exited };
}
