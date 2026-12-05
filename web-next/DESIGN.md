# ChatNoGPT 新界面 · 设计说明

> 这是给项目所有者看效果、也给之后正式迁移当依据的设计稿。
> 怎么跑、怎么看各个界面：见同目录的 [README.md](README.md)。
> 怎么把正式前端迁过来：见 [MIGRATION.md](MIGRATION.md)。

## 1. 一句话

**看起来还是一个 AI 聊天网站**——左侧会话、中间对话、底部输入框；别人的消息是左侧平铺的「模型回复」，带着「思考中 · Ns → 已思考 N 秒 → 逐字输出」。在这个前提下，把质感做上去：深色、克制、留白足、动效轻。

技术上全部用 React 19 + Ant Design 6 + Ant Design X 2 的现成组件搭，自写的只有几十行动画和布局。

## 2. 三条设计原则

1. **三级中性色，其余靠透明度。** 越靠上的层越亮（侧栏 → 对话区 → 浮层），中间再细分两档；层次全部用白色透明度叠出来，不引入新的灰色。
2. **强调色只给「活的」东西。** 发送键、正在思考、未读、机器人标识。其余一律中性色——按钮是白的，选中态是灰的，标签是半透明的。
3. **节奏统一。** 间距走 4 / 8 的倍数，圆角只有 6 / 10 / 16 / 20 四档加胶囊，动效统一在 120–240ms。

## 3. 色彩

### 3.1 中性色（带一点暖的炭黑）

| 层 | 值 | 用在哪 | 对应的 antd token |
|---|---|---|---|
| 侧栏 | `#0b0b0a` | 左侧会话栏（最靠后的一层） | `--cngp-n0`（自写 CSS 变量） |
| 背景 | `#121211` | 对话区 | `colorBgLayout` |
| 面 | `#191918` | 输入框、卡片、通知条；自己的气泡略亮一档 `#222221` | `colorBgContainer`、`colorBgBase` |
| 浮层 | `#20201f` | 下拉、弹窗、抽屉、菜单 | `colorBgElevated` |
| 嵌套面 | `#272726` | 弹窗里的输入框、分段选择的选中块 | `colorBgSpotlight`、`Segmented.itemSelectedBg` |
| 细描边 | `rgba(255,255,255,.07)` | 分隔线、卡片边 | `colorBorderSecondary` |
| 轮廓描边 | `rgba(255,255,255,.13)` | 输入框、浮层的边 | `colorBorder` |

### 3.2 文字（暖白 `#f1f0ea`，按透明度分四级）

| 级 | 值 | 用在哪 | antd token |
|---|---|---|---|
| 一级 | `#f1f0ea` | 消息正文、标题、按钮文字 | `colorText` |
| 二级 | 66% | 名字标签、次要说明 | `colorTextSecondary` |
| 三级 | 46% | 「已思考 N 秒」、时间、输入提示 | `colorTextTertiary` |
| 四级 | 30% | 快捷键、法律声明式的脚注 | `colorTextQuaternary` |

### 3.3 强调色（待定）

设计稿默认用**琥珀 `#e3a55f`**，另外备了两个候选，在界面里可以直接切换比较（左下角账号 → 强调色，或个人设置里）：

| 候选 | 色值 | 气质 | 截图 |
|---|---|---|---|
| 琥珀（默认） | `#e3a55f` | 暖、有人情味；延续旧版橙色按钮的记忆 | `01-chat-main.png` |
| 青玉 | `#45cba0` | 呼应旧版头像绿和透视圆孔的薄荷色 | `30-accent-jade.png` |
| 月白 | `#e9e8e2` | 几乎无彩色，最克制，也最像通用 AI 产品 | `31-accent-moon.png` |

强调色只出现在四个地方：发送键（有内容时）、「思考中」的秒数和未读小圆点、「机器人」标签、透视圆孔的光圈。
选中态、主按钮以外的按钮、链接以外的文字都不用它。

### 3.4 语义色

成功 `#5fcf97`、警告 `#dfb35c`、错误 `#e8696f`（删除、退出、移除成员、海龟汤的「结束游戏」才用）。

## 4. 字体与字号

系统中文黑体栈，不加载网络字体：

```
system-ui, -apple-system, "Segoe UI", "PingFang SC", "HarmonyOS Sans SC", "MiSans",
"Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", "Helvetica Neue", Arial,
"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif
```

