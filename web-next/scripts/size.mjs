/**
 * 量打包体积：给出 gzip 后的 JS 总量，按 npm 包拆开看各占多少，
 * 并和「全量引入 antd + Ant Design X」做对比。
 *
 *   node scripts/size.mjs
 *
 * 环境：ALL=1 时列出每一个包（默认只列前 16 个）。
 *
 * 做法：各构建一次（带 sourcemap）。总量 = 各 chunk 逐个 gzip 后相加。
 * 分包占比：解析 sourcemap，把压缩后的产物里每个字符归到它的源文件所在的 npm 包，
 * 再按占比去分摊 chunk 的 gzip 体积（各包压缩率不同，所以是估算值）。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const gz = bytes => zlib.gzipSync(bytes, { level: 9 }).length;
const kb = n => (n / 1024).toFixed(1) + ' KB';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** sourcemap 的 VLQ 编码：一串逗号隔开的字段，字段内部用 5 位一组、续位标志拼接。 */
function decodeVlq(str) {
  const out = [];
  let value = 0;
  let shift = 0;
  for (const c of str) {
    const digit = B64.indexOf(c);
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
    } else {
      const negative = value & 1;
      value >>= 1;
      out.push(negative ? -value : value);
      value = 0;
      shift = 0;
    }
  }
  return out;
}

/** 这个 chunk 的压缩后代码里，每个源文件各占多少个字符。 */
function attribute(code, map) {
  const lines = code.split('\n');
  const perSource = new Map();
  let src = 0;
  map.mappings.split(';').forEach((line, lineNo) => {
    let genCol = 0;
    const segments = line.split(',').filter(Boolean).map(decodeVlq);
    segments.forEach((seg, i) => {
      genCol += seg[0];
      const end = i + 1 < segments.length ? genCol + segments[i + 1][0] : lines[lineNo].length;
      if (seg.length >= 4) {
        src += seg[1];
        perSource.set(src, (perSource.get(src) ?? 0) + Math.max(0, end - genCol));
      }
    });
  });
  return perSource;
}

function analyze(dir) {
  const byPackage = new Map();
  let total = 0;
  let raw = 0;
  let brotli = 0;
  for (const name of fs.readdirSync(path.join(dir, 'assets'))) {
    if (!name.endsWith('.js.map')) continue;
    const code = fs.readFileSync(path.join(dir, 'assets', name.slice(0, -4)));
    const map = JSON.parse(fs.readFileSync(path.join(dir, 'assets', name), 'utf8'));
    const perSource = attribute(code.toString('utf8'), map);
    const chars = [...perSource.values()].reduce((a, b) => a + b, 0) || 1;
    const gzipSize = gz(code);
    total += gzipSize;
    raw += Buffer.byteLength(code); // 按字节算（代码里有中文，按字符数算会少报 2%）
    brotli += zlib.brotliCompressSync(code).length;
    for (const [index, count] of perSource) {
      const m = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(map.sources[index] ?? '');
      const pkg = m ? m[1] : '(本项目 src)';
      byPackage.set(pkg, (byPackage.get(pkg) ?? 0) + (gzipSize * count) / chars);
    }
  }
  return { byPackage, total, raw, brotli };
}

async function buildTo(outDir, define) {
  await build({
    logLevel: 'error',
    build: { outDir, emptyOutDir: true, sourcemap: true },
    define,
  });
}

// ① 实际引入（按需 import，打包工具摇掉没用到的）
const onDemandDir = path.join(root, '.tmp', 'size-ondemand');
await buildTo(onDemandDir, { __IMPORT_ALL__: false });
const onDemand = analyze(onDemandDir);

// ② 全量引入：把 antd 和 Ant Design X 的所有导出都挂到 window 上，摇不掉
const fullDir = path.join(root, '.tmp', 'size-full');
await buildTo(fullDir, { __IMPORT_ALL__: true });
const full = analyze(fullDir);

// ALL=1 时把每个包都列出来（默认只列前 16 个）
const TOP = process.env.ALL ? Infinity : 16;
const ranked = byPackage => [...byPackage.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP);

console.log(`按需引入（本项目实际用到的）：${kb(onDemand.total)}（gzip）`);
console.log(`  未压缩 ${kb(onDemand.raw)}；brotli ${kb(onDemand.brotli)}`);
for (const [pkg, size] of ranked(onDemand.byPackage)) {
  console.log(`  ${pkg.padEnd(26)} ${kb(size)}`);
}
console.log(`全量引入 antd + Ant Design X：${kb(full.total)}（gzip）`);
for (const [pkg, size] of ranked(full.byPackage)) {
  console.log(`  ${pkg.padEnd(26)} ${kb(size)}`);
}
