# Remote Agent 原生运行时架构

Rust `ra-core` 是本机唯一持续写内核。Node 宿主监听 3939，提供同源 PWA、HTTP/WS、设备配对、OAuth 与 MCP v3，并负责 Driver Host 和原生进程生命周期。Linux Lite 使用同一核心。

| 层 | 运行职责 |
| --- | --- |
| Rust Core | 归一 Task、Operation 和请求键，管理席位、派发、审批、取消、事件及可恢复状态，持久化到 SQLite |
| Node 宿主 | 校验设备和项目授权，监督 Core 子进程，投影 HTTP/WS/MCP，转发授权请求和原生证据 |
| Driver Host | 发现已启用驱动，执行原生请求，核对项目、会话与轮次，回传可审计结果 |
| PWA | 使用同源目录和能力渲染会话。保留历史元数据及现有原生协议投影 |

Linux/macOS 使用私有本机 Unix socket。Windows 使用继承 stdio，两者使用同一 NDJSON [Core RPC](kernel-contract.md)。启动验证源码与二进制版本。Core 从宿主启动参数加载驱动 ID、地址及能力，Node 从各目录清单和装配入口提供这些描述。Linux Lite 可空载执行驱动。

[模块所有者](kernel-current-owners.md)、[驱动接入](adding-an-app.md)和 [Core 统一及回退](core-unify.md)是现行规范。此前分阶段方案保留在 Git 提交 `8ad57e60` 的本文中。