| 字号 | 行高 | 用在哪 |
|---|---|---|
| 28 | 1.25 | 欢迎语「有什么可以帮忙的吗？」 |
| 20 | — | 内嵌页标题（机器人 / 插件） |
| 16 | 1.75 | **消息正文**；弹窗标题；顶栏会话标题；「思考中」 |
| 14 | 1.6 | 界面正文：按钮、菜单、会话名、搜索结果 |
| 13 | — | 消息上的名字、输入框工具、群成员数、输入框里的字（15） |
| 12 | — | 「已思考 N 秒」、时间、说明文字、标签 |

## 5. 间距、圆角、描边、阴影、动效

| 项 | 取值 |
|---|---|
| 间距 | 4 / 8 / 12 / 16 / 24 / 32；控件内边距走 8 的倍数 |
| 圆角 | 6（标签、小按钮）· 10（按钮、输入框、会话项）· 16（弹窗、抽屉、卡片）· 20（输入框外壳）· 18（自己的气泡）· 999（胶囊） |
| 描边 | 一律 1px；分隔线 7% 白，轮廓 13% 白 |
| 阴影 | 浮层 `0 16px 44px rgba(0,0,0,.52)` + 1px 白 6% 的描边阴影；输入框 `0 8px 24px rgba(0,0,0,.22)` |
| 动效 | 悬停变色 150ms；下拉 / 弹窗出现 150–180ms；抽屉和遮罩 240ms；都走 `ease-out` |
| 圆孔透视 | 半径桌面 140px、手机 104px；光圈和圆孔一样大，颜色跟强调色，可见度可调 |
| 弹窗遮罩 | 黑 62% + 背景模糊，弹窗本体不缩放，只淡入上浮 6px |

## 6. 布局

```
┌──────────┬───────────────────────────────────────┬──────────┐
│ 侧栏 272 │ 对话区（自适应）                        │ 面板 340 │
│          │  顶栏 56                               │          │
│          │  消息栏：内容宽 760，居中，两侧留 16      │          │
│          │  输入框：同一条栏                       │          │
└──────────┴───────────────────────────────────────┴──────────┘
```

- 顶栏、消息、输入框共用一条居中的栏（内容 760），所以标题、消息左缘、输入框左缘是对齐的。
- 消息从顶部开始排（像 ChatGPT，不像即时通讯贴底）；贴着底部时才跟随新消息，往上翻了就停住，并出现「回到底部」。
- 别人的消息最多占 86% 宽；自己的气泡靠右。手机上分别是 92% 和 78%。
- 断点：`≥ 768px` 桌面，`< 768px` 手机。手机上侧栏变成从左滑出的抽屉（带模糊遮罩），插件面板全屏覆盖，输入框只留「+」「思考强度」「模型」「发送」。
- 插件面板是非模态抽屉：桌面停靠在右侧、把对话区挤窄（不是盖住）；手机全屏。会话有面板时自动展开，用户在这个会话里收起过就不再自动展开。

## 7. 各界面用了什么组件

全部来自 `antd` 和 `@ant-design/x`，版本见 `package.json`（antd 6.7.2、@ant-design/x 2.10.0、React 19.3、Vite 8）。

