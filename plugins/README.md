# 插件开发规范

ChatNoGPT 的插件体系：基座只提供 hook 点与契约，插件自描述、自挂载。
**新增一个插件 = 实现接口 + 在 `main.go` 调用一次 `pluginbase.Register(...)`，基座其余文件零改动。**

## 目录结构

```
plugins/
  pluginbase/        # 契约包：Plugin 接口、Meta、注册表、统一身份上下文
  novelreader/       # 示例：小说阅读（API + go:embed 前端 + 扩展分发）
    plugin.go
    web/novel.js
  turtlesoup/        # 示例：海龟汤（故事本存储 + 游戏逻辑 + 前端）
    plugin.go
    seeds.go
    web/soup.js
    soup_test.go
  README.md
```

## 后端契约

实现 `pluginbase.Plugin` 接口并在 `main.go` 注册一次：

```go
type Plugin interface {
    Meta() Meta
    Mount(mux *http.ServeMux, gate Gate)
}
```

- **`Meta()`** 自描述清单，基座据此派生一切：
  - `Name` 全局唯一，用于启停（`users.disabled_plugins`）与门禁
  - `Title / Desc / Icon` 插件目录页展示
  - `Script` 前端脚本 URL（含 `?v=` 版本号，插件自行维护缓存版本）
  - `Download` 可选附件（如浏览器扩展包），详情页出现下载按钮
  - `Detail` 详情页内容项：`{"type":"step","text":...}` 编号步骤 / `{"type":"note","text":...}` 说明
  - `RoomModes` 贡献的群聊对话模式（创建房间时可选，文档性；运行时前端注册见下）
- **`Mount(mux, gate)`** 自挂载 API 与前端脚本路由，全部套 `gate`（基座已完成鉴权 +
  按用户启用检查，未启用统一 403）。用户身份经 `pluginbase.WithUser / UserIDFrom`
  注入读取。
- **存储**：DB 模式插件可用 `Config.DB`（基座同一数据库句柄）建自有表（表名加插件前缀，
  `CREATE TABLE IF NOT EXISTS` + 容错迁移）；文件模式用 `Config.Dir` 下自有 JSON。
- **注册**：`pluginbase.Register(impl)` 同名替换（以最新实例为准）。

## 前端契约

插件脚本是普通 `<script>`（非模块）。**插件只依赖 `window.CNGP` 门面**（稳定契约，
基座内部重构不影响插件），脚本自注册（IIFE + 顶层守卫 `window.__<name>Loaded`），
**禁止直接读写基座内部（state / 内部函数 / DOM 结构约定）与 monkey-patch**。

### 主站前端给插件撑着的东西

主站前端（`web-next/`）里有一层插件门面（`web-next/src/compat/`）：`window.CNGP`、`window.openPicker`、`cngp:*` 事件都由它提供，
`CNGP.version` 仍是 3。插件画出来的那一块不归 React 管，是一块普通的 DOM，样式来自两处：

- **基座给的**：`web-next/src/compat/plugin-surface.css`，只在两个地方生效——右侧面板的正文（`.cx-plugin-body`）和选本窗口的正文
  （`.cx-picker-body`）。里面是全局的重置和 button / input / textarea 的底子、`.dx-*`（只言片语）、`.uc-*`（谁是卧底、猜数字）那一段、
  选本窗口的 `.picker-panel` / `.picker-cancel` 那几行。不带样式的插件（只言片语、谁是卧底、猜数字）面板全靠它，**类名不要改**；
  在聊天区、侧栏这些地方不生效。
- **插件自己带的**：脚本注入的样式（海龟汤是这样），只管自己面板里的东西。

选本窗口还是全局的 `openPicker(title)`，形状没变：给回 `{ panel, cancel, close }`。`panel` 是一块还没挂到页面上的节点，插件往里画，
基座随后把它放进一个 420 宽的窗口；`cancel` 是窗口正文最下面的「取消」按钮，点了关窗口；`close()` 也是关窗口。

### CNGP 门面 API

| 成员 | 说明 |
|---|---|
| `CNGP.api(path, opts)` | 带鉴权的 HTTP 调用 |
| `CNGP.send(text)` | 向当前会话发消息（走正常通道，伪装一致；视图不在会话时自动 REST 兜底） |
| `CNGP.toast(msg)` | 轻提示 |
| `CNGP.confirm({title, body, okText, danger, onOk})` | 样式化确认弹窗 |
| `CNGP.context()` | 当前上下文只读快照 `{me, conv, coverMode}` |
| `CNGP.secureBlock(text, {tag, key, className})` | 伪装块：返回一个真实的 DOM 节点（原文和密文两层叠在同一格），插件把它放进自己的面板。开着“思考强度：最高”时它是密文，鼠标移上去才有圆孔（触屏按一下亮 1.6 秒）；关掉就是明文，面板不用重画。秘密内容专用，**不得明文** |
| `CNGP.on(name, fn)` | 订阅 hook 事件（见下表） |
| `CNGP.roomMode({id, label})` | 贡献群聊对话模式 |
| `CNGP.drawer.setPanel({title, render(el, ctx)})` | 右侧抽屉面板：当前会话命中时头部出现切换按钮、抽屉自动展开；面板刷新经 `CNGP.drawer.refresh()`；用户可收起（收起的会话内不再自动展开） |
| `CNGP.actions.register(spec)` | **操作条按钮自定义**（可覆盖基座能力按钮，详见下节） |
| `CNGP.actions.refresh()` | 插件状态变化后重建既有消息的操作条 |
| `window.openPicker(title)` | 选本窗口（全局函数，不在 CNGP 上）：给回 `{panel, cancel, close}`，见下面「主站前端给插件撑着的东西」 |

