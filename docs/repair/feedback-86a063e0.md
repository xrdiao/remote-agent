# Feedback 批次 86a063e0

开发目录为 lihe `/home/lihe/atest/ra-dev`。运行源码指纹 `425c2a3f6625e88e92a84b180edccab1af96b87c97d8b417c246a1b9c94d3aff`，包含既有 Feedback 候选与本批增量。本批新增候选未发布。lihe Relay 复核为 v623，固定 Work Hub 的此前正式发布记录为 v621。rong 已运行授权发布的 v623 压缩运行包修正版。

| 原反馈 | 核实和处理 |
| --- | --- |
| `86a063e0` | R04 原尝试 `b6260d22-16f3-4cf8-94fe-22b71031735b` 是 `failed/not_submitted`。旧恢复逻辑把仅含失败的状态压成 waiting 并清空原因。候选从工作项关联尝试恢复明确拒绝原因，精确查询在旧快照上也显示 blocked。后续关联尝试会取代旧阻塞。本轮真实读取原工作项已 completed，保留旧拒绝记录。 |
| `18108f87` | 直连读取原操作 `35f036a0-3558-479d-bdd0-5c1479690bc0` 为 UNKNOWN，日记显示 `native_turn_changed`。原 `when=now` 走 steer，空的新线程没有可追加轮次。候选对核验归属及未进入活跃轮次的新会话走启动，保留既有线程的追加语义。确定在提交前拒绝时，Rust 校验原操作、尝试、线程与传输后记录 FAILED 及明确错误。速度别名继续用现有原生值解析。历史回执不改写。 |
| `74f9619b`、`75d8aff5` | 合并处理。rong 初始压缩包中的 Fusion stdio 子进程入口只剩注释占位。当前 `v623-cfc11c4d-runtime-fusion-fixed` 入口引入 runtime-loader 后加载打包模块，原生目录确认仍保留。真实隔离 run `7ebd02d9-6d19-4ca0-bf26-d3550a7f80ac` 的主 Agent 与 Worker 通过原 sysu 授权完成验证，独立 Hub 回执 `8e2a45b7-3fb0-490d-8ed6-b1aca2a97d2f` 和 `bc7aebd4-dc10-49bb-bebd-e7892b7fe008` 均 SUCCEEDED 且退出码 0。dev 补充工具目录未确认时的安装及回查提示。 |
| `3562eec1` | 工作项 `e549f184-0166-44fb-9829-eae852961c1d` 的持久记录含 lihe write，Hub 当前节点策略也允许 rong 控制 lihe。确认一条失败来自同一电脑 ID 的 Worker 授权参数格式错误，其余历史拒绝只留通用错误。候选将具体工作项的授予范围、授权复核失败、目标不可用、超出工作项范围及格式错误分别展示。该工作项的 Worker 运行未验证，权限未扩大。 |

候选语法、引用、协议、页面壳、全局符号与架构检查通过。6 组 Node 定向回归共 63 项通过，另有 1 项使用新构建 Rust Core 的提交前拒绝回归。证据在 `_shots/feedback-86a063e0/`。本批未重发原实验或切换服务。
