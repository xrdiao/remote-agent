# RA MCP Action API v3 收官

> **2026-12-07 最新收束：** 用户指出本轮目标是优化 MCP。主控停止新增 Fusion 专项验证、全量复测及 v603 切版；正式保持已确认的 fded / PWA v602 / MCP v3。下文 F6/F7、823回归与部署脚本检查是已完成的额外候选记录，不是MCP调用效率证明，也不授权继续部署。候选代码与证据保留。

本次范围收束已落实：可选Devin任务正常取消并回到原生idle；未使用传输密钥已删除；本轮QA身份3ae1c992正常撤销，原20设备摘要保持，专用Chrome退出、CDP38143释放。lihe/NUC正式代次保持；新Fusion QA未运行，v603没有传输/stage/部署。 [QA清理回执](../../_shots/v602-mcp-closeout-readiness-20261207/lihe-fusion-qa/FINAL-CLEANUP-20261207.json) · [传输密钥清理](../../_shots/v603-f6f7-release-prep-20261207/delivery/UNUSED-KEY-CLEANUP.json) · [候选停放说明](../../_shots/v603-f6f7-release-prep-20261207/SCOPE-DISPOSITION.json)

已确认的正式基线为 `fdedfb45dbed06120963f9907a8136be8dca9848`（PWA v602 / MCP Action API v3）。2026-12-07 接续的 lihe Fusion 实机暴露 F6/F7，已在候选提交修复和 v603 资源版本。Devin 在首轮候选找到的 F7 历史核验/provisional 清理遗漏已由 `a49d1962e7b9b6babf18d5102525fce72f63dc71` 跟进，最终代码内容通过 **823 PASS / 0 FAIL / 2 SKIP** 的隔离统一门禁，该可选增量复核现已正常取消，未取得最终verdict；候选尚未切入正式服务。历史基线部署与新增修复分开记录，当前交接以 [HANDOFF](../../HANDOFF.md) 为准。

用户最新要求本轮不要在 rong 测试；后续验收只在 lihe / NUC。此前已完成的 rong 物理传输证据保留，不重复执行。本轮效率对照的历史 v3-before 为 `35740bd24048faf795813391f5eaba0b7d19a719`，前一实现为 `fee8b299f72fa25819f84df8a01b2b4b0b468336`；这些对照不代表当前正式版本。

2026-12-07 本次续接完成文档收尾：lihe正式HANDOFF校正为fded/v3，AGENTS同步已发布的v3设置读取与MCP指引；NUC校正已刷新目录的状态。文档补丁正反向检查与隔离往返通过，两端服务PID、InvocationID、NRestarts及事件源码摘要保持；产品代码、Fusion/v603、自动化及原生任务均未变。沿用已有同内容门禁，本次不重跑全量。文档补丁、回退及回执见[handoff-sync-20261207](../../_shots/v602-work-v3-closeout-20261207/handoff-sync-20261207/)。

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

目录只来自实际注册。未挂载或已删除的动作通过同一公开 dispatcher 拒绝。PWA、内部 RPC、驱动和历史操作数据继续使用原有能力及身份。历史 SDK 的 15→12、Controller 的 11→11 取自 `4ca832d0` 到 `fee8b299`。历史对照以 `35740bd2` 起算，当时未重跑正式 v2；当前三机正式版本已统一为下文确认的 v3。旧报告完整文本由 Git 保留，原始证据仍在 `_shots/v602-mcp-closeout-20261207/`。

每个公开写意图提供稳定的 `client_request_id`，操作回执返回 `operation_id`。回执丢失时按原入口、目标、动作和请求 ID 恢复。授权范围及规范输入绑定在副作用之前。相同身份不同输入被拒绝。追加新一轮用 `submit_task`，确认失败或取消的新尝试用 `retry_task`。UNKNOWN 维持原身份，原生审批与提问始终需要明确处理。明确的恢复建议沿原目标、过滤条件及权限；无证据时表现为阻塞或未知。

## 传输实现与当前边界

目标通过现有 Hub 签名文件通道拉取源文件。MCP 只返回请求身份、文件路径、确认字节数、状态和摘要。现有传输票据、1 MiB 读取块、8 MiB 写入检查点、活动容量和发布机制继续使用。两台机器分别检查本地授权根、大小、路径和链接；每块核对现行 OAuth、配对及定向 Peer 授权。源文件版本、源摘要、分块摘要和目标整文件大小及摘要均参与确认。排他发布保护默认不覆盖。覆盖已有文件要求当前目标的 `expected_sha256`，发布前复核。可恢复断线沿原传输身份和确认偏移继续，临时文件与正式目标隔离。

