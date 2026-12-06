# RA MCP 默认精简和单一结果表示

候选基线为 `b7ac8df92d475c5f6d799c639bf4190c1ae68580`。本次修改 RA Action API 为 v2，PWA 资源仍为 v602。

## 契约与调用方

- `ra_read`、`ra_control` 保持双入口。常用动作直接返回任务、回执、状态、消息页、任务输出和席位。默认 `describe()` 提供索引示例，`describe({action})` 提供相应的可调用示例，`describe({action,detail:true})` 返回完整 schema。全部动作名从 `tools/list` 发现。
- 移除了 `response_view`、列表的 `view` 与 `include_capacity`、发现的 `view:"quick"` 以及资源的 `summary_only`。公开 schema 中一个可选 `detail:true` 用于原生证据、任务记录、能力和占用详情。列表默认按 attention 排序并含席位，`order` 仍是独立的分页顺序选项。
- 结果使用一个 MCP `TextContent`，内容为可解析的 JSON 对象，错误用 `isError`，图片使用单独的 image 块。共享模块 `lib/mcp-tool-result.mjs` 供直连、Hub、签名 Peer、HTTP 入口和验收脚本使用，移除双份业务序列化和 Hub 的二次结果投影。Fusion 主控独立 MCP 通道原本就提供单份内容，核对了其测试录制解码和共享容量观察。
- 操作身份只用 `operation_id` 和 `operation`，适用时在外层提供唯一 `task_id`。原账本及原生绑定继续保存。默认保留执行状态、必要错误和关联证据，详细读取沿原授权和原 ID。写动作切换 detail 的重试仍沿同一幂等绑定。调度席位用 `remaining_slots`，命令结果中的退出、超时、截断和输出统一从 `result` 取用。
- ACK 工具只收原事件的 `ack_ref` 和处理证据。独立 `events/ack` RPC 仍使用完整验证对象，工具从既有持久事件补齐原生证据。权限、原生审批、事件去重和 UNKNOWN 的恢复边界由现有机制处理。

[MCP 契约](../integrations/ra-mcp.md) · [MCP 2025-11-25 Tools 规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)

## 验证方式

真实 Codex App Server 与隔离 MCP HTTP 各运行基线和候选的标准任务流程。样本使用同等目的和默认参数，覆盖两条任务、自动复用线程、自然完成事件、结果核验、ACK 重放、条件读回、查原操作、历史分页、席位和目录。候选实际在同一结果内传输一个业务对象；截图的独立 MCP 内容块由 SDK HTTP 测试核对。本轮真实 Controller 对照使用 gpt-6.2-sol、high、Standard，仅提供同一只读目标与工具正常描述。原生 token 计数涵盖整个 Controller 和缓存，从 HTTP 体积无法推导 ChatGPT 或 Work 的上下文。

[对照数据](../../_shots/v602-mcp-default-20261206/comparison.json) · [最终原生结果索引](../../_shots/v602-mcp-default-20261206/native/candidate-latest.json) · [真实 Controller 结果](../../_shots/v602-mcp-default-20261206/agent/candidate.json)

ChatGPT 和 Work 的隔离候选接入与实际上下文消耗尚未验证。实际跨设备、移动客户端、外部 webhook 和其他软件实机未重测。Hub／Peer 使用隔离 HTTPS、持久回执库和签名适配器；Fusion 共享容量使用离线 fixture。

## 同参默认调用的报文

单位为 UTF-8 字节。HTTP 列为完整 JSON-RPC 响应体，包含协议封装，省略 HTTP headers。业务列为解码后的 JSON 对象。下表基线和候选的同一行请求体长度相同。任务列表候选默认还带 Codex 席位数，而基线默认列表需额外读取席位。

| 动作 | 请求体 | 业务对象，基线 → 候选 | HTTP 响应体，基线 → 候选 |
| --- | ---: | ---: | ---: |
| submit_task | 488 | 2,616 → 1,173 | 5,594 → 1,374 |
| get_task | 169 | 2,432 → 1,150 | 5,193 → 1,338 |
| list_tasks（两条任务） | 264 | 4,622 → 2,473 | 9,769 → 2,775 |
| list_dispatch_capacity | 148 | 1,342 → 227 | 2,959 → 347 |
| operation_status | 199 | 2,616 → 1,173 | 5,595 → 1,375 |
| read_task_output | 176 | 360 → 329 | 872 → 456 |
| read_session | 221 | 788 → 646 | 1,763 → 802 |
| pull_events | 226 | 820 → 820 | 1,822 → 981 |
| update_event_subscription（ACK） | 516 | 644 → 511 | 1,461 → 651 |
| describe（submit_task） | 143 | 2,416 → 683 | 5,528 → 1,154 |

## 真实 Agent 自主调用

基线和最终候选都给出两条正确任务、状态、原操作 UUID、席位数与源码行号。最终候选直接从任务列表读席位，省略了独立容量查询。有一次用绝对路径搜索导致明确参数错误，随后按配对根修正。早期候选的指引使 Controller 频繁选择详细模式，HTTP 响应体为 16,086 B。最终指引在正常工具描述中直接列出任务列表的常用过滤条件和回执查找方式，最终 Controller 的查询使用默认结果。

| 指标 | 基线 | 最终候选 |
| --- | ---: | ---: |
| 工具调用 | 12 | 11 |
| describe 调用 | 5 | 2 |
| 工具 params 字节 | 756 | 619 |
| 工具 JSON-RPC HTTP 请求体字节 | 12,815 | 11,667 |
| 工具业务对象字节 | 6,163 | 5,813 |
| 工具 JSON-RPC HTTP 响应体字节 | 15,875 | 7,981 |
| 错误调用 | 0 | 1 |
| Codex 累计输入 token（含缓存） | 102,249 | 118,618 |
| Codex 累计缓存输入 token | 76,544 | 88,576 |

两边均使用真实宿主工具目录，单次对照的整体 token 有波动。该样本中 HTTP 响应下降约 50%，总输入 token 反而增加约 16%。保留了早期指引实验和最终轨迹，结论限于实际测到的请求、响应与工具行为。

[首次候选 Controller 轨迹索引](../../_shots/v602-mcp-default-20261206/agent/candidate-initial-guidance.json) · [基线和最终候选量化](../../_shots/v602-mcp-default-20261206/comparison.json)

## 冻结结果

实现提交 `09f5f198d1c3bbada0d2f6fd9410748435662cb9`。静态检查通过，arch 5／35／24。全量离线回归 762 PASS、0 FAIL、2 个原有 SKIP。两个 SKIP 对应已被 OS 访问检查替代的 Claude UID 检查，以及已经移除的外置只读 Codex App Server 模式。最终候选原生闭环 24 项断言通过，第二条任务复用第一条的空闲线程。

| 身份 | SHA-256 |
| --- | --- |
| 产品 | `55f397f9f0fda1dc0192dca1dc7c1cb7246093e7ac9dbc28eb041e9976018de6` |
| QA | `29041563d1c9489cbbf5f9a83659350ae5ec6bb02f48bfa06f72cb95253dd6be` |
| 回归 suite | `70258879230211c4378ee3518a9a3176006d5971b8f87b239328d98ed9fca530` |
| page-exports | `e12bd22aa5f3f6f4a497f744ca2bb82ac7e16b6bf9d1210baafe357edf77349f` |

[正式复核与候选清理](../../_shots/v602-mcp-default-20261206/delivery.json) · [冻结门禁](../../_shots/v602-mcp-default-20261206/verified/)
