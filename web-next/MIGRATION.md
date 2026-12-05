# 正式前端迁移方案：React + Ant Design 6 + Ant Design X

> 配合 [DESIGN.md](DESIGN.md) 看。这份文档回答三件事：怎么把现在手写的 `web/app.js` 换成这套技术，
> 现有功能（尤其是伪装、通知、插件）怎么一样不少地迁过去，以及分几步走、每步怎么验收。
> 文中「设计稿里已经验证」指的是 `web-next/` 里跑得通的东西；标「建议」「待确认」的是方案，还没有动手。

## 0. 结论

- **可以迁，而且后端基本不用动。** 所有接口、WebSocket 事件、插件后端都不变；Go 那边只改「内嵌哪个目录」和「缓存头」，三十行以内。
- **最大的两个代价**：① JS 体积从 44 KB 涨到约 421 KB（gzip，见第 3 节）；② 插件里有一个（小说阅读）没走门面、直接依赖旧前端内部，没法靠兼容层糊过去，需要单独重做。
- **五个插件可以一行不改继续工作**（海龟汤、只言片语、谁是卧底、猜数字、剧本杀组局），条件是新前端原样实现 `window.CNGP` 这一层，外加两个很小的补丁（见第 5 节）。
- **建议分 9 步走，每一步都能单独上线、单独回退**；前 6 步做完，新前端就能替代旧前端的日常使用。

## 1. 现状

| 项 | 现在 |
|---|---|
| 前端 | `web/index.html` + `style.css`（892 行）+ `app.js`（3762 行），手写原生 JS，全局变量 `state` + 直接操作 DOM |
| 内嵌 | `main.go` 里 `//go:embed web`（主站）和 `//go:embed sites`（五套皮肤），`http.FileServer` 直接对外 |
| 缓存 | 静态文件统一 `Cache-Control: no-cache`；资源靠 `?v=2.6.0` 版本号 |
| PWA | `sw.js` 手写：外壳网络优先、带 `?v=` 的资源缓存优先；`/api/`、`/ws`、`/downloads/` 永不缓存 |
| 实时 | `/ws?conv=…&token=…`；事件 `msg`、`typing`、`message_update`、`reaction`、`bot_error`；断线 2.5 秒重连并按 `after_ts` 补拉 |
| 轮询 | 侧栏会话列表 5 秒一次，页签在后台时 15 秒一次 |
| 本机存储 | `cngp_token`、`cngp_effort`、`cngp_reveal_opacity`、`cngp_sound`、`cngp_notif_banner`、`cngp_archived_<账号>`、`cngp_read_<账号>_<会话>`（只存消息 id）等 |
| 插件 | 六个，脚本是原生 JS，经 `/plugins/<名字>/<脚本>.js?v=` 注入页面 |
| 外围 | 桌面壳 Electron 33 只负责加载网址；浏览器扩展（番茄阅读桥接）用 `postMessage` 和页面通信 |
| 测试 | 只有 Go 测试（含双用户 WebSocket 端到端）；前端靠人工和无头浏览器脚本 |
| 部署 | Nginx 反代到 Go；`deploy/nginx-chatnogpt.example.conf` 里没有 gzip 配置 |

## 2. 目录、打包、内嵌、缓存

### 2.1 目标结构

过渡期两套前端并存，正式切换后旧文件删除：

```
过渡期                                   切换后
chatnogpt/                               chatnogpt/
├── main.go            ← 基本不变        ├── main.go            ← 不变
├── web/               ← 旧前端，照常    ├── web/
│   └── next/          ← 新前端产物      │   ├── index.html      ← 新前端产物
│       ├── index.html                    │   ├── assets/
│       └── assets/…                      │   └── sw.js  manifest.json  icons/
├── web-next/          ← 新前端源码      └── web-next/          ← 源码
└── sites/             ← 皮肤，不动                                   （dist 不入库）
```

- 新前端的**构建产物落进 `web/` 目录**，Go 的 `//go:embed web` 一个字都不用改，`sw.js`、`manifest.json`、`icons/` 也不用挪位置。
- 过渡期 Vite 配 `base: '/next/'`、输出到 `web/next/`；切换时改回 `base: '/'`、输出到 `web/`（先清掉旧的 `index.html` 和 `app.js`、`style.css`）。
- 切换前后用哪个界面由一个开关决定：启动参数 `-ui=legacy|next`（默认 `legacy`），另加 `?ui=next` / `?ui=legacy` 写 Cookie 覆盖，方便在线上直接对比。两套界面共用同一套接口和 WebSocket，可以同时登录使用。
- 源码目录沿用现在的 `web-next/`。正式迁移时在它的基础上长出这几块：