当前接收端实现及真实夹具覆盖 Linux，依赖目录描述符、硬链接和 fsync。Windows 的既有 PWA 传输路径仍保留。跨 Hub 或同机复制不属于该动作。检查点沿用 30 分钟保留期。终态已确认时将证据保存于原操作记录。检查点失效且没有确认结果时保留 UNKNOWN。源端初始摘要受单次 Hub 请求预算约束。极慢源或更大的文件可能需要独立实测。授权目录被移走时只按原目录身份安全处理，无法从原路径确认归属的临时文件可留在被移走目录。目标条件覆盖沿用现有 POSIX rename 发布语义。

## 验证与交付

### F1–F5 最终修复与门禁

收尾起点为 `a4f9fa52`，产品修复已分别提交，最终冻结为 `fdedfb45`。PWA 保持 v602；MCP API 为 v3。以下门禁对应最终冻结内容，三机切版及增量实机结果已在后文更新。

| 问题 | 修复与提交 |
| --- | --- |
| F1 手机动作默认暴露 | `6c9c6ec9`：正常启动读取 `mcp.phones`，仅显式 true 注册手机动作；非法值产生诊断并保持关闭，不阻断其他启动能力。 |
| F2 会话地址、设置与恢复摩擦 | `ed09fef6`：会话读取与设置可为后台或唯一授权原生会话解析省略的 window_id；原生标签唯一匹配，MCP 设置投影去重；错误恢复保留原视图和设置意图。R1 把首次解析窗口存入现有请求绑定，直连、Hub、Peer 与归档回放不依赖变化后的原生目录，完整输入摘要仍阻止不同意图复用身份。 |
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

### 历史 `a4f9fa52` native、传输和回归

历史候选的隔离真实 Codex App Server **46/46**。通过提交及自动复用、原 task ID 续接、长输出预览和条件读取、原操作与当前状态、真实事件及 ACK。取消待审批的原始轮次后，新任务经 `retry_task` 直接派发并获得独立原生审批，单次允许后验证精确产物。真实提问按原 ID 回答并回读证据。早轮两项失败是验收脚本仍传递 `new_session` 及 settings 缺少 `kind`，原始失败留档。隔离测试会话已归档、订阅已注销。

[46 项原生结果](../../_shots/v602-mcp-agent-final-20261207/verification/run-deBKHO/result.json) · [原生事件与 turn 轨迹](../../_shots/v602-mcp-agent-final-20261207/verification/run-deBKHO/raw.jsonl)

同机多进程隔离 HTTPS/WSS Hub 与两台独立 Linux Relay 实例验证 128 KiB 随机文件、9 MiB 以上分块、空文件、双端授权拒绝、授权撤销、摘要冲突、源变化、接收暂存摘要变化、取消、源和目标重启、原 ID 续传及确认偏移、目标权限位、原回执恢复和无重复发布。机器间通道不经 Controller 模型正文。

该历史基线的全量离线回归 **782 PASS／0 FAIL／2 既有 SKIP**；最终 `fdedfb45` 的统一门禁为前述 **810 PASS／0 FAIL／2 既有 SKIP**。syntax、imports、page-exports、protocol、app-shell、arch 全通过，架构计数 5／35／24。公共验证通过 Relay、relayEvents、Hub 和 forwarded 目录与调用一致性、旧参数拒绝、身份冲突、原生不确定性、队列和范围保持。PWA、内部 Driver、原生归属、审批/提问、调度、账本和跨端回归继续通过现有用例。

[回归日志与 TAP](../../_shots/v602-mcp-agent-final-20261207/full-regression.log) · [静态检查](../../_shots/v602-mcp-agent-final-20261207/static-final.log) · [实际目录](../../_shots/v602-mcp-agent-final-20261207/final.catalog.json)

### F6/F7 与 v603 增量

真实 lihe 失败工作台 `593d7b61-d725-43d9-a036-4718c64bba96` 保留至复验。F6 是 PWA 把显示标签 `High` 持久化为设置值，ACP 仅接受原生 ID `high`，导致主控未进入原生 turn；F7 是清理错误要求 archive/delete，而没有使用可确认的 close 与保留历史契约。原发送明确 rejected、unknown=false，未执行用户消息或创建 worker。 [根因与实机证据](../../_shots/v602-mcp-closeout-readiness-20261207/lihe-fusion-qa/run-vo2beQ/ROOT-CAUSE.md)