| 界面 | antd | Ant Design X | 自写（都很小） |
|---|---|---|---|
| 整体 | `ConfigProvider`（暗色算法 + token）、`App`（轻提示、确认框） | `XProvider` | — |
| 侧栏 | `Button`、`Tag`、`Badge`、`Tooltip`、`Collapse`（项目分组）、`Dropdown`（会话「…」菜单、账号菜单） | `Conversations`（置顶 / 群聊 / 项目 / 归档各一个列表，自带悬停「…」和菜单） | — |
| 手机侧栏 | `Drawer`（左侧，模糊遮罩） | — | — |
| 顶栏 | `Button`、`Tooltip`、`Dropdown`、`Tag` | — | — |
| 消息列表 | `Image`（图片消息 + 灯箱）、`Tooltip`（完整时间）、`Tag`（机器人）、`Popover`（引用）、`Popconfirm`（撤回）、`Input.TextArea`（原位编辑）、`Button` | `Bubble.List`，四种角色：`ai` / `user` / `thinking` / `divider`；`Actions`（操作条，含 `Actions.Feedback` 赞踩和表情子菜单） | `TypingText` 打字机（30 行）、`ThinkingRow`「思考中」、`CoverStack` + `Torch` 密文与圆孔透视 |
| 输入框 | `Button`、`Dropdown` + `Menu`（模型 / 思考强度 / 权限 / 项目）、`Slider`、`Switch`、`Tag`、`Alert`（通知引导） | `Sender`（外壳和发送键）、`Attachments`（「+」按钮和待发送预览）、`Suggestion`（@ 联想） | — |
| 欢迎页 | — | `Welcome`、`Prompts`（四个开场白） | — |
| 新建会话 | `Modal`、`Input`、`Empty` | — | — |
| 创建群聊室 | `Modal`、`Form`、`Input`、`Select`（标签模式）、`Segmented`（对话模式） | — | — |
| 群成员 | `Drawer`、`AutoComplete`、`Popconfirm` | — | — |
| 新建 / 编辑机器人 | `Modal`、`Form`、`Input`、`Segmented`、`Popconfirm` | — | — |
| 修改标题 / 删除 / 退出登录 | `Modal` + `Input`；确认框走 `modal.confirm` | — | — |
| 搜索 | `Modal`（无标题无按钮的命令面板）、`Input`、`Segmented`（全部 / 当前会话） | — | — |
| 个人设置 | `Modal`、`Switch`、`Segmented`、`Slider` | — | — |
| 机器人页 / 插件页 | `Card`、`Switch`、`Collapse`、`Steps` | — | — |
| 插件面板（海龟汤） | `Drawer`、`Tag`、`Button` | — | `CoverStack`（谜底） |
| 轻提示 | `App.useApp().message` | — | — |

**没用上的 X 组件，以及为什么**

- `Think` / `ThoughtChain`：它们是「可以点开看过程」的推理块。本产品的「思考」只是一个不可展开的时长标签——做成可点开的，用户点开是空的，反而露馅。
- `Bubble` 自带的 `typing`：步进是固定的，不能在句号处停顿，也没法在演示时停在某一句上。换成 30 行的 `TypingText`，节奏和旧版一致。
- `Sender` 的语音、斜杠指令、技能插槽：旧版那个话筒是纯装饰，新版直接去掉。
- `Mermaid` / `CodeHighlighter`：消息是纯文本，不做 Markdown。

## 8. 现有界面元素 → 新组件