```
web-next/src/
  theme/            tokens.ts（唯一改样子的地方）+ 三个 css      ← 已有
  features/         sidebar / chat / overlays / pages / panels   ← 已有，接真实数据
  store/            状态：session、conversations、messages、playback、cover、ui
  api/              http.ts（带鉴权的请求，401 即登出）、ws.ts（连接、重连、补拉）
  compat/           cngp.ts（window.CNGP 门面）、cngp 事件、插件面样式、openPicker   ← 第 5 节
  mock/             假数据和场景，迁移完成后删掉
```

### 2.2 构建产物要不要入库

| 做法 | 好处 | 代价 |
|---|---|---|
| **入库（建议）** | `go build`、`go test` 仍然不需要 Node，README 里「零依赖、双击即用」不变 | 仓库多约 1.4 MB 产物；忘了重新构建就会和源码不一致 |
| 不入库，构建脚本先跑 `npm run build` | 仓库干净 | 每台构建机、每次 `go test` 都得装 Node 20 以上 |

选入库的话，配一个防漂移的检查：构建时把 `src/` 的哈希写进产物目录，加一个 Go 测试重新算一遍比对，不一致就失败（四十行左右，不需要 Node）。

### 2.3 Go 侧要改的地方（都在 `main.go`，估计三十行以内）

1. `frontendForRequest()`：按开关返回 `web` 或 `web/next` 子目录。`/s/<code>` 分享链接已经走 `serveIndex(…, fe)`，不用动。
2. 缓存头：现在对所有静态文件设 `no-cache`。改成——
   - `/next/assets/*`（切换后是 `/assets/*`，文件名带内容哈希）：`public, max-age=31536000, immutable`
   - `index.html`、`/`、`/s/*`、`sw.js`、`manifest.json`、图标：维持 `no-cache`
   - 不要加「找不到就回 `index.html`」的兜底：带哈希的资源 404 就该是 404。
3. **压缩**：`deploy/nginx-chatnogpt.example.conf` 没有开 gzip（Nginx 默认关闭），照这个配的话 JS 是原样下发的。两条路：
   - 推荐：构建时生成 `.br` / `.gz`，连同产物一起内嵌；Go 按 `Accept-Encoding` 直接发对应的预压缩文件（加 `Content-Encoding` 和 `Vary`）。任何反代都不用配，压缩率也最好（brotli 约 334 KB）。
   - 备选：在线上 Nginx 里开 gzip，并确认 `gzip_types` 包含 `application/javascript` 和 `text/css`（默认只有 `text/html`）。
4. 其余不动：插件脚本路由（`pluginbase`）、`/api/*`、`/ws`、`sites/` 五套皮肤都和主站前端无关。

### 2.4 Service Worker 与 PWA

`sw.js` 的原则一条不变：**只缓存应用外壳和带版本的静态资源，聊天数据永不落盘。** 规则微调：

| 请求 | 现在 | 迁移后 |
|---|---|---|
| 非 GET、跨域、`/api/`、`/ws`、`/downloads/` | 不拦 | 不变 |
| 带 `?v=` 的资源 | 缓存优先 | 保留（插件脚本仍然自带版本号） |
| `/assets/*`（内容哈希） | — | 新增：缓存优先 |
| 页面外壳 `/`、`/s/*` | 网络优先，断网回缓存 | 加上 `/next/`，其余不变 |
| 图标、manifest | 缓存优先 | 不变 |

- 每次发版 `VERSION` 仍然要变（用来清旧缓存），但「资产版本号」从三处（`index.html` 两处 + `sw.js`）缩到一处：应用资源文件名自带哈希，不再需要 `?v=`。建议构建时把 `package.json` 的版本号或 git 短哈希写进 `dist/sw.js`，免得手改。
- `manifest.json`、图标沿用，`theme_color` 可以改成新的背景色 `#121211`。
- 桌面壳（Electron 33，Chromium 130）只是加载同一个网址，新界面用到的 `mask-image`、`dvh`、`aspect-ratio` 它都支持，不用动。

## 3. 打包体积

实测（`node scripts/size.mjs`，React 19.3 + antd 6.7.2 + @ant-design/x 2.10.0，Vite 8，gzip）：

| | JS（gzip） | 说明 |
|---|---|---|
| **全量引入** antd 和 Ant Design X | **约 1760 KB** | 两个库的所有导出都打进去（摇不掉时的上限） |
| **只引入实际用到的**（本设计稿的构建） | **约 421 KB** | 未压缩约 1330 KB；brotli 约 334 KB；另有 CSS 34 KB（gzip 7 KB） |
| 对照：现在的 `web/app.js` | 约 44 KB | 未压缩 155 KB；`style.css` gzip 12 KB |

