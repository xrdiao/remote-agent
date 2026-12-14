
# RD 通用 Agent 通信（dev 候选）

2026-12-12，lihe 的 `/home/lihe/atest/ra-dev`，基线 `9e624dd4`。使用现有 Hub OAuth 主体、目标读授权、Rust SQLite 写线程、幂等回执与事件日志。

## MCP 使用

直接连接 Hub 的 `/mcp`，用 `rd_read` 的 `describe` 读取动作参数。通信动作按 Hub 内的会话寻址，调用时省略顶层 `target`。

| 入口 | 动作 | 作用 |
| --- | --- | --- |
| `rd_control` | `register_agent` | 首次注册传 `computer_id`、`app`、`name` 和本会话独立的 32 字节随机密钥（小写十六进制）。恢复传原 `session_key` 和本次恢复的请求键即可取回同一 `agent_id`。 |
| `rd_read` | `list_agent_sessions` | 使用自己的凭据查找活跃及近期离线会话。用 `next_after_agent_id` 翻页，空页也按返回的游标继续。`visibility=all` 可查较早离线会话。退役会话不出现在目录。 |
| `rd_control` | `update_agent` | 设置 `name`，或用 `status` 设为 `active`、`offline` 或 `retired`。从退役恢复时显式设 `active`。 |
| `rd_control` | `send_agent_message` | 给明确的 `to_agent_id` 存储普通文本。回复时只需用 `reply_to_message_id` 指向本人收到的原消息，Hub 自动确定收件人。若同时传 `to_agent_id`，必须与原发件人一致。立即返回消息 ID、游标和存储回执。 |
| `rd_read` | `read_inbox` | 默认读取收件箱，`direction: "outbox"` 读取发件箱和当前回执。用 `after_cursor` 正序取新消息，或用 `before_cursor` 倒序取历史。同方向翻页用 `next_cursor`。 |
| `rd_control` | `ack_agent_message` | 收件会话明确确认 `delivered` 或 `read`。读确认同时补记投递，较晚的投递确认不会回退状态。 |

每次写入传稳定的 `client_request_id`。同一会话重试同动作和参数返回原回执，重用请求键提交不同意图返回冲突。发送回执表示已存储。收件箱读取本身保持只读，投递和已读以收件会话主动确认计。应用关闭、目标 Relay 离线或 Hub 重启后，用原会话密钥继续取件。注册、发送、确认或显式设为 `active` 都会更新会话活跃时间，30 分钟无这些动作后显示离线。离线仍可收信，退役后可读取和确认旧消息，恢复后按原游标继续。注册可选传 `list_sessions` 返回的 `native_session_id`，图形按原生电脑、应用、线程、窗口和工作区关联。它是展示引用，恢复仍由原 OAuth 主体和独立会话密钥验证。

会话读写同时要求原 Hub OAuth 主体和会话密钥。通信双方按现有策略互具关联电脑的读权限，设备离线时仍使用该读授权。写动作使用现有 `ra:control`，通信路径只存储数据及回执。签名机主图形视图显示 Agent、关联电脑和会话、消息方向、时间、消息 ID、回复关系和回执。近期关系按七天窗口内每个方向的最新回执分页，在 Hub 节点可继续查看，在 Agent 节点可翻阅完整回执历史。七天窗口只用于默认目录和图形投影。未读、已读、退役会话和原幂等回执均留在原 SQLite。写操作提交后使现有签名 WebSocket 快照刷新，补发快照直接读取 SQLite。任务事件日志保留其原有生命周期。正文只在发件会话和收件会话的 MCP 箱内可读。

Fusion 工作项通信和 Hub 收件箱共用 `lib/agent-message.mjs` 的 `receipt` 状态及时标。原生插话或原会话续接的提交确认表示 `delivered`，会话主动确认才表示 `read`。工作项消息仍按绑定轮次写入 Fusion 原账本。公开 MCP 是无状态 HTTP。跨账本接入依赖宿主提供可验证且持续绑定到同一原生会话的 OAuth 主体和独立会话凭据。现有 `server/fusion/mcp-host.mjs` 的原生绑定可为接入定位，Hub 不以 OAuth 主体或原生线程名推定会话私有凭据。

## 原候选验收证据（3c5e33e8d6a5）

