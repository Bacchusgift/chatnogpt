# ChatNoGPT 主站前端（web-next/）

React 19 + Ant Design 6 + Ant Design X 2 + Vite 8 + TypeScript。视觉方向是 **C「深空光晕」**：垫在底下的深空壁纸、盖在壁纸上的玻璃侧栏、一团随状态变化的光晕、玻璃的顶栏和输入框、自带的 Inter + 思源黑体。侧栏照「伙伴」列表的样子做：一行是一枚大头像加名字和摘要，机器人有自己的插画形象。

- 设计说明（配色、字体、光晕、组件对应、改版对照表、35 条自查、截图清单）：[DESIGN.md](DESIGN.md)
- 从旧界面迁过来的过程（留作历史）：[MIGRATION.md](MIGRATION.md)

这里是主站唯一的界面，已经接上后端（v2.7.0 起）。只有地址带 `?demo` 或 `?s=场景` 时，才是设计稿那一套写死的假数据。

## 怎么跑

需要 Node 20.19 以上（本机是 24）。第一次先装依赖：

```bash
cd web-next
npm install            # 网络不通就换镜像：npm install --registry=https://registry.npmmirror.com
npm run dev            # 打开 http://127.0.0.1:5173/?demo（假数据）。不带参数是接后端的正式模式，开发服务器没有配代理
```

字体随依赖一起装（两个 `@fontsource-variable` 包），不引用任何外部字体服务。

壁纸和十二个机器人的形象是生成好的，已经在 `src/assets/` 里，不用另外做什么。想换：`npm run wallpaper`（改 `scripts/wallpaper.mjs` 顶上的参数）、`npm run avatars`（改 `scripts/avatars.mjs` 里的 `PRESETS`）；两个脚本都用本机的 Chrome 或 Edge。

## 可以点的地方

- 左侧切换会话。一行是一枚大头像 + 名字 + 上一条的摘要，右边是时间或者未读点；机器人的对话在最上面单独一组，它正在思考时头像外圈有一圈呼吸的光环。悬停会话出「…」菜单（置顶、修改标题、归档、删除）。左上角只有「新建会话」，搜索、机器人、插件在左下角那一排图标里。
- 输入框里发一条消息：右侧出现强调色的气泡，对方先「思考中 · Ns」（带一行正在做什么），再「已思考 N 秒」并逐字输出。有人思考时，输入框后面的光晕会亮一些。
- 悬停别人的消息：五个图标的操作条（复制、重新生成、赞或踩、回复、表情），名字旁边出现时间。
- 点输入框右边的胶囊（模型名 / 「群聊 · N 人」）：模型、机器人、群成员在上面；思考强度、透视光圈可见度、提示音、权限、项目在下面。把思考强度切到「最高」：整个对话变成技术文稿，鼠标移上去用圆孔看原文。
- 输入 `@` 弹出成员联想（在有机器人的群里）。
- 左下角账号菜单里可以切换强调色（电蓝 / 紫）。
- 「机器人」是名册（分「我的」「团队的」），一张卡片是一个机器人：大的插画头像、名字、可见范围、一句话介绍、上一条消息的摘要、用的哪个模型。点卡片进入和它的那段对话；再点对话顶栏的大头像，右侧展开「机器人设置」（自己创建的可以直接换形象、改资料、换模型，别人的只能看）。
- 新建机器人时第一件事是「选一个形象」：十二枚插画头像里挑一个。「模型」是下拉，按供应商分组，不选就用站点默认。
- 「个人设置」里的「模型供应商」只有管理员看得到：添加 OpenAI 兼容的接口（地址、密钥），「获取模型」勾上要用的，「测试连接」在密钥旁边；
  模型上可以「设为默认」。抽屉里的列表、添加、编辑是同一扇抽屉切换，手机上占满一屏。密钥只在表单里出现，存下以后只看得到末四位。
  管理员是环境变量 `CHATNOGPT_ADMINS` 列出的账号，没配时是最早注册的那个（`?s=settings` 的假数据里是管理员）。
- 地址后面加 `?lite=1` 可以强制走低端设备的方案（玻璃变成不透明的面，壁纸不显示，光晕不呼吸）。
- 把浏览器窗口缩到 768 以下就是手机布局。

## 直接打开某个界面状态

在地址后面加 `?s=场景名`，比如 <http://127.0.0.1:5173/?s=cover>。全部场景在 `src/mock/scenarios.ts`，常用的：

| 场景 | 画面 |
|---|---|
| `typing` `thinking` `thinking-bot` `cover` | 打字机输出中、思考中、机器人思考中、思考伪装·最高 |
| `glow-welcome` `glow-thinking` `glow-cover` | 方向 C 特有的三种画面：空会话的光晕、思考时的光亮、密文压在光晕上（桌面和手机共用） |
| `welcome` `bot` `reply` `attach` `mention` | 欢迎页、机器人私聊、正在引用、待发送图片、@ 联想 |
| `new-conv` `create-room` `members` `bot-new` `rename` `delete` | 各个弹层 |
| `bot-edit` `bot-panel-readonly` `bot-welcome` | 机器人对话 + 右侧的设置面板（创建者）、只读的资料面板（别人）、第一次打开团队机器人时的名片；`bot-new` 配合截图脚本里的 `click:bot-model` 可以拍「模型」下拉 |
| `search` `search-conv` `drawer` `bots` `plugins` `settings` | 搜索、会话内搜索、插件面板、机器人名册、插件页、设置 |
| `accent-violet` | 备选强调色：紫 |
| `m-sidebar` `m-chat` `m-typing` `m-mention` `m-new-conv` `m-drawer` `m-members` `m-welcome` `m-bots` `m-bot-panel` | 手机（把窗口缩到手机宽度再看）：最后两个是名册和全屏的设置面板 |

