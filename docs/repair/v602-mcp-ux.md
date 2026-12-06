# v602 MCP 实际使用体验优化

本文记录此前候选实现与测量。当前接口以 [MCP 契约](../integrations/ra-mcp.md) 为准。

实际使用基线见 [正式 v602 ChatGPT 记录](../../_shots/v602-chat-mcp-aaf5Sd/REPORT.md)。候选产品从 `9cc2e200fb17933748a65df9173283b280fc185f` 起步，正式 3939 与该基线的产品指纹一致。此次为候选后端和 MCP 改动，PWA 资源仍为 v602。产品提交为 `b9cb494f564542436f8c8bf5d7891e7a62de48f2`。

| 实际问题 | 根因与实现 | 调用方及证据 |
| --- | --- | --- |
| 任务、列表和回执体积大 | `result-view.mjs` 共用任务、回执及容量投影。工具描述、快速指引和文档将 `response_view:"agent"` 用于常规操作。旧请求省略选项时保留旧形状 | 直连 `compact.mjs`，Hub 和签名 Peer 的 `router.mjs`，旧转发目标继续处理原动作。实机任务及 Hub 回执回归 |
| 业务字段和协议表示重叠 | 消息页保留 `messages` 与历史边界，旧摘录通过完整视图读取。只去掉已完成且与 output 完全相同的 progress。回执仅留一层操作身份与一份原任务快照 | `read_session`、`read_task_output`、任务写动作及 `operation_status`。原生历史及条件输出实测；SDK 继续同时提供兼容文本和结构化对象 |
| 发现成本与错误反馈 | 聚焦 quick 可直接给常用的完整参数例，启动指引去掉重复的 Fusion 主控说明。精确合同继续使用原 schema。字段错误保留业务码、字段名、路径提示和使用的工具 | `compact.mjs`、`schemas.mjs`、`server/fusion/contract.mjs`。实际 Controller 对照、协议目录和字段错误回归 |
| ACK 复制原生身份 | 工具事件返回绑定订阅和完整原事件身份的 `ack_ref`。短 proof 从原持久行回填身份，仍要求调用者给实际处理证据，沿用归属、保留、去重和冲突机制 | `events.mjs`、`schemas.mjs`。真实原生完成和 ACK，HTTP 夹具验证重启、不同身份、不同事件引用、缺证据、同证据重放和旧 proof |
| 原生就绪与局部能力冲突 | `capability-query.mjs` 将限制从运行态原因移到 `limitations`。原有动作及 transport 兼容性仍用于定位具体缺失 | 统一投影覆盖六个 Driver，Codex 原生及其他应用隔离的不可用状态，Cursor/Grok、Devin 的 ready 组合和 Antigravity 的 unavailable 原因有协议夹具 |
| 可用席位被理解为健康执行器 | 共享容量结果标识 `capacity_kind:"dispatch_slots"`，Agent 视图用 `remaining_slots`。看对应应用的 `can_create_task` 或有效动作判断所需操作条件 | `tools.mjs`、`result-view.mjs`；直连、Hub、Peer。旧 `available` 保留，未增加原生探针或容量状态 |
| 历史回执被理解为实时任务与业务验收 | 回执统一 `operation_id`，保留原 `id`。Agent 视图标识回执来源，给出原任务快照和 `get_task` 查询方向。终态的 `next_action_kind:"advisory"` 标明一般核验建议 | 真实两个 Codex 的原提交均为 ACKNOWLEDGED、当前任务均为 COMPLETED。事件 ACK 独立，经原 ID 恢复不会再次执行。直连、Hub HTTPS、Peer 的归属和幂等回归 |

兼容迁移由动作 schema 和返回投影显式选择。传输中的文本副本继续支持旧 MCP 客户端，RA 无法决定 ChatGPT、Work 或其他宿主如何选择或注入展示字段。本轮未新增工具、任务账本、事件总线、缓存、调度器和锁。唯一新增的事件引用从既有记录派生，写入沿用原 ACK。视图参数仅影响展示与列表读选项，排除在写入幂等标识之外。

## 真实 Agent 对照

以独立清洁的 Git 基线源码副本和候选分别运行同一只读目标。两个独立 Codex Controller 均为 gpt-6.2-sol / high / Standard、read-only、ephemeral。测试只提供任务目标和正常 MCP 工具目录。两个结果都给出正确的两条任务、QUEUED 状态、原操作 UUID 及状态、3 个 Codex 席位和源码第 2 行的标记。

| 指标 | v602 基线 | 候选 |
| --- | ---: | ---: |
| MCP 工具调用 | 13 | 10 |
| describe 调用 | 6 | 4 |
| describe 业务 UTF-8 字节 | 9,094 | 2,090 |
| describe JSON-RPC HTTP 响应体 UTF-8 字节 | 21,591 | 6,104 |
| 工具 params UTF-8 字节 | 613 | 661 |
| 工具 JSON-RPC HTTP 请求体 UTF-8 字节 | 13,589 | 10,671 |
| 工具业务对象 UTF-8 字节 | 14,414 | 5,281 |
| 工具 JSON-RPC HTTP 响应体 UTF-8 字节 | 33,585 | 13,495 |
| 错误调用 | 0 | 0 |
| Codex 原生累计 input tokens（含缓存） | 129,975 | 83,665 |
| Codex 原生累计 cached input tokens | 93,440 | 71,808 |

