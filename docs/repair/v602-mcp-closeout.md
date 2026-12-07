# RA MCP Action API v3 收官

本轮 v3-before 为候选 `35740bd24048faf795813391f5eaba0b7d19a719`，冻结时工作树干净，前一实现提交为 `fee8b299f72fa25819f84df8a01b2b4b0b468336`。PWA 保持 v602，候选 Action API 保持 v3。正式 3939 继续运行已切换的 v2 源码。

## Agent 操作与公开契约

| v3-before 动作 | Agent 意图 | v3-final 入口 |
| --- | --- | --- |
| `describe` | 发现当前入口、精确参数和示例 | 保留。常用用法从工具定义直接可见 |
| `list_devices`、`list_cluster_overview`、`get_host_resources` | 确定设备、工作区根、已授权 Peer、机器资源 | 保留。按原目标调用 |
| `list_app_capabilities`、`list_agents`、`list_dispatch_capacity` | 判断执行器、模型及路由是否可用，区分原生就绪与席位 | 保留 `list_app_capabilities` 和 `list_tasks` 的现有席位组合，移除后两项独立动作 |
| `create_task`、`start_task`、`submit_task` | 执行新工作，按配置自动复用、排队或创建会话 | 统一为 `submit_task`。续接仅需 `continue_task_id`、prompt 与稳定请求 ID |
| `retry_task` | 明确失败或取消后的新尝试 | 保留，直接进入现有调度，返回新任务及 `retry_of` |
| `cancel_task`、`approve_task` | 取消已确认的原轮次，应答符合原身份的审批或提问 | 保留。队列里的未执行项由 `queue_action` 管理 |
| `get_task`、`list_tasks`、`read_task_output` | 判断阶段、等待和业务结果，分批巡检 | 保留。既有条件查询、精确范围和 1,536 B 终态预览继续可用 |
| `reconcile_task`、`reconcile_operation`、`read_task_diagnostics`、`list_task_unknown_sources` | 确认原副作用和下一步 | 移除四项。用原 `get_task` 或 `operation_status` 读取证据。用户排序和过滤使用 `list_tasks` |
| `operation_status` | 从原请求或回执恢复历史 | 保留，附已有账本 `current_task`、已确认 `observed_receipt` 或 `current_transfer`。原回执不改写 |
| `list_sessions`、`read_session`、`read_session_setting`、`read_session_queue`、`list_session_actions` | 选择并确认实际会话、历史、模型、队列和操作 | 保留前两项。其他读取以 `read_session(view)` 投影保留 |
| `send_message`、`set_session_setting`、`manage_session`、`queue_action` | 沿原会话直接发送、插话、排队、改设置或管理会话 | 保留。原生会话交互与可跟踪任务各有独立作用 |
| `list_files`、`read_file`、`grep_files`、`create_file`、`save_file` | 列目录、定向取证、受保护编辑 | 保留。绝对与相对路径在目标 Relay 归一，保留摘要保护 |
| `run_command`、`list_terminals`、`open_terminal`、`read_terminal`、`send_terminal`、`close_terminal` | 执行短命令，恢复交互或长进程 | 保留；短命令一次调用，交互沿原终端句柄继续 |
| `list_phones`、`phone_observe`、`phone_apps`、`phone_screenshot`、`phone_act`、`phone_read_list`、`phone_release_lease`、`phone_disarm` | 观察并控制已授权手机 | 仅当该数据目录 `mcp.phones === true`。省略或 false 不进入目录。联网、登录、Armed 仍是运行状态 |
| `list_event_subscriptions`、`pull_events`、`update_event_subscription` | 使用真实事件并恢复游标、更新订阅 | 按 Relay 路由配置挂载 |
| 新增 `transfer_file`、`manage_transfer` | 机器间发送大型二进制，恢复或取消 | 目标 Relay 的签名 Hub/Peer 路径；进度通过原操作回执读取 |

目录只来自实际注册。未挂载或已删除的动作通过同一公开 dispatcher 拒绝。PWA、内部 RPC、驱动和历史操作数据继续使用原有能力及身份。历史 SDK 的 15→12、Controller 的 11→11 取自 `4ca832d0` 到 `fee8b299`。本轮对照以 `35740bd2` 起算，正式 v2 未重跑。旧报告完整文本由 Git 保留，原始证据仍在 `_shots/v602-mcp-closeout-20261207/`。

每个公开写意图提供稳定的 `client_request_id`，操作回执返回 `operation_id`。回执丢失时按原入口、目标、动作和请求 ID 恢复。授权范围及规范输入绑定在副作用之前。相同身份不同输入被拒绝。追加新一轮用 `submit_task`，确认失败或取消的新尝试用 `retry_task`。UNKNOWN 维持原身份，原生审批与提问始终需要明确处理。明确的恢复建议沿原目标、过滤条件及权限；无证据时表现为阻塞或未知。

