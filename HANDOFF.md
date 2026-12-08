# Remote Agent 当前交接

## 单 Rust 内核灰度切版

用户已授权先切版并实测。lihe、NUC、sysu 与 Windows DXR 已切至同一冻结快照。

- 提交：`ae4ab280e7eb5239af990900420bf4e50164781e`
- 产品指纹：`e112ab788f0413b339542c35b65aae69eb97edf0dfd5156e04fddcadf4c5345b`
- Linux 二进制：各机 `~/.local/share/remote-agent/bin/ra-core-ae4ab280`
- Linux 3939、Unix IPC、WAL/FULL/1000 ms 与原有 UNKNOWN 逐条核对均通过。证据各自在 `~/atest/ra-agent-workspace/core-retire-ae4ab280/`。

| 主机 | 用户服务 | Node PID | Rust PID | NRestarts |
| --- | --- | ---: | ---: | ---: |
| lihe | `ra-kernel.service` | 1199661 | 1199680 | 0 |
| NUC | `ra-kernel.service` | 1919873 | 1919896 | 0 |
| sysu | `remote-agent.service` | 18024 | 18055 | 0 |
| Windows DXR | Windows 用户进程，继承 stdio | 46372 | 32820 | PID 稳定 |

lihe 的签名 PWA、Fusion 同轮次及 MCP Codex 已通过，测试会话归档，临时配对撤销。NUC Haiku 完成并归档，四个保护摘要一致。lihe ↔ sysu 与 lihe → NUC 的签名直控原键重放一致。NUC → lihe 的签名读取已验真，反向写从该路径返回 UNKNOWN，lihe 未找到原键绑定，保留原请求身份。汇总见 lihe 切版目录的 `smoke-summary.json`。

Windows DXR 于 2026-12-08 20:51:20（UTC+8）切版。二进制为 `%LOCALAPPDATA%\RemoteAgent\bin\ra-core-ae4ab280.exe`，PE SHA-256 `2994a2581589d474acb818124d638e6c17de53e60affacd76669df7c113d542c`。独立运行目录为 `%LOCALAPPDATA%\RemoteAgent\core-retire-ae4ab280\source`。Windows 原生契约 157 PASS、0 FAIL、4 项按平台跳过。正式 PWA 页面与健康端点均为 HTTP 200，原生 Codex MCP 完成，按原键重放保留 Task 和 Operation，原生历史只有一条测试消息，测试会话已归档。切换前 1261 个旧账本文件和 2 个身份文件逐个哈希一致，原 Task ID 可读。原工作树 `D:\jupyter\remote-agent` 仍在 `78030bc0`，回执保存在其 `.runtime\core-retire-ae4ab280-parts` 下。

## 退役候选进度

- Node 常规执行已由 Rust IPC 接管。Node SQLite 写入口收敛到一次性旧账本导入。保留 HTTP/WS、OAuth、MCP v3、同源 PWA、原生 Driver Host 和只读维护工具。
- 已取消 Fusion 对旧 `fusion_runs` 的运行期双写。回退至 `8477ff1d` 之前按下方指引重建一次兼容投影。
- 当前回归仍有 JS 状态机夹具。最近一轮完整回归 879 PASS / 1 FAIL，失败项 `runtime-restart` 仍直接调用原 JS SQLite 写入口。其发送、在途恢复、排队补位、取消和审批断言应迁移到 Rust 并逐项保持，完成后再删除剩余 JS 状态机。
- 隔离候选 `ae4ab280e7eb5239af990900420bf4e50164781e` 已通过静态检查、162 项 Rust 契约与专项、Cargo 2 项（含 SQLite 事务中途 SIGKILL）、Windows x64 交叉编译，以及无 Git 发行包的常规与 Linux Lite 启动。Unix socket 和继承 stdio 的 148 项契约观测一致。证据位于 `_shots/core-unify/retire-js/resume/latest-fixed/`。
- 归档副本演练了新 Rust、`8477ff1d` 回退、再次升级。Fusion 最新修订完整，原 22 条 UNKNOWN Task 与 32 条 UNKNOWN Operation 的记录内容逐字节一致。上表记录本次灰度实际版本。
- 剩余 JS 写路径包括 `server/core/tasks.mjs`、`operations.mjs`、`task-store.mjs` 中的旧运行与夹具依赖。JS 写内核完整退役的剩余工作是迁移这些回归夹具，保留原断言并通过全部门禁。

## 归档与回退

- Git 标签 `core-unify-dual-20261208-8477ff1d`、分支 `archive/core-unify-dual-20261208-8477ff1d`。lihe 的 `~/atest/ra-agent-workspace/core-unify-git-archive-8477ff1d/dual-core.bundle` 已验证可恢复两者。
- 三机各有 `~/atest/ra-agent-workspace/core-unify-archive-8477ff1d/`。执行 `sha256sum -c SHA256SUMS` 核对源码、二进制、SQLite 和 systemd 归档。
- [回退顺序](docs/refactor/core-unify.md#回退顺序)适用于原主机原用户服务。正常回退沿用现场 SQLite 和历史证据。

[历史交接快照](docs/history/HANDOFF-before-rust-only-20261208.md)保留此前验收和证据索引。