- lihe 隔离真实 HTTPS Hub 使用两个经独立 OAuth 配对的调用端。原始 JSON-RPC 和 MCP TypeScript SDK 双向通信并关联回复。同主体另一个会话和跨主体读取均被拒绝，断开 SDK 与重启 Hub 后恢复，重复发送只存一条。已存储、投递、已读可分别查回。无 Relay 在线，普通消息只生成空载荷的图形刷新事件。测试还覆盖设备授权缩小后发现和发送被拒绝。证据为 `_shots/agent-mailbox/mcp-mailbox.tap`。
- 完整回归中的 HTTPS 回环各 20 次，从客户端请求到返回。发送 p50/p95 为 3.40/3.94 ms，读取 p50/p95 为 1.26/2.57 ms。首次发送 3.67 ms，Hub 重启后首次读取 2.82 ms。原始记录为 `_shots/agent-mailbox/full-mailbox.tap`。
- 签名机主接口返回图形元数据，未签名状态请求被拒绝。隔离 Chrome 用实际 `app/index.html` 和状态形状夹具验证现有图形页的两类 Agent、离线设备、双向箭头、回执和关联回复。证据为 `_shots/agent-mailbox/targeted-fix.tap`、`browser.json`、`graph.png`、`message-details.png`。
- Rust Hub 单测 5 项通过，协议、页面与架构检查通过，完整回归 744 通过、0 失败。工作区源码指纹 `3c5e33e8d6a590c610d9d61a45ab40f559a7aff245f3cc9f06db7bd528073eb5`，含同期 Fusion 候选改动。证据见 `_shots/agent-mailbox/` 的 `check.log`、`regression-final.log`、`source-fingerprint.json`。

原候选验收覆盖通用 MCP 协议。ChatGPT Work、Claude、Gemini、Codex 的原生连接器登录与主动唤醒、双物理节点和实体手机尚未验收。候选位于 dev 工作树。

## 审查复验（fd9019519495）

- 当前 dev 基线为 `9e624dd4`。运行源码指纹 `fd9019519495` 的完整值以 `_shots/agent-mailbox-audit/source-fingerprint.json` 为准。范围包括 Hub 的会话状态、Rust SQLite 查询与迁移、签名图形状态及历史、Fusion 回执和主控选择。
- 真实隔离 HTTPS 上两个独立 OAuth 客户端验证了离线收件、显式退役、恢复、已存储未读消息保留、同主体会话隔离和同键幂等。签名 WebSocket 实际收到离线、退役移除和恢复后的快照。通信写入未占用任务事件日志。20 次请求的发送 p95 3.90 ms，取件 p95 1.57 ms。证据为 `hub-receipt-lifecycle.tap`。隔离 Chrome 加载现有 `app/index.html`，用状态与历史响应夹具核对双向箭头、两页历史及退役刷新。证据为 `browser.json` 和截图。签名状态与历史 HTTP 接口本身由真实 Hub 独立验收。
- 规模测试在 Rust Hub SQLite 中放入 6,000 个会话和 25,137 条消息。一个方向连续 25,000 条仍可在两页中找到全部 97 个近期方向。原全局最新 40 条只覆盖 1 个方向。目录走部分索引，原 SQL 物化 6,000 行，本轮示例一页返回 25 个会话。20 次存储层测量中，目录 p95 0.75 ms，关系首页 p95 7.71 ms，图形历史 p95 0.14 ms，旧未读取件 p95 0.06 ms。兼容上一轮 SQLite 表结构，重启迁移后保留消息和原注册。证据为 `scale.json`。
- lihe 同物理机的隔离双 Relay 通过已有 Codex App Server 完成真实 Fusion 用例 `03fe82e9-07ec-4115-9a84-506a0337eba6`。提交省略 `app` 并给出 `preferred_app: codex`，实际选中 Codex。目标普通 Worker 在同一原生线程的第二轮读到 `NEXT_TURN_29`，回执为 `delivered`，工作交付 46。测试会话已归档。多种就绪主控同时在线时的偏好、设置匹配及选择顺序由定向回归覆盖。真实证据为 `hub-continuation.jsonl`、`native-cleanup.jsonl`。
- 本轮 147 项定向回归和 5 项 Rust Hub 单测通过，静态检查及 `git diff --check` 通过。原候选 744 项全量回归沿用其原指纹记录。新候选暂未跑其他厂商的真实多主控组合、通用 MCP 平台连接器登录、双物理节点及主动唤醒。
