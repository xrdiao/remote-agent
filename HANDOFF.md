# Remote Agent 当前交接

## 当前版本

- 候选工作树 `~/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`，PWA v601，产品源码提交 `783497d2b775fc798f632d4edc44e35b51d5ded3`。产品指纹 `6f0cc1a59ac0a274694aab6d350cf49730e8220c843cf8db0f0197069385c0e8`，QA 指纹 `ad6347e8ff767f05f5d1cd0472a2c2a53e26d5d6e5935fdbadcbb9a75f113909`。 [修复范围和限制](docs/repair/public-interactions-v601.md)
- lihe 正式目录为 `feature/ra-peer-tasks` 的 `9c547e81`，HTTP 提供 v600，`remote-agent.service` PID 本轮前后均为 `2419325`。 [正式版本读回](_shots/public-contracts-v601/official.json)

## 候选验证

| 层级 | 本轮结果 |
| --- | --- |
| 静态和离线 | 指定静态项通过，arch 为 5／35／24。全量隔离回归 703 项通过、0 项失败，沿用 2 项跳过。 [静态](_shots/public-contracts-v601/check.log) · [回归](_shots/public-contracts-v601/regression.log) |
| Chrome 与 MCP 协议 | 独立签名配对 Chrome 运行 v601。问答、草稿、焦点、IME、主卡/详情镜像与三入口额度显示通过。MCP HTTP 夹具核实 Devin 问答原生确认语义。 [浏览器记录](_shots/public-contracts-v601/browser.tap) |
| Codex 原生 Fusion | 设置读回、会话工具发现、原生审批、只读 Worker 派发、原生完成、结果返回主会话和主轮完成均通过。测试主、子会话已归档。 [原生闭环](_shots/public-contracts-v601/fusion-native.jsonl) |
| 原生额度 | lihe Codex 已通过候选 Driver 读到每周额度。NUC 的 Claude SDK 和 Antigravity CLI 证据及其他来源边界见 [额度列表](docs/repair/public-interactions-v601.md#额度来源与实测边界)。 |

## 剩余验收

- 正式 v601 的配对浏览器与原生软件全链路需要另行授权切版。NUC v590 只用于受保护的原生接口验证。Codex 真实 async-message 回答与跳过、Windows、跨机审批、外部 MCP 客户端工具缓存刷新仍需定向实测。
- Devin ACP 3000.16.16 原生不提供归档，Fusion 清理显示释放、保留历史。OpenCode 真正使用 Go 的付费账号额度、Devin ACP 与 Desktop 同订阅、Antigravity Desktop 的同账号来源，按修复文档所列前置验证。
- OpenCode 的真实成功发送复验仍需可用原生服务。历史证据见 [驱动验收进度](docs/refactor/native-driver-progress.md)、[MCP 指南](docs/integrations/ra-mcp.md) 和 [历史归档](docs/history/HANDOFF-repair-rounds-20261202.md)。
