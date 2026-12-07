#!/usr/bin/env node
/**
 * 后台管理（/admin/）的正式产物构建：落到 web/admin/，和 web-next 的 build:web 一个做法。
 *
 *   cd web-admin && npm run build:web
 *   （主站的构建命令 web-next npm run build:web 会先构建 web/next，再顺手调本脚本——两个前端一起出。）
 *
 * 产物入库：只装 Go 的人 go build 也能用，不需要 Node。做了四件事：
 * 1. base 是 /admin/，入口页 /admin/index.html，带哈希的应用资源在 /admin/assets/（长缓存）。
 * 2. 文本类文件预压缩成 .gz / .br，Go 按 Accept-Encoding 发对应的副本（web_ui.go 同一段逻辑）。
 * 3. 写 _build-manifest.json（源码与产物各自的哈希）。Go 测试照它核对「源码改了没重新构建」和
 *    「产物没提交全 / 留了旧文件」，和 web/next 的防漂移是同一套。
 * 4. 没有 Service Worker、没有 public 资源要核对：后台是一个内部工具，越简单越好。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(ROOT, '..', 'web', 'admin');
const BASE = '/admin/';
const MANIFEST = '_build-manifest.json';

/** 参与构建的源文件（相对 web-admin/）。Go 测试按同一份名单重新算哈希，改这里要同步改 web_ui_test.go。 */
const SOURCE_FILES = ['index.html', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts', 'scripts/build-admin.mjs'];
const SOURCE_DIRS = ['src'];

const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.xml', '.txt', '.webmanifest']);

const toPosix = p => p.split(path.sep).join('/');
const relToRoot = f => toPosix(path.relative(ROOT, f));
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

function die(msg) {
  console.error(`\n[build:web-admin] ${msg}`);
  process.exit(1);
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

const isJunk = name => /^[._]/.test(name) || name.endsWith('~') || /\.(log|bak|orig|rej)$/.test(name);

const crlfToLf = b => {
  if (!b.includes('\r\n')) return b;
  return Buffer.from(crlfToLfStr(b.toString('utf8')), 'utf8');
};
const crlfToLfStr = s => s.split('\r\n').join('\n');

function sourceHashes() {
  const files = SOURCE_FILES.map(f => path.join(ROOT, f));
  for (const d of SOURCE_DIRS) files.push(...walk(path.join(ROOT, d)));
  return files
    .filter(f => !isJunk(path.basename(f)))
    .sort()
    .map(f => [relToRoot(f), sha256(crlfToLf(fs.readFileSync(f)))]);
}

async function bundle() {
  if (path.basename(OUT) !== 'admin' || path.basename(path.dirname(OUT)) !== 'web') die(`产物目录不对：${OUT}`);
  if (!fs.existsSync(path.join(ROOT, 'node_modules', 'vite'))) die('没有装依赖：先在 web-admin 里跑 npm install');
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '-p', 'tsconfig.json'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  await build({
    configFile: path.join(ROOT, 'vite.config.ts'),
    root: ROOT,
    base: BASE,
    build: { outDir: OUT, emptyOutDir: true },
    logLevel: 'warn',
  });
}

function precompress(entries) {
  for (const [name, bytes] of entries) {
    if (!COMPRESSIBLE.has(path.extname(name))) continue;
    const gz = zlib.gzipSync(bytes, { level: 9 });
    if (gz.length < bytes.length) fs.writeFileSync(path.join(OUT, name + '.gz'), gz);
    const br = zlib.brotliCompressSync(bytes, {
      params: {
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    });
    if (br.length < bytes.length) fs.writeFileSync(path.join(OUT, name + '.br'), br);
  }
}

const started = Date.now();
const sources = sourceHashes();
await bundle();

const readOutput = () => walk(OUT).sort().map(f => [toPosix(path.relative(OUT, f)), fs.readFileSync(f)]);

// 版本号按预压缩以后的全部产物算（web-next 的做法一致）
const digestInput = readOutput().filter(([name]) => name !== MANIFEST);
const digest = crypto.createHash('sha256');
for (const [name, bytes] of digestInput) digest.update(name + '\n' + sha256(bytes) + '\n');
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const VERSION = `${version}+${digest.digest('hex').slice(0, 12)}`;

precompress(readOutput());
const files = readOutput().filter(([name]) => name !== MANIFEST);
fs.writeFileSync(
  path.join(OUT, MANIFEST),
  JSON.stringify({ name: 'chatnogpt-web-admin', base: BASE, version: VERSION, sources: Object.fromEntries(sources), files: Object.fromEntries(files.map(([n, b]) => [n, sha256(b)])) }, null, 2) + '\n',
);

const size = {};
const add = (cat, kind, n) => {
  size[cat] ||= { files: 0, raw: 0, gz: 0, br: 0 };
  size[cat][kind] += n;
  if (kind === 'raw') size[cat].files++;
};
for (const [name, bytes] of files) {
  const ext = path.extname(name);
  if (ext === '.gz' || ext === '.br') continue;
  const cat = !name.startsWith('assets/') ? '其它' : /\.js$/.test(name) ? 'JS' : /\.css$/.test(name) ? 'CSS' : '图片';
  add(cat, 'raw', bytes.length);
  for (const ext2 of ['.gz', '.br']) {
    const variant = path.join(OUT, name + ext2);
    if (fs.existsSync(variant)) add(cat, ext2.slice(1), fs.statSync(variant).size);
  }
}
console.log(`\n[build:web-admin] ${BASE} → ${toPosix(path.relative(process.cwd(), OUT))}    版本 ${VERSION}    ${files.length} 个文件`);
let total = 0;
for (const [cat, s] of Object.entries(size)) {
  console.log(`  ${cat.padEnd(8)} ${(s.raw / 1024).toFixed(1).padStart(9)} KB  ${(s.gz / 1024).toFixed(1).padStart(9)} KB  ${(s.br / 1024).toFixed(1).padStart(9)} KB   ${s.files} 个`);
  total += s.raw + s.gz + s.br;
}
console.log(`  web/admin/ 一共 ${(total / 1024).toFixed(1)} KB（原文件加预压缩副本）    用时 ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
