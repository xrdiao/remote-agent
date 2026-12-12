# Feedback 批次 c09e20e2

本批在 lihe `/home/lihe/atest/ra-dev` 开发。包含同期改动的运行源码指纹为 `4851cc714107586e718a146bfee0b42ced363be248ad6b1137e69233da1049a3`。lihe Relay 实读为 v623，固定 Hub 原反馈指纹为 `588df32d12f5`。本批候选待发布。

| 原反馈 | 核实、修复与剩余边界 |
| --- | --- |
| `c09e20e2`、`06ba3f85` | B1、B2 的原主控回执含 `invalid_peer_invocation`，同时 Worker 授权格式被拒。候选明确原生 `peer.arguments` 只有 `action`、`target`、`params`，动作输入进入 `params`，失败分别指出字段并记入审计。路径限定只适用于只读输入。写请求用 `{access:"write"}` 并沿用工作项及节点授权。B1、B2 当前工作项已完成，当时受拒的调用保留。 |
| `66dc01d2` | 原操作 `2e81bd20-db73-46c2-9dac-0cb754d4dbc7` 为 `FAILED/operation_failed`。按原创建请求找到工作台 `1aeb81d5-72f8-41ea-b94d-67df60549bb8`，复查时已复用并含两个工作项。候选在创建前校验批任务的 `peerGrants`。若后续失败时工作台已存在，回执与原 ID 查回会携带已确认的 `run_id` 和只读 `fusion_status` 调用。 |
| `5db3bc63` | 原操作 `45994e44-6602-4b50-84d3-9e7f068d8290` 返回 `invalid_command`，线上简版 `describe` 确实缺少已有的 8192 字符上限。候选显示 `fields.command.maxLength`，错误提供先写脚本再用短命令调用的提示。 |
| `fc7e676b` | 旧 B3 运行保持绑定 `gpt-6.2-sol`，原生端拒绝。同一原生会话实读当前选中 `gpt-6-luna`，目录还列 `gpt-5.6-luna`。候选对已绑定且原生目录确证不可用的模型在排队前报告错误和候选。绑定冲突返回配置值、请求值及原生设置读取。另明确 `fusion_update(op=stop)` 支持 `work_id`，`text` 只用于回答。B3 的 peer 调用问题并入前述修复。回调验证候选可分别返回目标访问、工作项核对及 webhook 挑战阶段。宿主历史报错无阶段细节，原 B3 回调未确认恢复。正在运行的实验与现有轮询保留。 |

定向回归 58 项通过，包含原生 peer 格式、权限不扩张、批前校验、原拒绝回执复读、绑定模型冲突、停止参数和 Fusion 事件访问。语法、导入、协议、应用壳、全局符号和架构检查通过。结果在 `_shots/feedback-c09e20e2/`。未改动原工作项、正式服务或既有订阅。
