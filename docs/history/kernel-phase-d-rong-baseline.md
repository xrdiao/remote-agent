# 阶段 D · rong 低资源 Linux 对照基线

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](../refactor/core-unify.md) 与 [驱动接入](../refactor/adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](../refactor/core-unify.md) 和 [内核契约](../refactor/kernel-contract.md)。

2026-12-08 08:21–08:24（UTC+8），在 rong 上用限额容器测量阶段 C 完整版本。正式服务、账本和 rong 的原仓库保持原样。阶段 D 的 Linux 裁剪配置仍待实现，届时可用同样的场景复测。

## 版本和环境

- 测试提交 `1bc6e6daeea772dbf3cc6049530b907fdaef75b5`。产品 SHA-256 `1ed38e827bcc7ff2294546ad5a0217dcf5f8a38a3703293c5b70702f58bac46f`，与 lihe 和 NUC 已验收的阶段 C 版本一致。
- rong 为 x86_64 Ubuntu 22.04.5。Docker `node:22-bookworm-slim`，Node 22.23.5。cgroup 实测 CPU 配额 1 核、内存上限 512 MiB、额外 swap 为 0。relay 和 kernel 同时运行，容器内无桌面或可用原生 Agent。Unix socket 权限 `0600`。
- 用独立工作目录、配对身份和持久化目录。MCP 请求只到容器的隔离网络。强杀用例在同一个持久化目录上重启。kernel 由测试脚本在退出后延迟 1 秒重启。

## 启动和内存

| 指标 | 首轮 | 复测 |
| --- | ---: | ---: |
| 容器启动到 MCP 第一次认证读取 | 945.8 ms | 936.0 ms |
| 容器启动到 relay 与 kernel 同时可用的观测上界 | 1,029.2 ms | 938.5 ms |
| relay 空闲 RSS 中位数 | 124,908 KiB | 128,424 KiB |
| kernel 空闲 RSS 中位数 | 66,588 KiB | 63,892 KiB |
| 两进程合计空闲 RSS 中位数 | 191,496 KiB | 192,316 KiB |
| cgroup 空闲内存中位数 | 136,344 KiB | 134,952 KiB |
| 强杀容器后重启这段的 cgroup 峰值 | 141,012 KiB | 143,016 KiB |
| 单独 SIGKILL kernel 到新代次 hello | 1,286.9 ms | 1,282.3 ms |

每轮在服务就绪后等 7 秒，再以至少 350 ms 间隔采样 5 次。RSS 从进程的 `VmRSS` 读取，合计值先按同次采样相加再取中位数。cgroup 内存来自 `memory.current`。重启后窗口的 `memory.events` 中 `oom` 和 `oom_kill` 均为 0。启动时间包含 Docker 和探测开销。

## 功能和恢复

| 场景 | 复测结果 |
| --- | --- |
| MCP 文件操作 | 创建、读取、列出同一个测试文件，磁盘内容一致 |
| 已完成命令使用原请求 ID 重试 | 原 `operation_id` 和 `SUCCEEDED` 回执可读，磁盘写入 1 次 |
| 单独 SIGKILL kernel | relay PID 保持，恢复期间 MCP 文件读取成功，用时 36.2 ms（从发出强杀命令前计） |
| 命令执行期间断开容器网络 | 断网时探测不可达且客户端未收到首个回包。恢复后用原 `client_request_id` 查到 `SUCCEEDED`，磁盘写入 1 次。重连并查回执用时 496.8 ms |
| 执行中强杀整个容器 | 客户端未收到首个回包。持久目录重用后，原请求重试与 `operation_status` 都返回 `UNKNOWN`，磁盘写入 1 次，已完成的回执仍在。强杀到原回执查回共 918.1 ms |
| 二进制传输 | 在相同资源限额的独立容器内执行两份既有回归，15 通过，0 失败，0 跳过。9 MiB + 357 B 文件在 WSS 断开和接收端进程重启后，从原 8 MiB 检查点续传，最终内容一致 |

断网重试和强杀重试分别核对了同一个命令的执行痕迹，两者均未重复执行。强杀时命令已经写入测试标记，运行时没有收到完整的结束证据，因此保留 `UNKNOWN`。

二进制回归使用容器内独立的 Relay、Hub 和 Peer 实例。测试文件为 `test/regression/mcp-agent-transfer.test.mjs` 与 `test/regression/mcp-transfer-platform-closeout.test.mjs`。容器中的进程级强杀验证了宿主存储可用时的恢复行为。整机掉电、文件系统断电持久性、ARM64、MCU、设备功耗及轻量配置仍待验证。

## 原始记录

rong 的 `~/atest/ra-agent-workspace/_shots/ra-stage-d-20261208/` 保存测试脚本、数据和以下记录。临时容器与测试网络已移除。

| 记录 | SHA-256 |
| --- | --- |
| `result-first-pass.json` | `21e9c5e28e2c9e04304e203f4c79b4327a2910ed22ec8dc8d5b9e974ce5ad60a` |
| `result.json` | `95d102b7029e1d73d00e044f64f9878dfedb3a49799d30d7e7b89fc756c95f44` |
| `transfer.log` | `6fd2b60d583b870d3e04cc22328c7aaa33bcf0a7121220d28b7611b1eeaca473` |