## 传输实现与当前边界

目标通过现有 Hub 签名文件通道拉取源文件。MCP 只返回请求身份、文件路径、确认字节数、状态和摘要。现有传输票据、1 MiB 读取块、8 MiB 写入检查点、活动容量和发布机制继续使用。两台机器分别检查本地授权根、大小、路径和链接；每块核对现行 OAuth、配对及定向 Peer 授权。源文件版本、源摘要、分块摘要和目标整文件大小及摘要均参与确认。排他发布保护默认不覆盖。覆盖已有文件要求当前目标的 `expected_sha256`，发布前复核。可恢复断线沿原传输身份和确认偏移继续，临时文件与正式目标隔离。

当前接收端实现及真实夹具覆盖 Linux，依赖目录描述符、硬链接和 fsync。Windows 的既有 PWA 传输路径仍保留。跨 Hub 或同机复制不属于该动作。检查点沿用 30 分钟保留期。终态已确认时将证据保存于原操作记录。检查点失效且没有确认结果时保留 UNKNOWN。源端初始摘要受单次 Hub 请求预算约束。极慢源或更大的文件可能需要独立实测。授权目录被移走时只按原目录身份安全处理，无法从原路径确认归属的临时文件可留在被移走目录。目标条件覆盖沿用现有 POSIX rename 发布语义。

## 验证与交付

### SDK 同数据对照

相同 237 条记录、授权和文件操作。两侧均通过 10 次工具调用完成任务巡检、终态与异常查证、条件保存及原回执核对。任务请求体同为 2,137 B，响应体由 14,653 降至 11,262 B。发现请求体同为 213 B，响应体 4,281 → 4,294 B。该差异描述固定调用路径，真实 Agent 的选择见下节。

[SDK v3-before](../../_shots/v602-mcp-agent-final-20261207/sdk-b.json) · [SDK v3-final](../../_shots/v602-mcp-agent-final-20261207/sdk-f.json)

### 真实 Codex Controller A/B

同一授权、等价初始数据、同一目标，Controller 和派发执行器均使用 GPT-6.2-Sol／low／Standard。Controller 仅获业务目标、必要权限与可正常发现的 MCP 工具。两侧均完成 3/3。派发要求两个准确输出、原生 turn 与同线程续接。恢复夹具在文件落盘后拦掉成功回执，并验证 Controller 只写一次，随后用原身份恢复。人工介入为 0，夹具仅对已授权范围的单次工具批准响应。

| 场景 | MCP 调用 | describe | 发现请求／响应 B | 任务请求／响应 B | 端到端 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 文件搜索、条件修改与回读 | 7 → 5 | 1 → 0 | 1,881／5,216 → 852／4,371 | 7,169／1,962 → 6,029／1,871 | 26.194 → 25.588 s |
| 派发、验证与续接 | 8 → 11 | 1 → 2 | 2,946／14,422 → 4,016／9,922 | 7,509／14,737 → 9,724／10,385 | 49.120 → 46.365 s |
| 恢复丢失回执 | 6 → 4 | 1 → 0 | 1,895／5,969 → 852／4,371 | 6,036／1,973 → 4,866／1,647 | 26.165 → 20.038 s |

| 场景 | Controller 输入／缓存输入／非缓存输入／输出 token | 执行器输入／缓存输入／非缓存输入／输出 token |
| --- | --- | --- |
| 文件 | 131,656／115,072／16,584／619 → 111,983／105,216／6,767／530 | 无执行器 turn |
| 派发 | 197,999／172,800／25,199／1,045 → 232,120／188,160／43,960／1,096 | 26,811／16,896／9,915／25 → 26,815／16,896／9,919／25 |
| 恢复 | 113,303／86,912／26,391／615 → 92,555／88,704／3,851／522 | 无执行器 turn |

HTTP 测量从 Relay 计 JSON-RPC UTF-8 正文，发现阶段包括初始化及目录。恢复被拦的报文先到代理，再以传输错误返回 Controller。token 是 App Server 原生累计量。工具报错 2→1，参数类 1→0。两侧派发各有一次不可用的原生设置尝试。三组均各有一次相同参数的重复调用，重复发现均为 0。合计调用 21→20，回包 44,279→32,567 B，Controller 输入 442,958→436,658。任务完成范围相同。派发的调用、describe 与输入 token 上升，执行器输入基本持平。单次成对比较说明实际观察，模型选路和缓存会波动。

[三对结构化结果](../../_shots/v602-mcp-agent-final-20261207/verification/summary.json) · [文件原始轨迹](../../_shots/v602-mcp-agent-final-20261207/verification/run-lFK0gr/raw.jsonl) · [派发原始轨迹](../../_shots/v602-mcp-agent-final-20261207/verification/run-T5gW4O/raw.jsonl) · [恢复原始轨迹](../../_shots/v602-mcp-agent-final-20261207/verification/run-EBO96r/raw.jsonl)

