# Remote Agent Liquid Glass UI 升级方案（基于现有架构渐进增强）

> **目标目录**：`/home/lihe/atest/ra-dev`（`dev` 分支）。严禁直接修改 `/home/lihe/adxr_ws/src/remote-agent`（`main`）。
> **核心原则**：**完全保留现有 UI 逻辑与纯色底色，不引入 React/Tailwind 构建链，直接在现有 `control-surfaces.js` + `glass-*.css` 统一层做材质引擎升级与细节收口。**

## 1. 参考源与概念图

- **开源参考实现（MIT）**：[bilalgursen/liquid-glass](https://github.com/bilalgursen/liquid-glass)（展示页：[liquidglass.onemorethink.dev](https://liquidglass.onemorethink.dev/)）
  - 零 React 依赖的核心文件：
    - `src/components/liquid-glass/engine.ts`（全局唯一共享 WebGL2 上下文 + GLSL 折射/边缘高光着色器 + 弹簧物理 `SPRINGS`/`stepSpring`/`PULL`/`BUD`，静止完全停帧，视口外不绘）
    - `src/components/liquid-glass/dom-snapshot.ts`（按 CSS 层叠顺序将背后 DOM/Canvas/文字/SVG 绘制到 2D Canvas 再上传为 WebGL2 纹理）
    - `src/components/liquid-glass/glass-gather.ts`（形变或变化时约 120ms 按需触发采样）
  - 设计规范参考：[Building a screen](https://liquidglass.onemorethink.dev/docs/layout)
- **项目内定稿概念图（`docs/liquid-glass/references/`）**：
  - `overview-landscape.jpg`：横屏态势页（基于实机截图，保留展开大卡三按钮、双列磁贴与底部悬浮 `#ovTabs`）
  - `overview-portrait.jpg`：竖屏态势页（保留单槽位 `button.ov-scope` 顶部主机选择器与底部悬浮 `#ovTabs`）
  - `chat-landscape.jpg`：横屏会话页（`body.chatmode`，纯色底 + 悬浮玻璃顶栏与底栏 + OpenCode 问题卡）
  - `chat-portrait.jpg`：竖屏会话页（复用同一套控件原语）

## 2. 必须保留的现有逻辑与视觉红线

1. **纯色背景不变**：严格沿用 `app/css/tokens.css` 的双主题纯色底（暗色 `--bg: #0F1012`、浅色 `--bg: #F6F6F4`），**不加网格、不加背景渐变光晕、不做霓虹发光**。
2. **控件用玻璃，容器与内容用平面**：
   - 侧边/卡片主体、消息流、代码 diff、Markdown/KaTeX 文档预览、OpenCode 问题卡主体保持高对比度哑光平面（`--s1: #17181C` 等）；
   - 仅在悬浮控制壳层、分段透镜滑块和主动作按钮使用液态玻璃。
3. **态势页卡片逻辑全保留**：
   - 保留左侧 `3.5px` 状态色条（`.ov-session.ov-tile`，运行紫 `#8F87FF`、完成绿 `#4ADE9B`、等待黄 `#FBBF4D`）；
   - 保留展开大卡（`.ov-tile.ov-open`）顶部纯圆环（无 `上下文 xxx%` 文字）+ `⋮` + `✕`、5 行限高预览、以及底部**「进入会话 / 快速回复 / 收起」三等宽按钮**（点击「快速回复」再出内嵌输入，不改成常驻输入框）；
   - 保留下方双列紧凑会话卡片与底部「全部会话 / 空闲历史」入口条。
4. **多台电脑的可扩展交互**：
   - **禁止**把所有电脑平铺成顶栏分段 Tabs（电脑变多会撑爆顶栏）；
   - 强化复用 `#overview .ov-top` 现有的单槽位 **`button.ov-scope`**（显示绿点 + `全部电脑 (N) ▾` 或当前主机名），点击弹出复用玻璃列表 `#sheet[data-kind="ov-scope"]`，无论 2 台还是 20+ 台电脑顶栏永远只占 1 个槽位。
5. **图形视图（`overview-graph.js`）保持克制**：
   - 保留扁平单层柔色圆点（无凸起发光、无外扩脉冲环、无右上角小点）、仅展活跃 + `recentDone`、松手更新软锚点不锁死，仅将控制按钮与详情浮层统一接到玻璃原语。
6. **会话页既有规范**：
   - 上下文与额度（`#meters` 与 `.ov-usage`）严格保持纯圆环无文字，详情抽屉百分比取整；
   - `#changeNotice` 保持紧凑单行附在输入框上方 `#footerStatus > #composeMetrics > #composeMetricsRight`（与 `#elapsed`、`#perfChip` 同行）；
   - Claude Code 的 `AskUserQuestion` 与审批卡保持内嵌消息流，其余 Agent 保持 OpenCode 风格 `.opencode-option`。

## 3. 统一复用架构（杜绝各模块重复造 UI）

### 3.1 新增 1 个零依赖引擎文件
- **`app/vendor/liquid-glass-engine.mjs`**（并在 `app/sw.js` `SHELL` 中预缓存）：
  - 抽离 `engine.ts` + `dom-snapshot.ts` 的核心 WebGL2 单上下文渲染器、GLSL 折射/高光着色器与弹簧物理；
  - 零 npm 运行时依赖，零 React 依赖；
  - 首帧绘制完成前、不支持 WebGL2 或开启 `prefers-reduced-motion` / `prefers-reduced-transparency` 时，**自动无缝回退到现有 `app/glass-*.css` 的纯 CSS 毛玻璃**，绝不出现白框或闪烁。

### 3.2 升级现有 `app/js/control-surfaces.js` 为全站唯一玻璃表面注册器
`control-surfaces.js` 当前已通过 `MutationObserver` + `ResizeObserver` 统一接管全站分段滑块与 `--composer-overlap`。直接在其内部扩展 3 类共享原语，禁止在 `overview.js` / `chat.js` / `files.js` 等业务文件里各自手写 WebGL 逻辑：

| 统一原语 | 接管的现有 DOM 选择器 | 升级行为 |
| :--- | :--- | :--- |
| **1. 透镜滑块组（Lens Segment）** | `#ovTabs`、`#ovView`、`.ov-view-switch`、`.ov-filter-buttons`、`header .seg`、`.agentSessionFilter`、`.transferTabs` | 将现有 CSS `::before` 滑块升级为 WebGL2 透明折射透镜，切换时带弹簧形变与边缘高光 |
| **2. 悬浮玻璃壳层（Glass Surface）** | `.composerBox`、`#meters`、`#toBottom`、`#turnNav`、`#taskChip`、`.ov-graph-controls button`、`.ov-toast`、`.ov-lane-item`、`#sheet`（顶部/外框） | 保持现有定位与 `--composer-overlap` 重叠逻辑，升级为真光学折射玻璃；背后内容滚动时边缘实时弯折 |
| **3. 玻璃动作按钮（Glass Button）** | `.ov-scope`（顶部主机选择器）、`.ov-card-actions .ov-link`（`tinted`）与其余按钮（`clear`）、`#send` / `#sendNow`、OpenCode `.qnAct` 主次按钮 | 统一按压膨胀与 `pull` 轻拖拽回弹，独立按钮强制间距 `>= 8px` 防物理粘连，强相关图标按钮归组 |

### 3.3 配套样式精修（`app/glass-*.css` & `app/css/overview.css`）
- `#overview .ov-top`：由不透明实底 `background: var(--bg)` 改为透明叠层，仅内部控件（`button.ov-scope`、`#ovView`、`#ovMenu`）带玻璃表面，使下方滚动的卡片在经过顶栏控件背后时产生折射。
- `.ov-card-actions`：按钮间距调整为 `8px`（原 `6px`），避免近距离触发物理粘连；「进入会话」使用 `tinted` 紫玻璃，其余两颗使用 `clear` 玻璃高光细边。
- 统一 `data-glass-ready` 切换规则：WebGL2 首帧绘制就绪后再给宿主元素打上 `data-glass-ready`，隐藏降级用 CSS 背景/阴影，避免首屏闪烁。
- 避开 `dom-snapshot.ts` 采样盲区（`box-shadow`、`conic-gradient`、CSS `mask`、`rotate`、`::before`/`::after` 伪元素不参与背景折射）。

## 4. 分阶段实施路线（在 `/home/lihe/atest/ra-dev` 的 `dev` 分支）

### 阶段 1：底座接入 + 态势页与会话页核心浮层
1. 引入并裁剪 MIT 开源 WebGL2 渲染核心为 `app/vendor/liquid-glass-engine.mjs`，注册进 `app/index.html` 与 `app/sw.js`。
2. 扩展 `app/js/control-surfaces.js`，接入「透镜滑块组 + 悬浮玻璃壳层 + 玻璃动作按钮」3 类统一原语与 `data-glass-ready` 降级机制。
3. 完成态势页（透明 `.ov-top`、`button.ov-scope` 玻璃主机选择器、`#ovView` 透镜、`.ov-card-actions` 三按钮、`#ovTabs` 底部悬浮 Dock）与会话页（`.composerBox`、`#meters`、`header .seg`、`#send`、OpenCode `.qnAct`）的视觉统一。

### 阶段 2：图形视图、`#sheet` 与 `#vPreview` 收口 + 性能压测
1. 将 `overview-graph.js` 控制钮与详情浮层、`#sheet` 抽屉壳层、`#viewer` 顶栏（`#vPreview` 预览/源码切换）接入同一套原语。
2. 严格落实性能预算：
   - 同屏活跃 WebGL 表面控制在 `<= 6` 个；
   - 流式输出期间将 `.composerBox` 的背景采样节流至 `150–200ms`，静止自动停帧；
   - 验证暗色/浅色双主题、桌面横屏 + 手机竖屏 PWA、以及禁用 WebGL2 / 开启 `prefers-reduced-motion` 时的纯 CSS 降级表现。

## 5. 约束与验收检查项
- **红线**：不修改 `scripts/page-exports.json`；不改动后端接口与事件协议；不破坏任何现有回归测试；未授权不 `git push`、不重启生产 `ra-kernel.service`、不发布 GitHub Pages。
- **验收**：`npm run check` 全绿，全量回归测试通过，横屏/竖屏实机截图核对无文字遮挡、无黑块、无闪烁掉帧。
