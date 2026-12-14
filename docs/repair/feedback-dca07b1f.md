# Feedback 批次 dca07b1f

lihe dev 基线 `d0596c67`，核验时服务源码快照 `16feedbd3c98b4dec143fc77bddb9d7e811ecf9e94cfa928de45b3c9e381a968`。正式仍为 v625。本批在现有共享 dev 上只改 Feedback 维护历史查询，PWA 的现有改动保留。

## PWA 停止、撤回与拒绝

实读六软件验收总结及 lihe 隔离浏览器 `_shots/rd-ux/pwa` 的 `liq.json`、`stop.json`、`ocask.json`、`finalcontrol.json`。源报告记录六款允许/拒绝及卡片清除。队列项消失、停止时弹出的状态、模型选择面板和原生任务终态各自核实。

- Codex 撤回后的 UNKNOWN 和 Devin 在确认原生队列前的 FAILED 保留原结论。Grok 发送早期返回 `native_session_claimed`；Claude 当时未匹配到活动轮次。原运行任务按原路径结束。
- OpenCode 隔离样本存在中止和拒绝的原生证据，可见浏览器摘要缺少完整任务、控制回执、原生轮次及请求绑定证据，暂未据此改写 Core 终态。现有驱动测试 8 项通过。Devin Adaptive 的首次回读问题仍待精确原生复验。
- 用当前源码重新构建 Core 后，撤回席位回归通过，覆盖 Claude / AGY 的已确认撤回和异项目负例。此前使用旧开发二进制的首轮断言失败已排除。历史异常仍需原隔离环境或新一轮同路径实机验收。本批没有再派发原生任务。

## Feedback 历史查询

维护主体可用 `feedback_batch(op=history)` 查询现有 Core 账本。支持 `query`（ID、正文、来源指纹、结论、动作及关联回执）、`disposition`、`limit` 和 `cursor`。结果给出分页摘要、分类计数及已结案样本的耗时中位数、均值和最大值。翻页复用筛选条件，换新查询键并传 `next_cursor`。统计覆盖当前保留记录，来源指纹表示反馈发生的运行版本。候选是否正式上线仍按发布记录核实。

现有 `flush` 可提前通知已登记 Work，活动批次可沿原 ID 查状态及读取，`review_due` 已有提示。dev 的派发代码已使用独立 worktree 和合入回执；本批复用了只读历史与批次回执，未新建工作树派发、触发提前出批或启用自动改派。自动关联候选和正式发布仍待实现。

当前 Core 的 26 项定向回归通过，包括 MCP 契约 16、Hub Feedback 事件 1、OpenCode 8、队列撤回 1。语法、导入、协议、Core 边界检查通过。证据位于 `_shots/feedback-dca07b1f/`。
