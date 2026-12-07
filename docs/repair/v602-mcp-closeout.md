# RA v602 MCP Action API v3 收官验证

基线为候选工作树 `4ca832d06c4c862bcf5450c4a30544a968a37463`，实现提交为 `fee8b299f72fa25819f84df8a01b2b4b0b468336`。验证使用 lihe 的独立环境。PWA 版本 v602，MCP Action API v3，MCP 线协议仍由 SDK 协商。所有本轮差值对应该候选基线。

## 契约与行为

| Agent 场景 | 候选处理 |
| --- | --- |
| 跨文件、搜索、终端、派发使用路径 | 目标 Relay 接受合法相对路径和授权绝对路径。文件写的配对根归一化发生在请求身份绑定之前。Linux 显式 `mcp.workspaceRoot` 与 Windows 同样进入授权范围判断。继续使用安全文件服务、摘要保护、原生目录和 Git checkout 范围校验。 |
| 常规派发与续接 | `submit_task` 继续默认空闲匹配复用。以本人任务续接可只传 `continue_task_id`、`prompt` 和稳定请求 ID。原生绑定、transport、模型与审批仍由共享 Driver 验证。 |
| 判断可派发 | `list_app_capabilities` 附每应用 `dispatch`，给出席位证据和结合原生 readiness 的 `dispatchable`。软件、席位和原生会话的观测时间及失败状态保持可见。 |
| 终态和历史恢复 | `get_task` 包含最多 1,536 UTF-8 字节的现有账本输出预览、正文版本与截断标记。读 `operation_status` 返回已存操作回执与关联任务账本的 `current_task`，当前快照注明来源和 `fresh:false`。显式对账仍用原 task ID 或原 send operation ID，分别使用 `reconcile_task` 或 `reconcile_operation`。 |
| 断线后重读 | 写操作由调用方提供 `client_request_id` 或 `operation_id`。同一原 ID 恢复 `UNKNOWN`。参数、游标、摘要冲突、原生占用及旧目录错误返回相应字段或证据读取指引。 |
| 多次巡检和历史读取 | `get_task`、`list_tasks`、`read_session` 和 `list_app_capabilities` 支持同查询 `if_version`。使用现有投影和观察数据生成版本，保留未确认和部分结果。原生历史扩大时继续使用已有分页。真实事件继续驱动正常交接。 |
| 已授权的跨机操作 | 直连接入可从 `list_cluster_overview` 发现配对 Hub 中授予访问的 Peer。顶层 `computer_id` 通过真实的签名 Hub 调用现有目标，只读／控制 scope 及方向授权沿用原栈。稳定请求引用按来源 OAuth 客户端和目标隔离。直连本机照常省略目标。 |

会话摘要并入 `read_session(summary:true)`。查看队列统一用只读 `read_session_queue`，`queue_action` 保留队列变更。已移除 MCP 的 `get_data_retention_stats` 发布入口，保留底层数据保留实现及既有证据。分阶段准备与批准后启动、终态后的新尝试、原生不确定对账、精确诊断、脱离原生探查的席位读回、原生会话操作发现保留各自独立语义。快捷发现让日常派发、查询与恢复先出现，详细 schema 按动作查询。工具目录不跟随软件在线、登录或手机瞬时状态变化。

## 对照结果

SDK 对照使用同一个 237 条任务夹具、同一权限和同一业务目标。候选基线与候选按各自公开契约读取决策信息、终态输出、重复页、原操作和当前任务，并完成同一条件文件保存。报文为 JSON-RPC HTTP body 的 UTF-8 字节，未计 HTTP 头。

| 测量 | 基线 | 候选 |
| --- | ---: | ---: |
| 同目标工具调用 | 15 | 12 |
| 请求体总计 | 2,938 B | 2,942 B |
| 响应体总计 | 17,218 B | 12,230 B |
| 相同任务页的第二次响应 | 5,164 B | 254 B |
| 终态和可判定输出的响应合计 | 1,018 B | 853 B |
| 原回执加关联当前状态的响应合计 | 1,368 B | 1,426 B |
| 原生就绪和席位的响应合计 | 1,101 B | 961 B |

真实 Codex Controller 使用 GPT-6.2-Sol、low、相同标准档与隔离项目权限。只给交接目标、编辑授权范围和正常工具发现。两个版本均回报两项任务、查对原请求和槽位、定位 lease code，并实际将授权文件的标志从 false 改成 true 后读回。一次宿主批准由夹具按确切文件与摘要字段应答，两组人工介入均为 0。