只引入实际用到的之后，剩下的 421 KB 大致是：

| 包 | gzip | 备注 |
|---|---|---|
| antd 本体 | 148 KB | 用到的不到三十个组件，连同它们的底层组件 |
| react-dom | 65 KB | 固定成本 |
| @ant-design/x | 38 KB | Bubble、Sender、Suggestion、Conversations、Actions、Attachments、Welcome、Prompts |
| 本项目代码 | 27 KB | 设计稿全部界面 |
| 图标 | 26 KB | 用到 42 个 |
| `@rc-component/*` 等 | 约 60 KB | 下拉、表单、菜单、触发器、滑块、图片预览…… |

几点判断：

- **X 自带的重依赖（mermaid、代码高亮、流程图）不会被带进来**——只有用到 Bubble 的 Markdown 渲染时才会。全量引入里它们占了 1 MB 多。- **试过把弹层、内嵌页、插件面板改成用到才加载**：首屏从 421 KB 降到 395 KB，但总量涨到 451 KB（每个包各自压缩，损失了包之间的重复）。省得不多，还多一次「点开弹窗先等下载」，所以设计稿里不拆。以后插件面板、阅读器这类重组件多起来再按需加载。
- 还能再省的：两个弹窗用的 `Form` 换成普通排版约省 13 KB；@ 联想不用 Cascader 约省 10 KB。都不值得现在做。
- **真正的成本不在下载一次，而在每次发版**：内容哈希 + 一年缓存 + Service Worker 缓存外壳之后，老用户只有发版后才重新下载。配合 2.3 的预压缩，弱网首次打开大约多 1–2 秒。

## 4. 现有功能逐项怎么迁

### 4.1 伪装播放队列（产品的灵魂）

**现在的做法**：对方的消息不直接出现，而是 `handleEvent → enqueueAI → pumpQueue → animateAI` 排队播放。同一时刻只播一条：先显示「思考中 · Ns」（`showTyping`，秒数每 400ms 刷新），消息到了换成「已思考 N 秒」再逐字输出（每次吐 `⌈字数 / 230⌉` 个字，间隔 26ms，句号感叹号问号换行后停 160ms）。没观察到对方打字的消息先演 0.8–2.0 秒的思考。打字提示 30 秒没下文就收起。切换会话时 `state.gen` 加一，让旧动画自己作废。机器人的 `typing` 心跳带 `elapsed_ms`，用来把秒数接回去；`bot_error` 收起思考行并提示。

**新做法**：队列放在组件外面（设计稿的 `src/store/playback.ts` 已经按这个思路写了一个假数据版，116 行），状态写进 store：

- `thinking`：当前是谁在思考、从什么时候开始。
- 消息对象上的 `typing: true`：正在逐字输出的那条。
- 界面：`Bubble.List` 加一个自定义角色 `thinking`；逐字输出用 `TypingText`。

**要注意的**：

1. 定时器和队列不能放在组件里。React 的开发模式会把副作用执行两遍，组件也可能因为父级重渲染而重渲染；放在模块级，用「代数号」作废，和现在的 `state.gen` 一个意思。
2. 切换会话时，正在打字的那条和排队的都要**落成完整消息**，不能丢，也不能在新会话里冒出来。
3. 打开一个会话时，历史消息直接静态渲染，不重放；只有「打开之后才到达」的消息进队列——和现在一致。
4. 回调（打完了、该滚动了）要用 `ref` 持有最新的那个，否则定时器里拿到的是旧闭包。
5. 「已思考 N 秒」现在刷新后就没了（历史消息的渲染路径不画这一行）。建议把时长按账号和会话存在本机（只存 id 和秒数，不存内容），历史消息也能带着这一行，更像推理模型。
6. 滚动：关掉 `Bubble.List` 自带的贴底，改成「用户贴着底部才跟随」，否则用户往上翻看历史时会被新消息拽走。

### 4.2 思考伪装·最高档（密文与圆孔透视）

**规则一条都不能少**（对照现在的实现）：