候选 Agent 采用了聚焦 quick 和精简回执，自行追加一次独立席位查询，也用搜索命中直接回答文件和行号。请求 params 因使用展示选项略增。原生 token 来自整轮控制器累计计数，包含宿主、本轮提示和缓存影响。单次对照不足以归因给 MCP，也没有 ChatGPT 宿主的实际 token 指标。 [对照数据](../../_shots/v602-mcp-ux-20261206/comparison.json)

## 隔离 MCP HTTP 与原生验证

在候选 Relay 上用两个短回合完成真实 Codex App Server 闭环。第二条独立 submit 自动复用了空闲会话，任务和原生轮次各自独立。完成事件在主动 get_task 前自然到达，输出与原生历史匹配。短 ACK 落盘后用旧 proof 读回同一处理时间及原生 ID。重新查询原操作与当前任务分别得到 ACKNOWLEDGED 和 COMPLETED。输出条件读取返回 unchanged。清理包括取消测试订阅、归档这一条专用原生线程和关闭隔离 Relay、App Server。 [原生结果](../../_shots/v602-mcp-ux-20261206/native/latest.json)

以下为同一隔离数据的旧表示与 Agent 表示。同一事件的 ACK 比较使用相同的处理证据。表内 HTTP 字节为完整 JSON-RPC 响应体，含兼容协议表示，未计 HTTP headers。

| 实际调用 | 旧表示 params 字节 | Agent params 字节 | 旧业务对象 → Agent 字节 | 旧 HTTP → Agent 字节 |
| --- | ---: | ---: | ---: | ---: |
| task A 原 submit 直接回执 | — | 383 | — → 921 | — → 2,048 |
| task A 原操作恢复 | 72 | 96 | 2,601 → 921 | 5,565 → 2,049 |
| task A 当前任务 | 50 | 74 | 2,417 → 918 | 5,163 → 2,035 |
| 两条任务列表 | 138 | 162 | 4,597 → 1,330 | 9,719 → 2,905 |
| 原生历史页 A | 98 | 122 | 788 → 646 | 1,763 → 1,469 |
| 已完成输出 A | 50 | 74 | 360 → 329 | 872 → 807 |
| 完成事件 ACK | 818 | 377 | 1,278 → 644 | 2,773 → 1,461 |
| submit 单项 describe | 24 | 39 | 2,416 → 754 | 5,528 → 2,004 |
| ACK 单项 describe | 38 | 53 | 2,326 → 715 | 5,438 → 1,942 |
| read_session 单项 describe | 25 | 40 | 1,527 → 595 | 3,720 → 1,684 |
| manage_session 单项 describe | 27 | 42 | 1,635 → 543 | 3,960 → 1,586 |

原提交行只记录实测 Agent 回执。正式报告的 5,215 字符和这里的 HTTP 字节采用不同计量口径。列表的 Agent 结果额外带该应用席位，旧结果是无容量选项的默认完整列表。ACK 每次少构造七到八个原事件属性，拉取事件增加一个引用字段。读取文件、搜索和条件读取继续走原有入口，由定向 QA 及真实对照验证。

## 验收与边界

- 能力探查和 MCP 协议夹具验证原生不可用、参数错误、HTTP 权限和条件读取。Hub 验证本机隔离 HTTPS、SQLite 持久库、目标 Relay 和签名 Peer 适配器，未连接其他真实机器。
- 第一次全量的 Peer 丢包夹具按业务操作 ID 丢响应，把保证兼容的回执 UUID 也识别成原写响应。夹具现按原写请求的传输关联 ID 丢响应，保留真实断线、超时和单写断言，并增加恢复 UUID 核对。定向旧基线通过、调整前候选复现，调整后通过。 [Peer 验证证据](../../_shots/v602-mcp-ux-20261206/validation/rechecks/)
- 真实 Controller 为 Codex。ChatGPT 和 Work 的目录刷新、上下文注入和外部 webhook 唤醒没有在候选上复验。Cursor/Grok、Devin、Claude、Antigravity、OpenCode 的候选实测由驱动及公共投影夹具覆盖，未进行其他软件真实派发。
- 正式工作目录差异摘要、运行 PID 和 page-exports SHA 前后相同。本轮操作只在候选分支和测试专用数据范围内，保留正式原生历史、配对、权限和账号。

最终静态门禁全过，arch 5／35／24。全量离线回归为 761 PASS、0 FAIL、2 SKIP。两条原有 SKIP 分别是已由 OS 访问检查用例替代的 Claude UID profile 断言，以及已移除的外置只读 Codex App Server 模式。 [最终门禁](../../_shots/v602-mcp-ux-20261206/validation/final/)

| 身份 | SHA-256 |
| --- | --- |
| 候选产品 | `6aa0d98cdead3918413952e9fa083e2e02d197b79e8011db936c80f118174113` |
| 现有 QA（scripts） | `cf8ee487bb97a4ea6a0b367ae104b538f397abf5d545c9d603e7c9d2fb31f21b` |
| 离线回归 suite | `8c9ec0213553b150d5bf4548d91c7afcf747ab097875d045b9972bd865246654` |
| 受保护的 page-exports | `e12bd22aa5f3f6f4a497f744ca2bb82ac7e16b6bf9d1210baafe357edf77349f` |
