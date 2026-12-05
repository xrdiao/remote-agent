# Remote Agent 当前交接

## 版本与位置（2026-12-05）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| 正式 3939（lihe，`remote-agent.service`） | v572 `4b36c9e8`，补丁模式，2026-12-04T19:20:43.939Z 已确认 | `b4425f0f…` |
| NUC 3939 | v573 `be5b9dd7`，检出模式，2026-12-05T01:40:11.796Z 已确认 | `8e0c03db…` |
| `repair/v566`，`~/atest/ra-repair` | v573 `be5b9dd7` 已在 NUC 确认，待 lihe 切换与复验 | `8e0c03dbbf66fa65d19678e28f34291a0ded7902b8b3f8e0594de74013ec380f` |
| `baseline/v538`，`~/atest/ra-v538` | lihe 正式 v538 功能基准 | `b8f30d26…` |
| rong | 是否运行 3939 未核实 | — |

v570 `473fba89` 候选的完整指纹为 `bda7ca631deb82732ec50d39ebfd924adb8a0d0fe69c2cea6cce57491f4374bf`。v571 产品指纹为 `e1812b71a7fbdbd13bf92ccc4e09e30e73423b75dcd4537c985efc4ceef213be`。NUC v573 确认后复核 PID `959002`、`NRestarts=0`。lihe 已确认 v572，复核 PID `496236`、`NRestarts=0`。六个原生软件为 Codex、Cursor（新版安装包为 Grok Build）、Devin、Claude、OpenCode 和 Antigravity CLI。Claude 与 agy 的正式验收在 NUC。

## 当前验证和限制

- Codex 已通过本地候选的双向目视复验。后台线程在隔离 VS Code 窗口重开后可见，编辑器线程在 App Server 目录和历史中按原 ID 可读。编辑器持有的活回合拒绝后台第二写者，原回合正常完成。本地候选保留 CDP 处理编辑器实时交互。两条本轮 QA 线程已按原 ID 归档。全量回归 444 通过、0 失败，六项 check 全过。见 [目视复验与回执](docs/refactor/backend-unification-probe.md#codex-双向目视与单写者复验)。
- Devin Local 已在 CLI 3000.16.16 验证首发、续写、项目目录、文本和工具回放、一次允许/拒绝、取消、设置以及互斥持有。本地候选新增 `window_id=backend` 的 ACP 路由，保留编辑器 CDP。最新隔离复验表明两侧目录互见。Desktop 写入的会话在关窗后可由 ACP 回放。ACP 创建的会话在原生关闭后仍可能因 `-32015` 无法在 Desktop 加载。见 [Devin 关闭前后对照](docs/refactor/backend-unification-probe.md#devin-desktop-加载失败的关闭前后对照)。
- Grok CLI 2.0.9 由本地候选的 `cursor:acp` 管理，PWA 与 MCP 按项目列出独立归属的 CLI 会话。MCP 用 `window_id=backend` 新建后台会话。Grok Build 3.32 起的普通编辑器会话不受管，旧 `cursor:cdp` 保留给兼容安装。原生运行时已验证首发、续写、模式、回放和释放。全量回归 459 通过、0 失败，六项 check 全过。见 [Grok ACP 接入与复测](docs/refactor/backend-unification-probe.md#grok-acp-接入与候选复测)。
- Fusion 沿本轮前决策延期。曾观测到 SDK 精确完成回执到达时，Fusion 先把 Claude 子任务标为 UNKNOWN；agy 主控工具注入及实际派发已有分项证据。详见 [第五、六轮](docs/refactor/native-driver-progress.md)。
- OpenCode 上次验收因服务环境 BLOCKED，本轮未复测。
- NUC v573 的 agy ACP 和桌面基本回合均已验收。桌面任务终态、目录归属与公开 MCP 归档均通过。CLI 和 Desktop 分库。系统文件夹选择、桌面模型写入与独立 effort 保留能力边界。见 [v573 第二轮上线第一阶段](docs/refactor/native-driver-progress.md#v573-修复后的第二轮上线第一阶段)。

- 本地候选已通过通用性和 Grok 增量审计，具备进入授权部署验收的离线条件。v572 全量 479 通过、0 失败，六项 check 全过。见 [v572 上线第一阶段](docs/refactor/native-driver-progress.md#v572-上线第一阶段)。

## 待确认

- lihe 仍为 v572。Muse 使用 `~/atest/ra-v566-delivery/v573-r2-lihe-deploy.json` 前先核对指纹与在途任务。复验通过后由续做任务推送 `repair/v566`。本轮汇总见 `~/atest/ra-v566-delivery/v573-accept-receipts.json`。
- v573 首次回滚及第二轮确认均保留在同一回执。第二轮部署单适用修复后的指纹 `8e0c03db…`。
- rong 正式 3939 的运行状态与升级需求、`repair/v566` 与 `feature/ra-peer-tasks` 的主线关系、正式目录迁到直接 Git 检出的计划待另行核对。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [驱动整理进度](docs/refactor/native-driver-progress.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