| 规则 | 现在 | 迁移时的落点 |
|---|---|---|
| 开关存本机 | `cngp_effort = max` | 同一个键，沿用 |
| 密文来自服务端的固定文稿 | `/api/cover-lines` | 同样拉一次缓存住；拉不到用内置的一段兜底 |
| 同一条消息密文永远一样 | 按消息 id 哈希取文稿 | `coverTextFor(id)`，算法照搬 |
| 别人的消息：整段文稿盖在原文上 | 两层叠在同一格 | `CoverStack` 组件（设计稿已验证） |
| 自己的消息：密文按原文字数截取，气泡大小不变 | `ownCoverText()` | 照搬 |
| 从第一个字起就在密文层输出 | 打字机打的是密文 | 打字机接在密文层上，原文层提前放好（隐藏） |
| 刷新后历史消息直接是密文，不闪原文 | 已展示过的消息 id 存在 `cngp_read_<账号>_<会话>` | 同一个键；**在 store 初始化时同步读出来，第一帧就得是密文** |
| 鼠标移上去用圆孔看原文；触屏按一下亮 1.6 秒 | 两层用互补的圆形遮罩 | `mask-image`，设计稿已验证 |
| 悬停时内容不跳动 | 原文始终参与排版 | 同样叠放，不改变布局 |
| 圆孔光圈的可见度可调 | `cngp_reveal_opacity` | 思考强度菜单里的滑杆 |
| 自己发的图片只显示 `[image]`，悬停展开 | — | 同样 |
| 别人的图片被遮住，只能用圆孔看，不能点开原图 | — | 同样 |
| 通知里不带原文 | 「收到新回复，点击查看」 | 同样 |
| 关闭后恢复真实对话 | `uncoverAll()` | 同样 |

**踩过的坑（设计稿里修过）**：圆孔半径写进 CSS 变量时必须带单位（`--hole: 140px`），不然 `radial-gradient` 整条失效，两层文字会叠在一起；`mask-image` 要同时写 `-webkit-` 前缀；光圈用固定定位，不要放进滚动容器，否则会撑大滚动高度。

**验收建议**：写一个脚本在最高档下滚动、悬停、收消息，全程用 `MutationObserver` 断言原文层的 `visibility` 只在悬停的那条上是 `visible`——任何一帧出现整屏原文都算失败。

### 4.3 通知和未读

逻辑不变，逐条对照：

| 行为 | 现在 | 备注 |
|---|---|---|
| 请求通知权限 | 登录 / 注册成功的点击里同步调用 | 迁移时放在登录按钮的点击处理里，不要放在副作用里（浏览器要求用户手势） |
| 弹系统通知 | 标题是对方名字，正文取前 120 字；每个会话一个 `tag`；**常驻不自动消失**；带图标和提示音 | 正在看这个会话且窗口有焦点时不弹 |
| 点击通知 | 聚焦窗口，切到对应会话，清掉标题计数 | — |
| 标题计数 | 页签隐藏期间收到几条，标题前就加 `(N)`；回到前台清零并标记已读 | 监听 `visibilitychange` 和 `focus` |
| 任务栏角标 | `navigator.setAppBadge(服务端未读合计 + 本地计数)` | 不支持的浏览器静默跳过 |
| 提示音 | WebAudio 两声（880Hz → 660Hz），`cngp_sound` 控制 | — |
| 开启引导条 | 没授权、且没点过「暂不」（`cngp_notif_banner`）时，显示在输入框上方 | PWA 和普通浏览器的「被拒绝」提示文案不同 |
| 侧栏未读点 | 会话的 `unread_count`；打开会话时 `POST /api/conversations/{id}/read` | 列表 5 秒轮询，后台 15 秒 |

迁移时把轮询、计数、通知都放在 store 层，组件只负责显示。

### 4.4 其余功能

