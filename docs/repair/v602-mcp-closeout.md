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

### F1–F5 候选收尾

收尾起点为 `a4f9fa52`，产品修复已分别提交。PWA 保持 v602；MCP API 为 v3。当前记录完成源码冻结前的门禁，正式切版和最终实机验收结果另按真实执行更新。

| 问题 | 修复与提交 |
| --- | --- |
| F1 手机动作默认暴露 | `6c9c6ec9`：正常启动读取 `mcp.phones`，仅显式 true 注册手机动作；非法值产生诊断并保持关闭，不阻断其他启动能力。 |
| F2 会话地址、设置与恢复摩擦 | `ed09fef6`：后台或唯一授权原生会话可省略 window_id；原生标签唯一匹配，MCP 设置投影去重；错误恢复保留原视图和设置意图。R1 把首次解析窗口存入现有请求绑定，直连、Hub、Peer 与归档回放不依赖变化后的原生目录，完整输入摘要仍阻止不同意图复用身份。 |
| F3 Windows 传输能力误报 | `d90a02be`：能力声明和执行共享 Linux 平台判断，非 Linux 不声明 agent_transfer；既有 PWA 文件传输保持。Windows 实机未验收。 |
| F4 完整输出重复读取 | `dfc8d200`：get_task 和 operation_status.current_task 仅在同一快照完整短输出已包含时提示 verify_included_output；缺失或截断时仍提示 read_task_output。 |
| F5 多条原生审批丢失 | `6a9058e0`：Cursor、Devin、AGY 保留同轮多条权限请求，按真实身份选择下一条可应答请求；Devin 数字 RPC ID 的公开安全映射保留原始类型。R2 跳过当前无法应答的请求但不删除或答复它；只剩该请求时保留精确 ID、空选项、等待原因与取消路径。只允许唯一 once/reject 选项，提问优先及原生确认语义保持。 |

R1 的四条失败先经直连、Hub、配对转发及归档绑定真实协议路径复现，修复后独立 HOME 定向 **35 PASS／0 FAIL**。R2 的九套独立 HOME 回归 **99 PASS／0 FAIL**。这些测试区分原生协议夹具与真实软件，不将夹具记为实机并发证据。

主 Devin 使用用户指定 `fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium` 完成复核和唯一门禁；原生 Sidekick 独立只读审查 R2。Sidekick 后台执行需要交互审批的命令受其原生限制，回归由主 Devin 在正常一次审批后运行，未修改权限设置或将该限制记为 RA 缺陷。

最终统一回归于 2026-12-07 04:33:35–04:36:03 UTC 串行运行：**98 套件、812 测试，810 PASS／0 FAIL／2 既有 SKIP／0 cancelled**。syntax、imports、page-exports、protocol、app-shell、arch 全通过，arch 5／35／24。门禁前后产品、QA、回归、page-exports 及 24 个待提交文件摘要一致；提交只改变 Git 记录，未重新改动产品。

| 冻结内容指纹 | SHA-256 |
| --- | --- |
| 产品 | `72aa271a27f9f26e88e4cee277d7b4bb59c3bb98b23404397319cd07e3c3494d` |
| QA | `fe6df7df46806913938a08ba8c657ee049a694c8baa7ad70fda49802b2f91bac` |
| 回归 | `ec50c098e2f832b423e286b52c0b171daecbd3b497b3f79b11e40b0c13520f2b` |

[最终统一门禁及增量复核](../../_shots/v602-mcp-closeout-fixes-20261207/final-review-gates-r1r2/REVIEW.md) · [R1 证据](../../_shots/v602-mcp-closeout-fixes-20261207/codex-f1f2f4/r1/READY.md) · [R2 证据](../../_shots/v602-mcp-closeout-fixes-20261207/acp-multi-permission/r2/) · [独立提交与补丁](../../_shots/v602-mcp-closeout-fixes-20261207/fix-commits/commits.json)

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
| 物理两机 Hub／Peer | `a4f9fa52` 独立 lihe↔rong 基线 11/11，覆盖双向二进制、重启断线、原 8 MiB 检查点和目标条件覆盖。最终冻结版的 MCP HTTP 调用待复验。 [物理双机报告](../../_shots/v602-mcp-closeout-readiness-20261207/physical-baseline/REPORT.md) |
| NUC Claude Haiku 自动复用和逐轮实际模型 | `a4f9fa52` 独立候选真实三轮通过。同线程创建、自动复用、按原任务 ID 续接均为 `claude-haiku-5-5`。最终冻结版待增量复验。 [NUC 报告](../../_shots/v602-mcp-closeout-fixes-20261207/nuc-haiku/REPORT.md) |
| Fusion 多 Worker 真实编排 | BLOCKED。缺正式候选切版及独立多执行器验收拓扑 |
| Work webhook 投递、宿主唤醒、自动续派 | BLOCKED。真实服务端事件和 ACK 有隔离证据，缺同一路由的宿主订阅实测 |
| ChatGPT 正式 v3 目录与使用体验 | 等待统一切版后的宿主刷新和验证 |
| Windows 实机 | BLOCKED。缺授权实测实例，回归继续校验平台边界 |

沿用任务台账、事件、输出版本、原生历史和传输检查点。舍弃第二套缓存和事件系统、自动生成后无法找回的业务身份、模型分片中转、通用不确定写重试以及旧的隐藏公开别名。

### `a4f9fa52` 冻结基线与统一切版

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

基线补丁以正式 v2 源码 `68e1c91a` 为起点。正向与回退补丁已通过只读检查及隔离回退演练。最终切版由主控用通过统一门禁的候选提交重新生成正反补丁和冻结清单。正式 lihe 和 NUC 仍为 MCP API v2，rong 仍为 v565。 [基线部署清单、补丁与回退说明](../../_shots/v602-mcp-agent-final-20261207/release/)
