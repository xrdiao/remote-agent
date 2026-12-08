# Remote Agent 当前交接

## 单 Rust 内核退役交接

三机正式环境仍运行 Rust 基线 `8477ff1d4b168e611db40d6878d7986a5c864099`，产品指纹 `c25108397811f06e74635e108ed117432b4ed3000ad1beb5d85026e7e03cdc02`。本次已获准直接退役 JS 写内核，候选在 `/home/lihe/atest/ra-core-unify` 的 `refactor/core-unify` 分支。当前候选仅用于离线验收。正式回执表待退役候选通过全量门禁后更新。

| 主机 | 用户服务 | 基线 Node PID | 基线 NRestarts |
| --- | --- | ---: | ---: |
| lihe | `ra-kernel.service` | 1105097 | 0 |
| NUC | `ra-kernel.service` | 1910730 | 0 |
| sysu | `remote-agent.service` | 9099 | 0 |

基线三机二进制为 `~/.local/share/remote-agent/bin/ra-core-8477ff1d`。已完成的跨机和原生验收在 [三机正式对齐记录](docs/refactor/core-unify.md#8477ff1d-正式对齐与退役前归档)。

## 退役候选进度

- Node 常规执行已由 Rust IPC 接管。Node SQLite 写入口收敛到一次性旧账本导入。保留 HTTP/WS、OAuth、MCP v3、同源 PWA、原生 Driver Host 和只读维护工具。
- 已取消 Fusion 对旧 `fusion_runs` 的运行期双写。回退至 `8477ff1d` 之前按下方指引重建一次兼容投影。
- 当前回归仍有 JS 状态机夹具。最近一轮完整回归 879 PASS / 1 FAIL，失败项 `runtime-restart` 仍直接调用原 JS SQLite 写入口。其发送、在途恢复、排队补位、取消和审批断言应迁移到 Rust 并逐项保持，完成后再删除剩余 JS 状态机。
- 隔离候选 `ae4ab280e7eb5239af990900420bf4e50164781e` 已通过静态检查、162 项 Rust 契约与专项、Cargo 2 项（含 SQLite 事务中途 SIGKILL）、Windows x64 交叉编译，以及无 Git 发行包的常规与 Linux Lite 启动。Unix socket 和继承 stdio 的 148 项契约观测一致。证据位于 `_shots/core-unify/retire-js/resume/latest-fixed/`。
- 归档副本演练了新 Rust、`8477ff1d` 回退、再次升级。Fusion 最新修订完整，原 22 条 UNKNOWN Task 与 32 条 UNKNOWN Operation 的记录内容逐字节一致。三机正式源码继续使用上表的基线。
- 剩余 JS 写路径包括 `server/core/tasks.mjs`、`operations.mjs`、`task-store.mjs` 中的旧运行与夹具依赖。离线迁移完成、守住原断言并通过全量门禁后，再冻结部署提交并执行三机写入冒烟。

## 归档与回退

- Git 标签 `core-unify-dual-20261208-8477ff1d`、分支 `archive/core-unify-dual-20261208-8477ff1d`。lihe 的 `~/atest/ra-agent-workspace/core-unify-git-archive-8477ff1d/dual-core.bundle` 已验证可恢复两者。
- 三机各有 `~/atest/ra-agent-workspace/core-unify-archive-8477ff1d/`。执行 `sha256sum -c SHA256SUMS` 核对源码、二进制、SQLite 和 systemd 归档。
- [回退顺序](docs/refactor/core-unify.md#回退顺序)适用于原主机原用户服务。正常回退沿用现场 SQLite 和历史证据。

[历史交接快照](docs/history/HANDOFF-before-rust-only-20261208.md)保留此前验收和证据索引。