| 功能 | 现在 | 迁移时 |
|---|---|---|
| 登录 / 注册 | `authView` 两个表单；注册时模型名可换 | 设计稿没画这一页；用 antd `Form` + `Input` 照现有字段做，视觉沿用 token |
| 会话列表 | 轮询；置顶 / 群聊 / 项目 / 归档 | X `Conversations`；拖会话进项目用 HTML5 拖放（设计稿只做了菜单） |
| 会话菜单 | 重命名、归档、移出项目、删除 / 退出群聊 | 同样的四项，走同样的接口 |
| 改标题 | `PATCH /api/conversations/{id}` | 「修改会话标题」弹窗 |
| 删除 | `DELETE /api/conversations/{id}`；是当前会话时切到下一个 | 确认框 |
| 分享链接 | `/s/<code>` 由前端读路径执行加入流程 | 路由里加 `/s/:code` |
| 发送 | 连着当前会话的 WebSocket 就发 WS（带 `client_msg_id`，先乐观渲染），否则走 REST；失败时把原文放回输入框 | 逻辑照搬；首尾空格的规则也照搬 |
| 图片 | 浏览器压成 WebP（≤900 KB）后上传，服务端限 1 MiB | `Attachments` 负责选图、拖图、粘贴；压缩函数照搬；图片消息用 antd `Image` |
| 撤回 / 编辑 | `DELETE` / `PATCH /api/conversations/{id}/messages/{id}`；撤回后原文放回输入框 | 操作条 + 原位编辑（设计稿已有） |
| 引用回复 | 发送时带 `reply_to` | 操作条的「回应」按钮 + 输入框上的提示条 |
| 表情回应 | `POST …/messages/{id}/react` 切换；`reaction` 事件广播 | 操作条里的表情子菜单 |
| 模型选择器 | 真人一组、机器人一组；私聊里换模型等于换一段对话 | 同样（设计稿已有） |
| 私聊自动创建 | 第一条消息发出时 `POST /api/conversations/with` | 欢迎页 + 输入框逻辑 |
| 新建会话 | 选择模型后 `POST /api/conversations/new` | 新建会话弹窗 |
| 群聊室 | `POST /api/rooms`；对话模式来自已启用插件的 `room_modes` 和运行时的 `window.cngpRoomModes` | 创建群聊室弹窗；创建后派发 `cngp:room-created` |
| 群成员 | 群主可以增删成员；`/api/users?q=` 搜索，机器人在候选里 | 群成员抽屉 |
| @ 联想 | 只在有机器人的会话里提示 | X `Suggestion` |
| 搜索 | ⌘P / Ctrl+P；全局搜索走 `/api/search`（仅数据库模式），会话内在已加载的消息里找 | 命令面板；命中后滚动到消息并高亮 |
| 插件管理 | `/api/plugins` 启停；详情步骤 | 插件页 |
| 机器人 | 面板、新建 / 设置 / 删除、私聊、群里回应方式、已删除的机器人只读 | 设计稿已有全部界面 |
| 个人设置 | 提示音、安装应用、归档列表 | 设置弹窗 |
| 五套皮肤 | `sites/` 各自独立的手写前端 | 不动 |

## 5. 插件：让它们一行不改继续工作

### 5.1 插件到底依赖什么（逐个查过脚本）

| 插件 | 用到的门面 | 门面以外的依赖 |
|---|---|---|
| 剧本杀组局 `murder-mystery.js` | `api`、`context`、`on`、`roomMode`、`send`、`toast` | 无 |
| 只言片语 `dixit.js` | `api`、`context`、`on`、`roomMode`、`send`、`toast`、`drawer.setPanel`、`drawer.refresh` | **自己不带样式**，面板全靠基座 `style.css` 里的 `.dx-*` 那一段 |
| 谁是卧底 `undercover.js` | `api`、`context`、`on`、`roomMode`、`toast`、`drawer.setPanel`、`drawer.refresh` | 同上：`.dx-btn`、`.dx-tag`、`.dx-hint`、`.dx-clue` 和 `.uc-*` |
| 猜数字 `guess-number.js` | 同谁是卧底 | 同上：`.dx-btn`、`.dx-tag`、`.dx-hint`、`.uc-panel` |
| 海龟汤 `soup.js` | 上面这些之外还有 `actions.register`、`actions.refresh`、`secureBlock` | 样式是自己注入的（颜色写死成旧版的值）；另外直接调用了基座的全局函数 **`openPicker()`** 选故事本 |
| 小说阅读 `novel.js` | 只用了一部分门面 | **直接读写基座内部**，见 5.3 |

（表里的成员都省略了 `CNGP.` 前缀。）

结论：前五个只靠门面就能活，需要补的只有三样——门面本身、约四十行旧样式、一个 `openPicker` 全局函数。

### 5.2 兼容层怎么搭（`web-next/src/compat/`）

**① `cngp.ts`：原样实现 `window.CNGP`，`version` 仍是 3。**

| 成员 | 新实现 |
|---|---|
| `api(path, opts)` | 带鉴权的 `fetch`；`body` 是对象就转 JSON；出错抛 `Error(服务端的 error)`；401 本地登出 |
| `send(text, {replyTo})` | 走和手动发送完全相同的通道：连着当前会话就发 WebSocket，否则 `POST …/send`；**不能绕开伪装** |
| `toast(msg)`、`confirm({title, body, okText, danger, onOk})` | antd 的 `message` 和 `modal.confirm` |
| `context()` | 从 store 取只读快照 `{ me, conv, coverMode }`；`conv` 保持原字段（`id`、`kind`、`creator_id`、`members[{id, nickname, is_bot}]`） |
| `on(name, fn)` | 订阅 `cngp:<name>` 自定义事件 |
| `roomMode({id, label})` | 推进 `window.cngpRoomModes` |
| `drawer.setPanel / close / isOpen / refresh` | antd `Drawer`（非模态、桌面停靠、手机全屏）；抽屉正文是一个**不受 React 管理的 `div`**，`render(el, ctx)` 在挂载后调用，`refresh()` 再调一次；「用户在这个会话里收起过」照记 |
| `actions.register(spec)`、`actions.refresh()` | 注册表放 store；操作条按 `append` / `replace:<id>` / `hide:<id>` 声明式渲染，`match(ctx)` 在渲染时求值；`refresh()` 让版本号加一触发重渲染；后注册覆盖先注册时在控制台告警 |
| `secureBlock(text, {tag, key, className})` | 返回一个**真实的 DOM 节点**（不是 React）：按 `CoverStack` 的结构拼出来，直接用新的密文层和圆孔样式。插件只是把这个节点放进自己的面板，不会去动里面，所以用新类名没有问题——顺带修掉了旧版的明文问题（见 5.4） |
| `react(msgId, emoji)` | 和操作条里的表情走同一个接口 |