再加 `&toast=文字` 可以直接弹一条轻提示。

## 目录

```
web-next/
├── src/
│   ├── theme/        tokens.ts（所有颜色、字号、圆角、阴影、动效都在这）、names.ts（群聊里名字的颜色）+ 三个 css
│   ├── assets/       壁纸（一张 WebP）+ avatars/（十二个预设形象的 SVG 和它们的清单），都是 scripts/ 生成出来的
│   ├── features/
│   │   ├── sidebar/      侧栏
│   │   ├── chat/         对话区：ChatStage（骨架、顶栏、光晕）、MessageList、MessageParts（消息零件）、Composer（输入框）、lastLine.ts（侧栏和名册里「上一条的摘要」）
│   │   ├── overlays/     弹层：新建会话、创建群聊室、群成员、新建机器人、搜索、设置等
│   │   ├── panels/       右侧面板：插件（海龟汤）、机器人资料与设置
│   │   ├── pages/        内嵌页：机器人名册、插件
│   │   └── ui/           共用的小零件（机器人标签、插画头像 BotAvatar、真人 / 群聊的头像、机器人资料的表单字段等）
│   ├── store/        app.ts（状态和动作）、playback.ts（伪装播放队列）
│   ├── mock/         data.ts（假数据）、scenarios.ts（?s= 场景）
│   └── lib/          极简的 store、时间格式化
├── public/           图标、manifest、示例图片
└── scripts/          截图、量体积、量字体、对比度自查、生成壁纸和形象、调试
```

## 其它命令

```bash
npm run typecheck                        # 只做类型检查
npm run build:web                       # 正式产物到 ../web/next/，要提交（见下面「正式产物」）
npm run verify:next                     # 主站的浏览器验收，十七八分钟上下，要本机有 Chrome 或 Edge（见 MIGRATION.md 7.1、11.7）
npm run build && npx vite preview        # 构建并预览产物（http://127.0.0.1:4173/）
npm run size                             # 量 JS 体积（gzip），并和全量引入对比；ALL=1 列出每个包
npm run fonts                            # 量字体：打进产物多少、首屏实际下载多少（要起预览）
npm run contrast                         # 文字对比度自查，低于 4.5:1 的报出来（要开着 npm run dev）；DUMP=1 会把不够的画面存两张截图到 .tmp/
npm run wallpaper                        # 重新生成壁纸 src/assets/wallpaper-space.webp，并报各区亮度
npm run avatars                          # 重新生成十二个预设形象 src/assets/avatars/
node scripts/shoot.mjs [输出目录]          # 截图：桌面 1440×900 和手机 390×844 各一套
node scripts/inspect.mjs [场景名] [--mobile] [--click=按钮]   # 打印页面元素尺寸和报错，调试用
```

截图、对比度、生成壁纸这几个脚本都用本机已装的 Chrome 或 Edge，不用另外下载浏览器。截图会等自带字体就绪再拍。`ONLY=01,15` 只拍某几张，`VIEW=mobile` 只拍手机，`BASE=http://127.0.0.1:4173` 从构建产物拍。

## 正式产物（web/next/）

上面的 `npm run build` 出的是设计稿的预览产物（`dist/`）。交给 Go 内嵌的正式产物是另一条命令：

```bash
npm run build:web        # 产物落到 ../web/next/，要提交进仓库
```

和 `npm run build` 的区别：

- base 是 `/next/`：主站的资源都挂在 `/next/` 下，入口页在根路径（Go 在 `/`、`/next/`、`/s/<code>` 上发的都是 `web/next/index.html`）。
- 图标和 manifest 对外的是 `web/` 根下那一份，产物里不留副本。
- `public/sw.js` 是主站的 Service Worker（在 `/next/sw.js`，接管整个站点）；`web/` 根下的 `sw.js` 是以前旧界面那个地址上只做清理的最后一版。
- HTML、JS、CSS、SVG 预压缩成 `.gz` 和 `.br`，Go 按浏览器的 `Accept-Encoding` 直接发；字体本来就是压缩过的，不做。
- 写出 `web/next/_build-manifest.json`，记着源码和产物各自的哈希。

**改了参与构建的文件就要重新跑 `npm run build:web`，并把 `web/next/` 整个目录一起提交。** 参与构建的是 `src/`、`public/`、`index.html`、`package.json`、`package-lock.json`、`tsconfig.json`、`vite.config.ts` 和 `scripts/build-web.mjs`。`go test` 会照着清单重新算一遍哈希，不一致就失败，不需要 Node。`web/next/` 里的东西只能由这条命令生成，不要手改：预压缩的副本必须和原文件一致。

主站只有这一套界面，没有切换的开关：根路径直接出 `web/next/index.html`。`web_ui_test.go` 盯着入口、缓存头、预压缩和两份 Service Worker；五套皮肤（`sites/`）按主机名出，不受影响。

字体是 OFL-1.1，Inter 和思源黑体（Noto Sans SC）的许可声明在 [licenses/](licenses/)，随程序分发时要带上。

## 说明

- `node_modules/`、`dist/`、`.tmp/` 都不入库。
- 验收脚本在 `scripts/verify/`：`npm run verify:next` 是主站的浏览器验收（见 MIGRATION.md 7.1），`npm run verify:api` 把后端接口逐条走一遍。
