# Remote Agent 当前交接

## 当前候选 v599

- 开发树 `~/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`，承接 v598 的 `dcfa05eb`。正式目录在 `feature/ra-peer-tasks` 的 `b6a0e6e7`，源码 v596。本轮交付为候选，执行环境无法只读确认正式 3939 的运行版本。
- 候选产品指纹 `3e8fe9495fb502e683798ab9b639a9e08e6bd063fe4afd8ecf5c58d9f9fb5ade`。APP_VERSION、Service Worker 和资源查询串均为 v599。静态冻结检查全过，全量隔离回归 672 通过、0 失败、2 条沿用既有跳过。直接原生导入 37 → 35，其中 MCP 2 → 0。arch 的应用分支和动作检查通过。见[冻结指纹](_shots/optimization-batch3/freeze.json)、[架构对照](_shots/optimization-batch3/architecture.json)和[回归](_shots/optimization-batch3/regression-final.log)。

## 三批提交与证据

| 候选 | 提交与交付 | 验证证据 |
| --- | --- | --- |
| v597 | `92f84662` Devin 能力按真实传输合并，`166bdc79` ACP 提问与原生应答，`cb465609` 大文本搜索及完整性，`c4f58412` 文件保存版本冲突，`b21a68e3` 交付记录 | 640 通过。[MCP 与配对浏览器](_shots/optimization-batch1/live.tap)验证大文本命中、ACP 提问回执和保存冲突保留草稿。 |
| v598 | `55d15fa2` 后台默认路由与 MCP 摘要，`d7f804aa` 有效能力与问答组件，`dcfa05eb` 交付记录 | 656 通过。[隔离入口](_shots/optimization-batch2/live.tap)验证无桌面新建和复用。默认能力 HTTP 回执[体积](_shots/optimization-batch2/capability-volume.jsonl) 44,168 B → 4,628 B。 |
| v599 | `270ec243` 公共契约、ACP 复用和脱敏诊断，`c8203cde` Sheet 与设置归属，`f4999234` 协议与构建识别 | [ACP 与 MCP 实际入口](_shots/optimization-batch3/live.tap)验证阶段、退出码、请求归属和目录指纹。[配对 Chrome](_shots/optimization-batch3/browser.tap)验证普通 Sheet、Popover、模型重排、问答草稿与焦点。 |

- 驱动、Registry 和 Fusion 从公共模块读取任务契约。MCP 继续做入口授权、参数转换和结果投影。Devin、Grok、Antigravity 共享 ACP 消息、工具和设置归并，沿用持久队列。原生轮次 ID、取消确认和 Claude SDK 队列边界保留。
- ACP 详细能力报告含已选执行器和版本观察来源。原任务或操作的诊断记录失败阶段、退出码、信号、RPC 编号与最多八个分类 stderr 标签。路径、凭据和正文留在原生端。
- 设置回包按电脑、传输和会话、连接代次及界面身份校验。旧中继未带请求 ID 时串行处理。旧回包挂起时界面提示重试或重新连接。问答刷新保留同一请求草稿。关闭 Sheet 后焦点回到触发控件。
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
