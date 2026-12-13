# 决策门与原生审批

Rust Core 在同一事务中记录 gate、操作回执和邮件或升级事件。每个任务或 Fusion 工作项同时只能有一个未答的 gate。默认由协调方决定。只有 `requires_human: true` 触发人的通知。

## MCP 用法

先用 `ra_read` 查询动作定义，例如 `{"action":"describe","params":{"action":"gate_create"}}`。把动作名换成 `gate_status`、`gate_resolve` 或 `approve_task` 可查看相应的必填、可选字段和示例。在 Hub 上按 gate ID 查询或写入时指定原节点的 `target`。

1. 用 `ra_control` 提问。选择一个 `task_id` 或 `work_id`。

```json
{"action":"gate_create","params":{"task_id":"<任务 ID>","question":"跑哪组测试？","options":["快速","完整"],"client_request_id":"review-01"}}
```

2. 用 `ra_read` 查询。按任务或工作项查询时返回最新一条。

```json
{"action":"gate_status","params":{"gate_id":"<gate ID>"}}
```

3. 协调方用 `ra_control` 决定。有选项时须使用原文。

```json
{"action":"gate_resolve","params":{"gate_id":"<gate ID>","answer":"完整","client_request_id":"answer-01"}}
```

首个有效答案生效。后续同答复返回已记录结果，异答复返回 `answer_conflict`。相同请求 ID 改写载荷会触发 `operation_id_conflict`。遇到未知写入结果，以原动作和原 `client_request_id` 查询 `operation_status`，保持 UNKNOWN，不自动重发。创建回执保留创建时的状态，后续进展查 `gate_status`。

## 调度与权限

- 待答时暂停新的普通派发、重试、续接和该工作项的 Fusion worker 排队启动。主控可以处理问题。已运行的进程需协作等待，Core 保留原生状态和退出证据。已知退出仍按派发终态契约处理。答复解除排队限制并发出 result，实际执行状态查原任务。
- Codex 普通 worker 用 `ra_gate_create` 和 `ra_gate_status`。Fusion 在 `ra_fusion_collaborate` 中用同名 MCP 操作作为 `op`，只作用于已验证轮次所属工作项。仅 main 能通过协作工具答复普通 gate。
- 人工升级通过原有通知通道展示。Relay 可用 `RA_GATE_OPERATOR_DEVICE` 绑定已配对的 PWA 设备 ID，默认取发起设备。外部 OAuth 调用方的设备若不对应已配对的 PWA，需在创建前配置绑定。仅绑定设备的签名命令能回答人工 gate。微信沿用已有 Hub 通知路由，需匹配来源、节点和任务或 Fusion 范围，并启用 `share_result` 才能看到问题内容。没有新增手机交互，也没有把任意聊天文本作为已验证的回答。
- 原生工具权限沿用 `approve_task`。协调方 agent 可以用 `decision: "reject"` 附 `reason` 拒绝。**只有在用户已明确授权时才能批准。** 决策门答复不会授予工具权限。
