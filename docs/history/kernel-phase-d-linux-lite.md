# 阶段 D · Linux Lite 实现和 rong 验收

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](../refactor/core-unify.md) 与 [驱动接入](../refactor/adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](../refactor/core-unify.md) 和 [内核契约](../refactor/kernel-contract.md)。

2026-12-08 08:45–08:47（UTC+8），在 rong 隔离环境完成打包、功能和限额复测。分支 `refactor/kernel-phase-d`。部署步骤见 [Linux Lite](../../deploy/linux-lite/README.md)。

## 实现

- `server/linux-lite.mjs` 启动单进程 MCP Relay，继续使用原 OAuth 配对、读写授权、工作区、Peer/Hub 认证和稳定请求 ID。文件、短命令、传输及其原始回执沿用完整配置的实现。
- Lite 的 MCP 目录和 Hub 能力声明只列出主机能力。完整配置与 Lite 共用 MCP HTTP 传输、请求绑定、操作账本和回执展示。Task、原生 Agent、PWA、Fusion、语音和通知由常规配置提供。
- 镜像包含单独锁定的 99 个 npm 包，所有包及版本均来自项目现有依赖图。镜像实际核查不含 PWA 入口、Driver 源码、Claude SDK、`node-pty`、Shiki 和 kernel 启动入口，共享文件协议所需的规则模块仍随镜像安装。
- 文件和短命令的回执由 Relay 持久化。Lite 的故障恢复对应单进程重启，可继续使用原回执和原请求 ID。

## 性能

两份容器使用同一个 `node:22-bookworm-slim` 基础镜像、x86_64、Node 22.23.5、1 核、512 MiB，额外 swap 为 0。完整对照镜像使用阶段 C 提交 `1bc6e6da` 的运行文件和上一轮安装的完整依赖。两次启动都使用隔离数据目录。空闲值为就绪后等 7 秒、间隔至少 350 ms 采样 5 次的中位数。完整机型基线的另一轮结果见 [rong 对照基线](kernel-phase-d-rong-baseline.md)。

| 指标 | 阶段 C 完整对照镜像 | Linux Lite | 下降 |
| --- | ---: | ---: | ---: |
| 镜像大小，Docker 报告的本地字节数 | 1,352,029,111 B | 245,310,993 B | 81.9% |
| 空闲进程 RSS 合计 | 193,944 KiB（189.4 MiB） | 94,032 KiB（91.8 MiB） | 51.5% |
| 空闲 cgroup 内存 | 138,904 KiB | 47,808 KiB | 65.6% |
| 容器冷启动到首次认证读取 | 811.9 ms | 350.5 ms | 56.8% |
| 容器强杀到服务恢复并查回原回执 | 983.2 ms | 407.5 ms | 58.6% |

基础镜像 227,058,766 B。表中大小包含基础镜像。冷启动与强杀数据各来自对应配置的一次测量，包含 Docker 和客户端探测开销。

## 验收

- 打包镜像通过真实本地 OAuth 注册、配对和认证读取。只读授权拒绝命令。空闲进程中只有 Lite Relay，无 Task kernel。
- MCP 文件创建、读取、保存、列出以及短命令通过。同一 `client_request_id` 重放原操作 ID，执行痕迹 1 次。换请求内容会报冲突。
- 执行期间断开容器网络，客户端未收到首个回包，重连后按原请求 ID 查到 `SUCCEEDED`。执行期间强杀容器后，挂回原数据目录查到 `UNKNOWN`，表示缺少命令结束证据。两个场景均核对只执行 1 次，已完成回执在重启后仍可读。重启后的 cgroup 无 OOM。
- 在同样限额下运行已切为 Lite 目录和执行器的签名 Peer 和 Hub 回归。15 通过，0 失败。9 MiB + 357 B 文件在 WSS 和接收端进程中断后从 8 MiB 检查点续传，最终 SHA-256 一致。另核对签名 Peer 失去源进程后原传输可续、只读权限无法转发写入、授权撤销停止传输以及原回执能查回。
- 完整仓库 `npm run test:regression` 共 868 通过，0 失败。静态检查 `syntax,imports,page-exports,protocol,app-shell,arch` 全部通过。

测试初期修复了传输查询中遗漏的原操作 ID，以及私有权限工作树打包后非 root 用户读取源码和包元数据失败。上述结果以修复后的镜像为准。

## 证据和剩余范围

- Lite 产品内容 SHA-256 `759cff397a99821c89682b23878e5f3b7036d1761e363685f1398633f77ae274`。
- 发往 rong 的压缩补丁 SHA-256 `7d59d5897d8ce96da93c168f3bcab83a675a60c269d6090b84d3ee0cd598aaeb`。Lite 本地镜像 ID `sha256:4a673f3357fe49a30e810378506753d10d39565e8873da31b9b8818c9b8d4717`。
- 原始记录在候选树 `_shots/kernel-phase-d/`，文件名以 `rong-` 开头。rong 的 `~/atest/ra-agent-workspace/_shots/ra-stage-d-20261208/` 保留测试脚本、镜像构建日志和同一批原始结果。
- Linux x86_64 对照和容器故障用例已验收。ARM64、MCU、设备功耗与整机掉电条件待实机。
