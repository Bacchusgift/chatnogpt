# ChatNoGPT 新界面设计稿

React 19 + Ant Design 6 + Ant Design X 2 + Vite 8 + TypeScript。

- 设计说明（配色、字号、组件对应、截图清单）：[DESIGN.md](DESIGN.md)
- 正式前端怎么迁过来：[MIGRATION.md](MIGRATION.md)

这一步只是**高保真、可点击的设计稿**：数据全是写死的假数据，不连后端，也不代表正式迁移已经完成。

## 怎么跑

需要 Node 20.19 以上（本机是 24）。第一次先装依赖：

```bash
cd web-next
npm install            # 网络不通就换镜像：npm install --registry=https://registry.npmmirror.com
npm run dev            # 打开 http://127.0.0.1:5173/
```

## 可以点的地方

- 左侧切换会话；悬停会话出「…」菜单（置顶、修改标题、归档、删除）。
- 输入框里发一条消息：右侧出现自己的气泡，对方先「思考中 · Ns」，再「已思考 N 秒」并逐字输出。
- 悬停别人的消息：操作条（复制、重新生成、赞 / 踩、回复、表情）。
- 输入 `@` 弹出成员联想（在有机器人的群里）。
- 点「思考强度：关闭 ▾」切到最高：整个对话变成技术文稿，鼠标移上去用圆孔看原文。
- 左上角「新建会话」「机器人」「搜索」「插件」都有完整的界面；左下角账号菜单里可以切换强调色。
- 「机器人」是伙伴名册（分「我的」「团队的」）。点一行进入和它的那段对话；再点对话顶栏的大头像，右侧展开它的资料与设置（自己创建的可以直接改资料、换模型，别人的只能看）。
- 把浏览器窗口缩到 768 以下就是手机布局。

## 直接打开某个界面状态

在地址后面加 `?s=场景名`，比如 <http://127.0.0.1:5173/?s=cover>。全部场景在 `src/mock/scenarios.ts`，常用的：

| 场景 | 画面 |
|---|---|
| `typing` `thinking` `thinking-bot` `cover` | 打字机输出中、思考中、机器人思考中、思考伪装·最高 |
| `welcome` `bot` `reply` `attach` `mention` | 欢迎页、机器人私聊、正在引用、待发送图片、@ 联想 |
| `new-conv` `create-room` `members` `bot-new` `rename` `delete` | 各个弹层 |
| `bot-edit` `bot-panel-readonly` `bot-welcome` | 机器人对话 + 右侧的设置面板（创建者）、只读的资料面板（别人）、第一次打开团队机器人时的名片；`bot-new` 配合截图脚本里的 `click:bot-model` 可以拍「模型」下拉 |
| `search` `search-conv` `drawer` `bots` `plugins` `settings` | 搜索、会话内搜索、插件面板、伙伴名册、插件页、设置 |
| `accent-jade` `accent-moon` | 另外两个强调色候选 |
| `m-sidebar` `m-chat` `m-typing` `m-mention` `m-new-conv` `m-drawer` `m-members` `m-welcome` `m-bots` `m-bot-panel` | 手机（把窗口缩到手机宽度再看）：最后两个是伙伴名册和全屏的设置面板 |

再加 `&toast=文字` 可以直接弹一条轻提示。

## 目录

```
web-next/
├── src/
│   ├── theme/        tokens.ts（所有颜色、字号、圆角都在这）+ 三个 css
│   ├── features/
│   │   ├── sidebar/      侧栏
│   │   ├── chat/         对话区：ChatStage（骨架）、MessageList、MessageParts（消息零件）、Composer（输入框）
│   │   ├── overlays/     弹层：新建会话、创建群聊室、群成员、新建机器人、搜索、设置等
│   │   ├── panels/       右侧面板：插件（海龟汤）、机器人资料与设置
│   │   ├── pages/        内嵌页：伙伴名册、插件
│   │   └── ui/           共用的小零件（机器人标签、机器人资料的表单字段等）
│   ├── store/        app.ts（状态和动作）、playback.ts（伪装播放队列）
│   ├── mock/         data.ts（假数据）、scenarios.ts（?s= 场景）
│   └── lib/          极简的 store、时间格式化
├── public/           图标、manifest、示例图片
└── scripts/          截图、量体积、调试三个脚本
```

## 其它命令

```bash
npm run typecheck                        # 只做类型检查
npm run build && npx vite preview        # 构建并预览产物（http://127.0.0.1:4173/）
npm run size                             # 量打包体积（gzip），并和全量引入对比；ALL=1 列出每个包
node scripts/shoot.mjs [输出目录]          # 截图：桌面 1440×900 和手机 390×844 各一套
node scripts/inspect.mjs [场景名] [--mobile] [--click=按钮]   # 打印页面元素尺寸和报错，调试用
```

截图脚本用本机已装的 Chrome 或 Edge，不用另外下载浏览器。`ONLY=01,15` 只拍某几张，`VIEW=mobile` 只拍手机，`BASE=http://127.0.0.1:4173` 从构建产物拍。

## 说明

- `node_modules/`、`dist/`、`.tmp/` 都不入库。
- 这个目录只在分支 `feature/ui-redesign` 上；现有的 `web/`、`sites/` 和后端代码没有动。
