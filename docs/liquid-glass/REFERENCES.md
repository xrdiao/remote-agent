# Liquid Glass 参考资料与设计对照表

## 1. 上游开源参考（MIT）

- 仓库地址：`https://github.com/bilalgursen/liquid-glass`
- 官方展示与文档：`https://liquidglass.onemorethink.dev/`
- 布局与克制规范：`https://liquidglass.onemorethink.dev/docs/layout`（Building a screen）
- 建议拉取到临时参考目录（或仅抽取核心文件，保留 MIT LICENSE 声明）：
  - `src/components/liquid-glass/engine.ts`（约 3,195 行，零 React 依赖：单共享 WebGL2 上下文 + GLSL 折射/高光着色器 + 弹簧物理 `SPRINGS`/`stepSpring`/`PULL`/`BUD`）
  - `src/components/liquid-glass/dom-snapshot.ts`（约 851 行，零 React 依赖：按 CSS 层叠顺序将背后 DOM/Canvas/SVG/文字重绘到 2D Canvas 转 WebGL2 纹理）
  - `src/components/liquid-glass/glass-gather.ts`（约 601 行：形变开始及约 120ms 间隔的背景抓取调度）
  - `src/components/liquid-glass/glass-layer.tsx`（仅作桥接逻辑参考：指针交互、`data-glass-host`、`data-glass-ready`、`data-glass-tone` 切换逻辑，**不直接引入 React**）
  - `LICENSE`（MIT 协议声明）

## 2. `dom-snapshot.ts` 采样能力与盲区备忘

- **支持采样**：背景色、线性/径向渐变、背景图、圆角边框、文字、内联 SVG、`<canvas>`、`<img>`、`<video>`、`backdrop-blur`。
- **不支持采样（设计背景层时需避开）**：`box-shadow`、`conic-gradient`、CSS `mask`、`transform: rotate`、`::before`/`::after` 伪元素；跨域图片无 CORS 会被跳过。

## 3. 官方设计规范与 RA 现有代码对照

| 官方规范（Building a screen） | RA 现有代码落点 | 实施要求 |
| :--- | :--- | :--- |
| 控件用玻璃，容器用平面 | `app/css/overview.css`、`app/css/chat.css` | 卡片主体（`.ov-tile`）、消息流、代码块、文档预览保持纯色/哑光平面；仅悬浮栏、透镜滑块与关键动作按钮用玻璃 |
| 纯色底 + 透明玻璃分工 | `app/css/tokens.css`、`app/glass-tokens.css` | 保持 `--bg: #0F1012`（暗）/ `#F6F6F4`（浅）纯色底不变；压在滚动内容上的控件用 `clear`，纯色静默面上的主动作（如「进入会话」「发送」「提交」）用 `tinted` |
| 同行等高与间距阶梯 | `app/glass-controls.css`、`app/css/overview.css` | 顶栏/工具条统一 `40px`（紧凑 `32px`）；独立玻璃按钮间距 `>= 8px`（防止 `< 6px` 物理粘连），强相关按钮合并为组；`.ov-card-actions` 间距从 `6px` 调整为 `8px` |
| 单槽位可扩展选择 | `#overview .ov-top` + `button.ov-scope` + `#sheet[data-kind="ov-scope"]` | 电脑列表绝不平铺顶栏；强化现有 `button.ov-scope` 为单颗玻璃主机选择器（`● 全部电脑 (N) ▾`），点击弹 `#sheet` 列表支持任意多台电脑 |
| 统一复用、零重复实现 | `app/js/control-surfaces.js` | 全站所有玻璃表面统一由 `control-surfaces.js` 注册驱动，禁止在 `overview.js`、`chat.js`、`files.js` 里各自重复实现 WebGL 逻辑 |
| 自动降级与停帧省电 | `app/glass-tokens.css`、`app/vendor/liquid-glass-engine.mjs` | 静止完全停帧，视口外不绘，流式输出采样节流 `150–200ms`；首帧前 / 无 WebGL2 / `prefers-reduced-motion` 自动回退现有 `glass-*.css` |

## 4. 视觉概念图存放约定

可将对话中定稿的概念效果图保存到 `docs/liquid-glass/references/` 下供开发与视觉验收对照：
- `overview-landscape.jpg`（横屏态势页：透明顶栏 + 单槽位主机选择器 + 展开大卡三按钮 + 底部悬浮 `#ovTabs`）
- `overview-portrait.jpg`（竖屏态势页：同上移动适配）
- `chat-landscape.jpg` / `chat-portrait.jpg`（横竖屏会话页：`body.chatmode` 顶底悬浮玻璃与 OpenCode 问题卡）
