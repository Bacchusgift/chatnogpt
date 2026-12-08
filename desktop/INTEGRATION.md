# 桌面端接入约定

给实现新前端的人看。照着做，网页在桌面端里就有：可拖动的顶栏、真正的半透明玻璃、任务栏上的未读小圆点、点通知唤起窗口。
这些约定只对**配置的站点**生效（现在是 `https://chatnogpt.autowired.cn/`，本地联调时是 `CHATNOGPT_URL` 指向的地址）。
不做也不影响在浏览器里用：浏览器里没有下面任何一个标记和对象。

壳这一侧的实现：`preload.js`（打标记、暴露对象、最小化期间把页面标成 `hidden`）、`lib/main-window.js`（窗口外观、导航规则）、`lib/unread.js`（未读状态）。
可以照抄的例子：`test/pages/bridge.html`（拖动区、给系统按钮让位、三种区域怎么画）。

## 1. 怎么认出桌面端

壳在**首帧之前、页面任何脚本运行之前**给 `<html>` 打上这些标记：

| 标记 | 取值 | 含义 |
| --- | --- | --- |
| `class="is-desktop"` | 有或没有 | 在桌面端里 |
| `data-desktop-platform` | `win32` / `darwin` | 操作系统 |
| `data-desktop-material` | `acrylic` `mica` `tabbed` / `vibrancy` / `none` | 窗口背后有没有系统材质，见第 3 节 |
| `data-desktop-controls` | `overlay` / `traffic` / `none` | 系统按钮长什么样，见第 2 节 |

```css
html.is-desktop .topbar { … }
html[data-desktop-controls="overlay"] .topbar { … }
html[data-desktop-material="none"] .glass { … }
```

同一个对象也挂在页面上，只有桌面端才有：

```js
window.chatnogptDesktop = {
  isDesktop: true,
  platform: 'win32',          // 或 'darwin'
  onNotificationClick(callback), // 见第 5 节
  setUnread(hasUnread),          // 见第 4 节
};
```

材质在运行中可能变（用户在系统设置里开关“透明效果”）：壳会改写 `data-desktop-material`，页面要跟着变就监听根元素的属性。

```js
if (document.documentElement.classList.contains('is-desktop')) {
  new MutationObserver(() => { /* 读 data-desktop-material 重新决定底色 */ })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-desktop-material'] });
}
```

## 2. 顶栏：拖动窗口，给系统按钮让位

窗口没有系统标题栏，页面自己画顶栏。

**拖动**：顶栏的容器加 `data-app-drag`。里面的按钮、输入框、链接、下拉、视频、可编辑区域自动照常可点，不用逐个处理；其它要可点的地方加 `data-app-no-drag`。
拖动区里的文字选不中（鼠标被用来拖窗口），所以拖动区只放标识和装饰。页面不必自己写 `-webkit-app-region`。

**让位**（系统按钮的位置和形态建好窗口后就固定了，只取决于系统）：

| `data-desktop-controls` | 出现在 | 页面要做的事 |
| --- | --- | --- |
| `overlay` | Windows 11 22H2 及以上 | 最小化、最大化、关闭在**右上角**，盖在页面上。顶栏右侧留出一块宽度，不放自己的东西（见下） |
| `traffic` | macOS | 红绿灯在**左上角**。顶栏左侧留出约 80 × 32，不放自己的东西 |
| `none` | Windows 10 等旧系统 | 保留系统标题栏。什么都不用做 |

`overlay` 时系统会告诉页面按钮占了多宽，不用写死：

```css
/* 这块宽度 = 窗口宽度 - 标题栏可用宽度。实测 Windows 11 上是 136，高度是 40 */
html[data-desktop-controls="overlay"] .topbar {
  padding-right: calc(100vw - env(titlebar-area-width, 0px));
}
```

系统按钮的符号是浅色（`#c9c9d2`），按钮底下那一条必须是深色，否则看不清。这个颜色和高度在 `lib/config.js` 的 `BRAND.captionSymbol`、`BRAND.titleBarHeight`。

## 3. 玻璃区域怎么画

规则只有一条：**页面画成透明的地方，透出系统材质；画了颜色的地方，就是那个颜色。**

