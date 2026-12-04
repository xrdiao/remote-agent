# Remote Agent 当前交接

## 版本与位置（2026-12-04）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| 正式 3939（lihe，`remote-agent.service`） | v570 `473fba89`，补丁模式，按本轮用户交接 | `bda7ca63…` |
| NUC 3939 | v570 `473fba89`，检出模式，按本轮用户交接 | `bda7ca63…` |
| `repair/v566`，`~/atest/ra-repair` | Codex 后台统一、Devin ACP 和 agy 可选防护本地候选，PWA v571，未部署 | `c578bb92cc0fd72212857b0e9d95c918ba9912b5b2499decebd4215cd9c87484` |
| `baseline/v538`，`~/atest/ra-v538` | lihe 正式 v538 功能基准 | `b8f30d26…` |
| rong | 是否运行 3939 未核实 | — |

v570 `473fba89` 候选的完整指纹为 `bda7ca631deb82732ec50d39ebfd924adb8a0d0fe69c2cea6cce57491f4374bf`。本轮按用户交接保留 lihe 与 NUC 正式环境，未执行切换、重启或上线验收。六个原生软件为 Codex、Cursor（新版安装包为 Grok Build）、Devin、Claude、OpenCode 和 Antigravity CLI。Claude 与 agy 的正式验收在 NUC。

## 当前验证和限制

- Codex 的扩展和 App Server 可以互读同一持久目录和历史；写者独占，活动审批与提问只由持有连接处理。本地候选统一目录、保留 CDP，并提供路由依据。五条隔离 Codex 线程已归档。本轮离线回归 430 通过、0 失败，六项 check 全过。见 [后台统一实机探查](docs/refactor/backend-unification-probe.md) 和 [驱动整理进度](docs/refactor/native-driver-progress.md#后台统一)。
- Devin Local 已在 CLI 3000.16.16 验证首发、续写、项目目录、文本和工具回放、一次允许/拒绝、取消、设置以及互斥持有。本地候选新增 `window_id=backend` 的 ACP 路由，保留编辑器 CDP。四条隔离测试会话已关闭。Desktop 侧仍待目视确认。本轮全量回归 442 通过、0 失败，六项 check 全过。见 [Devin Local ACP 续测](docs/refactor/native-driver-progress.md#devin-local-acp-续测与后台接入)。
- Grok CLI 2.0.9 已通过 ACP 首发、续写、权限、取消、设置及历史回放。Grok Build 3.32.25 的打包版拒绝现有驱动依赖的 CDP 启动参数。双路并管停在探查，本地候选仍只有 `cursor:cdp`。见 [Grok Build 续测](docs/refactor/backend-unification-probe.md#grok-build-33225-与-cli-209) 和 [传输范式](docs/refactor/transport-paradigm.md)。
- Fusion 沿本轮前决策延期。曾观测到 SDK 精确完成回执到达时，Fusion 先把 Claude 子任务标为 UNKNOWN；agy 主控工具注入及实际派发已有分项证据。详见 [第五、六轮](docs/refactor/native-driver-progress.md)。
- OpenCode 上次验收因服务环境 BLOCKED，本轮未复测。
- agy 本地候选支持普通 CLI 与可选的 `RA_AGY_BIN` 包装器。NUC 隔离探查确认桌面 2.38.0 的 CDP pipe 能发现页面，尚无桌面会话控制回执，RA 当前只注册 ACP。CLI 原生文本历史缺少消息 ID，实测图片未回放，项目文件回放为链接。见 [agy 调研](docs/refactor/agy-integration.md)。

## 待确认

- 在 Devin Desktop 的隔离项目目视核对 `bristle-relish`。在 Grok Build 的普通窗口目视核对隔离项目 `probe-985IBP` 能否看到 CLI 会话 `2545e85a-671f-427b-8764-b9ead637ac41`。新版编辑器传输仍缺可用的原生接口。
- 在 NUC 的 Antigravity App 隔离工作区目视核对是否显示 CLI 会话 `911636dd-8039-4811-8186-57e07b565d59`，并用新建的桌面测试 ID 做反向验证。
- rong 正式 3939 的运行状态与升级需求、`repair/v566` 与 `feature/ra-peer-tasks` 的主线关系、正式目录迁到直接 Git 检出的计划待另行核对。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [驱动整理进度](docs/refactor/native-driver-progress.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