**② 事件，结构和触发时机都照旧：**

| 事件 | 什么时候发 |
|---|---|
| `cngp:plugins-loaded` | 启用插件的脚本都注入完之后 |
| `cngp:conv-opened`（`{id, conv}`） | 每次会话渲染完；**插件加载完成时如果已经开着会话，要再补发一次**（见 5.4 第 3 条） |
| `cngp:room-created`（`{conv, mode}`） | 创建群聊室成功、且选了插件模式时 |
| `cngp:message-actions`（`{row, actions, content}`） | 别人消息的操作条渲染完。`actions` 给一个 React 不管理的空容器（`msg-actions-plugin`），`row` 给消息根节点；插件往里追加的节点 React 不会碰。目前没有插件用这个通道，留着是为了兼容 |

**③ `plugin-surface.css`：插件生成的 DOM 需要的旧样式。** 把 `web/style.css` 里 `.dx-*`、`.uc-*` 那一段（约四十行）原样搬过来，只在抽屉挂载点下面生效。海龟汤自己的样式颜色是写死的（`#262626` 等），不改也能用；想统一观感，可以在挂载点下用 CSS 变量覆盖它的几个类，这属于基座一侧的事，插件不用动。

**④ `openPicker(title)`：** 挂一个同名全局函数，返回 `{ panel, close }`——antd `Modal` 加一块不受 React 管理的正文。海龟汤的故事本选择器靠它。

**⑤ 加载顺序：** 先有 `window.CNGP` 和 `window.cngpRoomModes`，再按 `/api/plugins` 的目录注入启用插件的 `<script>`（和现在的 `ensurePluginScript` 一样），最后派发 `plugins-loaded`。

### 5.3 例外：小说阅读插件

`novel.js` 没有走门面。它直接读写基座的全局 `state`（`cur`、`ws`、`gen`、`queue`、`animating`、`thinkingRow`、`curInfo`、`lastRenderTS`、`target.custom`……），调用基座内部函数（`$`、`api`、`toast`、`openPicker`、`appendOwn`、`appendAIRow`、`bindFlashlight`、`openSimulationPopover`……），依赖一堆旧的 DOM id（`#messages`、`#msgScroll`、`#convTitle`、`#modalRoot`、`#btnRenameConv`、`#btnGroupMembers`）和旧的类名；反过来基座也调用它的全局函数（`novelAddToMenu`、`novelRenderList`、`novelSelect`、`novelSend`、`novelSave`、`novelCoverTextFor`、`novelCoverMode`……）。这在 React 里没法靠兼容层糊出来。

三个选项：

| 选项 | 做法 | 评价 |
|---|---|---|
| **A（建议）** | 用 React 重做小说阅读的前端；后端接口 `/api/plugins/novel-reader/*` 和浏览器扩展的 `postMessage` 协议（`cngp-reader-ready` / `request` / `response`）都不变 | 工作量最大，但一次到位。它的界面（阅读面板、章节目录、框选透视范围）本来也是最需要重做的。重做完成前，新前端里这个插件标「请在旧版界面使用」，靠切换开关回旧版 |
| B | 打开阅读会话时，在新界面里嵌一个加载旧前端的 iframe | 最快；但两套界面并存、登录态要传、体验割裂 |
| C | 伪造一批全局变量和 DOM 去骗过 `novel.js` | 脆弱，基座每次改动都可能弄坏它，不建议 |

### 5.4 读旧代码时顺带发现的三个问题（没有改，只记录）

