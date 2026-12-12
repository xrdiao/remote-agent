# Feedback 批次 fe5e7301

本批在 lihe `/home/lihe/atest/ra-dev` 开发。运行源码指纹 `bede2d600ab63f7b4a5bdc3b3af1d9376243123336d564b5c15cc443b417205b` 包含同期 dev 改动。本批候选待发布。lihe Relay 实读为 v623。

| 原反馈 | 证据与候选 |
| --- | --- |
| `fe5e7301` | B3 原 work `2213a84c` 的提交和主轮次原生接收已存在，确有 `invalid_peer_invocation` 和 `fusion_collaboration_invalid_message`。沿用上一批的原生 peer 参数修复与回调分阶段诊断。本批增加具体协作消息错误字段和队友查询提示。外部 Hub 以宿主进程访问项目的结果不能证明原生主控的沙箱权限。当前 transport 的权限设置读取返回 unsupported，历史本地只读原因未确认，原工作保持原状态。 |
| `36f4504b` | 线上报告原行为为 `grep_glob_timeout`。当前同路径复核返回通用 `operation_failed`，sysu 正式 Node 的隔离 `*.md` 样例成功。候选让简单后缀匹配绕过逐文件 VM 调用，复杂模式保留预算并在超时返回部分结果、预算状态和缩小范围的只读调用。回归覆盖已有目录、链接、排除与正则预算。 |
| `8052cf79` | 原操作 `02a0ff42` 确认为 `FAILED/fusion_peer_not_authorized`。当前 Work 可分别控制 lihe、rong，但 lihe 的节点出站 `peer_targets` 只包含 sysu。候选把源节点未配置目标委派、只读、控制禁用及连接不可用分开，并提供只读节点状态调用。 |
| `5c244b1a` | 原传输 `49706b14` 已 `CANCELLED`，偏移 0，原错误 `transfer_source_unavailable`，历史回执无源阶段。候选记录打开、读块、校验与接收检查点，保留原偏移和已识别的断线、缺回执等原因。已知节点不可达时不逐档缩小读块。期望 SHA-256 明确属于当前目标版本。断线、已提交偏移、重启与按原 ID 续传通过完整隔离回归。CWM 原工作项复读为 completed，回调注册仍无成功回执，已有关联轮询保留。 |
| `83cac5b3` | 原提交 `c5199c1e` 确认为 `FAILED/native_task_scope_unsupported`。Codex App Server 目前不提供 RA 可验证的逐路径原生隔离。候选在参数说明及拒绝回执中引导检查 `scoped_execution`，保持原拒绝。支持该范围的 Linux OpenCode 入口由自己的适配器提供，未替换用户的 Codex。 |

6 组定向回归共 76 项通过。语法、导入、协议、应用壳、全局符号、架构检查通过。测试记录在 `_shots/feedback-fe5e7301/`。本批未重发原实验、重启服务或改节点授权。