### 候选 native、传输和回归

隔离真实 Codex App Server 最终 **46/46**。通过提交及自动复用、原 task ID 续接、长输出预览和条件读取、原操作与当前状态、真实事件及 ACK。取消待审批的原始轮次后，新任务经 `retry_task` 直接派发并获得独立原生审批，单次允许后验证精确产物。真实提问按原 ID 回答并回读证据。早轮两项失败是验收脚本仍传递 `new_session` 及 settings 缺少 `kind`，原始失败留档。隔离测试会话已归档、订阅已注销。

[46 项原生结果](../../_shots/v602-mcp-agent-final-20261207/verification/run-deBKHO/result.json) · [原生事件与 turn 轨迹](../../_shots/v602-mcp-agent-final-20261207/verification/run-deBKHO/raw.jsonl)

同机多进程隔离 HTTPS/WSS Hub 与两台独立 Linux Relay 实例验证 128 KiB 随机文件、9 MiB 以上分块、空文件、双端授权拒绝、授权撤销、摘要冲突、源变化、接收暂存摘要变化、取消、源和目标重启、原 ID 续传及确认偏移、目标权限位、原回执恢复和无重复发布。机器间通道不经 Controller 模型正文。

全量离线回归 **782 PASS／0 FAIL／2 既有 SKIP**。syntax、imports、page-exports、protocol、app-shell、arch 全通过，架构计数 5／35／24。公共验证通过 Relay、relayEvents、Hub 和 forwarded 目录与调用一致性、旧参数拒绝、身份冲突、原生不确定性、队列和范围保持。PWA、内部 Driver、原生归属、审批/提问、调度、账本和跨端回归继续通过现有用例。

[回归日志与 TAP](../../_shots/v602-mcp-agent-final-20261207/full-regression.log) · [静态检查](../../_shots/v602-mcp-agent-final-20261207/static-final.log) · [实际目录](../../_shots/v602-mcp-agent-final-20261207/final.catalog.json)

### 未验收与已放弃方案

| 项目 | 状态及前置 |
| --- | --- |
| 物理两机 Hub／Peer 传输和目标执行 | BLOCKED。lihe 当前直连只发现本机，缺两台设备的既有隔离授权拓扑 |
| NUC Claude Haiku 自动复用和逐轮实际模型 | BLOCKED。缺本轮可用隔离连接和受保护的 Haiku 测试条件，既有回归继续提供驱动证据 |
| Fusion 多 Worker 真实编排 | BLOCKED。缺正式候选切版及独立多执行器验收拓扑 |
| Work webhook 投递、宿主唤醒、自动续派 | BLOCKED。真实服务端事件和 ACK 有隔离证据，缺同一路由的宿主订阅实测 |
| ChatGPT 正式 v3 目录与使用体验 | 等待统一切版后的宿主刷新和验证 |
| Windows 实机 | BLOCKED。缺授权实测实例，回归继续校验平台边界 |

沿用任务台账、事件、输出版本、原生历史和传输检查点。舍弃第二套缓存和事件系统、自动生成后无法找回的业务身份、模型分片中转、通用不确定写重试以及旧的隐藏公开别名。

### 冻结与统一切版

| 目录视图 | `ra_read`／`ra_control` |
| --- | ---: |
| Linux Relay | 16／16 |
| Linux Relay 加事件 | 18／17 |
| Linux Relay 加手机 | 20／20 |
| Linux Relay 加手机和事件 | 22／21 |
| Hub 或 forwarded | 各 16／16 |

动作数含 `describe`。按真实工具枚举和视图生成 SHA-256。正式 Hub 的授权目标和当前电脑能力按现有签名路由判定。

| 指纹 | SHA-256 |
| --- | --- |
| 产品 | `d22396d1beaef3bf283daa69282d7726d753dd8518e07ec72785ef5c27106c36` |
| QA | `fe6df7df46806913938a08ba8c657ee049a694c8baa7ad70fda49802b2f91bac` |
| 回归套件 | `a94bbaf8f6459dd8ee457eca6b77272430d47495da97219a2a9b50b25649fdf5` |

[部署清单、补丁与回退说明](../../_shots/v602-mcp-agent-final-20261207/release/) 已准备。以实际部署 v2 源码 `68e1c91a` 为补丁基点。正向与回退的反向检查在正式源码树只读通过，实际应用再回退演练只使用隔离工作树，前后指纹全部对齐。正式 Git HEAD、受跟踪差异摘要、进程启动标识和重启计数前后一致。统一切版等待授权，本轮候选未 push，未同步其他电脑。最终候选 SHA 记录在冻结清单。