1. **`CNGP.secureBlock` 在旧版里是明文的。** 它生成的行只有 `msg-ai covered` 两个类，而 `style.css` 里所有「盖住原文」的规则都要求同时有 `msg-real`。结果是：开了思考伪装·最高，普通消息是密文，海龟汤面板里的谜底却一直是明文。我用现有的 `style.css` 加同样的 DOM 结构做过静态验证（密文层 `display: none`、原文可见），没有在运行中的页面里复现。修法是给那一行补上 `msg-real`，或者把它放进消息流用的同一套结构。
2. **插件可能错过第一次「会话打开」事件。** `showApp()` 里插件脚本是异步注入的，而第一次打开会话不等它们；脚本加载完之前如果会话已经打开，插件收不到这次的 `cngp:conv-opened`，要等下一次切换会话才开始工作。从代码顺序上看是可能的，没有实测。
3. `handleEvent` 里处理 `reaction` 的那一段重复写了两遍（第二遍是空的）。无害，迁移时自然就没了。

### 5.5 怎么验收「插件一行没改」

- `git diff --stat plugins/` 为空。
- 五个插件各写一段冒烟：在测试环境里**真实加载插件脚本**，走一遍核心路径——创建带模式的群聊 → 右侧出现面板 → 操作条出现插件注册的按钮 → 点按钮发出一条引用回复 → 面板刷新。断言页面上的节点和发出的请求。
- 海龟汤多验一条：谜底在面板里是密文，悬停才有圆孔。

## 6. 状态和数据层

- 不需要 Redux。设计稿用的是一个 60 行的 `createStore`（`useSyncExternalStore`），正式版可以继续用，或者换 Zustand（不到 1 KB）。
- 建议切成六块：`session`（登录态）、`conversations`（列表和轮询）、`messages`（按会话分页、已见过的消息 id、断线补拉的游标）、`playback`（播放队列）、`cover`（伪装开关、文稿、已展示的消息 id）、`ui`（弹层、抽屉、输入框）。
- 本机存储的键名**沿用旧名**，这样用户在两套界面之间切换、或者回退版本时设置不丢。照旧只存 id 和设置，不存消息内容。
- 原文和密文都只在客户端，服务端不参与伪装。

## 7. 分步计划和验收标准

每一步都小步提交、可以单独回退。规模：S 是一两天的事，M 是一周上下，L 是两周以上（粗略的相对大小，没有换算成人日）。

| 步 | 做什么 | 验收标准 | 回退 |
|---|---|---|---|
| **0** | 定稿视觉：强调色、引用是否常驻、消息字号等（DESIGN.md 第 9、10 节） | 拍板清单 | — |
| **1** S | 工程接入：Vite 产物进 `web/next/`、`-ui` 开关、缓存头、预压缩、Service Worker 规则。**先不带任何功能**，新界面只显示一个占位页 | ① 默认启动和现在完全一样；② `?ui=next` 能打开占位页，引用的资源全部 200 且带长缓存头；③ 响应头里有 `content-encoding`；④ 改 `VERSION` 后旧缓存被清；⑤ 断网时外壳能打开；⑥ `go test ./...` 通过，并新增两条：资源都存在、产物和源码的哈希一致 | 开关默认 `legacy` |
| **2** M | 数据层 + 登录 + 会话列表 + 收发：接 `/api/me`、会话、历史消息、WebSocket；此时消息到达后**直接显示**（先不做伪装）；图片、撤回、编辑、引用、回应一并接上 | 双账号端到端：① A 发 B 收，B 发 A 收；② 刷新后历史一致；③ 断网 10 秒再连，断开期间的消息按顺序补齐且不重复；④ 发送失败原文回到输入框；⑤ 图片上传、下载、预览正常；⑥ 旧界面同时在线互不影响 | 开关 |
| **3** M | 伪装播放队列 | 用假事件脚本：① 对方开始打字 1 秒内出现「思考中 · Ns」，每秒加一；② 消息到达后换成「已思考 N 秒」，N 和实际思考时长相差不超过 1；③ 连发三条严格逐条播放；④ 播放中切走再切回，消息完整、不重放；⑤ 1000 字的消息 10 秒内打完；⑥ 句号后有停顿；⑦ 机器人思考超过 30 秒不出错 | 开关（退回第 2 步的直接显示） |
| **4** M | 思考伪装·最高档 | 4.2 的规则表逐条过；外加：① 全程脚本断言不出现整屏原文；② 同一条消息刷新十次密文一致；③ 悬停前后气泡的位置和尺寸不变；④ 触屏按一下亮 1.6 秒；⑤ 关闭后恢复 | 思考强度菜单关掉即可 |
| **5** M | 插件兼容层：`window.CNGP`、事件、`plugin-surface.css`、`openPicker`；加载插件的流程 | 5.5 的验收；`git diff --stat plugins/` 为空 | 开关 |
| **6** S | 通知和未读 | 4.3 的表逐条过；DevTools 里看不到任何 `/api/` 的缓存 | — |
| **7** M | 补齐其余界面：新建会话、创建群聊室、群成员、会话菜单、拖进项目、搜索（全局和会话内）、个人设置、插件页、机器人全套 | 对照 README 的功能清单逐项走查；`go test ./...`（含 `bot_test.go`）通过 | 开关 |
| **8** L | 小说阅读重做（选项 A），浏览器扩展不用改 | 用扩展和 TXT 两条路径各读一章；框选透视范围可用；伪装规则和 4.2 一致 | 这个插件在新界面里标「暂不可用」 |
| **9** S | 切流和收尾：默认切到新界面；观察一个版本后删除旧前端文件；更新 README、CONTRIBUTING、`plugins/README.md`（写明插件 DOM 依赖的样式由基座提供） | 线上跑一周没有回退；仓库里不再有 `web/app.js` | 发版回滚（部署流程里本来就带 `.bak` 自动回滚） |

