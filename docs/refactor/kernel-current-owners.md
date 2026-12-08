# RA 模块所有者

| 职责 | 实现 |
| --- | --- |
| Task、Operation、原请求键、原生 attempt 与交互 | `crates/ra-core/src/` |
| 席位、派发、取消、审批、持久恢复 | `crates/ra-core/src/` |
| Fusion 持久对象、Peer 作业、工作区授权与回执、持久事件 | Rust Core，通过 Node 的 journal 和 RPC 投影接入 |
| HTTP、WebSocket、OAuth、配对和同源 PWA | `server/daemon.mjs`、`server/http/`、`app/` |
| MCP v3 操作、授权、输出与事件投影 | `server/integrations/ra-mcp/` 与 `server/core/rust-mcp.mjs` |
| 子进程监督、版本校验、Unix socket 和 Windows stdio | `server/core/rust-runtime.mjs`、`server/core/rust-client.mjs` |
| 驱动发现、启用、目录与生命周期 | \`server/drivers/<app>/manifest.json\`、\`binding.mjs\`、\`server/agents/\` |
| 原生应用调用与证据 | `server/core/rust-driver-host.mjs`、`server/drivers/` |
| 一次性兼容导入及只读巡检 | `server/core/import-legacy.mjs`、`server/core/maintenance.mjs` |
| 独立 Hub 和控制／任务诊断库 | `server/hub/storage.mjs`、`server/control-log.mjs`、`server/agent/task-diagnostics.mjs` |

Linux Lite 使用同一 Rust 核心保存宿主操作及原请求键，公开目录由轻量 Node 入口提供。接口、状态及原 ID 恢复见 [内核契约](kernel-contract.md)，原迁移阶段见 [Core 统一](core-unify.md)。
