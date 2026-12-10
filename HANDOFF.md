# Remote Agent 当前交接

## v617 本地开发候选（当前）

lihe 当前正式 v616 / 5f49c8d1e45beaf9bb32ac226684cfa6fa4d2263，PID 309727，冻结运行目录 /home/lihe/atest/ra-agent-workspace/v616-peer/cut-fusion-peer-5f49c8d1/source 保持不变。主仓库 main 为 v616，轻量 tag v616；唯一长期开发 worktree /home/lihe/atest/ra-dev（dev）。本轮清理旧本地分支 37 个及旧 worktree 登记 160 条（152 个实际目录、8 条失效登记），归档 /home/lihe/atest/ra-repository-archive-20261210。旧 v615 路径只保留线上现有 node_modules 依赖软链接入口，不再是 Git worktree。dev 融合 Markdown/单文件 HTML 预览与 v617 资源版本；保留动态 agent-catalog、Fusion、Hub/Peer 和 Rust Core。npm run check 全过，指定隔离 node --test 两份套件共 5/5 通过；旧浏览器夹具适配 v616 BrowserDevTools；首次独立 Chromium 在长 TMPDIR 路径下启动超时，取消该测试 TMPDIR 覆盖后重测 23/23 通过（含 Markdown、HTML 沙箱、Blob 回收及普通媒体）。证据 _shots/v617-integration/。未切板、未发布、未重启、未 push。下文为历史记录，不代表当前正式状态。

## Fusion Peer v616 候选（当前）

正式 lihe v616 / e26f96ee，PID 223445，NRestarts=0；未切板、重启或 push。独立候选 /home/lihe/atest/ra-fusion-peer-v616，分支 fix/fusion-peer-v616，验收代码 2cff7ba76f4915dbecf6975f723607561369bdc5。修复真实控制面只读审批初始化阻断与直连网络中断分类；静态检查、663/663 回归通过。真实完整 Fusion 控制面 + 双签名隔离 Peer + 原生 Codex Worker 通过 dispatch → continue_task(write) → continue_task(read) → deliver；同一 thread 三轮、17 次 Peer 调用；NPZ 拉取、幂等/覆盖冲突、8 MiB 断点恢复、推送执行、降权拒写/拒推全部独立核验。物理 lihe→sysu 推送及回执、哈希、执行通过，物理候选隔离配对受限采用用户授权回环替代。ask 原生 prompt 待确认且工具执行 0 次，非 Codex 变权明确拒绝。测试会话已归档，隔离进程退出，临时 staging 清理。证据 _shots/fusion-peer-v616/release-gate/summary.json。**功能门禁通过；正式 devices.json、ra-mcp-oauth.json 运行中哈希变化，未直接改写但无法确认具体差异仅为常规维护，严格凭证完整性门禁待核对，不宣告无条件可切板。** 全局 Codex 配置哈希未变。见 [最终验收记录](docs/repair/fusion-peer-v616.md)。下方为历史记录。

## Fusion PWA v615 候选

lihe 正式服务为 v614，Git `b62e9095`。v615 候选位于 `/home/lihe/atest/ra-fusion-pwa-v615`，分支 `fusion/pwa-v615`。见 [v615 改动及验收](docs/repair/fusion-pwa-v615.md)。候选等待人工审核。

## 正式运行

| 设备 | 版本 | Node / Rust PID | 2026-12-09（UTC+8） | 核对 |
| --- | --- | --- | --- | --- |
| lihe | v614 / `b62e9095` | 47534 / 见正式服务 | 本轮复核 | `NRestarts=0`，`ra-kernel.service` 使用 v614 冻结路径 |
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
