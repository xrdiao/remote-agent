# RD 自我调整

遇到真实的 RD 缺陷或交互摩擦时，调用 `rd_control` 的 `feedback`，传 `description` 和稳定的 `client_request_id`。在 Hub 上，`list_nodes` 中仅有一个 `feedback_maintainer:true` 时省略 `target` 即可。多个候选会列出可选节点，没有候选时可以保留报告，或直接指定可写节点在当地保存。RD 收集同一身份近期的操作引用、目标及版本信息，反馈正文由提交者自由描述。

返回的 `feedback_id` 与原写回执关联。`next_call_kind=pull_subscription` 表示 `next_call` 只建立供 `pull_events` 读取的订阅，不会唤醒 Work。按原 ID 调用 `operation_status` 也能取回未结反馈的订阅参数。Hub 通过 `pull_events` 返回 `feedback.resolved`，直连 Relay 同时支持既有的拉取与 webhook 订阅。结果保留候选、已解释、同一问题与阻塞状态。候选交付的状态不会替代正式发布。

提交回执和按同一 ID 查询的 `operation_status` 同时给出 `result.processing_state`。提交成功后，`waiting_for_batch` 表示正在凑批，`ready_for_batch` 表示已满足阈值，`waiting_for_current_batch` 表示在等当前维护批结束，`dispatching` 表示已选入批次，`in_maintenance` 表示已绑定维护任务，`resolved` 表示已有处理结果。未配置维护者时返回 `maintainer_unconfigured`，此时只有本机存储回执，不需要轮询或订阅。暂时无法读取处理进度时显示 `accepted`。凑批时的 `batch` 提供当前待处理数、触发条数、最长等待毫秒数，以及该批最早反馈的等待截止时间（Unix 毫秒）。

## 维护任务配置

在承担维护任务的 Relay 现有配置文件 `~/.agent-remote/config.json` 中合并以下字段。使用已经授权的本机配对设备 ID，项目路径必须在该 Relay 的工作区内。可通过 `model`、`effort` 和 `fast` 指定维护任务的模型、推理强度和速度档，提交新会话和续接会话时均使用该配置。Codex 的 Standard 对应 `fast: "default"`。

```json
{
  "selfAdaptation": {
    "deviceId": "<existing local paired device ID>",
    "projectPath": "/home/lihe/atest/ra-dev",
    "app": "codex",
    "model": "gpt-6.2-sol",
    "effort": "high",
    "fast": "default",
    "batchSize": 5,
    "batchMaxWaitMs": 86400000
  }
}
```

Core 在同一事务内写入反馈和事件。待处理反馈达到 5 条，或最早一条已等待 24 小时，即启动一批。两个阈值都可配置。开发期间到达的反馈进入下一批，重启按已保存的提交时间继续计算等待。批次沿原请求键启动普通 RA 开发任务，同一维护者的后续批次续接同一原生会话。开发 Agent 根据运行版本和新增证据决定如何合并反馈。工作区和授权沿用原生任务及发布规则。未配置维护者的直连节点会保留反馈，回执中的 `maintainer_configured` 为 false。配置生效后恢复待处理反馈。

更新 `lib/agent-execution-principles.mjs` 后，运行 `node cli/install-agent-principles.mjs --apply`，同步本机现有的原生全局指令文件。Fusion 通过会话初始化或首轮工作上下文沿用同一原则。

## Work 维护与原会话回传

维护端和反馈人可沿自己的原反馈 ID 用 `operation_status` 查看处理阶段。反馈人也可传 `action: "feedback"` 加原 `client_request_id` 找回回执。`feedback_batch` 为维护主体提供整批操作。外层 `SUCCEEDED` 表示反馈提交成功。Work 批次中，`batch.ready_at` 和 `batch.first_read_at` 是 Unix 毫秒时间戳。`batch.review_after_at` 沿用队列等待阈值，自首次读取或批次就绪起计算。到期时 `batch.review_due=true`，提示核对该批次。首次读取仅是领取证据，告警和改派须通过单独的授权接续。

| `result.processing_state` | 可确认的进展 |
| --- | --- |
| `awaiting_work` | 已生成批次，尚无首次读取记录。旧版运行期间没有记录首次读取的时间。 |
| `work_batch_read` | RA 已处理维护主体的首次批次读取，保留首次读取时间。手动查询也可以产生这条记录，不能据此推断某个 Work 会话仍在执行。 |
| `results_received` | 维护结果已提交，正在逐条写回。 |
| `resolved` | 该条结果已存储，查看 `resolution.disposition` 和 `resolution.summary` 判断交付情况。 |