| 提交 | 修复与必要边界 |
| --- | --- |
| `cb623d327f1d367872821696fbedf78d5a8b8bce` | F6：PWA option、Fusion list_models、执行配置与 ACP 设置写入贯通原生 effort ID。旧标签只按实际原生菜单唯一匹配恢复；歧义或不存在的值明确拒绝。已是目标值时不重复设置。 |
| `1fa7397462a2556e34c0b296784f380fa0a425e4` | F7：使用精确绑定的原生 close，确认关闭后回读同一会话；只有 confirmed 且 historyPreserved 才记清理成功。busy、UNKNOWN、项目/会话归属及 archiveOnly 限制保留。 |
| `3c5ccbbf6be8208302588dbb543bd0445f80b452` | APP_VERSION、资源查询串和 Service Worker 统一升为 v603。 |

F6 首轮定向 **28/28 PASS**，F7 首轮定向 **55/55 PASS**。首轮 Codex 任务 `894a5300-bc1d-4669-bb66-be5ffc29a4a1` 在独立快照只跑一轮全量：**98 套件、817 测试，815 PASS / 0 FAIL / 2 既有 SKIP**，syntax、imports、page-exports、protocol、app-shell、arch 六项均 PASS。候选与快照前后六份摘要一致；共享 .out 前后记录一致。 [新目标全量日志](../../_shots/v603-fusion-closeout-20261207/codex-fixes/final-gate/full-regression.log) · [静态门禁](../../_shots/v603-fusion-closeout-20261207/codex-fixes/final-gate/static.log) · [交付记录](../../_shots/v603-fusion-closeout-20261207/codex-fixes/DELIVERY.txt)

| v603首轮代码门禁指纹（3c5ccbbf，历史） | SHA-256 |
| --- | --- |
| 产品 | `c2f79af6d2dc5262703fc1ac112f648bb8a5ba5fe47759944f0a0ae7928aaf54` |
| QA | `fe6df7df46806913938a08ba8c657ee049a694c8baa7ad70fda49802b2f91bac` |
| regression | `ab9ad53cecf59a88b5c519ff934ddc662e374241fb359b1431ed819505d649ed` |

Grok4.7/high 首轮只读复核已通过。Devin Opus5.5 medium + SWE2.1 Sidekick 任务 `c180cda8-f473-4697-aac7-a98275a614a1` 已正式 COMPLETED，书面结论 F6 PASS、版本 PASS、F7 NEEDS_FIX；额外边界 probe 发现：P1 close 后只调用 session/list，没有 session/load，即使历史加载会失败仍记录 historyPreserved=true；P5 从未 prompt 的 provisional 会话 close 后缺失，清理被留为 outcomeUnknown。D3另指出notResident可能是正常idle释放结果，必须保留实际outcome并验证历史，不能一概拒绝。Codex已沿原会话执行跟进 `b7e360c9-7139-417f-af9c-0f97cac653b5`，保留v603；新修复需自己的定向、静态及隔离统一门禁。probe 的8/8只表示“实际行为观察断言成立”，不是产品通过。首轮815全量未覆盖这些边界，不能替代修后门禁。 [独立边界轨迹](../../_shots/v603-fusion-closeout-20261207/devin-final-review/probe/f6f7-boundaries.tap)后续只读核查确认原空 Grok 会话仅 provisional 驻留，没有原生持久历史，正式restart会结束同cgroup进程；保留Chrome不能证明保留原thread。正常MCP marker直发会因已绑定Fusion mcpServers不一致被拒绝，未尝试绕过。根已正常关闭确切原空会话，operation `a5a93c0f-2f74-44b9-ae10-b3cd8b698b8f` SUCCEEDED，`closed=true,persisted=false`；原失败run文件SHA保持不变，未编辑状态或补写清理成功。 [生命周期只读结论](../../_shots/v602-mcp-closeout-readiness-20261207/lihe-fusion-qa/run-vo2beQ/NATIVE-IDENTITY-READONLY-20261207.json) · [真实close回执](../../_shots/v602-mcp-closeout-readiness-20261207/lihe-fusion-qa/OLD-PROVISIONAL-CLOSE-20261207.json)

