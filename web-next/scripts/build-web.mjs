#!/usr/bin/env node
/**
 * 正式产物的构建：把新界面打成 Go 要内嵌的东西，落到 web/next/。
 *
 *   cd web-next && npm run build:web
 *
 * 和 `npm run build`（设计稿的预览产物，落在 dist/，给截图和量体积用）不是一回事，现有脚本一个没动。
 * 这里多做了五件事：
 *
 * 1. base 是 /next/。入口页在根路径下，新界面的资源都挂在 /next/ 下（带哈希的应用资源在 /next/assets/）。
 *    源码里按根路径写的 public 资源（'/samples/x.svg' 这种字符串）在这一步补上 /next 前缀。
 * 2. 图标和 manifest 不重复产出：对外的是 web/ 根下那一份（web/icons、web/manifest.json），入口页里的引用改回根路径。
 *    web-next/public 里的图标和 manifest.json 是构建时核对的样本，必须和 web/ 里的一样，不一样就报错。
 * 3. Service Worker（public/sw.js）的版本号和前缀在构建时写进去，不用手改。
 *    版本号 = package.json 的版本号 + 产物内容的哈希，每次重新构建都会变。
 * 4. 文本类文件（HTML、JS、CSS、SVG）预压缩成 .gz 和 .br，Go 按 Accept-Encoding 直接发对应的文件；
 *    字体（woff2）和位图本来就是压缩过的，不做。
 * 5. 写出 _build-manifest.json：源码文件和产物文件各自的哈希。Go 测试（web_ui_test.go）照着它核对两件事：
 *    web-next 的源码和构建时是否一致（改了源码就要重新跑这个命令），web/next 里的文件和清单是否一致
 *    （不能少提交，也不能留旧文件）。文件名以下划线开头，go:embed 不会把它打进程序。
 *
 * 产物要提交进仓库：这样只装了 Go 的人 go build 就能用，不需要 Node。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(ROOT, '..', 'web', 'next');
/** 仓库里的 web/：产物落在它的 next/ 下，图标和 manifest.json 在它的根下。 */
const WEB_DIR = path.resolve(ROOT, '..', 'web');
const BASE = '/next/';
const MANIFEST = '_build-manifest.json';