- `html`、`body` 不要写不透明背景（不写，或写 `transparent`）。整页铺了底色，材质就一点都看不到了。
- 深空壁纸只画在**该不透明的那几块**上（会话区、侧栏背后的面板），玻璃区域留空。不要先整页铺一张壁纸、再把玻璃面板叠在上面——那样透出来的是壁纸，不是桌面。
- 玻璃面板：背景写 `transparent`（清玻璃）或半透明的暗色（着色玻璃），例如 `rgba(12,10,18,.45)`。
- 不要用 `backdrop-filter` 给整页做毛玻璃：它采样的是页面自己的内容，采不到窗口后面的桌面，而页面透明的地方系统已经模糊过一次了。页内小面板叠在页内内容上时照常可以用。

**材质的深浅跟随应用主题（深色），不跟随系统外观。** 壳在建任何窗口之前把应用主题固定为深色（`nativeTheme.themeSource = 'dark'`）：系统外观是浅色时，macOS 的毛玻璃、Windows 11 的亚克力仍按深色画，页面里的 `prefers-color-scheme` 也恒为 `dark`。页面不用、也不该自己判断系统外观，玻璃区域一律按深色玻璃来配。（1.2.0 会跟随系统外观，系统浅色时毛玻璃取了白底，左栏发白——1.2.1 修的就是这个。）

**文字必须放得稳。** 玻璃后面是什么，页面管不了：

1. 窗口在前台时，玻璃后面是窗口后面那些东西（主要是桌面壁纸）的模糊，明暗取决于壁纸。亮壁纸会透成浅灰：实测拿一明一暗的壁纸垫在后面，清玻璃区域平均是 `#69697b`，亮带处接近 `#9692a1`，浅色文字在上面看不清。
2. **窗口一失去焦点（用户点了别的窗口），系统就把亚克力换成一整块纯色。** 在深色主题下实测是中灰 `#585858`。
3. 电池节能、低端硬件、高对比度下，系统也会换成纯色，颜色不一定和上面相同。

所以正文和次要文字放在不透明面板上，或者放在压了足够深的暗色的玻璃上（清玻璃上只放装饰）；强调色的文字不要直接放在玻璃上。顶栏给系统按钮让出的那一条也要是不透明的深色——系统按钮的符号是浅色的，亮壁纸透过来以后就看不清了。写完以后两种状态都要看一眼：窗口在前台（最好换一张亮壁纸试试），和点了别的窗口以后。

**不支持材质时怎么退回：** 这时 `data-desktop-material="none"`（Windows 10、系统里关了“透明效果”），窗口底色是界面的深色 `#0d0e14`，透明的地方就是这块颜色。
页面不加任何处理也不会出错。想让退回后的观感更完整，可以针对这个值给玻璃区域补一张模糊的壁纸图：

```css
html[data-desktop-material="none"] .glass { background: url(…) center / cover, #0d0e14; }
```

## 4. 未读状态：只有“有 / 没有”，不带数字

```js
const desktop = window.chatnogptDesktop;
desktop.setUnread(true);   // 有没看过的消息
desktop.setUnread(false);  // 都看过了
```

- 只认两种状态，传数字进来也只取真假。
- 传 `true` 以后：任务栏图标右上角出现一个小圆点，托盘图标角上加一个点，程序坞图标上一个圆点。任务栏和程序坞上都不会出现数字。
- 任务栏上的小圆点只在窗口开着时看得到（最小化、或者被别的窗口挡住）。关掉窗口缩到托盘以后，任务栏上就没有这个程序的按钮了，这时的未读只体现在托盘图标上。
- 壳不判断“看没看过”，由页面决定什么时候传。参考规则：窗口不在用户眼前时来了消息 → `true`；用户回到窗口、看到了这条消息 → `false`。
- “在不在用户眼前”用 `document.visibilityState`（或 `document.hidden`）和 `visibilitychange` 事件判断：窗口缩到托盘、最小化时是 `hidden`。**最小化这一条是壳保证的**——Chromium 本来只按“有没有被别的窗口完全挡住”来判断，窗口最小化以后不一定算，所以壳在窗口最小化期间把页面标成 `hidden`，并照常派发事件。页面里为浏览器页签写的“切到后台怎么处理”可以直接用。
- 只看不做（窗口开着，焦点在别的程序上）用 `document.hasFocus()` 和 `focus` / `blur` 事件判断。
- 页面重新加载后状态清零。加载完如果还有没看的消息，要再传一次。
- 不要把未读条数写进 `document.title`。窗口标题固定是 `ChatNoGPT`，写了也不会显示出来。
- 也不要用浏览器标准的“应用角标”接口（`navigator.setAppBadge` / `clearAppBadge`）。它本来是给装成应用的网站用的，在桌面端里却会把数字放到任务栏、程序坞的图标上，所以壳把它换成了不起作用。未读只通过 `setUnread` 传。