因此原same-thread resume方案已撤回。修后v603 CONFIRMED后，复用同QA Chrome/profile/device，新建工作台验证指定双Worker真实并行、review、delivery、三个准确close与真实历史读取，另验空provisional正常remove；旧High迁移仅按协议回归声明，不能冒充原thread跨restart实机恢复。当前没有新版本实机PASS。

v603 增量准备在 `_shots/v603-f6f7-release-prep-20261207/`。源冻结器从 fded 完整 Git tree 生成全源码、前进/回退补丁和隔离往返证据；NUC 仅允许精确 SHA 的本机 HANDOFF overlay，并保护原 config/launcher/netguard。部署 helper 的 rollback 自身 stop/TERM 恢复及自动回退 native 活动判定缺口已修复并经独立二审放行，18/18离线故障检查PASS；已审 helper SHA 为 `b87d4b7df6d2712b3f99110b4045f2be335830877d5f4b469882a3c74e66779d`。目标不健康且无法取得当前 native 空闲证明时会在 stop 前阻断回退、保留现场，不保证自动恢复。产品F7跟进已完成代码门禁。文档提交d267e20c仅冻结为材料，未传输/stage/切版；独立delta复核随后按范围纠偏取消，当前不再继续这组扩展工作。辅助脚本检查不等价于正式部署或产品实机验收。

### F7 跟进与最终 v603 代码门禁

跟进提交 `a49d1962e7b9b6babf18d5102525fce72f63dc71` 修复首轮独立审查的 D1/D2/D3。持久会话必须在确切 thread/project 上实际加载非空历史，并确认验证读取产生的驻留已释放；正常 `closed` 与 `notResident` 原生回执保留原值。空会话仅在当前连接能证明从未 prompt、历史为空且原生明确 `closed` 时正常结算，记录 `historyWasEmpty=true, historyPreserved=false`，不把它计为保留过既有历史。任意 missing、不明确close或失败的历史/释放仍保留工作台与不确定结果。共享确认与存储校验使用同一契约，重放不重复清理。

最终 Codex 任务 `b7e360c9-7139-417f-af9c-0f97cac653b5` 实际 COMPLETED。修前夹具复现了三项错误行为；修后定向 **63 PASS / 0 FAIL**，隔离快照唯一新全量为 **98套件、825测试，823 PASS / 0 FAIL / 2既有SKIP**，六项静态检查通过。六份候选/快照/最终提交内容指纹完全一致，共享.out记录保持。没有把协议夹具写为真实native验收。 [最终全量](../../_shots/v603-fusion-closeout-20261207/codex-f7-followup/full-regression.log) · [静态门禁](../../_shots/v603-fusion-closeout-20261207/codex-f7-followup/final-static.log) · [交付回执](../../_shots/v603-fusion-closeout-20261207/codex-f7-followup/DELIVERY.txt)

| 最终代码指纹 | SHA-256 |
| --- | --- |
| 产品 | `1bd6a3db5a3b5776cba095150db1d9b1673f8ac032d63b8c3dcae0bd97d518a5` |
| QA | `fe6df7df46806913938a08ba8c657ee049a694c8baa7ad70fda49802b2f91bac` |
| regression | `93c7d15fb12d8d7c42e5a165d82d5f14772991390e3d21afeecc0f33c98926fc` |

Devin 最终增量复核任务 `5c6c8a20-6985-456a-82c1-97af35e7c963`，保持原 Opus5.5 medium + SWE2.1 Sidekick，只审 a49d1962 相对 3c5ccbbf 的8文件增量。F6与资源版本已有通过结论沿用，该任务已按范围纠偏正常CANCELLED/finished，取消operation `be7fdf2e-64d2-471e-a15e-bb081e9631df`；已有19/19与4/4局部证据保留，最终报告未生成，不记录最终审查PASS。目标前端仍为未发布候选v603，当前不再自动续跑或切版。

### 已确认的 v602 正式部署

三机均在北京时间 2026-12-07 完成确认，返回 API 3；原电脑与设备身份保持。下列 PID 和 InvocationID 是该次验收快照，后续按实际服务单元与监听端口定位，不重启已完成的 arm 单元。

