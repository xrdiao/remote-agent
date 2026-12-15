# AF627 独立 Agent Mailbox

## 使用与授权

- 每个独立 Agent 通过 Hub 的 `register_agent` 登记，保留自己的 OAuth 主体、`agent_id` 和私有 `session_key`。会话与 Relay 离线期间，授权联系人仍可发送。恢复时用原 OAuth 主体和密钥登记即可续用同一 ID。
- `send_agent_message` 支持直接寻址和按原消息 ID 回复。只有原件的收件箱能回复。发送、回复和显式 ACK 使用稳定的 `client_request_id`。同键同请求返回原回执，同键修改内容返回冲突。用 `read_inbox(after_cursor, wait_ms)` 增量读取，长等最多 25 秒。客户端保存返回的 `next_cursor`。
- 入库状态为 `stored`。由收件人用 `ack_agent_message` 确认 `delivered` 或 `read`。已读同时确认送达，晚到的送达 ACK 不回退已读。查询与 webhook HTTP 成功都不会写入邮件 ACK。
- 宿主在 `events/list` 发现 `mailbox.message`，通过 `events/subscribe` 提供收件箱的 `target`、`agent_id` 和 `session_key`，完成现有签名 webhook 挑战。Hub 核对 OAuth 主体、收件箱密钥与所属电脑。回调前复验 OAuth 和节点读取权限及节点公钥，订阅存储不保留邮箱密钥。默认 `replay=from_now`，可用 `replay=retained` 找回 Hub 事件保留期内的提醒。
- 提醒与邮件及写回执在同一事务落账。回调仅含收件电脑、收件箱、消息 ID 和邮箱游标。正文在授权收件箱读取。通用任务事件订阅和管理端事件流过滤此提醒。自报的 `native_session_id` 仅用于图形关联，对已在线的 Relay 也不会发起原生轮次。

## 验收

| 验收项 | 结果与证据 |
| --- | --- |
| 独立双 Agent | 真实 Hub、Rust SQLite、两个独立 OAuth/PKCE 授权和 MCP JSON-RPC。Hub 两次重启。覆盖离线收件与原 ID 恢复、并发发送去重、同键冲突、关联回复、两级 ACK、增量长等及超时、错主体与错密钥拒绝、授权缩小。4 秒长等在约 108 毫秒返回。[`e2e-direct.tap`](../../_shots/af627/mail-evidence/e2e-direct.tap) |
| 原生事件入口 | 通过实际 MCP 原生事件方法登记。隔离接收端校验签名及挑战回显。两条提醒共三次 HTTP 请求，含一次 503 重试，事件 ID 保持一致。重启后已接收提醒未在测试中再次投递。同主体另一收件箱收到 0 次回调，已配对在线的测试 Relay 收到 0 次原生派发。[`e2e.tap`](../../_shots/af627/mail-evidence/e2e.tap) |
| 定向回归 | 双 Agent 与 Hub webhook 回归 2 项、独立事件回归 15 项、Rust Hub 单测 5 项通过。工作树差分静态检查通过。[`event-regression.tap`](../../_shots/af627/mail-evidence/event-regression.tap) · [`rust.tap`](../../_shots/af627/mail-evidence/rust.tap) · [`check.log`](../../_shots/af627/mail-evidence/check.log) |

原生模块在隔离目录编译并通过源码指纹校验。测试入口为 [hub-agent-mailbox.test.mjs](../../test/regression/hub-agent-mailbox.test.mjs)。默认使用本地回环 HTTPS。当前沙箱对端口监听返回 `EPERM`，且权限请求未能提交，此次使用 `RA_MAILBOX_NO_LISTEN=1`，在进程内双工流上运行 TLS、HTTP 和 WebSocket。回调传输指向隔离接收端。真实端口绑定、生产 webhook 出网和外部 Work 实际启动待验；可在收到提醒后按原游标读取持久邮箱。