## 5. 通知被点击时唤起窗口

通知照常发，页面自己的 `onclick` 照常生效：

```js
// 标题固定是站名，正文固定写「你有一条新消息」：不带对方的名字，不带原文
const notification = new Notification('ChatNoGPT', { tag: `conv:${conversationId}`, body: '你有一条新消息' });
if (window.chatnogptDesktop) {
  window.chatnogptDesktop.onNotificationClick(({ title, tag }) => {
    // 走到这里时窗口已经显示到最前。tag 是发通知时给的那个，用它找到会话并打开
  });
}
```

- 壳监听的是 `new Notification(...)` 发出的通知。通过 Service Worker 的 `showNotification()` 发出的不在这条链上，要用的话得另外加约定。
- `onNotificationClick` 返回一个函数，调用后取消订阅。

## 6. 壳已经替页面做了的（页面不用再做）

| 事情 | 壳的做法 |
| --- | --- |
| 启动画面 | 启动时先显示内嵌的启动画面（深色、品牌名、加载指示），页面的 `load` 事件到了才换成真窗口，中间不闪白屏。断网页面上点“重试”时也一样 |
| 断网 | 主页面打不开时，窗口里换成壳自己的断网页面：说明原因，有“重试”和“在浏览器中打开”。页面里的接口请求失败、长连接断开仍由页面自己处理 |
| 站外链接 | 跳到别的网站、`target="_blank"`、`window.open(地址)`：地址是 http(s) 的一律交给系统浏览器，桌面端窗口只停在配置的站点上。站内的 `blob:` 预览照常在壳里开新窗口 |
| 窗口标题 | 固定为 `ChatNoGPT`，不随页面变 |
| 关闭窗口 | 缩到托盘，页面继续在后台运行；托盘菜单“显示 / 退出” |
| 登录状态 | 和浏览器各存各的，互不相通 |

## 7. 本地联调

```sh
cd desktop
npm install            # desktop/.npmrc 里已经配好国内镜像
CHATNOGPT_URL=http://localhost:5173/ npm start   # 指向新前端的开发服务器
```

- 看 `<html>` 上的 `data-*` 就知道当前是什么材质、什么按钮形态。`Alt` 调出菜单，`Ctrl+Shift+I` 打开开发者工具。
- `CHATNOGPT_MATERIAL=mica`（或 `none`）可以临时换材质对比效果；系统本身不支持材质时这个变量不起作用。
- `npm test` 跑一遍壳的验收（会短暂弹出窗口并截图），其中 `test/pages/bridge.html` 就是按本文写的参考页。
- 界面的颜色和尺寸集中在 `lib/config.js` 的 `BRAND`，定稿以后改这一处。

## 8. 壳里没有针对旧界面的兼容代码

旧界面不认识这些约定，壳以前为它补过拖动区、让位，还从标题里的“（3）ChatNoGPT”判断有没有未读。旧界面这一版就下线了，这些兼容代码也删掉了。
现在页面不做第 2、4 节里的事，在桌面端里就没有拖动区和未读提示。

## 9. 已知限制

- 以下数值是在一台 Windows 11（内部版本 22631）上实测的：按钮区宽 136、高 40；失去焦点时亚克力的纯色是 `#585858`。别的系统版本、别的主题下可能不同，页面不要写死这些数值。
- macOS 上的全部行为（红绿灯让位、程序坞圆点、材质）还没有在真机上验证过，数值是按系统的默认值估的。
- 系统按钮的符号颜色建好窗口后不会再变，做了浅色主题要同步改 `BRAND.captionSymbol`。
- 壳自己的两个内嵌页面（启动画面、断网页面）不打包字体，机器上装了 Inter / 思源黑体会自动用上。
