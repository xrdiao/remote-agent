# 新增软件接入指南

## 声明能力和地址

在 `server/agents/definitions.mjs` 登记稳定的软件 ID、显示名称、界面类型、支持的动作和原生传输。多传输的软件还要声明创建默认路由、窗口地址及会话归属。Fusion 单独声明 Main 和 Worker 可用的路由。能力声明描述实现支持，运行时探测确认当前窗口、模型、权限和原生连接的可用性。

在 `server/agents/registry.mjs` 绑定驱动及其 UI、任务和 Fusion 面。四类入口使用注册表和能力声明选取操作。peer 原生任务按已发布的签名协议开放。

## 实现驱动契约

将原生 HTTP/SSE、SDK、App Server、CDP 和软件专属注入代码放在 `server/drivers/<app>/`。支持多个原生传输时，在同一个软件驱动内部选择传输。公共的原生交互辅助、回执和 CDP 注入片段放在 `server/drivers/shared/`。页面注入由 `server/page/build.mjs` 组合，现有导出和消息协议受 `page-exports` 和 `protocol` 检查保护。

使用 `server/drivers/contract.mjs` 的 `defineDriver` 校验各分组。任务入口沿用 `TaskAdapterError`、`evidence` 和 `taskBinding`。

| 分组 | 实现 |
| --- | --- |
| `runtime` | `probe`、`discover` |
| `session` | `listSessions`、`readSession`、`readHistory`、`createSession`、`manageSession` |
| `submission` | `send` 按 `start`、`steer`、`queue` 选择原生操作。声明原生队列时实现 `readQueue` 和 `queueAction` |
| `control` | `cancel`、`approve`、`answerQuestion`，核对绑定及原生请求或轮次 |
| `settings` | `readSettings`、`updateSettings`，读回原生取值及生效状态 |
| `files` | 声明能力时提供 `fileMentions`、`uploadAttachment` |
| `events` | `subscribe`，传递与原生会话关联的状态、完成、审批及提问 |
| 可选 `ui`、`ledger` | 输入框、菜单、历史渲染等交互，以及 MCP 任务对账需要的原生账本钩子 |

每个软件的发送、取消、审批和设置各保留一个驱动入口，供 PWA、MCP、Fusion 和已支持的 peer 操作共用。软件专属能力应返回可供上层使用的数据。无原生接口的动作在能力中标明不支持。

## 回执和兼容行为

提交返回 `{ outcome, binding, ids, proof, reason }`。将原生请求、用户消息、轮次或队列 ID 放在 `ids` 中，`proof` 说明结果依据。已证实提交使用 `submitted`，证实未写入使用 `not_submitted`，不确定使用 `unknown`。请求重试或恢复沿原始 ID 对账。收到明确原生失败时保留原生错误，证据不足时保留 UNKNOWN。

复用项目归属、权限、审批初始化、调度容量、回执分类与 UNKNOWN 等公共策略。新建会话读回原生审批和模型设置。驱动能力不足时，按现有策略沿用原生默认，并记录 `native_default` 或 `model_unconfirmed`。能力确认、归属冲突和写入冲突分别提供准确证据。

既有软件以 v538 行为和 v566 已验证修复为基准。迁移保留既有回归断言。确需改变外部行为时，按 v538 优先核对差异，单独提交并记录依据。

## 验证

- 在 `test/regression/` 覆盖驱动契约、各入口的发送、取消、审批及设置，并验证请求重放、切换会话和回执对账。
- 在隔离项目验证受支持的入口和传输，核对原生会话、项目、请求、轮次与最终状态。
- 运行 `npm run test:regression` 和 `node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch`。用 `node scripts/arch-metrics.mjs --json` 查看分支和导入坐标。入口软件分支若属于现有协议的固定身份边界，按具体源码位置登记理由并审查。