| 测量 | 基线 | 候选 |
| --- | ---: | ---: |
| 完成 | 1/1 | 1/1 |
| MCP 调用 / describe | 11 / 3 | 11 / 3 |
| 参数、路径及其他工具错误 / 完全相同的重复调用 | 0 / 0 | 0 / 0 |
| 工具调用请求体 / 响应体 | 11,937 / 8,511 B | 12,582 / 14,016 B |
| 控制器累计输入 token / 缓存输入 token | 159,438 / 150,784 | 144,191 / 134,528 |
| 端到端 | 36.073 s | 36.045 s |

实际控制器候选额外读了应用能力和不同参数的任务列表，本例的响应体上升，没有观察到自主调用数下降。token 是 App Server 的原生累计观测，受模型决策和缓存影响。第一组试跑的写授权措辞未被 Agent 视作显式许可，基线停在询问，候选等待后超时。轨迹保留，表中对照采用两侧同样明确的权限文本。

[SDK 与 Controller 原始统计](../../_shots/v602-mcp-closeout-20261207/comparison.json) · [同数据 SDK 基线](../../_shots/v602-mcp-closeout-20261207/sdk-baseline-comparison.json) · [冻结候选](../../_shots/v602-mcp-closeout-20261207/sdk-candidate-frozen.json) · [真实 Controller](../../_shots/v602-mcp-closeout-20261207/agent-authorized/)

## 原生验证、范围和取舍

- 隔离 Codex App Server 通过 44 项检查。三次真实任务分别产生独立任务和 turn，复用同一线程，第三次只凭原任务 ID 选择项目和执行器。三条完成事件均在主动状态查询前生成。历史操作 ACK 与当前任务 COMPLETED 同次读回。原生历史、条件查询、真实事件确认和重复 ACK 验证通过，专用线程已归档，订阅和隔离服务已清理。
- 全量离线回归 764 PASS、0 FAIL、2 个既有 SKIP。syntax、imports、page-exports、protocol、app-shell、arch 全通过，架构计数 5／35／24。回归覆盖调用方 ID、目录授权、摘要冲突、原生审批提问及队列、回执和签名 Peer 隔离。签名 Peer 验证位于本机隔离的真实 HTTPS Hub，覆盖授权、撤销、源与目标隔离和丢回执恢复。
- 保留既有账本、事件、调度、PWA 和内部基础能力。依靠原有输出版本、账本和事件省去独立摘要缓存、正文副本和高频轮询。保留 Driver 已验证的瞬态恢复，通用重试会破坏不确定写入的边界。增长中的会话历史依赖各驱动的窗口与分页，短期内容会在原生端变化，采用条件读取避免重复相同窗口。
- lihe 实际直连只发现本机，现场 Hub 与其他物理 Peer 的独立测试授权缺失。跨机大文件传输动作未交付。PWA 已有传输通道，但其票据和上传目标使用来自配对 PWA 的权限与 OS 路径。复用到 MCP 需要在现有传输链路接入双端作用域校验和对实际发布目录的保护。向 Agent 返回分片，或直接套用 PWA 的 OS 路径能力，会绕过本轮的交互或授权目标。
- ChatGPT 和 Work 的候选目录注入、Claude NUC 真实 Haiku、物理跨机文件传送与目标执行、Fusion 实机编排和 Windows 实机验证均为 BLOCKED。Work 的平台订阅入口仍缺独立授权证据。隔离 Relay 可列出服务器事件方法与真实原生事件，Work 投递、宿主唤醒和自动续派需要同一目标连接上的平台原生订阅。
- 正式目录差异摘要、3939 服务 PID、重启计数与 page-exports 摘要前后一致。只提交候选，未切版、未同步其他电脑、未 push。

[原生结果索引](../../_shots/v602-mcp-closeout-20261207/native/candidate-latest.json) · [静态检查](../../_shots/v602-mcp-closeout-20261207/static-final.log) · [离线回归](../../_shots/v602-mcp-closeout-20261207/regression-third.log)

| 指纹 | SHA-256 |
| --- | --- |
| 产品 | `801a3fc631f64954063e7394087b6bc09c75bb92e149a18be1a6cc594ec0f02f` |
| QA 脚本 | `29041563d1c9489cbbf5f9a83659350ae5ec6bb02f48bfa06f72cb95253dd6be` |
| 回归套件 | `a3b0fde678c3be188c934de6676fc774b844ad89054e23a8f3907221b8784e16` |
| MCP Action 目录 | [各入口指纹原件](../../_shots/v602-mcp-closeout-20261207/fingerprints.json) |
