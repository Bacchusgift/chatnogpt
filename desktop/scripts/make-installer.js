#!/usr/bin/env node
'use strict';

// 做安装包 ChatNoGPT-Setup-<版本>.exe。在 desktop/ 目录下跑（要先跑过 npm run dist:win，拿到便携版的 zip）：
//   npm run installer
//
// 用的是 Windows 自带的 iexpress.exe，不引第三方的安装包工具：做成一个自解压包，解开以后运行 chatnogpt-setup.cmd，
// 由 installer/chatnogpt-setup.ps1 把程序放到当前用户的 %LOCALAPPDATA%\Programs\ChatNoGPT、建开始菜单的快捷方式、
// 在“设置 → 应用”里登记一条，然后启动程序。不需要管理员权限。
//
// 包里就五样东西，都放在同一层（iexpress 不保留子目录）：两个安装脚本、两个卸载脚本、便携版的 zip。
// 脚本的文件名都带着产品名：这一类名字太常见的脚本（install.cmd）在别人的电脑上可能和别的程序重名。
// 安装包不签名。

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const pkg = require('../package.json');
const { WINDOWS_APP_ID } = require('../lib/config');
const NAME = pkg.productName;
const VERSION = pkg.version;
const DIST = path.join(ROOT, 'dist');
const STAGING = path.join(DIST, 'installer-staging');
const TEMPLATE_DIR = path.join(ROOT, 'installer');
const SCRIPTS = ['chatnogpt-setup.cmd', 'chatnogpt-setup.ps1', 'chatnogpt-uninstall.cmd', 'chatnogpt-uninstall.ps1', 'set-shortcut-appid.ps1'];

if (process.platform !== 'win32') {
  console.error(`安装包只能在 Windows 上做，这台电脑是 ${process.platform}。`);
  process.exit(1);
}

const zipName = `${NAME}-${VERSION}-win32-x64.zip`;
const zipPath = path.join(DIST, zipName);
if (!fs.existsSync(zipPath)) {
  console.error(`找不到 ${zipPath}，先运行一次 npm run dist:win。`);
  process.exit(1);
}

// 模板里的占位符换成这一版的值。PowerShell 脚本带中文，存成带 BOM 的 UTF-8（Windows PowerShell 5.1 不带 BOM 会按 ANSI 读）；
// 批处理只能用 ANSI，所以里面不放中文，行尾用 CRLF。
const crlf = text => text.replace(/\r?\n/g, '\r\n');
fs.rmSync(STAGING, { recursive: true, force: true });
fs.mkdirSync(STAGING, { recursive: true });
for (const file of SCRIPTS) {
  const text = crlf(fs.readFileSync(path.join(TEMPLATE_DIR, file), 'utf8')
    .replace(/\{\{VERSION\}\}/g, VERSION)
    .replace(/\{\{NAME\}\}/g, NAME)
    .replace(/\{\{APP_ID\}\}/g, WINDOWS_APP_ID));
  if (file.endsWith('.ps1')) fs.writeFileSync(path.join(STAGING, file), '\uFEFF' + text, 'utf8');
  else fs.writeFileSync(path.join(STAGING, file), text, 'latin1');
}
fs.copyFileSync(zipPath, path.join(STAGING, zipName));

// iexpress 的配置文件。内容只能是 ANSI，所以不放中文。
// 命令里写 .\chatnogpt-setup.cmd 而不是只写文件名：有的电脑设置了“不从当前目录找程序”（NoDefaultCurrentDirectoryInExePath），
// 只写文件名时会去系统路径上找，可能找到别的程序的同名脚本。
const setupName = `${NAME}-Setup-${VERSION}.exe`;
const sedPath = path.join(DIST, 'installer.sed');
const run = args => `cmd /c .\\chatnogpt-setup.cmd${args}`;
const files = [...SCRIPTS, zipName];
const sed = [
  '[Version]',
  'Class=IEXPRESS',
  'SEDVersion=3',
  '[Options]',
  'PackagePurpose=InstallApp',
  'ShowInstallProgramWindow=1',
  'HideExtractAnimation=0',
  'UseLongFileName=1',
  'RebootMode=I',
  'InstallPrompt=%InstallPrompt%',
  'DisplayLicense=%DisplayLicense%',
  'FinishMessage=%FinishMessage%',
  'TargetName=%TargetName%',
  'FriendlyName=%FriendlyName%',
  'AppLaunched=%AppLaunched%',
  'PostInstallCmd=%PostInstallCmd%',
  'AdminQuietInstCmd=%AdminQuietInstCmd%',
  'UserQuietInstCmd=%UserQuietInstCmd%',
  'SourceFiles=SourceFiles',
  '[Strings]',
  'InstallPrompt=',
  'DisplayLicense=',
  'FinishMessage=',
  `TargetName=${path.join(DIST, setupName)}`,
  `FriendlyName=${NAME} Setup ${VERSION}`,
  `AppLaunched=${run('')}`,
  'PostInstallCmd=<None>',
  `AdminQuietInstCmd=${run(' -NoLaunch')}`,
  `UserQuietInstCmd=${run(' -NoLaunch')}`,
  ...files.map((file, index) => `FILE${index}="${file}"`),
  '[SourceFiles]',
  `SourceFiles0=${STAGING}\\`,
  '[SourceFiles0]',
  ...files.map((_file, index) => `%FILE${index}%=`),
  '',
].join('\r\n');
fs.writeFileSync(sedPath, sed, 'latin1');

console.log(`制作安装包 ${setupName}（用 iexpress，要把 ${(fs.statSync(zipPath).size / 1024 / 1024).toFixed(0)} MB 压一遍，需要一两分钟）`);
// /N 不走向导，直接按配置文件做；/Q 不显示进度窗口
const result = spawnSync('iexpress.exe', ['/N', '/Q', sedPath], { stdio: 'inherit', timeout: 15 * 60 * 1000, windowsHide: true });
if (result.error) {
  console.error(`iexpress 没有跑完：${result.error.message}`);
  process.exit(1);
}
const setupPath = path.join(DIST, setupName);
if (!fs.existsSync(setupPath)) {
  console.error(`iexpress 没有生成安装包（退出码 ${result.status}）。`);
  process.exit(1);
}
console.log(`安装包：${setupPath}`);
console.log(`体积：${(fs.statSync(setupPath).size / 1024 / 1024).toFixed(1)} MB`);