第 2 到第 7 步做完，新前端就覆盖了日常使用的全部功能。

**测试怎么补**：现有的是 Go 测试 + 人工浏览器脚本。迁移时加两层薄的就行——纯逻辑用 Vitest（播放队列用假时钟、密文的确定性、等长截取、搜索摘要、@ 的识别、时间分割线规则），再加一个双账号的浏览器冒烟（沿用现在「无头 Chrome + CDP」的做法）。

## 8. 风险清单

| 风险 | 影响 | 对策 |
|---|---|---|
| **体积涨十倍**（44 → 421 KB gzip） | 弱网首次打开慢 1–2 秒 | 预压缩 + 长缓存 + Service Worker 缓存外壳；上线前在线上实测一次首次打开 |
| **小说阅读插件** | 迁移期间它只能在新界面里标「暂不可用」 | 单独一步重做；靠开关回旧版 |
| **最高档第一帧闪原文** | 伪装失效一次就够糟 | store 初始化时同步读本机设置；加「全程不出现原文」的自动断言 |
| **定时器和 React 的渲染方式打架** | 动画重复、停不下来、泄漏 | 队列放组件外；副作用里的定时器在清理函数里清掉；用假时钟写测试 |
| **线上 Nginx 没开 gzip** | 1.33 MB 原样下发 | 2.3 的预压缩方案，或改 Nginx 配置并实测响应头 |
| **构建产物入库后忘了重新构建** | 线上跑的是旧代码 | 产物和源码的哈希一致性测试 |
| **两个远端不同步、主线直接推** | 迁移期间旧前端的改动漏掉 | 迁移期间旧前端只修 bug；每个 bug 两边都改；`feature/bots` 尽早合并，迁移分支从它切出 |
| **antd / X 升级带来的破坏性变化** | 升级即回归 | `package.json` 锁精确版本（现在就是）；升级当成一次独立的小迁移 |
| **设计稿没验证的交互** | 迁移时才发现问题 | 见第 9 节，优先在第 2、3 步验证 |
| **插件界面的观感** | 插件自带的面板和新界面的精致度不匹配 | 先保证能用；之后再由各插件自己（或基座的覆盖样式）统一 |

## 9. 设计稿验证了什么、没验证什么

**已经验证（在 `web-next/` 里跑得通、截过图）**

- antd 6 + X 2 + React 19 能搭出全部关键界面，暗色算法加 token 定制可以做到不逐个覆盖组件样式。
- `Bubble.List` 顶部对齐加自己管「贴底才跟随」是可行的。
- 密文和圆孔透视在 React 里可行（两层叠放 + 互补 `mask-image` + 固定定位的光圈，鼠标和触屏都试过）。
- 非模态的 `Drawer` 可以在桌面上停靠并挤窄对话区，手机上全屏。
- 操作条按注册表声明式渲染（海龟汤的裁决按钮就是按这个方式写的）。
- `Sender` 可以做成「上输入、下工具栏」的两层结构；`Attachments` 既能当按钮也能当预览；`Suggestion` 能做 @ 联想。
- 手机 390 宽下侧栏、对话、输入框、弹窗、面板都能正常显示。
- 生产构建能跑（最终截图就是从构建产物拍的）。

**没验证**

- 所有数据都是假的，没有连过后端；WebSocket、断线补拉、真实图片上传都没有跑过。
- 播放队列只是假数据版，没有对接真实的 `typing` / `msg` 事件，也没有用假时钟测过。
- 插件面板（海龟汤）是按理想形态用 antd 画的，**不是 `soup.js` 渲染出来的**；兼容层还没有写。
- `Attachments` 的拖图、粘贴没有用真实文件试过；图片灯箱只用了 antd `Image` 的默认预览，没有做缩放和拖拽。
- 没有写任何自动化测试。
- 没有在 Safari、Firefox、真机上看过；只在 Chrome 的无头模式（桌面 1440、手机 390）下验证过。
