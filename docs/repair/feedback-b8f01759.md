# Feedback 批次 b8f01759

lihe dev 运行源码指纹 `532f621360bd32bf5fe3c053b7f3c75d2eccfef971d10c2fc62e8967cdd2e8fa`。定向回归 86 项通过，覆盖 Hub 路由 19 项、MCP 契约 16 项、Hub 回执及 Mailbox 21 项、文件传输 30 项。六项静态检查通过。证据在 `_shots/feedback-b8f01759/`。候选留在 dev，正式 v624 继续服务。

| 原反馈 | 核实和候选行为 |
| --- | --- |
| `b8f01759` | 原传输 `79a74691-1595-45e3-96cc-06eb0db15c54` 为 FAILED，34,513,811 字节，`source_block` 的 offset 为 0。旧回执没有拒绝方或权限原因。正式代码在预检检查签名主体的 source read 和 destination control。隔离 HTTPS Hub 和双 Relay 验证接收节点关闭出站互控后，签名主体仍可完成传输、校验摘要和按原键恢复。候选回执区分签名调用与本地拉取的授权诊断。沿现有授权可使用来源节点的 Fusion push，依赖已批准的工作项及目的节点写入范围。原研究归档未重传。 |
| `21b31515` | Rust 台账按 Hub 主体和原操作归属过滤。正式 Hub 在当前主体下可以读到 32 条，其他主体的 0 条属于自己的查询范围。候选将 Hub 标为 `scope=caller_only`，直连 Relay 标为 `scope=paired_device`。计数和 complete 对应该范围。 |
| `a28d8b14`、`f471f23a` | 省略 target 的 `list_app_capabilities` 可向授权节点查询，逐节点返回能力、离线和故障状态。项目、原生模型、设置、会话及详情仍须指定目标。集群 `list_tasks` 的 capacity 简化到 app、ready、limit 和 remaining_slots，未确认可用时余量为 null。ready 依据有时效的 Hub 观察；安装细节查目标能力。 |
| `c96d35b9` | `list_files` 在整目录按名称排序，受限内存保留分页窗口。用相同 path 传回 `next_cursor`，Linux 公共入口通过多页无重复读回。Windows 采用同一排序与游标语义，Windows 实机验证待做。 |
| `d42da387`、`b540dac0` | Mailbox 和频道缺少身份时说明如何注册，并提供只读 describe 调用。首次注册明确缺失字段。注册和目录结果标注 `identity_source=self_declared`。原节点访问和消息授权保持，独立 external 身份尚未实现。 |