| 现在（`web/` 里） | 新设计稿（`web-next/` 里） |
|---|---|
| `#sidebar`、`.conv-item` | X `Conversations` + antd `Collapse`（项目） |
| `.conv-more`「…」和 `.ctx-menu` | `Conversations` 的 `menu` → antd `Dropdown`（置顶 / 修改标题 / 归档 / 移出项目 / 删除） |
| `.conv-unread` 未读点 | antd `Badge dot`，颜色跟强调色（旧版是红色） |
| `.bot-tag` | antd `Tag`（强调色胶囊） |
| `.side-item` 四个入口 | antd `Button type="text"` |
| `#rightDrawer` 插件面板 | antd `Drawer`，非模态、桌面停靠 |
| `.chat-head` | antd `Button` / `Tooltip` / `Dropdown` |
| `.msg-scroll`、`.msg-col` | X `Bubble.List`（关掉自带跟随，自己管「贴底才跟随」） |
| `.msg-ai` 别人的消息 | `Bubble` 角色 `ai`：`variant="borderless"`，名字和「已思考」放 `header`，操作条放 `footer` |
| `.msg-own .bubble` 自己的消息 | `Bubble` 角色 `user`：`variant="filled"`，圆角 18 |
| `.ai-label` 名字标签 | `header` 插槽：名字 13px + 「机器人」标签；悬停出完整时间 |
| `.thinking-body`「思考中 · Ns」 | 自定义角色 `thinking` → `ThinkingRow`（微光扫过 + 三点 + 秒数） |
| `.thought-line`「已思考 N 秒」 | `ThoughtLine` |
| `.cursor` 和打字机 | `TypingText` |
| `.msg-actions` 操作条 | X `Actions`：复制、重新生成、赞 / 踩、回复、表情 |
| 插件注册的裁决按钮（是 / 不是 / 是也不是 / 无关） | `MessageActions`（迁移时由 `CNGP.actions` 注册表驱动，见 MIGRATION.md） |
| `openReactPicker` 表情选择 | `Actions` 的 `subItems` |
| `.react-chip` 表情回应 | 胶囊按钮，和操作条一起在悬停时出现 |
| 引用回复（悬停提示 + ↩） | 操作条里的「回应」按钮 + antd `Popover`；点一下跳回原消息 |
| `.reply-indicator` 正在引用的提示条 | `Sender` 的 `header` 插槽 |
| `.time-divider` 时间分割线 | `Bubble` 角色 `divider`，小胶囊；规则不变（间隔 5 分钟或跨天） |
| `.chat-image`、`.image-lightbox` | antd `Image` |
| `.cover-layer` / `.real-wrap` 密文与圆孔 | `CoverStack`：原文层和密文层叠在同一格，两层用互补的 `mask-image`；光圈 `Torch` 固定定位跟随鼠标 |
| `.composer`、`#input` | X `Sender` |
| `#btnAttach`、`#imagePreview` | X `Attachments`（占位模式当按钮，列表模式当预览；支持拖图、粘贴） |
| `#modelMenu` | antd `Dropdown` + `Menu`（模型 / 机器人两组，带头像和介绍） |
| `#effortMenu` | antd `Dropdown` + `Menu` + `Slider`（透视可见度）+ `Switch`（提示音） |
| `#accessMenu`、`.simulation-popover` 选择分组 | antd `Dropdown` + `Menu` |
| @ 联想（`.mention-pop`） | X `Suggestion` |
| `.ring-btn` 话筒 | 去掉 |
| `#btnSend` | `Sender` 自带的发送键 |
| `#notifBanner` | antd `Alert`（中性色，旧版是绿色） |
| `#toast` | antd `message` |
| 各种 `.picker-overlay` 弹窗 | antd `Modal` |
| 群成员弹窗 | antd `Drawer`（右侧） |
| `#pluginPage`、`#botPage` | 内嵌页：`Card` + `Switch` / `Collapse` / `Steps` |
| `openConfirm` | `modal.confirm` |
| `.search-modal` | `Modal` 命令面板 + `<mark>` 高亮 |
| `.welcome` | X `Welcome` + `Prompts` |

## 9. 和旧版不一样、需要拍板的地方

1. **强调色**用哪个（见 3.3）。
2. **引用回复和表情回应仍然默认不留痕迹**（沿用旧版的伪装规则：悬停才出现）。区别是引用从「一行提示文字」变成了操作条上的「回应」按钮加悬停浮层，看得更清楚。要不要改成常驻显示（像微信那样在消息上方挂一条）？常驻更好用，但更不像 AI 聊天网站。
3. **「已思考 N 秒」**：设计稿里历史消息也显示，更像推理模型；旧版刷新后这一行就没了。建议把时长按「账号 + 会话」存在本机。
4. **消息从顶部开始排**（旧版贴底）。
5. **输入框改成两层**：上面输入，下面一条工具栏（旧版工具按钮和输入框挤在同一行）。
6. **群成员管理改成右侧抽屉**；插件面板从「固定的右栏」变成可收起的非模态抽屉。
7. **插件面板多了「待回答」**：主持人可以直接在面板里点「是 / 不是」裁决，不用回消息流里找（旧版只能在消息的操作条上裁决）。
8. **机器人页和插件页**从「盖住聊天区的整页」变成带返回的内嵌页。
9. 消息正文 **16px / 行高 1.75**（旧版 15.5px）；名字 13px。
10. 未读点跟强调色（旧版红色）；通知引导条改中性色（旧版绿色）；时间分割线去掉两侧横线。
11. 空会话的欢迎页多了**四个开场白**。
12. **手机上只有最后一条消息常驻操作条**，其余点一下才出现。
13. 去掉了装饰性的话筒按钮；「刷新」改叫「重新生成」——对真人来说它仍然只是装饰。

## 10. 设计稿没覆盖到的界面

- 登录 / 注册页。
- 分享链接 `/s/<code>` 的加入流程。
- 图片灯箱里的缩放、拖拽、多图切换。
- 小说阅读的全部界面：阅读面板、章节目录、框选透视范围、添加阅读模型。
- 谁是卧底、只言片语、猜数字、剧本杀组局的面板（只做了海龟汤）；海龟汤的故事本选择器。
- 会话拖进项目的拖拽过程（只做了菜单里的「移出项目」）。
- 安装到桌面的流程（PWA 安装提示）。