### 操作条按钮自定义（能力覆盖）

基座操作条按钮带能力 id：`copy` / `refresh` / `vote-up` / `vote-down` / `reply` / `react`。
插件注册 spec 改写它们：

```js
CNGP.actions.register({
  id: 'ts-verdict-up',            // 插件内唯一
  placement: 'replace:vote-up',   // 'append' | 'replace:<能力id>' | 'hide:<能力id>'
  icon: '<svg…>', title: '是', className: 'ts-quick',   // 可选样式
  match: ctx => /* conv/msg/游戏状态 */,           // 渲染时求值，false 则该消息不显示
  onClick: ctx => CNGP.send('是', { replyTo: ctx.msgId }),
});
```

规则：
- `replace:` 与 `hide:` 针对基座能力 id（vote-up/vote-down 等位置与形态保留、语义改写）；
  同一能力被多个插件改写时，**后注册者覆盖先注册者**（控制台告警提示冲突）
- `match` 在按钮渲染时求值；插件状态变化后调 `CNGP.actions.refresh()` 重建操作条
- 引用回复建议：裁决/答复类按钮用 `CNGP.send(text, { replyTo: ctx.msgId })`，
  让所有人看到回应针对哪条消息
- 事件 `message-actions` 保留为兼容通道（任意 DOM 增强），但按钮定制应走注册表
- 主站前端把「赞」「踩」并成了一个按钮：插件换掉 `vote-up` 或 `vote-down` 时，第一个换掉那个合并的按钮，
  第二个跟在它后面，画出来的先后和以前一样
- 对话模式在「创建群聊室」的「对话模式」里选：启用着的插件贡献的模式（目录里的 `room_modes`）都在里面，
  建群以后发 `room-created`（带所选的模式）

### Hook 事件（经 `CNGP.on` 订阅）

| 事件 | detail | 说明 |
|---|---|---|
| `conv-opened` | `{id, conv}` | 会话打开/切换并渲染完成 |
| `message-actions` | `{row, actions, content}` | 他人消息操作条渲染完成，可追加按钮 |
| `room-created` | `{conv, mode}` | 群聊室创建完成（带所选对话模式） |
| `plugins-loaded` | 无 | 全部启用插件脚本注入完成 |
| `window.cngpRoomModes` | 数组 | 插件加载时 push `{id, label}` 贡献对话模式 |

示例（soup.js 摘录）：

```js
(window.cngpRoomModes = window.cngpRoomModes || []).push({ id: 'turtle-soup', label: '海龟汤' });
window.addEventListener('cngp:conv-opened', e => tsOnConv(e.detail.id));
window.addEventListener('cngp:message-actions', e => tsAugmentActions(e.detail.row));
window.addEventListener('cngp:room-created', e => { /* mode 匹配后开局 */ });
```

## 必须遵守的规则

1. **伪装一致**：插件发出的消息必须走正常消息通道（`CNGP.send()`，走 WebSocket 还是 HTTP 由基座决定），不得绕过
   密文打字机、圆孔透视、通知伪装。插件 UI 里的秘密（谜底等）即使仅特定角色可见，
   也**必须以伪装形态呈现**——用基座的伪装块 `CNGP.secureBlock()`，不得明文展示（例：海龟汤谜底仅主持人可见，
   依然以密文 + 悬停透视渲染）。
2. **隐私边界**：插件不得缓存消息内容到 localStorage / Service Worker；谜底等秘密
   只能存在服务端，按归属下发。
3. **缓存版本化**：脚本 URL 必须带 `?v=x.y.z`，内容变更时插件自行 bump。
4. **基座零改动**：除 `main.go` 的 Register 一行外，不允许为任何插件修改基座文件；
   需要新 hook 时先在基座实现通用事件，再供所有插件使用。
5. **门禁一致**：所有 API 路由必须套 gate；未启用插件的请求一律 403。
6. **测试**：插件包自带单测（HTTP 流程 + 存储生命周期 + 越权路径）；上线前跑全量
   `go test ./...`（文件 + 数据库双后端）与主站的浏览器验收脚本（`web-next/` 里 `npm run verify:next`，里面有谁是卧底、只言片语、海龟汤各玩一局）。