在承担维护任务的 Relay 配置 `selfAdaptation.workPrincipal`，值为已有控制授权的 Hub OAuth 主体 ID。批次就绪时发布持久事件 `feedback.batch_ready`，维护 Work 用 `rd_control feedback_batch` 读取 `batch_id`，执行该批任务，再按每个原始反馈 ID 提交一次结果。重复提交相同结果会沿原批次收口。

维护会话中断后用 `rd_read get_feedback_batch`，默认 `op=status` 查询批次、首次读取时间、等待队列和到期情况。传 `op=history` 可按 `query` 或 `disposition` 筛选，按 `next_call` 翻页。两种查询都无需请求 ID，不记首次读取，不再发事件。旧写入口仍可查回原回执。确认接手时再执行状态返回的 `next_call`，用 `rd_control feedback_batch` 的 `op=read` 记录领取。`results_received` 表示已收到整批结果，无需重做。

`feedback_maintainer_required` 表示当前身份非指定维护者，普通控制权限不能读取全体报告。`feedback_maintainer_unconfigured` 表示本机未指定 Work 主体。`feedback_workspace_unauthorized` 表示维护设备对项目的授权失效，需核对配置。普通反馈人可用 `operation_status` 查询自己的反馈。

上一批未完成时，后续反馈的 `operation_status` 在 `batch.current_batch` 里显示阻塞批次的进度和时间，`batch.deadline_passed` 表示排队反馈的最早期限已过。首次读取不能证明维护者仍在执行，排队超时也不触发重复派发。

需要提前处理时，使用已配置的 Work 维护主体在固定 Hub 调用 `rd_control feedback_batch`，传 `op: "flush"` 和稳定的 `client_request_id`。有待处理反馈时立即创建一批，并发出正常的 `feedback.batch_ready`。回执返回本批 ID 和条数。已有活动批次时返回该批 ID，空队列时返回 `no_pending_feedback`。常规计数和等待阈值照常生效，调用无需重启 Relay。

在固定 Hub 的原生事件入口登记 `feedback.batch_ready`，选 lihe 和维护项目路径，并将执行方式设置为在专用 Work 会话中运行。Work 维护主控使用 GPT-6.3 Astra；推理强度按任务需要及 Work 当前可用档位选择，不在 RD 事件配置中硬编码服务档。Codex 原生维护执行仍使用独立配置中的 GPT-6.2-Sol、High、Standard。MCP 订阅支持在当前会话运行，Work 模型和推理设置由 Work 宿主选择。批次事件只携带路由信息，实际反馈内容由已授权的维护 Work 读取。

已配置维护者的 Hub 回执中，`feedback_subscription` 是可直接执行的 `rd_control` 调用，`target` 与 `action`、`params` 同层，随后用 `pull_events` 拉取。`host_subscription` 单独给支持 `subscribe_to_events` 的宿主，按宿主格式在原会话订阅 `feedback.resolved`。固定 Hub 的 OAuth 主体标识与 Work 会话标识分开。同一 OAuth 下的多个会话通过各自的原生订阅接收结果。普通工具拉取仍可按原反馈 ID 收到相同结果。

## Chat 与 Work 的事件能力边界

OpenAI 原生 MCP Events 当前仅支持 ChatGPT 网页端 Work、桌面端 Cloud Work 和 Dots，不支持普通 Chat。参见 [OpenAI MCP Events 官方文档](https://developers.openai.com/plugins/build/mcp-events)（2026-12-13 核对）。普通 Chat 可通过 `update_event_subscription` / `pull_events` 主动读取 RA 事件，或用条件等待获取结果，但不能依赖外部事件自动唤醒原 Chat 会话。RA 无法单方面解除宿主限制。普通 Chat 缺少原生事件订阅入口或不能被回调唤醒，属于平台能力边界，不应提交为 RA 缺陷；已有此类误报应撤回或以已解释结案。Work / Dots 已支持的事件订阅、Webhook 投递及唤醒原会话发生实际异常时，仍按真实 RA 缺陷排查并提交反馈。不得将两类情况混同。

## 验收

让新开的 Work 会话执行普通 RA 任务。任务说明只给业务目标。遇到真实摩擦时，核对工具发现、原请求键、反馈 ID、开发任务与原生会话 ID、候选验证及结果事件。保留没有反馈的正常任务记录。隔离的真实原生测试可验证自动调整和续接，正式 Work 的自然发现需要 Work 实际连接候选 MCP。
