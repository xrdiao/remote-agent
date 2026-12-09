# Remote Agent 当前交接

## 唯一正式主线

`v611` 是唯一开发和发布主线，工作树为 `/home/lihe/atest/ra-core-unify`。运行版本为 `ae24bde0529723c348bf6a93c7573fbd7353ed11`，产品指纹为 `15202297033cbd8418cc4dc1c3862107c70096ee55fd68ddbbd311a29a3ad553`。历史分支按归档使用。后续版本从同一工作树、当前主线串行接续，正式目录只加载冻结制品。长期约定见 [AGENTS](AGENTS.md)。

## 正式运行

| 设备 | 版本 | Node / Rust PID | 2026-12-09（UTC+8） | 核对 |
| --- | --- | --- | --- | --- |
| lihe | v611 / `ae24bde0` | 471860 / 471879 | 14:11:51 | `NRestarts=0`，线上 Fusion 两个原生结果经主控核对后交付 124 |
| NUC | v611 / `ae24bde0` | 2113955 / 2113978 | 14:15:44 | `NRestarts=0`，MCP 写入、读回和回执通过，保护摘要 4/4 |
| sysu | v611 / `ae24bde0` | 93765 / 93788 | 14:16:56 | `NRestarts=0`，MCP 写入、读回和回执通过，OpenCode 独立用户单元 |
| Windows DXR | v611 / `ae24bde0` | 25540 / 53596 | 14:18:48 就绪，14:19:44 确认 | Rust stdio，MCP 创建、哈希补丁、读回、回执通过 |
| rong Linux Lite | v611 / `ae24bde0` | 隔离容器 | 本轮 | x86-64、1 核、512 MiB，OAuth 实际配对、文件、命令和回执测试通过 |
| rong Android | 原生调试包 1.4.1 / v611 PWA | API 30 x86-64 模拟器 | 本轮 | APK 构建、安装和冷启动通过，Android 客体通过正式 HTTPS 读到 v611 应用壳 |

rong 的发布范围是边缘和安卓测试环境。Android 验收覆盖模拟器，实体手机与手机原生控制权限待实机验证。lihe 正式同题的端到端耗时为 143.77 s。两项原生执行受两个历史 MCP 席位占用影响先后完成。隔离同题耗时 28.35 s，执行区间重叠 5.10 s。

## 本地 Fusion Worker 的 Peer MCP 候选

同一 `v611` 工作树新增工作项授权 `peer_computers`，主控用任务的 `peerComputers` 选目标。lihe 本地 Codex Worker 的原生轮次挂载 `ra-peer`，与普通 RA MCP 共用参数核验、调用方请求键和签名直连／Hub 路由。有效写权限取任务、工作项和当前 Peer 授权的交集。候选产品指纹 `5597a2c50e8b805dc7d44d15390e3b1d7e87c69b0557b90c80f5332e6bdf6f14`，正式服务仍使用上表提交。

- lihe 隔离 Relay 中两个真实本地 Codex Worker 完成发现、目录与文件读取、创建、哈希补丁、远端命令及主控核对交付。最终文件用例 101.52 s，两个 Worker 共 13 次 Peer 工具调用。创建回执丢失后出现 `UNKNOWN`，按原键查回成功，目标只收到一次创建。只读写入、未授权目标及越界路径均被拒绝。显式 `ask` 实测先进入 Codex 原生审批，目标未收到写请求。
- 补测覆盖真实终端、三个隔离 Relay 的签名直连传输、及由 Worker 提交并读回的普通远端原生任务。Hub 使用已有已授权路由。本轮隔离闭环走签名直连。
- 证据在 `_shots/v611-fusion-peer-mcp/`，包含 `final-live/`、`extended/`、`ask/` 下的 Fusion 状态和签名 Peer 轨迹，以及普通 MCP、签名 PWA、原生会话和本机 Fusion 的复验输出。
- `worker_targets` 的目标机 OpenCode 派工仍可独立使用。上一轮的隔离证据在 `_shots/v611-fusion-peer/`。

## 证据与维护

静态门禁通过，Node 回归 647 项通过，Unix socket 与继承 stdio 各 162 项契约通过，Rust 单元 2 项通过，差分为 0。融合、普通 MCP、签名 PWA、原生会话读回、审批、失败提问与原 Attempt 对账均有隔离证据。

lihe 候选证据在 `_shots/v611/`，正式验收在 `~/atest/ra-agent-workspace/v611/cut-r2/`。NUC、sysu 的本机证据在各自 `~/atest/ra-agent-workspace/v611/`，Windows 在 `%LOCALAPPDATA%\RemoteAgent\ra-v611\`，rong 在 `~/atest/ra-agent-workspace/_shots/v611/`。详细修复、切版过程和回退入口见 [v611 发布记录](docs/repair/v611-unified-release.md)。

外部接口沿 [RA MCP](docs/integrations/ra-mcp.md) 和 [Fusion Agent](docs/integrations/fusion-agent.md) 使用。实机和生产证据不互相替代，后续先检查目标机联机状态和实际在途任务。
