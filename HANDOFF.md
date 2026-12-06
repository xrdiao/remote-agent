# Remote Agent 当前交接

## v600 候选

- 工作树 `~/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`，冻结源码 `d82580ecaa81f730e30505f862be859042096669`，PWA 资源版本 v600。lihe 正式目录仍检出 `feature/ra-peer-tasks` 的 `b6a0e6e7`（v596）。本轮未切版，正式进程状态未重新验证。
- v600 包含带版本的文件快照、共享问答表单和有请求归属的设置回包。MCP Action API 为 `1`，工具目录和服务端构建通过发现接口读取。详见[驱动契约](docs/refactor/external-contracts.md)与 [MCP 指南](docs/integrations/ra-mcp.md)。
- 冻结静态检查通过，arch 为 5／35／24。隔离回归 682 通过、0 失败，2 项沿用跳过。见[冻结指纹](_shots/public-interactions/freeze.json)、[静态检查](_shots/public-interactions/check.log)和[回归记录](_shots/public-interactions/regression.log)。

## 验证证据

| 环境 | 已有证据 |
| --- | --- |
| 配对 Chrome、回环 Relay | v600 覆盖签名 WebSocket 下的 Fusion 模型菜单、迟到回包、写入后刷新失败、主卡与详情镜像问答、PWA 与 MCP 保存冲突和草稿保留。[浏览器记录](_shots/public-interactions/browser.tap) |
| MCP HTTP、原生协议夹具 | v600 Devin ACP 从等待、提交未确认、原生确认到完成，另覆盖大文本搜索。ACP 和桌面原生端用夹具。此前 v599 验证了后台新建／复用及脱敏诊断。[v600 记录](_shots/public-interactions/browser.tap) · [v599 记录](_shots/optimization-batch3/live.tap) |
| 历史真实原生软件 | Codex App Server 与 VS Code 同 ID 互见并受单写者约束。Devin Local CLI 3000.16.16 与 Desktop 共享目录，ACP 创建的会话在 Desktop 加载时仍可能返回 `-32015`。Grok CLI 2.0.9 已实测 ACP。Antigravity 的 CLI 和桌面基本回合在 NUC v573 有实机证据。各条结论沿用原证据范围。[后台实机探查](docs/refactor/backend-unification-probe.md) · [驱动验收进度](docs/refactor/native-driver-progress.md) |

## 剩余实测

- 正式环境真实账号的原生模型与其他设置写入、Devin ACP 问答确认及生产 Fusion 全链路。跨机审批和外部 MCP 客户端工具缓存主动刷新仍待验证。
- OpenCode 成功发送现场复验需要可用原生服务。Windows 文件助手仍待实机验证。

历史：[方案与归档](docs/README.md#专项方案与历史归档) · [v566 修复与上线记录](docs/repair/v566-review.md) · [修复轮次交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [后台迁移前交接](docs/history/HANDOFF-before-native-backend-20261202.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