## 11. 截图清单

目录：`C:\Users\Administrator\Pictures\chatnogpt-ui\`。32 张桌面（1440×900）在前，10 张手机（390×844）在后。

| 文件 | 画面 |
|---|---|
| `01-chat-main.png` | 主界面：侧栏 + 群聊对话 + 输入框 + 通知引导条 |
| `02-chat-typing.png` | 最后一条消息正在逐字输出（打字机光标） |
| `03-chat-thinking.png` | 「思考中 · 4s」（三点动画 + 秒数） |
| `04-chat-cover.png` | 思考伪装·最高：全部消息变技术文稿，鼠标悬停处圆孔透出原文 |
| `05-chat-hover.png` | 悬停一条消息：操作条、表情回应、引用浮层 |
| `06-bot-chat.png` | 和机器人的私聊（名字旁「机器人」标签） |
| `07-bot-thinking.png` | 机器人正在思考 |
| `08-welcome.png` | 空会话欢迎页 + 开场白 |
| `09-model-menu.png` | 输入框的模型菜单（模型 / 机器人两组） |
| `10-effort-menu.png` | 思考强度菜单（关闭 / 最高、透视可见度、提示音） |
| `11-mention.png` | 输入 @ 弹出成员联想（含机器人） |
| `12-reply.png` | 正在引用某人：输入框上方的提示条 |
| `13-attachment.png` | 待发送图片的预览 |
| `14-notif-toast.png` | 通知引导条 + 轻提示「已复制」，私聊界面 |
| `15-sidebar-menu.png` | 侧栏会话的「…」菜单（置顶 / 修改标题 / 归档 / 删除） |
| `16-new-conv.png` | 新建会话选择器 |
| `17-create-room.png` | 创建群聊室（已填名字、成员标签、对话模式） |
| `18-create-room-search.png` | 创建群聊室里搜索成员的下拉 |
| `19-members.png` | 群成员管理抽屉（添加成员的候选） |
| `20-bots.png` | 机器人面板（卡片列表） |
| `21-bot-new.png` | 新建机器人弹窗（已填） |
| `22-bot-edit.png` | 机器人设置弹窗（左下角有删除） |
| `23-rename.png` | 修改会话标题 |
| `24-delete.png` | 删除会话确认 |
| `25-search.png` | 全局搜索（命令面板，命中高亮） |
| `26-search-conv.png` | 会话内搜索（范围切到「当前会话」） |
| `27-plugin-drawer.png` | 右侧插件面板：海龟汤（谜面、谜底密文透视、提问进度、待回答） |
| `28-plugins.png` | 插件页（启停开关） |
| `29-settings.png` | 个人设置 |
| `30-accent-jade.png` | 强调色候选：青玉 |
| `31-accent-moon.png` | 强调色候选：月白 |
| `32-account-menu.png` | 左下角账号菜单（含「强调色」子菜单入口） |
| `33-mobile-chat.png` | 手机：对话 + 紧凑输入框 |
| `34-mobile-typing.png` | 手机：打字机输出中 |
| `35-mobile-sidebar.png` | 手机：抽屉式侧栏 |
| `36-mobile-mention.png` | 手机：@ 联想 |
| `37-mobile-model-menu.png` | 手机：模型菜单 |
| `38-mobile-new-conversation.png` | 手机：新建会话弹窗 |
| `39-mobile-plugin-drawer.png` | 手机：插件面板全屏 |
| `40-mobile-members.png` | 手机：群成员管理 |
| `41-mobile-welcome.png` | 手机：欢迎页 |
| `42-mobile-cover.png` | 手机：思考伪装·最高，按一下消息用圆孔看原文 |

## 12. 怎么改设计

- 颜色、字号、圆角、阴影都在 `src/theme/tokens.ts` 的 `buildTheme()` 里，改一处全站生效；组件不逐个覆盖样式。
- 布局、动画、插槽排版在 `src/theme/app.css`（主界面）、`overlays.css`（弹层和内嵌页）、`global.css`（重置和关键帧）。
- 假数据在 `src/mock/data.ts`；`?s=场景名` 可以直接摆出某个界面状态，列表见 `src/mock/scenarios.ts`。
- 改完想重新出截图：`npm run build && npx vite preview`，再 `BASE=http://127.0.0.1:4173 node scripts/shoot.mjs <输出目录>`。
