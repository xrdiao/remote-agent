# Remote Agent 当前交接

## 当前候选 v600

- 开发树 `~/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`，基于 v599 的 `d30a6405`。lihe 正式目录仍在 `feature/ra-peer-tasks` 的 `b6a0e6e7`（源码 v596）。本轮只交付候选，未切换正式服务。
- `aeaf2aec` 分离文件大小、预览预算和编辑版本。签名 peer 请求最多读取 32 KiB，PWA 完整 UTF-8 快照才提供编辑版本，MCP 切片保留全文件摘要并标明是否可编辑。PWA 与 MCP 沿用原子版本检查。
- `d3489357` 分离表单请求、逻辑字段和 DOM 实例身份。Fusion 主卡与详情卡同步草稿时有独立 radio 组。ACP、Codex 和 Devin 桌面共用 schema 子集，非法答案在原生提交前拒绝。ACP 已提交卡片保留到原生确认。
- `cc20a9f1` 由 WebSocket 调度统一关联 Fusion 和普通设置回包。电脑、会话、连接、导航及 Sheet 生命周期共同决定缓存与显示。Fusion 修改结果和菜单重读分开，旧中继继续使用有归属的兼容路径。见[公共交互与文件契约](docs/refactor/external-contracts.md#公共交互与文件契约)。
- 前端资源统一 v600。产品指纹 `51561595c0c74ebc32dee9cc9780d78a7eccb49f3102d94116fef6c3bf767a89`。静态冻结检查全过，arch 5／35／24，全量隔离回归 682 通过、0 失败，沿用 2 项跳过。见[冻结指纹](_shots/public-interactions/freeze.json)和[回归记录](_shots/public-interactions/regression.log)。
- [配对 Chrome 与回环中继](_shots/public-interactions/browser.tap)覆盖两种 Fusion 模型菜单、关闭或重开后迟到回包、模型写入后读回失败、双镜像表单与 PWA/MCP 保存冲突。真实 MCP HTTP 完成 ACP 校验拒绝及后续原生确认流程，ACP 与桌面端均使用协议夹具。正式环境的原生模型写入、跨机现场及 Windows 文件助手仍待实测。

## 三批提交与证据

| 候选 | 提交与交付 | 验证证据 |
| --- | --- | --- |
| v597 | `92f84662` Devin 能力按真实传输合并，`166bdc79` ACP 提问与原生应答，`cb465609` 大文本搜索及完整性，`c4f58412` 文件保存版本冲突，`b21a68e3` 交付记录 | 640 通过。[MCP 与配对浏览器](_shots/optimization-batch1/live.tap)验证大文本命中、ACP 提问回执和保存冲突保留草稿。 |
| v598 | `55d15fa2` 后台默认路由与 MCP 摘要，`d7f804aa` 有效能力与问答组件，`dcfa05eb` 交付记录 | 656 通过。[隔离入口](_shots/optimization-batch2/live.tap)验证无桌面新建和复用。默认能力 HTTP 回执[体积](_shots/optimization-batch2/capability-volume.jsonl) 44,168 B → 4,628 B。 |
| v599 | `270ec243` 公共契约、ACP 复用和脱敏诊断，`c8203cde` Sheet 与设置归属，`f4999234` 协议与构建识别 | [ACP 与 MCP 实际入口](_shots/optimization-batch3/live.tap)验证阶段、退出码、请求归属和目录指纹。[配对 Chrome](_shots/optimization-batch3/browser.tap)验证普通 Sheet、Popover、模型重排、问答草稿与焦点。 |

- 驱动、Registry 和 Fusion 从公共模块读取任务契约。MCP 继续做入口授权、参数转换和结果投影。Devin、Grok、Antigravity 共享 ACP 消息、工具和设置归并，沿用持久队列。原生轮次 ID、取消确认和 Claude SDK 队列边界保留。
- ACP 详细能力报告含已选执行器和版本观察来源。原任务或操作的诊断记录失败阶段、退出码、信号、RPC 编号与最多八个分类 stderr 标签。路径、凭据和正文留在原生端。
- 能力详细调用兼容 `{view:"detail",include_sessions:true}`。旧 `window_id=backend` 继续可用，省略时后台可自动复用。MCP API 版本 `1`，Action SHA-256 `d1d330d1b971b0246583e0dae309dbc5a25000eafb1397cbd41b7c9646c2b063`，服务端构建 SHA-256 `b56f078cfc985145645f830d96e5a1f571715e15addcb5ac540efb8488b000f2`。客户端通过重新调用 `tools/list` 和 `ra_read.describe` 刷新缓存。无状态 HTTP 不承诺推送工具变更。见[协议说明](docs/integrations/ra-mcp.md)。
- 原生端仍使用协议夹具。真实账号的设置写入、跨机审批、生产 Fusion 全链路、Windows 文件助手以及外部客户端缓存刷新尚无本轮实测。获准上线后，按 AGENTS 流程核对在途任务、执行可回滚加载并验收这些入口。

## 历史部署证据（2026-12-05）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| lihe 3939（历史） | v573 第二轮已由 Muse 于 2026-12-05T01:50:05Z 确认 | `8e0c03db…` |
| NUC 3939 | v573 `be5b9dd7`，检出模式，2026-12-05T01:40:11.796Z 已确认 | `8e0c03db…` |
| `repair/v566`，`~/atest/ra-repair`（历史） | v573 第二轮候选 `be5b9dd7` | `8e0c03dbbf66fa65d19678e28f34291a0ded7902b8b3f8e0594de74013ec380f` |
| `baseline/v538`，`~/atest/ra-v538` | lihe 正式 v538 功能基准 | `b8f30d26…` |
| rong | 是否运行 3939 未核实 | — |

两机早期部署及回执见[驱动进度](docs/refactor/native-driver-progress.md)。

## 当前验证和限制

- Codex 历史双向复验证实后台线程与 VS Code 线程同 ID 互见，活回合由原连接持有。当前候选以 App Server 处理对话与设置。见[目视复验](docs/refactor/backend-unification-probe.md#codex-双向目视与单写者复验)。
- Devin Local CLI 3000.16.16 与 Desktop 的原生目录互见。Desktop 写入的会话可由 ACP 在释放后回放。ACP 创建的会话在原生关闭后，Desktop 仍可能因 `-32015` 加载失败。见[关闭前后对照](docs/refactor/backend-unification-probe.md#devin-desktop-加载失败的关闭前后对照)。
- Grok CLI 2.0.9 使用 `cursor:acp`。候选默认选后台，兼容 `window_id=backend`。Grok Build 3.32 起的普通编辑器会话不受管，`cursor:cdp` 仍可用于兼容旧版。见[ACP 接入与复测](docs/refactor/backend-unification-probe.md#grok-acp-接入与候选复测)。
- 历史验收曾观测到 SDK 精确完成回执到达时，Fusion 先把 Claude 子任务标为 UNKNOWN；agy 主控工具注入及实际派发已有分项证据。详见 [第五、六轮](docs/refactor/native-driver-progress.md)。
- OpenCode 原生服务现场复验仍缺运行环境。
- NUC v573 的 agy ACP 和桌面基本回合均已验收。桌面任务终态、目录归属与公开 MCP 归档均通过。CLI 和 Desktop 分库。系统文件夹选择、桌面模型写入与独立 effort 保留能力边界。见 [v573 第二轮上线第一阶段](docs/refactor/native-driver-progress.md#v573-修复后的第二轮上线第一阶段)。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [驱动整理进度](docs/refactor/native-driver-progress.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
