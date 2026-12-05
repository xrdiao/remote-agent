# Remote Agent 当前交接

## 当前候选（v592）

- `refactor/backend-session-v592` 基于 `feature/ra-peer-tasks` 的 `78d7f1f3`。它保留 v591 的 Hub、Graph 和额度功能，重放六阶段改动，并统一前端静态资源版本至 v592。
- Codex 对话走 `codex:app-server`，VS Code 侧边栏可选同步。Devin 默认 `devin:acp`，已确认的桌面持有仍由 `devin:cdp` 处理。Cursor 和 Antigravity 的后台、桌面两条轨各自管理会话身份。Claude 与 OpenCode 各只使用其后台传输。
- 六个 Agent 的 Fusion 路由均为后台，OpenCode 是 Worker。项目必须由执行电脑直接访问，其他机器的项目从对应 Remote Agent 接入。
- 本轮结果和冒烟清单见[驱动进度](docs/refactor/native-driver-progress.md#后端重构阶段-5终审)。

## 历史部署证据（2026-12-05）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| lihe 3939（历史） | v573 第二轮已由 Muse 于 2026-12-05T01:50:05Z 确认 | `8e0c03db…` |
| NUC 3939 | v573 `be5b9dd7`，检出模式，2026-12-05T01:40:11.796Z 已确认 | `8e0c03db…` |
| `repair/v566`，`~/atest/ra-repair`（历史） | v573 第二轮候选 `be5b9dd7` | `8e0c03dbbf66fa65d19678e28f34291a0ded7902b8b3f8e0594de74013ec380f` |
| `baseline/v538`，`~/atest/ra-v538` | lihe 正式 v538 功能基准 | `b8f30d26…` |
| rong | 是否运行 3939 未核实 | — |

两机早期部署和原生回执见[驱动进度](docs/refactor/native-driver-progress.md)。本轮未查询线上运行版本。

## 当前验证和限制

- Codex 历史双向复验证实后台线程与 VS Code 线程同 ID 互见，活回合由原连接持有。当前候选以 App Server 处理对话与设置。见[目视复验](docs/refactor/backend-unification-probe.md#codex-双向目视与单写者复验)。
- Devin Local CLI 3000.16.16 与 Desktop 的原生目录互见。Desktop 写入的会话可由 ACP 在释放后回放。ACP 创建的会话在原生关闭后，Desktop 仍可能因 `-32015` 加载失败。见[关闭前后对照](docs/refactor/backend-unification-probe.md#devin-desktop-加载失败的关闭前后对照)。
- Grok CLI 2.0.9 可通过 `window_id=backend` 使用 `cursor:acp`。Grok Build 3.32 起的普通编辑器会话不受管，`cursor:cdp` 仍可用于兼容旧版。见[ACP 接入与复测](docs/refactor/backend-unification-probe.md#grok-acp-接入与候选复测)。
- Fusion 沿本轮前决策延期。曾观测到 SDK 精确完成回执到达时，Fusion 先把 Claude 子任务标为 UNKNOWN；agy 主控工具注入及实际派发已有分项证据。详见 [第五、六轮](docs/refactor/native-driver-progress.md)。
- OpenCode 上次验收因服务环境 BLOCKED，本轮未复测。
- NUC v573 的 agy ACP 和桌面基本回合均已验收。桌面任务终态、目录归属与公开 MCP 归档均通过。CLI 和 Desktop 分库。系统文件夹选择、桌面模型写入与独立 effort 保留能力边界。见 [v573 第二轮上线第一阶段](docs/refactor/native-driver-progress.md#v573-修复后的第二轮上线第一阶段)。

## 待确认

- 直接合入与线上重启、跨机实机验收属于下一交付边界。本轮只交付独立工作树。
- v573 首次回滚及第二轮确认均保留在同一回执。第二轮部署单适用修复后的指纹 `8e0c03db…`。
- rong 正式 3939 的运行状态与升级需求、`repair/v566` 与 `feature/ra-peer-tasks` 的主线关系、正式目录迁到直接 Git 检出的计划待另行核对。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [驱动整理进度](docs/refactor/native-driver-progress.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
