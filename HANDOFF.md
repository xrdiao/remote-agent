# Remote Agent 当前交接

## 开发候选

lihe 候选分支 `refactor/slim-architecture` 完成 Fusion 自主拆分提速与签名 Peer 实机闭环。候选产品指纹为 `dc6be9940f0daa5659910d8522c83887ca6c11c59db97579ce4d986aed30ee0d`。

纯目标任务使用真实 GPT-6.2-Sol low 主控与两个并行 low Worker，提交至持久交付 25.410 秒。low 另次为 29.507 秒，medium 复跑为 26.836、28.083、28.375 秒。跨节点在 lihe 的两个隔离 Relay 以真实 OpenCode 完成派工、远端只读、签名回读、主控独立核对与最终交付。OpenCode 的原生消息和 MCP 持久交付已存档。静态检查及 642 项回归通过。lihe 正式版仍为 `ba0b5e04`。

使用方式和计时口径见 [Fusion for Agents](docs/integrations/fusion-agent.md)。本轮原始证据位于 `_shots/fusion-followup-20261209/`，前两轮材料保留在 `_shots/fusion-fast-20261209/` 与 `_shots/fusion-agent-20261209/`。

## 三台 Linux 正式运行

| 主机 | 产品提交 | Node / Rust PID | 运行状态 |
| --- | --- | --- | --- |
| lihe | `ba0b5e04` | 123988 / 124007 | PWA v605，`NRestarts=0`，本轮核对 |
| NUC | `6c91396f` | 2030062 / 2030085 | PWA v605，`NRestarts=0`，WAL/FULL/1000 ms，四项保护摘要 4/4 |
| sysu | `6c91396f` | 57429 / 57452 | PWA v605，`NRestarts=0`，WAL/FULL/1000 ms |
| Windows DXR | `35d742e4` | 沿用上次回执 | 仅留存本轮离线 x64 构建 |

lihe 当前正式源码位于 `/home/lihe/atest/ra-agent-workspace/mcp-ux-ba0b5e04/source`，正式版本指纹为 `48d4944d65c2aab8e20bc067f4d73690cf0093ba6888396503edd5c636a5a19d`。

上一轮三机冻结产品为 `6c91396f3b89196ecc19efaee866f652c3e550a3`，产品指纹为 `2298ef918cc8fe80a36751902998899140e48227e7acf68e9544da0708a4b49f`。三台 Linux 使用各自主目录下的 `~/.local/share/remote-agent/bin/ra-core-6c91396f`，二进制 SHA-256 为 `7d8a830494e28a9aadeba3926f91e37690d16a490bd71678b8008584f4ed6fcb`。

三机切版记录位于各自的 `~/atest/ra-agent-workspace/mcp-contract-6c91396f/`。以 `confirmed-hello.json`、`confirmed-ledger.json`、`service-after.txt` 和 `switch.rc` 为准。核验逐行覆盖既有任务、操作回执和请求键。lihe 在任务 `181de1df-b6ba-4c33-9e0e-2a9de58d7912` 确认为 CANCELLED 并释放席位后切版。既有任务行数分别为 lihe 608、NUC 135、sysu 2。已有模拟验收任务 `739d86f2-1242-4b55-bf15-611c5530ac5a` 的原生回复与空闲状态已从原线程重新读回，账本中的 ACKNOWLEDGED 行按原载荷保留。

## RA MCP 变更与验收

| 阶段 | 提交 | 范围 |
| --- | --- | --- |
| P0 | `5365bc92` | 统一 Rust 席位快照，补正传输回执与任务状态，隔离历史 UNKNOWN，恢复沿原请求身份读取 |
| P1 | `60cb9986` | 结构化参数说明和纠错提示，缩小默认会话页，补齐文件上限、终端元数据和缺失父目录错误 |
| P2 | `6c91396f` | 拓扑默认只列就绪 Agent，底层证据和不可用 Agent 通过详情保留 |

冻结版通过 `npm run check`、Cargo 2 项、Node 回归 686 项、Unix socket 契约 162 项、继承 stdio 契约 162 项以及 148 项差分比较，差异为 0。已在独立 Relay、HTTPS Hub 与临时工作区验证掉回执和断连后的原请求键、传输偏移及写入去重。三机复验了 MCP 默认任务视图及结构化 `describe`。

隔离样本的默认 JSON 正文体积如下。会话共 123 条，默认首页由 123 条变为 10 条，沿游标可完整读取。

| 查询 | `d6248a3a` | `6c91396f` |
| --- | ---: | ---: |
| `list_cluster_overview` | 1,574 B | 620 B |
| `get_host_resources` | 1,672 B | 718 B |
| `list_sessions` | 28,077 B | 2,378 B |
| `list_tasks` | 1,884 B | 1,658 B |
| `operation_status(transfer_file)` | 1,328 B | 973 B |
| `invalid_args` | 140 B | 317 B |

候选工作树为 `/home/lihe/atest/ra-core-unify/_shots/mcp`，证据、冻结补丁和离线 Windows x64 `ra-core.exe` 位于 `/home/lihe/atest/ra-core-unify/_shots/mcp-contract-20261209/`。Windows 制品的 SHA-256 为 `6c1e504d4617cf99f5eb65d4a2478a516a647b115f2e79212b5f8188b5e3eaa7`。MCP 公开契约见 [RA MCP](docs/integrations/ra-mcp.md)。

## 本轮回退

以各机新服务的 `service-before.txt` 及 `systemd-before.conf` 确认上一版 `d8dbbe1d`。在独立用户 systemd 单元核对当前任务、停止对应服务、保存现场 SQLite、移出 `zzzzz-mcp-contract-6c91396f.conf`，然后 `daemon-reload` 并启动上一版。核对本机 HTTP、Rust 提交、PID 和配对状态。保留当前现场账本，备份用作恢复证据。

## 双内核历史归档

- 双内核标签 `core-unify-dual-20261208-8477ff1d`、分支 `archive/core-unify-dual-20261208-8477ff1d`。恢复 bundle 位于 lihe 的 `~/atest/ra-agent-workspace/core-unify-git-archive-8477ff1d/dual-core.bundle`。
- 三台 Linux 的物理快照位于各自 `~/atest/ra-agent-workspace/core-unify-archive-8477ff1d/`。按 [回退顺序](docs/refactor/core-unify.md#回退顺序)校验源码、二进制、SQLite 与服务单元，再选择回退版本。
- 回退至单内核 `ae4ab280` 时沿用现场账本。Linux 先核对在途状态并用独立单元停止对应服务，备份现场账本，将本次 `zzz-core-retire-35d742e4.conf` 移出有效 drop-in 目录，lihe 的正式 Git 工作树切回 `ae4ab280`，执行 `daemon-reload` 并启动验证。NUC 和 sysu 的上一版源码目录由原 drop-in 恢复。
- Windows 先核对当前 3939 进程与在途状态，再由独立宿主停止新 Node。用原 Node 在 `%LOCALAPPDATA%\RemoteAgent\core-retire-ae4ab280\source` 启动 `server/daemon.mjs`，将 `RA_RUST_CORE_BIN` 指向 `%LOCALAPPDATA%\RemoteAgent\bin\ra-core-ae4ab280.exe`。验证 3939、继承 stdio、历史任务和现有配对。
- 只有回退至双内核归档 `8477ff1d` 时才按 [Fusion 兼容投影步骤](docs/refactor/core-unify.md#回退顺序)重建旧表。普通回退继续使用现场 SQLite。

[历史交接快照](docs/history/HANDOFF-before-rust-only-20261208.md)保留双内核阶段记录。
