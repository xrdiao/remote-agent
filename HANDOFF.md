# Remote Agent 当前交接

## 四机当前运行版本

lihe、NUC、sysu 与 Windows DXR 上次实机回执对应同一单 Rust 内核冻结快照。新版验证结果见下节。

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

## 退役与驱动装配提交

- `616d1b9c` 退役 JS 写内核，移除 JS Task／Operation 状态机，保留 Node Driver Host、同源 PWA、MCP v3 及一次性兼容导入。Rust 中停止向旧 Fusion 投影双写。
- `881c6a24` 从驱动目录发现清单，统一装配 Node 生命周期，按清单配置 Rust 路由和席位。PWA 接收启用目录并保留已安装软件的历史显示元数据。
- 候选验收已通过静态边界检查、Cargo 2 项（含 SQLite 事务强杀回滚）、全量回归 682 项、Rust 契约 162 项及 Unix socket／继承 stdio 差分 0。证据位于 `_shots/core-unify/retire-js/milestone-{a,b}/`。
- OpenCode 整目录移除、添加测试清单、单驱动与零驱动配置通过隔离验证。PWA 和桌面注入的存量协议投影见[接入指南](docs/refactor/adding-an-app.md)。

## 归档与回退

- Git 标签 `core-unify-dual-20261208-8477ff1d`、分支 `archive/core-unify-dual-20261208-8477ff1d`。lihe 的 `~/atest/ra-agent-workspace/core-unify-git-archive-8477ff1d/dual-core.bundle` 已验证可恢复两者。
- 三机各有 `~/atest/ra-agent-workspace/core-unify-archive-8477ff1d/`。执行 `sha256sum -c SHA256SUMS` 核对源码、二进制、SQLite 和 systemd 归档。
- [回退顺序](docs/refactor/core-unify.md#回退顺序)适用于原主机原用户服务。正常回退沿用现场 SQLite 和历史证据。

[历史交接快照](docs/history/HANDOFF-before-rust-only-20261208.md)保留此前验收和证据索引。
