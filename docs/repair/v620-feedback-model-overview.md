# v620 Feedback 批次 c2597a3a

候选位于 lihe `/home/lihe/atest/ra-dev`。运行源码指纹 `78859f76cbf88200864480c9efe957bfae59aeceb15dd930b3793ff5ce23ef6a`。固定 Work Hub 在线版本为 v619，指纹前缀 `26f37e1c26f6`。

| 原反馈 | 候选行为和验证 |
| --- | --- |
| `c2597a3a` | `list_app_capabilities` 保留 `include_models`，增加可选的 `settings_check={model,effort,fast}`。可配合 `app=codex` 及可选的 `project_path` 使用。返回原生可提交值，按实际证据返回 `available`、`unavailable`、`unobserved` 或 `unsupported`。lihe 原生目录实测有 8 个模型，`gpt-6.3-astra` 缺失，`gpt-6.2-sol / high / Standard` 可用，速度值为 `default`。 |
| `9a94dbca` | 复用同一原生配置校验。显式既有 Codex 会话在提交检查点之前核对原生选项。确定不可用时以 `native_setting_not_available` 及候选值返回。原操作 `680101d2-4827-4d55-9d3e-346222cadd82` 查回仍为 UNKNOWN，历史保留。 |
| `f807ddac` | `read_session` 的 `limit` 和 `before` 适用于 `view=history`。`invalid_view` 直接指出冲突的分页字段，`next_call` 保留会话地址和视图，移除冲突字段。 |
| `f1145551` | 概览确认已读与可见的目标会话及原运行绑定。只读访问沿用摘要。Chrome 复测中失败项仍为 `err`，没有进入会话。 |
| `206f600e` | 工作台、侧栏和角标共用 Fusion 摘要与实时快照，侧栏响应重命名，电脑范围同步。目录按电脑、宿主和路径聚合，原生会话目标保持独立。Chrome 隔离场景 4 台电脑 23 会话的无变化轮询从 5 次 DOM 提交、115 条会话遍历降为 0 次提交、0 条遍历。聊天页同一轮次读取与提交均为 0。 |

MCP Closeout、MCP Final Contract、Overview Status、Hub Agent Routing 合计 65/0。语法、引用、协议、应用壳、全局符号与架构检查通过。Chrome A/B 隔离证据及真实原生只读预检位于 `_shots/feedback-c2597a3a/`。PWA 此轮证据来自隔离 Chrome，正式发布状态为待发布。
