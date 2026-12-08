# ChatNoGPT 桌面客户端（Electron）

把网页包成独立的桌面应用。这一版（1.2.0）接上了新界面（`web-next/`），并在 Windows 11 的真窗口里实测过。壳做的事：

- **窗口**：没有系统标题栏，但保留系统的最小化、最大化、关闭（Windows 11 在右上角，macOS 是红绿灯）；窗口底色和新界面一致。
- **半透明**：Windows 11 用系统的亚克力材质，页面画成透明的地方透出桌面；不支持的系统自动退回深色底。材质按应用主题（深色）画，不跟随系统外观——系统是浅色时也是深色玻璃（macOS 的毛玻璃同理）。
- **启动画面、断网页面**：内嵌在程序里，不依赖网络。断网页面说明原因，提供“重试”和“在浏览器中打开”。
- **托盘**：线条图标（深色、浅色任务栏各一张），菜单是中文的“显示 / 退出”，有未读时图标角上加一个点。
- **未读**：任务栏图标、托盘、程序坞上都是一个小圆点，不显示数字。窗口缩到托盘以后任务栏上就没有它的按钮了，这时的未读只体现在托盘图标上。
- **最小化也算“看不到”**：窗口最小化期间页面是 `hidden`（并照常派发 `visibilitychange`），后台收消息的逻辑和浏览器页签一致。
- **通知**：点了系统通知，窗口显示并聚焦。
- **只停在配置的站点上**：其它链接一律交给系统浏览器。
- 关闭窗口缩到托盘，单实例，再次启动时把窗口调出来。

新前端要怎么配合，见 [INTEGRATION.md](INTEGRATION.md)。壳里没有为旧界面准备的兼容代码。

## 目录

```
desktop/
  main.js            入口，只负责启动 lib/app.js
  preload.js         页面和壳之间的桥（见 INTEGRATION.md）
  lib/
    app.js           整体流程：单实例、托盘、启动画面、主窗口
    main-window.js   窗口外观、导航规则
    loader.js        加载流程：启动画面 → 页面，或断网页面
    splash.js        启动画面窗口
    pages.js         生成内嵌页面的地址
    platform.js      判断这台机器能用什么材质、什么系统按钮
    tray.js          托盘图标和菜单
    unread.js        未读状态
    config.js        品牌颜色和尺寸、默认地址
  pages/             启动画面、断网页面
  icons/  icon.ico  icon.icns
  scripts/           生成图标（build-icons.js）、打包（dist.js）、做安装包（make-installer.js）
  installer/         安装包里带的安装、卸载脚本
  test/              验收脚本：run.js 入口，shell-main.js 基础场景，scenario-next.js 新界面，scenario-active.js 窗口在前台时
```

## 开发运行

```sh
cd desktop
npm install
npm start
```

默认加载 `https://chatnogpt.autowired.cn/`。`desktop/.npmrc` 里配的是国内镜像（npm 和 Electron 二进制都走镜像）。

改地址用环境变量，或者直接把地址当参数：

```sh
CHATNOGPT_URL=http://127.0.0.1:8080/ npm start      # PowerShell：$env:CHATNOGPT_URL = "http://127.0.0.1:8080/"
npx electron . http://127.0.0.1:8080/
```

排查问题时可以手动换材质：`CHATNOGPT_MATERIAL=mica` 或 `none`。系统本身不支持材质时这个变量不起作用。

## 验收测试

```sh
npm test                                            # 基础场景，不需要后端
node test/run.js --app http://127.0.0.1:18089/      # 再加上新界面的场景
```

每个场景拉起一个 Electron 进程，加载真正的 `lib/app.js`，自己截图、自己核对，结果和截图写在输出目录（默认 `test/out/`）。
运行时会在屏幕左下角短暂出现窗口，默认不抢焦点，测完自动关闭。

`--app` 需要一个用 `-ui=next` 起的本地 Go 服务，数据目录用临时的，例如在仓库根目录：

```powershell
go run . -addr 127.0.0.1:18089 -data "$env:TEMP\chatnogpt-test-data" -open=false -sites "" -ui next
```

| 场景 | 看什么 |
| --- | --- |
| `startup` | 启动画面 → 页面加载完换成主窗口 |
| `bridge` | 页面和壳之间的约定：标记、拖动区、给系统按钮让位、未读角标、通知点击、站外链接、最小化 |
| `csp` | 同一个页面带上很严的内容安全策略 |
| `offline` | 断网页面，点“重试” |
| `tray` | 托盘菜单和图标 |
| `app`（要带 `--app`） | 新界面在壳里的样子：玻璃、拖动区、失去焦点时侧栏的字看不看得清、下拉菜单、右侧面板、内嵌页、未读、通知点击、托盘、单实例、站外链接 |

给这个服务一份能读到的 `llm.json`（照 `llm.example.json` 抄一份就行，模型不通也可以），`app` 场景里还会建一个机器人，用来打开右侧面板。

其它参数：

