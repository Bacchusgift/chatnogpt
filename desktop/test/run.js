#!/usr/bin/env node
'use strict';

// 桌面壳验收的入口，用普通 node 跑（在 desktop/ 目录下）：
//   npm test
//   node test/run.js --out <截图目录> [--only startup,offline] [--app <本地 Go 服务地址>] [--focus] [--raise]
//
// 每个场景拉起一个 Electron 进程去跑 test/shell-main.js（里面加载的是真正的 lib/app.js），
// 跑完汇总结果；有任何一项没通过，退出码就是 1。
// 会在屏幕右下角短暂弹出窗口，截图和 results/*.json 写在输出目录里。
//
//   --app    再跑一遍“旧界面”场景：需要一个本地起的 Go 服务（数据目录用临时的），例如
//            .\chatnogpt.exe -addr 127.0.0.1:18089 -data <临时目录> -open=false -sites ""
//   --focus  不做“不抢焦点”的替换，按真实行为显示和聚焦窗口（会多跑一个 focus 场景）
//   --raise  那两张要看系统材质的截图临时把窗口提到最前面再截

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const electron = require('electron');

const args = parseArgs(process.argv.slice(2));
const OUT = path.resolve(String(args.out || path.join(__dirname, 'out')));
const BASE = ['startup', 'bridge', 'csp', 'offline', 'tray'];
const WANTED = (String(args.only || '') || [...BASE, ...(args.app ? ['app'] : []), ...(args.focus ? ['focus'] : [])].join(','))
  .split(',').map(s => s.trim()).filter(Boolean);

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const [key, inline] = argv[i].slice(2).split('=');
    if (inline !== undefined) { parsed[key] = inline; continue; }
    parsed[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return parsed;
}

function runScenario(name) {
  const pass = ['--scenario', name, '--out', OUT];
  for (const key of ['app', 'focus', 'raise']) if (args[key]) pass.push(`--${key}`, args[key] === true ? '' : args[key]);
  return new Promise(resolve => {
    const child = spawn(electron, [path.join(__dirname, 'shell-main.js'), ...pass.filter(p => p !== '')], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CHATNOGPT_URL: '' },
      windowsHide: true,
    });
    let output = '';
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    // 兜底：场景卡住也不让它一直占着屏幕
    const killer = setTimeout(() => child.kill(), 150000);
    child.on('exit', code => {
      clearTimeout(killer);
      const file = path.join(OUT, 'results', `${name}.json`);
      let summary = { ok: false, checks: [], shots: [], error: `进程退出码 ${code}` };
      if (fs.existsSync(file)) summary = JSON.parse(fs.readFileSync(file, 'utf8'));
      const failed = summary.checks.filter(c => !c.ok);
      console.log(`\n[${name}] ${summary.ok ? '通过' : '未通过'}：${summary.checks.length - failed.length}/${summary.checks.length} 项`);
      for (const c of summary.checks) console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : `  ← ${c.detail}`}`);
      for (const shot of summary.shots || []) console.log(`  截图  ${shot}`);
      if (summary.error) console.log(`  ERROR ${summary.error}`);
      if (!summary.checks.length) console.log(output.trim().split('\n').slice(-6).map(l => `  | ${l}`).join('\n'));
      resolve({ name, ok: Boolean(summary.ok), failed: failed.length });
    });
  });
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const started = Date.now();
  const results = [];
  for (const name of WANTED) results.push(await runScenario(name));
  const failed = results.reduce((n, r) => n + r.failed, 0);
  const passed = results.filter(r => r.ok).length;
  if (!args.app) console.log('\n提示：带上 --app <本地 Go 服务地址> 可以再跑一遍旧界面的场景。');
  console.log(`\n合计：${passed}/${results.length} 个场景通过，${failed} 项未通过，用时 ${Math.round((Date.now() - started) / 1000)} 秒。截图在 ${OUT}`);
  process.exit(failed || passed !== results.length ? 1 : 0);
})();
