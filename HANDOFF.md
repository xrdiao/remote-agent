# Remote Agent 当前交接

## 正式基线与隔离候选

`v611` 正式主线工作树为 `/home/lihe/atest/ra-core-unify`。本轮核对 lihe `ra-kernel.service` PID 1405、`NRestarts=0`，实际冻结 Git `d5b270ebedf5cd64f4773f1baf42c94f1b9fe917`，产品指纹 `839543954b0c79ea5b61da7054937b58fae9a7bcbf2e14481438153ec3205fc4`。冻结路径为 `/home/lihe/atest/ra-agent-workspace/v611/cut-occupancy-pools/source`。

Fusion 开放协作候选在独立 worktree `/home/lihe/atest/ra-fusion-open-v611` 的 `fusion/open-collaboration-v611` 分支，PWA 候选版本 v612。审计见 [Fusion 开放协作审计](docs/repair/fusion-open-audit.md)，测试和 Provider 矩阵见 [候选验收](docs/repair/fusion-open-verification.md)。真实 Codex 消息、复用、取消、自动唤醒、lihe 到 sysu 的隔离签名直连及 UNKNOWN 原请求核对证据存于 `_shots/fusion-open/`。切换待用户确认。Cursor 隔离派发缺原生认证，Devin 缺模型候选，Claude 缺原生认证。AGY、OpenCode 的 Worker 使用续接 inbox。

## 正式运行

| 设备 | 版本 | Node / Rust PID | 2026-12-09（UTC+8） | 核对 |
| --- | --- | --- | --- | --- |
| lihe | v611 / `d5b270eb` | 1405 / 2253 | 本轮复核 | `NRestarts=0`，3939 由 `ra-kernel.service` 在冻结路径提供 |
| NUC | v611 / `ae24bde0` | 2113955 / 2113978 | 14:15:44 | `NRestarts=0`，MCP 写入、读回和回执通过，保护摘要 4/4 |
| sysu | v611 / `ae24bde0` | 93765 / 93788 | 14:16:56 | `NRestarts=0`，MCP 写入、读回和回执通过，OpenCode 独立用户单元 |
| Windows DXR | v611 / `ae24bde0` | 25540 / 53596 | 14:18:48 就绪，14:19:44 确认 | Rust stdio，MCP 创建、哈希补丁、读回、回执通过 |
| rong Linux Lite | v611 / `ae24bde0` | 隔离容器 | 本轮 | x86-64、1 核、512 MiB，OAuth 实际配对、文件、命令和回执测试通过 |
| rong Android | 原生调试包 1.4.1 / v611 PWA | API 30 x86-64 模拟器 | 本轮 | APK 构建、安装和冷启动通过，Android 客体通过正式 HTTPS 读到 v611 应用壳 |

rong 的发布范围是边缘和安卓测试环境。Android 验收覆盖模拟器，实体手机与手机原生控制权限待实机验证。上一版 lihe 正式同题的端到端耗时为 143.77 s。两项原生执行受两个历史 MCP 席位占用影响先后完成。隔离同题耗时 28.35 s，执行区间重叠 5.10 s。

## 本地 Fusion Worker 的 Peer MCP

同一 `v611` 工作树新增工作项授权 `peer_computers`，主控用任务的 `peerComputers` 选目标。lihe 本地 Codex Worker 的原生轮次挂载 `ra-peer`，与普通 RA MCP 共用参数核验、调用方请求键和签名直连／Hub 路由。有效写权限取任务、工作项和当前 Peer 授权的交集。此版本已在 lihe 正式启用。

- lihe 隔离 Relay 中两个真实本地 Codex Worker 完成发现、目录与文件读取、创建、哈希补丁、远端命令及主控核对交付。最终文件用例 101.52 s，两个 Worker 共 13 次 Peer 工具调用。创建回执丢失后出现 `UNKNOWN`，按原键查回成功，目标只收到一次创建。只读写入、未授权目标及越界路径均被拒绝。显式 `ask` 实测先进入 Codex 原生审批，目标未收到写请求。
- 补测覆盖真实终端、三个隔离 Relay 的签名直连传输、及由 Worker 提交并读回的普通远端原生任务。签名直连的隔离证据沿用。后续用 lihe 和 sysu 实机上的隔离 Relay 及独立 Hub 完成 `paired_hub` 验收。
- 证据在 `_shots/v611-fusion-peer-mcp/`，包含 `final-live/`、`extended/`、`ask/` 下的 Fusion 状态和签名 Peer 轨迹，以及普通 MCP、签名 PWA、原生会话和本机 Fusion 的复验输出。
- Hub 实测 77.99 s，单个 lihe 本地 Codex Worker 调用 Peer 工具 8 次，完成 sysu 读、建、补丁和命令。故障注入丢弃已成功的创建回执，重连后用原请求键查回同一操作，sysu 只执行一次创建。主控独立核对目标 SHA-256 后交付。隔离 Hub 与 Relay 已停止。正式 lihe 与 sysu 仍通过原有签名直连互认。证据见 `_shots/v611-fusion-hub-sysu/verification.json`。
- `worker_targets` 的目标机 OpenCode 派工仍可独立使用。上一轮的隔离证据在 `_shots/v611-fusion-peer/`。

## 证据与维护

lihe 当前发布制品的静态门禁、Node 回归 652 项及契约 162 项通过。融合、普通 MCP、签名 PWA、原生会话读回、审批、失败提问与原 Attempt 对账均有隔离证据。

lihe 本次正式切版、账本备份及回滚证据在 `~/atest/ra-agent-workspace/v611/cut-fusion-peer-7d988e74/`，前版记录在同级 `cut-r2/`。NUC、sysu 的本机证据在各自 `~/atest/ra-agent-workspace/v611/`，Windows 在 `%LOCALAPPDATA%\RemoteAgent\ra-v611\`，rong 在 `~/atest/ra-agent-workspace/_shots/v611/`。详细修复、切版过程和回退入口见 [v611 发布记录](docs/repair/v611-unified-release.md)。

外部接口沿 [RA MCP](docs/integrations/ra-mcp.md) 和 [Fusion Agent](docs/integrations/fusion-agent.md) 使用。实机和生产证据不互相替代，后续先检查目标机联机状态和实际在途任务。
