# RA v602 综合体验修复与候选验收

候选工作树 `/home/lihe/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`。正式基线 `68e1c91a5e8ed688068f23a5ac2620784e9767e1`。候选实现 `3c906e021cd65c74dbeb46a2f6b93556d562fff0`。PWA 继续使用 v602，RA Action API 维持 v2，动作目录指纹按当前契约重新计算。

## 反馈处理

| 反馈 | 根因与修改 | 验收 |
| --- | --- | --- |
| Claude 与 ChatGPT 的默认任务结果过大 | 界面原来复用任务详情投影。拆为列表摘要、单任务状态、操作回执和完整证据。默认 10 条，保留筛选、游标和组合容量。默认移除原生身份和长异常，详情可取回。 | 同等 10 条记录的完整 HTTP 响应下降 48.9%。默认 60→10 条的额外收益单列。WAITING 和审批 ID 保留，过期游标提示重新分页。 |
| 历史 UNKNOWN 被当成活动任务 | 索引按台账阶段计数。`active` 为 `executing + waiting`，native queue、派发等待、未启动、派发中、UNKNOWN、终态另计。`counts` 在过滤后、分页前计算。 | 237 条混合台账夹具中，12 条 UNKNOWN 独立计数，实际列表 active 为 2；异常、权限和任务输出可进一步读取。 |
| 陈旧 UNKNOWN 造成反复核查 | 基于已有原生身份、边界和已知失效原因给出 `recovery`。只有可关联原生证据时推荐对账。已归档或绑定失效保留原状态，陈旧程度只供判断。 | 90 天夹具回读仍为原 UNKNOWN，报告保留证据，不推荐徒劳的 reconcile。原 ID 恢复、原生迟到回执与载荷隔离回归覆盖。 |
| 软件显示不可用但缺原因，空席和就绪混淆 | `list_agents` 删除旧的独立桌面就绪拼接，和主机、跨机发现复用 Driver 能力。提供运行时、提交能力、操作所处 transport、可观测 CLI 和登录线索。主机 `dispatchable` 同时查看运行能力和席位。 | SDK 夹具覆盖不可用软件与可用席位并存，局部 transport 的限制保留。可执行文件、账户或运行时取证不足时报告未知。 |
| 通用 params 导致额外 describe | 双工具摘要直接列出高频必需字段。验证失败附固定示例或恢复指引，响应沿单份 MCP text，绝对项目路径和相对文件路径各按授权入口解释。 | 同一受控发现流程 7→4 次调用，describe 3→0。使用真实 SDK 检查 `isError`、字段和示例；ChatGPT 对候选错误的二次包装未实测。 |
| Claude 指定模型一律跳过复用，默认和实际模型无法区分 | Driver 改为核对原生目录、空闲与归属、最近的原生用户和助手帧、已有 SDK 终态回执、实际模型及提交 effort。支持经现行原生目录确认的别名，旧记录证据不足时保持安全选择。实际模型、助手帧 UUID、SDK 收到的设置和会话默认选择进入原模型证据。 | Claude 40 项离线夹具通过。涵盖 Haiku 5.5 同元组复用及 effort 不同拒绝复用。NUC 上轮真实 Haiku 5.5 转录作为模型来源对照。lihe 当前无已登录 Claude，候选真实 Haiku 二次派发 BLOCKED。 |
| Git 子目录订阅回放旧任务 | 项目查询与订阅公开有效 `scope`。复用现有工作区解析增加 `project_match:"directory"`，并提供 `replay:"from_now"` 的持久首次边界。原任务授权和 Git worktree 识别保持。 | 精确目录与 Git 范围结果不同。过往事件、同仓兄弟目录、续订及重启按原事件身份验证。 |
| 短命令外层成功但 exit_code 非零 | 外层继续表示 RA 操作，增加 `result.process_state` 表示子进程结果。原生任务完成与业务判断依然独立。 | 真实隔离命令退出 7，外层 SUCCEEDED、进程 failed。同一请求和恢复回执保持原 operation ID 和退出码。 |
| 已归档会话误报找不到 | Codex 归档仍从普通目录隐藏。只对已由原生确认归档的精确线程，可以在作用域授权后通过 App Server 读历史。Claude 使用 SDK 的 allowArchived 读取能力。 | 真实 Codex 归档后原历史回读通过。授权拒绝仍在实际历史读取之前生效。其他 transport 取决于原生历史能力，可查原任务台账输出。 |

