# AF627 MCP 动作契约

## 开发结果

- RD 公开 `rd_read` / `rd_control` 的 `describe`、快速示例和动作目录使用同一套参数契约。修正了示例中不符合格式的 UUID、SHA-256、订阅 ID、会话引用和请求 ID。示例值需替换为当前授权调用的真实数据。`describe(submit_task)` 的 `next_call` 可以直接查询原生应用能力。原生问题需要用户输入时，`required_fields` 明确标出待填参数。
- Hub 区分全局发现、按节点查询以及按原任务或回执自动寻址。节点目录的示例使用已解析的节点 ID。跨节点分页及嵌套选择的后续调用携带公开 `target`，并保留原筛选和游标。无效选择可回到 `list_nodes`，过期订阅可回到 `list_event_subscriptions`。需要修复工具或参数时，恢复调用打开相应 `describe`，同时保留 `correct_tool`。
- Hub 原生动作校验直接使用注册表中的订阅条件。缺少必填项返回 `missing_fields`，ACK 缺少游标和事件标识时返回 `one_of_fields`。回执查询给出可选的完整字段组合。终态事件只为符合 `get_task` 参数契约的任务 ID 生成后续调用。

## 隔离验收

新增 [独立回归](../../test/regression/af627-mcp-contract.test.mjs)。通过 MCP SDK 的 JSON Schema 验证器遍历 Relay（含电话和事件开关组合）、Linux Lite、本地 Hub、目标 Relay 和 Fusion Worker 的九种目录。累计校验 418 个按目录计数的动作定义、440 条示例或发现调用、607 项必填字段删除。目录之间会重复检查同一动作。

| 结果 | 检查 | 证据 |
| --- | --- | --- |
| PASS 4/4 | 全目录 schema、示例、字段诊断以及实际跟随 Hub 分页、嵌套恢复、原 ID 回执、Worker 节点调用和填入答案的原生问题调用 | [TAP](../../_shots/af627/contract-af627-mcp-contract.tap) |
| PASS 21/21 | 现有契约、会话收尾、能力投影和 Hub 路由定向回归 | [协议](../../_shots/af627/contract-protocol-pure.tap) · [会话](../../_shots/af627/contract-closeout-pure.tap) · [能力](../../_shots/af627/contract-capability-pure.tap) · [路由](../../_shots/af627/contract-routing-pure.tap) |
| PASS | 修改文件的 `node --check`、`git diff --check`、隔离 Hub Rust 模块与当前源码摘要一致 | [静态检查](../../_shots/af627/contract-static.log) · [汇总](../../_shots/af627/contract-summary.log) |
| BLOCKED | 回环 HTTP、Unix socket 以及依赖这些监听的完整套件。沙箱返回 `EPERM`，提升权限的测试请求未能获批 | [HTTP](../../_shots/af627/contract-mcp-protocol-diagnostics.tap) · [Unix socket](../../_shots/af627/contract-mcp-capability-query.tap) |

目录校验覆盖公开动作输入和已发布示例。实际后续调用通过隔离 Hub 和 MCP 分发层验证，原生应用执行用夹具替代。未执行真实跨机、手机或原生会话验收。本专项交付处于 dev 开发与隔离验收阶段。