/** 参与构建的源文件（相对 web-next/）。Go 测试按同一份名单重新算哈希，改这里要同步改 web_ui_test.go。 */
const SOURCE_FILES = ['index.html', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts', 'scripts/build-web.mjs'];
const SOURCE_DIRS = ['src', 'public'];

/** 构建时预压缩的文本类型；其余（字体、图片）本来就是压缩过的。 */
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.xml', '.txt', '.webmanifest']);

// ---------- 小工具 ----------

const toPosix = p => p.split(path.sep).join('/');
const relToRoot = f => toPosix(path.relative(ROOT, f));
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const kb = n => (n / 1024).toFixed(1) + ' KB';

function die(msg) {
  console.error(`\n[build:web] ${msg}`);
  process.exit(1);
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

/** 不算进源码哈希的：隐藏文件和下划线开头的、编辑器的备份、打补丁的残留、日志。Go 测试里是同一条规则。 */
const isJunk = name => /^[._]/.test(name) || name.endsWith('~') || /\.(log|bak|orig|rej)$/.test(name);

/** 和 git 的 text=auto eol=lf 一个口径：算哈希前把 CRLF 当成 LF，换行符不同的同一份源码不会被判成「改过了」。Go 测试里是同一个算法。 */
function crlfToLf(b) {
  if (!b.includes('\r\n')) return b;
  const LF = Buffer.from([10]);
  const parts = [];
  let from = 0;
  for (let at = b.indexOf('\r\n'); at !== -1; at = b.indexOf('\r\n', from)) {
    parts.push(b.subarray(from, at), LF);
    from = at + 2;
  }
  parts.push(b.subarray(from));
  return Buffer.concat(parts);
}

/** 源码文件 → [相对路径, sha256]，按路径排好序。 */
function sourceHashes() {
  const files = SOURCE_FILES.map(f => path.join(ROOT, f));
  for (const d of SOURCE_DIRS) files.push(...walk(path.join(ROOT, d)));
  return files
    .filter(f => !isJunk(path.basename(f)))
    .sort()
    .map(f => [relToRoot(f), sha256(crlfToLf(fs.readFileSync(f)))]);
}

// ---------- 1. 打包 ----------

/**
 * 产物里挂在 /next/ 下、源码里可能按根路径写的 public 文件（相对 public/ 的路径）。
 * 图标和 manifest 不在内（共用根下的那一份），sw.js 也不在内（注册它的那几行由本脚本写，地址本来就是对的）。
 */
const PREFIXED = () =>
  walk(path.join(ROOT, 'public'))
    .filter(f => !isJunk(path.basename(f)))
    .map(f => relToRoot(f).slice('public/'.length))
    .filter(f => !SHARED(f) && f !== 'sw.js');

/** 不进 web/next/ 的 public 文件：对外的是 web/ 根下那一份。 */
const SHARED = f => f === 'manifest.json' || f.startsWith('icons/');

/**
 * 源码里按根路径写的 public 资源补上 /next 前缀。
 * Vite 只改写 HTML 和 CSS 里的地址；TypeScript 里的字符串（设计稿假数据里的 '/samples/x.svg'）它不管，
 * base 不是 / 的时候这些地址就 404 了。只替换带引号的完整路径，而且只替换 PREFIXED() 里的文件。
 */
function rootPublicUrls() {
  const shipped = PREFIXED();
  return {
    name: 'chatnogpt:root-public-urls',
    enforce: 'pre',
    transform(code, id) {
      const file = toPosix(id);
      if (!file.startsWith(toPosix(ROOT) + '/src/') || !/\.[cm]?[jt]sx?$/.test(file)) return null;
      let out = code;
      for (const f of shipped) {
        for (const quote of ["'", '"']) {
          out = out.split(quote + '/' + f + quote).join(quote + BASE + f + quote);
        }
      }
      return out === code ? null : { code: out, map: null };
    },
  };
}

async function bundle() {
  if (path.basename(OUT) !== 'next' || path.basename(path.dirname(OUT)) !== 'web') die(`产物目录不对：${OUT}`);
  if (!fs.existsSync(path.join(ROOT, 'node_modules', 'vite'))) die('没有装依赖：先在 web-next 里跑 npm install');

  // 和 npm run build 一样先做类型检查
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '-p', 'tsconfig.json'], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  await build({
    configFile: path.join(ROOT, 'vite.config.ts'),
    root: ROOT,
    base: BASE,
    plugins: [rootPublicUrls()],
    build: { outDir: OUT, emptyOutDir: true },
    logLevel: 'warn',
  });
}

// ---------- 2. 入口页 ----------

function finishHtml() {
  const file = path.join(OUT, 'index.html');
  let html = fs.readFileSync(file, 'utf8');

  // 图标和 manifest 用 web/ 根下的那一份
  html = html.split('="' + BASE + 'icons/').join('="/icons/');
  html = html.split('="' + BASE + 'manifest.json"').join('="/manifest.json"');

  // 注册 Service Worker：由构建脚本写进入口页，不进 web-next/src；等 load 以后再注册，不抢首屏的带宽。
  // sw.js 在 /next/ 下，但要接管整个站点（页面在 / 下）。
  const register = `<script>
// Service Worker：只缓存外壳和带版本的资源，见 ${BASE}sw.js
if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('${BASE}sw.js', { scope: '/' }).catch(function () {});
  });
}
</script>`;
  if (!html.includes('</body>')) die('index.html 里没有 </body>，没法写入 Service Worker 的注册');
  html = html.replace('</body>', () => register + '</body>');

  fs.writeFileSync(file, html);

  // 引用到的每个文件都得在：/next/ 下的在产物里，根路径的在 web/ 里
  for (const m of html.matchAll(/\b(?:src|href)="(\/[^"?]*)"/g)) {
    const target = m[1].startsWith(BASE) ? path.join(OUT, m[1].slice(BASE.length)) : path.join(WEB_DIR, m[1]);
    if (!fs.existsSync(target)) die(`入口页引用了不存在的文件 ${m[1]}（找的是 ${target}）`);
  }
}

/** 图标和 manifest 从产物里拿掉（对外的是 web/ 根下那一份）；拿掉之前确认两边一样。 */
function dropShared() {
  for (const f of walk(path.join(OUT, 'icons')).concat(path.join(OUT, 'manifest.json'))) {
    const name = relToRoot(f);
    const shipped = path.join(WEB_DIR, name);
    if (!fs.existsSync(shipped) || !fs.readFileSync(f).equals(fs.readFileSync(shipped))) {
      die(
        `web-next/public/${name} 和 web/${name} 不一样。对外的是 web/ 里的一份，构建前请把两边改成一样；` +
          `\n  如果确实要让产物自己带一份，先改 scripts/build-web.mjs 里的 SHARED。`,
      );
    }
  }
  fs.rmSync(path.join(OUT, 'icons'), { recursive: true });
  fs.rmSync(path.join(OUT, 'manifest.json'));
}