Grok ACP、Devin ACP、Antigravity ACP 使用共享元组判断，Codex 和 OpenCode 各自使用原生可验证设置。未发现与 Claude 相同的任意显式模型一律跳过机制。新增模型证据留在已有 Driver 回执和任务台账，未建平行缓存。

## 多机、Fusion 和 Work

| 范围 | 候选结果与实际前置 |
| --- | --- |
| Direct Relay、Hub 和 Peer | 隔离 HTTPS Hub、签名 Peer 的原任务回执、同 ID 恢复、目标归属拒绝和权限检查回归通过。原正式三条 Direct Relay 与 lihe→sysu 签名查询沿用上一轮证据。真实 Hub 需当前 Hub 身份能看见目标并通过目标授权。真实 Peer 文件、任务及物理断线恢复仍缺独立 QA 工作区授权。跨机 Fusion 还依赖受支持的远端 OpenCode provider。 |
| Fusion | 查到 v601 的真实原生工具探针。v600 的根因为受保护 Codex 与 Relay 的网络命名空间隔离，HTTP loopback 握手失败。现行版本已使用私有 Unix socket 的 stdio 通道。当前 Codex CLI 生成的 schema 仍接受 `mcpServerStatus/list` 的 `threadId` 与 `serverName`。保留现有代码，Fusion Provider/共享容量及原生回执回归通过。真实多 Worker 的自主分解、依赖、停复与去重仍需已配对独立 QA 工作台。 |
| Work | 候选通过真实 SDK 的 `events/list`，保留原生 `events/subscribe`、挑战、签名和投递机制。隔离回归验证这些契约，真实 Codex 再次证明 RA 自动生成原生完成事件。历史 rong v557 的取消和提问报告同时有 HTTP 回执与 Work run，取消 run 为 `a608d210-edac-8329-a520-891c89fa959d`。当前三个目标连接的 Work 工具面仍缺平台原生订阅工具，而 rong 工具面公开该入口。现有证据把阻塞定位在 Relay 事件 API 之后的连接器或宿主授权层，接入控制面未开放给本轮，具体配置项未核实。真实 webhook 投递、宿主唤醒、自动续派仍 BLOCKED。 |

Fusion 历史记录见 [v601 公共交互](public-interactions-v601.md)。Work 历史源为 rong `_shots/rong-v557-cancel-question-f06-20261130/RESULT.md`，SHA-256 `a88da6d756e520e32f281a2d895959a9984e146056042f63e7a2a4a10dbc13a0`。当前阶段保留原有验收入口，未扩大 Hub、Peer、配对或 Work 订阅授权。

## 实际报文与调用成本

固定 237 条合成台账与等效配对权限。真实 MCP SDK 在两个隔离 HTTP 服务上发起相同请求。下表为 **完整 JSON-RPC HTTP 响应体 UTF-8 字节**，不含 HTTP headers。

| 查询 | 请求字节 | 基线响应 | 候选响应 |
| --- | ---: | ---: | ---: |
| `list_tasks` 无 params | 110 | 55,603（60 条） | 5,656（10 条） |
| `list_tasks(limit:10)` | 132 | 11,063 | 5,656 |
| `list_tasks(limit:10,detail:true)` | 146 | 15,302 | 16,352 |
| `list_tasks(detail:true)` | 135 | 78,457（60 条） | 16,352（10 条） |
| `get_task` 长异常默认读取 | 168 | 5,064 | 542 |
| `get_task(detail:true)` 同一条 | 182 | 5,328 | 5,328 |
| `get_host_resources` 默认／详情 | 118／143 | 1,486／1,942 | 3,695／4,151 |
| `list_app_capabilities` 默认／详情 | 122／147 | 2,509／61,424 | 3,849／62,764 |
| `read_task_output` | 177 | 475 | 459 |
| `run_command`／原请求 `operation_status` | 200／185 | 528／528 | 541／541 |
| 错字段 `get_task` | 164 | 214 | 291 |
| 工具目录 `tools/list` | SDK 默认 | 2,835 | 2,924 |