- `--only startup,offline` 只跑指定场景。
- `--focus` 按真实行为显示和聚焦窗口（会多跑一个 `focus` 场景，会抢焦点）。
- `--raise` 把要看系统材质的几张截图临时提到最前面，从屏幕上截；不带它时截图一律抓窗口自己画的内容。
- `--only active,active-next --focus --app <地址>` 是两个要把窗口真正拿到前台的场景：看亚克力在前台时的样子，垫两种“壁纸”量侧栏上的字看不看得清。只在这台电脑连续十分钟没有人操作时才真的做，否则只记一笔“跳过了”。它们要在显示器开着的时候跑：显示器休眠或者没接（比如人不在、只远程用）时系统不画材质的模糊，屏幕上的画面也会留着已经关掉的窗口。`active-next` 靠“换了壁纸，侧栏的底色要跟着变、换回去要变回来”发现这种情况并宣布这一轮不算数；`active` 那一项会不过。
- 汇总里整个场景没跑的写“跳过”，跑了但其中几项因为当时的条件没测的写“SKIP”并带原因，都不算通过。
- `--only probe --focus` 排查用：窗口在前台时，置顶和不置顶看到的材质不一样。

## 打包

```sh
npm run dist        # Windows 便携版（x64）：desktop/dist/ChatNoGPT-win32-x64/，约 270 MB
npm run dist:win    # 同上，另外压一个 zip：desktop/dist/ChatNoGPT-<版本>-win32-x64.zip，约 110 MB
npm run installer   # 安装包：desktop/dist/ChatNoGPT-Setup-<版本>.exe，约 110 MB（要先跑 dist:win）
npm run dist:mac    # macOS 通用二进制：desktop/dist/ChatNoGPT-darwin-universal/ChatNoGPT.app，以及 ChatNoGPT-<版本>-macos-universal.zip
```

- **Windows 便携版**是一个文件夹，整个拷到哪都能跑，入口是 `ChatNoGPT.exe`。不写注册表，登录状态存在用户的 `%APPDATA%\ChatNoGPT`。
- **安装包**用 Windows 自带的 iexpress 做成自解压包，不引第三方的安装包工具。装到当前用户的 `%LOCALAPPDATA%\Programs\ChatNoGPT`，不需要管理员权限；开始菜单里有“ChatNoGPT”和“卸载 ChatNoGPT”两个快捷方式；“设置 → 应用”里有一条，可以从那里卸载；装完自动启动。静默安装（不启动）是 `ChatNoGPT-Setup-<版本>.exe /Q`。过程记在 `%TEMP%\ChatNoGPT-Setup.log`。卸载不动 `%APPDATA%\ChatNoGPT` 里的登录状态和设置。
- **都没有签名。** Windows 第一次运行便携版的 `ChatNoGPT.exe` 或安装包时会弹“Windows 已保护你的电脑”，点“更多信息”，再点“仍要运行”。有的杀毒软件会多问一次，原因相同。macOS 的包没有签名也没有公证：从网上下载后第一次打开会被拦住，在“系统设置 → 隐私与安全性”里点“仍要打开”；如果提示“已损坏”，在终端里执行 `xattr -dr com.apple.quarantine /Applications/ChatNoGPT.app`。
- **macOS 的包只能在 macOS 上打**（通用二进制要用苹果自带的工具把两种芯片的版本合起来）。在 Mac 上装好 Node、拉下仓库，在 `desktop/` 里依次运行 `npm install` 和 `npm run dist:mac`。在 Windows 上运行 `dist:mac` 会直接说明这一点。
- **云端打包**：`.github/workflows/desktop.yml`。推送到 `cindy/desktop-release` 分支（改动了 `desktop/` 或这个工作流文件）或者推 `v` 开头的标签时，GitHub Actions 在 Windows 和 macOS 上各打一个包，zip 以构建产物的形式上传，名字带平台和版本。建 Release 不在工作流里做。
- 没有自动更新。版本号在 `package.json` 的 `version`；升版本用 `npm version x.y.z --no-git-tag-version`，锁文件会一起改。
- 图标已经生成好放在仓库里，平时不用重新生成；改了 `scripts/build-icons.js` 里的图形以后运行 `npm run icons`。

## 不同系统上的差别

| | Windows 11 22H2 及以上 | Windows 10、关了“透明效果” | macOS |
| --- | --- | --- | --- |
| 系统按钮 | 右上角，盖在页面上 | 保留系统标题栏 | 左上角红绿灯 |
| 半透明 | 亚克力 | 没有，深色底 `#0d0e14` | 系统的毛玻璃 |
| 未读提示 | 任务栏小圆点 + 托盘 | 托盘 | 程序坞圆点 + 托盘 |

Windows 11 上窗口失去焦点时，系统会把亚克力换成一整块纯色，回到前台再恢复。页面写文字时要注意这一点，详见 INTEGRATION.md 第 3 节。

这一版只在 Windows 11（内部版本 22631）上验证过；macOS 的部分写了，云端也能打出包来，但还没有在 Mac 上跑过。