// ---------- 3. Service Worker ----------

function writeServiceWorker(version) {
  const file = path.join(OUT, 'sw.js');
  let js = fs.readFileSync(file, 'utf8');
  for (const [token, value] of [['__CNGP_VERSION__', version], ['__CNGP_BASE__', BASE]]) {
    if (js.split(token).length !== 2) die(`public/sw.js 里 ${token} 应该正好出现一次`);
    js = js.split(token).join(value);
  }
  fs.writeFileSync(file, js);
}

// ---------- 4. 预压缩 ----------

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

// ---------- 主流程 ----------

const started = Date.now();
const sources = sourceHashes();
await bundle();

finishHtml();
dropShared();

// 版本号：产物内容变了它就变，Service Worker 的缓存跟着整体换新。
// 不把 sw.js 自己算进去（它的内容取决于版本号），但把 sw.js 的源文件算进去：改了规则也该换一次缓存。
const readOutput = () => walk(OUT).sort().map(f => [toPosix(path.relative(OUT, f)), fs.readFileSync(f)]);
const payload = readOutput().filter(([name]) => name !== 'sw.js');
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const digest = crypto.createHash('sha256');
for (const [name, bytes] of payload) digest.update(name + '\n' + sha256(bytes) + '\n');
digest.update(fs.readFileSync(path.join(ROOT, 'public', 'sw.js')));
const VERSION = `${version}+${digest.digest('hex').slice(0, 12)}`;

writeServiceWorker(VERSION);
precompress(readOutput());

const files = readOutput().filter(([name]) => name !== MANIFEST);
fs.writeFileSync(
  path.join(OUT, MANIFEST),
  JSON.stringify({ name: 'chatnogpt-web-next', base: BASE, version: VERSION, sources: Object.fromEntries(sources), files: Object.fromEntries(files.map(([n, b]) => [n, sha256(b)])) }, null, 2) + '\n',
);

// 源码里按根路径写的 public 资源应该都已经补上前缀：产物里再出现就是漏了
// （压缩以后引号可能变成反引号，所以不数引号，数「/samples/x.svg 出现几次」和「/next/samples/x.svg 出现几次」是不是一样多）
const shipped = PREFIXED();
for (const [name, bytes] of files) {
  if (!/\.(html|css|[cm]?js)$/.test(name)) continue;
  const text = bytes.toString('latin1');
  for (const f of shipped) {
    const all = text.split('/' + f).length - 1;
    if (all !== text.split(BASE + f).length - 1) die(`产物 ${name} 里有没带 ${BASE} 前缀的地址 /${f}`);
  }
}

// ---------- 报告 ----------

const size = {};
const add = (cat, kind, n) => {
  size[cat] ||= { files: 0, raw: 0, gz: 0, br: 0 };
  size[cat][kind] += n;
  if (kind === 'raw') size[cat].files++;
};
for (const [name, bytes] of files) {
  const ext = path.extname(name);
  if (ext === '.gz' || ext === '.br') continue;
  const cat = !name.startsWith('assets/') ? '其它' : /\.js$/.test(name) ? 'JS' : /\.css$/.test(name) ? 'CSS' : /\.woff2?$/.test(name) ? '字体' : '图片';
  add(cat, 'raw', bytes.length);
  for (const ext2 of ['.gz', '.br']) {
    const variant = path.join(OUT, name + ext2);
    if (fs.existsSync(variant)) add(cat, ext2.slice(1), fs.statSync(variant).size);
  }
}
console.log(`\n[build:web] ${BASE} → ${toPosix(path.relative(process.cwd(), OUT))}    版本 ${VERSION}    ${files.length} 个文件`);
console.log('            未压缩      gzip        brotli');
let total = 0;
for (const [cat, s] of Object.entries(size)) {
  console.log(`  ${cat.padEnd(8)} ${kb(s.raw).padStart(9)}  ${kb(s.gz).padStart(9)}  ${kb(s.br).padStart(9)}   ${s.files} 个`);
  total += s.raw + s.gz + s.br;
}
console.log(`  web/next/ 一共 ${kb(total)}（原文件加预压缩副本；字体不做预压缩）\n`);