资源响应增加的是不可用软件、transport 理由与可派发状态。等量任务详情增加的是计数和恢复信息。默认列表的等量解码业务对象由 10,100 B 降至 5,045 B。脚本化流程从工具广告自行判定是否需要 describe，完成读取状态、读取输出、执行命令和找回原回执，共 7→4 次工具调用，HTTP 请求体 1,166→735 B、响应体 9,703→2,094 B。这是受控 SDK 测量，未测模型注入 token 或自主 Agent 单次策略。

代表性状态为 `matched=237`、`active=2`、`counts.unknown=12`。原操作回执可同时表达 `state=SUCCEEDED`、`result.process_state=failed`、`result.exit_code=7`。当前 Work 仍缺目标平台推送入口，回执的 HTTP 指标与唤醒证据分别记录。

## 原生证据、检查与身份

- 冻结候选的真实 Codex App Server 25 项通过。原生设置 GPT-6.2-Sol、low、Standard。两个 task 自动复用线程 `01a24bd2-aa7b-75d2-9984-f6b4d619f781`，原生 turn 各自独立，每个任务的完成事件均早于对该任务的首次显式 `get_task`。
- 首个 task `8d6f1419-5355-4238-aa4b-e3d48170e1f5`，operation `9ce7a713-0b1e-4eb3-96fe-c61a9e7ad058`，turn `01a24bd2-ab5c-7310-8ac4-8c2105292d6a`，event `evt_ebe840d654103b7e248d3cf5968f88f7c63223cfc8054f3e26282b569c196d83`。
- 第二个 task `c3b8c454-0a23-416e-bbbd-a2ac61bc9a51`，operation `6216c1f2-c1da-4638-8213-bc2eeff6a7b7`，turn `01a24bd2-cd9f-7be2-b44e-e078c4a290fe`，event `evt_c5fc2beacf5488d22711e6fd70fc192a00694c3ba6ef0dbb8df9c9fb5fbcb1e0`。完成后已显式归档和回读，隔离 Relay、订阅、套接字释放。
- 静态 syntax、imports、page-exports、protocol、app-shell、arch 全过。架构门禁 5／35／24。全量离线回归 764 PASS、0 FAIL、2 个既有 SKIP。
- 产品指纹 `64f96f5f82a0ca97220b31e7720c131a3c1f29f1e73d55aa21f4f448624e9652`。QA 脚本指纹 `29041563d1c9489cbbf5f9a83659350ae5ec6bb02f48bfa06f72cb95253dd6be`。回归套件指纹 `266d4e5760401dd2cbcdcff33b9bf7e11e1e17eea8f6c19e93cda685a75d4d09`。

[SDK 基线原件](../../_shots/v602-experience-20261206/sdk-frozen-baseline.json) · [SDK 候选原件](../../_shots/v602-experience-20261206/sdk-frozen-candidate.json) · [真实原生结果](../../_shots/v602-experience-20261206/native/run-0uiHIr/result.json) · [原生及 HTTP 取证](../../_shots/v602-experience-20261206/native/run-0uiHIr/raw.jsonl) · [Claude 定向夹具](../../_shots/v602-experience-20261206/claude-targeted.tap) · [最终静态](../../_shots/v602-experience-20261206/static-final.log) · [最终回归](../../_shots/v602-experience-20261206/regression-final.log)。

本轮开发和测试在候选工作树与专用 QA 范围内收口。正式服务 PID 2943146、重启计数 0，未切版、未同步其他电脑、未 push。没有删除任务记录或历史 UNKNOWN。