| 机器 | 正式入口与确认时间 | 原始证据与恢复资产 |
| --- | --- | --- |
| lihe | `/home/lihe/adxr_ws/src/remote-agent`，`remote-agent.service`，3939；**13:10:45 CONFIRMED**。PID 3585031，InvocationID `d114a3fd797e4702bf7e6a276d6e2b3e`，NRestarts=0。 | `/home/lihe/.agent-remote/deploy/release-027IkS/` 的 switch.log、backup 与回退资产；[独立切后核验](../../_shots/v602-mcp-closeout-fixes-20261207/release-fdedfb45-final/lihe-arm/post-cutover-verification.json)。devices/config 与备份逐字节相同，原操作回执恢复及完整短输出核验通过。 |
| NUC | `/home/oem/atest/ra-v590-sync-20261205/candidate`，`ra-nuc-relay-v590-fixed.service`，3939；**13:09:58 CONFIRMED**。PID 1489545，InvocationID `91202824c7a049f1b26197be71138ab2`。 | `/home/oem/atest/ra-v602-v3-receive-20261207/` 的 switch-status.json、deployment.jsonl、v2-source-backup、state-backup、deploy-nuc.py。原 Haiku 保护进程无法访问用户 D-Bus，用户随后授权 RA 宿主执行该次已审切换；未修改保护器、账户、网络或固定隧道。 |
| rong | 工作目录 `/home/rong/atest/remote-agent`，实际源码为其 `_shots/v602-mcp-closeout-readiness-20261207/incoming/fdedfb45/source`；`remote-agent-rong-relay.service`；**13:08:44 CONFIRMED**。PID 3360245，InvocationID `94187ff106214fa0b8a912485c0b41d4`。 | 该工作目录下 `_shots/v602-mcp-closeout-readiness-20261207/deploy-runs/20261207T045231Z/` 与 `deploy-preflight/20261207T050042Z/`。正式 incoming 源、旧版本与回滚资产保留；不再开展 rong 测试。 |

三机产品、QA 与回归内容对应前述最终冻结指纹。正式 lihe / NUC 实际目录均为 `ra_read=18 / ra_control=17`，catalog SHA-256 为 `84fce4330d6ba94382038272e060043fc89ee774bf7afaa5d9698e5f9c2d532e`。

### 最终实机结果与剩余阻塞

| 项目 | 实际结果与边界 |
| --- | --- |
| 物理两机 Hub／Peer | 最终 `fdedfb45` 独立同构建 OAuth `POST /mcp` 路径 **8/8 PASS**；1,049,353 B 文件双端摘要一致，原 operation/request 重放未重复发布。它验证真实物理 MCP 数据通路，正式切版另由上表确认。历史 `a4f9fa52` 的 11/11 保留原版本标记，沿用未变模块的 32 MiB、8 MiB 检查点、断线恢复及目标条件覆盖证据。本项完成在用户禁止 rong 测试之前。 [最终报告](../../_shots/v602-mcp-closeout-readiness-20261207/physical-final/REPORT.md) · [历史基线](../../_shots/v602-mcp-closeout-readiness-20261207/physical-baseline/REPORT.md) |
| NUC Claude Haiku 正式三轮 | **PASS**。新建、自动复用、按原 task ID 续接均为实际 `claude-haiku-5-5`；同线程上下文、完整输出内联及原回执关联正确，线程已 archive。原始结果为 NUC 交付目录 `RESUME-NUC-RESULT.json`。旧候选三轮证据继续保留于 [历史 NUC 报告](../../_shots/v602-mcp-closeout-fixes-20261207/nuc-haiku/REPORT.md)。 |
| NUC AGY 原生审批 | 真实执行及两次正常 once 审批 **PASS**；配置保持 `gemini-4-hydrogen/high/default`。自然请求顺序到达，最多 1 条同时 pending，**真实并发审批 BLOCKED**。线程、独立 Relay 和临时 OAuth 已清理。证据为 NUC 交付目录 `agy-final-qa/run-yWUXAE/report.json`、`resume-final-protection.json`。 |
| lihe Grok 原生审批 | 一个有界真实尝试，实际 `grok-4.7/high/default`，两条已知无害 marker 命令各执行一次，真实执行和两次正常 once 审批 **PASS**。原生观察最大同时 pending=1，**真实并发审批 BLOCKED**，不将协议夹具或顺序审批计为并发通过。 [原始报告](../../_shots/v602-mcp-closeout-fixes-20261207/grok-final-qa/run-bnJly3/report.json) · [原生 pending 轨迹](../../_shots/v602-mcp-closeout-fixes-20261207/grok-final-qa/run-bnJly3/native-pending.jsonl) · [清理恢复与有效验收结论](../../_shots/v602-mcp-closeout-fixes-20261207/grok-final-qa/run-bnJly3/cleanup-recovery.json) |
| Fusion 多 Worker 真实编排 | **v602 实机发现 F6/F7，v603首轮边界遗漏已跟进并通过823/0/2新门禁；新工作台正式复验已暂停，未运行或部署。** 使用 Grok4.7 high 主控，以及 Grok4.7 high 和 Devin Opus5.5 medium + Sidekick 两个 Worker；真实并行、review、delivery 和清理尚未合流。rong 本轮 Fusion 已停止且未创建原生任务。 |
| ChatGPT 正式 v3 目录 | lihe / NUC 正式 `POST /mcp tools/list` 均 HTTP 200，实际 API3 的 18 读／17 写与 `describe` 一致，含 `transfer_file/manage_transfer`，已无 `create_task/start_task` 等旧公开动作。**用户刷新现已生效，当前宿主动作枚举为 API3 的18读/17写**，含 transfer_file/manage_transfer，已无 create_task/start_task。后续事件入口缺失须独立判定。 |
| Work webhook、宿主唤醒和续派 | **BLOCKED，HOST_NATIVE_EVENT_ENTRYPOINT_MISSING。** 两端服务器已实际广告events:{}，本会话普通v3目录已刷新；lihe/NUC宿主原生订阅入口仍未提供。本次权限读取确认两端连接均有ra:read、ra:control。事件服务和server.mjs与fded一致，未发现可确认的v3事件回归；缺少宿主授权events/list及事件导入结果，根因仍未证实。现有诊断不提供ChatGPT事件发现的完整证据，不以无日志证明无调用。未新增Work任务、订阅、wakeup、轮询或rong中转；原paused自动化保持。 [历史服务器核查](../../_shots/v602-work-v3-closeout-20261207/SERVER-EVENT-DISCOVERY-20261207.md) · [本次脱敏证据](../../_shots/v602-work-v3-closeout-20261207/handoff-sync-20261207/BOUNDARY-EVIDENCE.json) |
| Windows 实机 | **BLOCKED**，缺授权实测实例；回归继续校验平台边界。本轮未增加 Windows / Android / iOS 实机验证。 |

