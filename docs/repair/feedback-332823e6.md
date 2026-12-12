# Feedback 批次 332823e6

lihe 的正式 Relay 和 sysu 的固定 Hub 运行 v621，正式提交 `85abdafb`，固定 Work MCP 指纹前缀 `588df32d12f5`。本批新增候选在 dev，运行源码指纹 `6ffbb579dd03bd5ef3b7d7f90c422d0ca2f3491d02b41d0ea750d856fa00db4c`，尚未发布。

| 原反馈 | 处理及证据 |
| --- | --- |
| `332823e6` | v621 已上线 `feedback_batch(op=status)`。固定 Hub 实读返回原批次、当前阶段、等待时长、后续队列期限和沿原 ID 接手的调用。隔离回归覆盖读取中断、协调器重启、后批超期和原 ID 结案后接续。 |
| `a724c08b` | v621 已上线两种观察方式的标识。按反馈原回执查回，在 `work_subscription` 中带原生 Work 订阅参数，`next_call_kind=pull_subscription` 标注拉取订阅。 |
| `bb595404` | dev 给现有 `get_host_resources` 增加 `dispatch_activity`。分别汇总普通任务或席位、Fusion 主控和 Worker，标明本机范围、快照时间以及不完整性。缓存账本的陈旧占位单独标作待核实，不能用于直接结清。沿用既有派发数据和 Fusion 活动投影。 |
| `d4e80256` | v621 完成按原持久队列记录结清，任务 CANCELLED，`native_queued=false`，`occupancy_release.reason=native_queue_cancelled`。原发送操作 ACKNOWLEDGED。正式部署证据见 [v621 版本记录](v621-state-feedback.md)。直连占位复读为空。 |
| `0d20d66c` | 原提交回执排队成功，主控尝试 `b6260d22-16f3-4cf8-94fe-22b71031735b` 的原生提交状态为 `not_submitted`。在排队回执后约 3 秒出现复核失败，符合旧版等待期限，旧日志只有统一拒绝码，无法区分 Hub 未答复或明确拒绝。dev 记录无回执、连接变化、拒绝和策略版本变化等情况，同一工作项仍被对应未提交尝试阻塞时提供恢复提示，沿用真实授权。正式入口复读显示同一工作项已有后续尝试 `5e9a7b49-7696-46f7-96d2-bfec3b1c30d2` 被原生端接收。本批未替用户重发。 |

使用 v621 匹配 Rust Core 运行 Host Resources、Fusion Attention、Hub Agent Routing、Self Adaptation Batch、MCP Final Contract 和 Queue Cancelled Occupancy，合计 51 项通过、0 失败。六类静态检查通过。证据在 `_shots/feedback-332823e6/`，匹配内核测试输出为 `*-matched.log`。
