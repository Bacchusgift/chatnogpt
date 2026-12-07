#!/usr/bin/env node
'use strict';

// 打包桌面端。在 desktop/ 目录下跑：
//   npm run dist       Windows 便携版（x64）：只出一个文件夹
//   npm run dist:win   同上，另外压一个 zip
//   npm run dist:mac   macOS 通用二进制（Intel 和 Apple 芯片用同一个 .app），另外压一个 zip
//
// macOS 的包只能在 macOS 上打。在别的系统上跑到 dist:mac 时，这里会把原因和该怎么做说清楚。
// 产物的名字都带平台和版本，例如 ChatNoGPT-1.2.0-win32-x64.zip。打完会打印产物的位置和体积。

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const packager = require('electron-packager');

const ROOT = path.join(__dirname, '..');
const pkg = require('../package.json');
const { BUNDLE_ID } = require('../lib/config');

const TARGETS = {
  win: { platform: 'win32', arch: 'x64', icon: 'icon.ico', title: 'Windows 便携版（x64）', folder: 'win32-x64', archive: 'win32-x64' },
  mac: { platform: 'darwin', arch: 'universal', icon: 'icon.icns', title: 'macOS 通用二进制', appBundleId: BUNDLE_ID, folder: 'darwin-universal', archive: 'macos-universal' },
};

// 不进安装包的东西：构建产物、验收脚本、生成图标和做安装包的脚本、安装包用的脚本、写给前端看的约定文档、
// 仓库用的配置文件，以及只在打包时用到的 macOS 图标（运行时用不到）。
// node_modules 整个不带：应用运行时只依赖 Electron 自带的能力，那里面全是开发依赖。
const IGNORE = [/^\/dist/, /^\/test/, /^\/scripts/, /^\/installer/, /^\/node_modules/, /^\/INTEGRATION\.md$/, /^\/\.npmrc$/, /^\/\.gitignore$/, /^\/package-lock\.json$/, /^\/icon\.icns$/];

function folderSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? folderSize(full) : fs.statSync(full).size;
  }
  return total;
}

const megabytes = bytes => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

// 把文件夹压成 zip（里面带着顶层文件夹）。用系统自带的压缩功能，不用再引第三方依赖。
function zipFolder(folder, zip) {
  fs.rmSync(zip, { force: true });
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Path '${folder}' -DestinationPath '${zip}'`], { stdio: 'inherit' });
  } else {
    // ditto 是 macOS 自带的，能原样保留 .app 里的符号链接、权限和扩展属性（普通的 zip 不行）
    execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', folder, zip], { stdio: 'inherit' });
  }
  console.log(`压缩包：${zip}（${megabytes(fs.statSync(zip).size)}）`);
}

async function main() {
  const args = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
  const wantZip = process.argv.includes('--zip') || args[0] === 'mac';
  const name = args[0] || 'win';
  const target = TARGETS[name];
  if (!target) throw new Error(`不知道要打哪个平台：${name}（可以选：${Object.keys(TARGETS).join(' / ')}）`);
  if (target.platform === 'darwin' && process.platform !== 'darwin') {
    throw new Error([
      `macOS 的包要在 macOS 上打，这台电脑是 ${process.platform}。`,
      '通用二进制要用苹果自带的工具把 Intel 和 Apple 芯片两份合起来，程序包里的符号链接在别的系统上也建不出来。',
      '做法：在 Mac 上装好 Node，拉下仓库，在 desktop/ 目录里依次运行 npm install 和 npm run dist:mac，',
      '产物在 desktop/dist/ChatNoGPT-darwin-universal/ 和 desktop/dist/ 下同名的 zip。',
    ].join('\n'));
  }
  const icon = path.join(ROOT, target.icon);
  if (!fs.existsSync(icon)) throw new Error(`找不到 ${target.icon}，先运行一次 npm run icons`);

  console.log(`打包 ${pkg.productName} ${pkg.version}：${target.title}`);
  const [appPath] = await packager({
    dir: ROOT,
    name: pkg.productName,
    out: path.join(ROOT, 'dist'),
    overwrite: true,
    asar: true,
    platform: target.platform,
    arch: target.arch,
    icon,
    appVersion: pkg.version,
    appBundleId: target.appBundleId,
    win32metadata: { ProductName: pkg.productName, FileDescription: pkg.description, OriginalFilename: `${pkg.productName}.exe`, InternalName: pkg.productName },
    ignore: IGNORE,
  });

  console.log(`产物：${appPath}`);
  console.log(`体积：${megabytes(folderSize(appPath))}`);
  if (wantZip) {
    const zip = path.join(ROOT, 'dist', `${pkg.productName}-${pkg.version}-${target.archive}.zip`);
    zipFolder(appPath, zip);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