Grok 的首个准备运行在建立原生任务前因 Unix socket 路径过长退出，属于验收环境问题；后续有界运行的原始报告保留了清理调用遗漏 `window_id=backend` 的错误。确认原生空闲后，已用正确原线程与项目关闭，回执 `edf73b44-9a86-40aa-a310-b9d150751fe3` 为 SUCCEEDED；独立 Relay 与临时凭据清理另有证据。没有重跑原生任务，也没有覆盖原始失败报告或将该脚本契约错误列为产品缺陷。

当前服务端采用 stateless Streamable HTTP，发现信息明确为 `tool_list_changed_notifications=false`；没有已有的 `list_changed` 推送。用户刷新后普通动作定义现已更新，本轮未重新配对、重连账户或要求反复刷新。服务端事件广告已经排除漏注册，原生事件入口的后续断点仍在宿主发现／导入或授权路径，需要实际证据继续定位。

本轮清理按 [CLEANUP.md](../../_shots/v602-mcp-closeout-readiness-20261207/CLEANUP.md) 的精确清单处理独立物理 QA 授权、QA Relay/Hub、artifact gateway/tunnel 及其临时 drop-in；该清单不授权删除正在使用的正式 incoming 源、部署回退、历史 UNKNOWN 或真实事件试验证据。清理实际完成情况由对应回执记录，不以本文状态推定已停止。

沿用任务台账、事件、输出版本、原生历史和传输检查点。舍弃第二套缓存和事件系统、自动生成后无法找回的业务身份、模型分片中转、通用不确定写重试以及旧的隐藏公开别名。

### 历史 `a4f9fa52` 冻结基线（已由最终 `fdedfb45` 替代）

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

这份历史基线补丁以当时正式 v2 源码 `68e1c91a` 为起点，正向与回退补丁通过了当时的只读检查及隔离回退演练。此处指纹和目录数保留历史含义，不能替代最终 `fdedfb45` 发布资产。最终版本已重新生成冻结清单及部署／回退资产，并完成上文三机正式确认。 [历史基线部署清单、补丁与回退说明](../../_shots/v602-mcp-agent-final-20261207/release/) · [最终交付材料](../../_shots/v602-mcp-closeout-fixes-20261207/release-fdedfb45-final/)
