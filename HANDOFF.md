# Remote Agent 当前交接

## 版本与位置（2026-12-04）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| 正式 3939（lihe，`remote-agent.service`） | v570 `473fba89`，补丁模式，按本轮用户交接 | `bda7ca63…` |
| NUC 3939 | v571 `e72e4450`，检出模式，2026-12-04T18:24:38.013Z 已确认 | `e1812b71…` |
| `repair/v566`，`~/atest/ra-repair` | Codex 后台统一、Devin ACP、Grok ACP 和 agy 可选防护本地候选，PWA v571，NUC 已保留，lihe 待切换 | `e1812b71a7fbdbd13bf92ccc4e09e30e73423b75dcd4537c985efc4ceef213be` |
| `baseline/v538`，`~/atest/ra-v538` | lihe 正式 v538 功能基准 | `b8f30d26…` |
| rong | 是否运行 3939 未核实 | — |

v570 `473fba89` 候选的完整指纹为 `bda7ca631deb82732ec50d39ebfd924adb8a0d0fe69c2cea6cce57491f4374bf`。v571 产品指纹为 `e1812b71a7fbdbd13bf92ccc4e09e30e73423b75dcd4537c985efc4ceef213be`。NUC 复核 PID `877647`、`NRestarts=0`。lihe 由 Muse 执行后续切换。六个原生软件为 Codex、Cursor（新版安装包为 Grok Build）、Devin、Claude、OpenCode 和 Antigravity CLI。Claude 与 agy 的正式验收在 NUC。

## 当前验证和限制

- Codex 已通过本地候选的双向目视复验。后台线程在隔离 VS Code 窗口重开后可见，编辑器线程在 App Server 目录和历史中按原 ID 可读。编辑器持有的活回合拒绝后台第二写者，原回合正常完成。本地候选保留 CDP 处理编辑器实时交互。两条本轮 QA 线程已按原 ID 归档。全量回归 444 通过、0 失败，六项 check 全过。见 [目视复验与回执](docs/refactor/backend-unification-probe.md#codex-双向目视与单写者复验)。
- Devin Local 已在 CLI 3000.16.16 验证首发、续写、项目目录、文本和工具回放、一次允许/拒绝、取消、设置以及互斥持有。本地候选新增 `window_id=backend` 的 ACP 路由，保留编辑器 CDP。最新隔离复验表明两侧目录互见。Desktop 写入的会话在关窗后可由 ACP 回放。ACP 创建的会话在原生关闭后仍可能因 `-32015` 无法在 Desktop 加载。见 [Devin 关闭前后对照](docs/refactor/backend-unification-probe.md#devin-desktop-加载失败的关闭前后对照)。
- Grok CLI 2.0.9 由本地候选的 `cursor:acp` 管理，PWA 与 MCP 按项目列出独立归属的 CLI 会话。MCP 用 `window_id=backend` 新建后台会话。Grok Build 3.32 起的普通编辑器会话不受管，旧 `cursor:cdp` 保留给兼容安装。原生运行时已验证首发、续写、模式、回放和释放。全量回归 459 通过、0 失败，六项 check 全过。见 [Grok ACP 接入与复测](docs/refactor/backend-unification-probe.md#grok-acp-接入与候选复测)。
- Fusion 沿本轮前决策延期。曾观测到 SDK 精确完成回执到达时，Fusion 先把 Claude 子任务标为 UNKNOWN；agy 主控工具注入及实际派发已有分项证据。详见 [第五、六轮](docs/refactor/native-driver-progress.md)。
- OpenCode 上次验收因服务环境 BLOCKED，本轮未复测。
- agy 本地候选支持普通 CLI 与可选的 `RA_AGY_BIN` 包装器。NUC 隔离探查确认桌面 2.38.0 的 CDP pipe 能发现页面，尚无桌面会话控制回执，RA 当前只注册 ACP。CLI 原生文本历史缺少消息 ID，实测图片未回放，项目文件回放为链接。NUC v570 的 PWA 已验证 CLI 新建会话可从 RA 目录打开并在原 ID 续写。见 [目录与续写复验](docs/refactor/backend-unification-probe.md#antigravity-cli-的-ra-目录与续写复验)。

- 本地候选已通过通用性和 Grok 增量审计，具备进入授权部署验收的离线条件。全量 478 通过、0 失败，六项 check 全过。见 [增量审计](docs/refactor/native-driver-progress.md#grok-acp-与通用性增量审计)。

## 待确认

- lihe 切换单为 `~/atest/ra-v566-delivery/v571-lihe-deploy.json`。Muse 切换前重查账本，切换后执行冒烟和最终验证。NUC Claude、agy、events pull 三项冒烟已通过。见 [v571 切换检查点](docs/refactor/native-driver-progress.md#nuc-检出与-lihe-切换检查点)。
- lihe 冒烟时核对 Grok ACP 的 MCP 与 PWA，以及旧版 Cursor CDP 的兼容路由。普通 Grok Build 编辑器会话继续由原生应用管理。Devin 的跨传输历史交接以目标端原生结果为准。
- agy 桌面接入仍需隔离工作区的原生会话和控制回执。CLI 验收通过，桌面互见未纳入本轮验证。
- rong 正式 3939 的运行状态与升级需求、`repair/v566` 与 `feature/ra-peer-tasks` 的主线关系、正式目录迁到直接 Git 检出的计划待另行核对。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [驱动整理进度](docs/refactor/native-driver-progress.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
