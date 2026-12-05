# v586 前端结构整理

前端基底为 `8fad0a10`。本轮调整经典脚本的职责划分、样式的文件位置，以及经典脚本与 ES Module 的调用接口。网页继续用静态资源和原有 CSP 加载。

## 抽屉和样式

| 脚本 | 行数 | 职责 |
| --- | ---: | --- |
| `sheet-core.js` | 101 | 弹层开关、确认、关闭时的清理 |
| `sheet-agents.js` | 618 | 电脑窗口、侧栏、会话筛选与管理 |
| `sheet-menus.js` | 297 | 会话设置、项目选择、文件变更和参数 |
| `sheet-usage.js` | 214 | 上下文、额度和性能 |
| `sheet-devices.js` | 343 | 已配对设备、Hub、连接与诊断 |
| `sheet-main-menu.js` | 150 | 主菜单、终端抽屉和更新 |

六份脚本在原 `sheets.js` 的位置同步加载。共享列表的 `change` 监听先注册，兼容性与启动设置监听在使用量面板之后注册。启动阶段的跨域调用使用已声明的函数，抽屉切换的清理时机沿用原有逻辑。

原 `legacy-compat.css` 拆为 `screen.css`（79 行）、`overlays.css`（318 行）、`phone-control.css`（35 行）和 `motion.css`（91 行）。公共连接控件归入 `components.css`，短屏横向覆盖归入 `overview.css`、`chat.css` 和文件查看器所属的 `overlays.css`。新增及修改的页面资源使用 `?v=586`，并登记到 Service Worker。

## RaBridge

- `snapshotKeys`、`serializeSnapshot`、`observeSnapshots` 提供概览、会话、核心 UI 和 Fusion 的序列化数据及更新来源。`ui-store.js` 继续提供冻结的快照，并在同一微任务中合并变更。
- `registerOverviewViews`、`registerOverviewGraph` 注册公开渲染接口。传统脚本从 `overviewViews` 和 `overviewGraph` 读取接口。模块就绪后仍按原先的条件触发重绘。
- `patchOverviewCard` 更新由传统脚本维护的会话卡片内容。`translateOverview` 和 `escapeText` 复用现有文案与转义。
- `readGraphPins`、`writeGraphPins` 读写既有的图形布局键。`openGraphDetails`、`closeGraphDetails` 复用公共抽屉，保持打开会话和定位前先关闭抽屉的顺序。

## 验证

- `npm run check` 和 `node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch,app-globals` 全过。全量回归 551 项通过，0 失败，新增 2 项桥接用例。
- 隔离 Chromium 比对 v585、拆分后的静态页面和 v586，核对 19,058 条 CSS 声明、22 个抽屉监听注册和四组视口与主题下的六类页面计算样式。合成 Graph 夹具的详情、打开和定位回调，以及确认弹层的确认和取消均一致。证据在 `_shots/ui-v586-structure/browser-parity.json`。

当前源码指纹 `1847fec5f8a6ccb56498c8b5e278f0605020d1f26b5122e05756fecbde191c97`，计算时工作树包含此前已有的后端改动。
