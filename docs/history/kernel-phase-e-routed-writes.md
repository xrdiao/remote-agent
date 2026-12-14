# 阶段 E 多链路写入与回执收尾

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](../refactor/core-unify.md) 与 [驱动接入](../refactor/adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](../refactor/core-unify.md) 和 [内核契约](../refactor/kernel-contract.md)。

## 调用与写入归属

直连 OAuth 控制端可为 `submit_task`、`approve_task`、`retry_task` 和 `manage_transfer` 调用 `operation_status`，同时提供动作名、原 `client_request_id` 与 `prepare_write`。后者放原写入参数。服务端签发有效期一小时的执行票据 `write_ticket` 和只读票据 `receipt_ticket`。取消任务继续使用已上线的 `issue_cancel_ticket`。目标在实际执行前复核原 OAuth 授权、当前路由授权、工作区、动作、请求 ID 和参数。原直连 OAuth 与 Peer 的工作区根可不同。票据绑定具体项目或传输目的目录，由较窄的一方限定授权。跨根调用使用目标机绝对项目路径。票据按 Bearer 凭据处理。

签名 Peer 与 Hub 透传原请求。目标以原控制者和原请求 ID 在现有请求键表预留一次。Task、Operation、原生派发和容量仍使用现有写者。普通请求仍按各自身份去重。新请求键包含可选的原参数摘要，旧数据可继续按原格式读取。若此前已经占用相同请求键，且旧记录缺少摘要，使用旧查询方式读原回执。

带对应 `recovery_ticket` 的提交在回包不明时可经另一条已授权链路查询。查询按原请求参数和已落盘摘要校验。只有发送前已确认主链路离线时，发起端才能换备用链路发送。网络超时或回包中断时只查原回执，缺少证据则保留 `UNKNOWN`。

传输续传继续以原下载授权、目标上传 ID、断点偏移和 SHA-256 为准。即使续传指令从另一条链路进入，目标也使用原直连调用所用的本机传输入口，继续检查原源端配对、工作区及内容身份。传输取消、续传及重放使用同一条原传输记录。

## 验收记录

- lihe 隔离环境使用 OpenCode 1.18.4 和免费 `opencode/big-pickle`。新建、复用、运行中取消三项通过。签名 Peer 提交与直连 OAuth 重放返回同一任务和操作 ID。三个原生消息 ID 唯一，MCP 与 PWA 终态事件 ID 一致，无缺失。13 个对象稳定对照无差异。正式服务探针前后一致。
- 本机回归覆盖实际 HTTP 回包被截断、签名 Peer 丢回执恢复、已确认未发送时的备用发送、未知时禁重发、HTTPS Hub 丢回执恢复、不同参数冲突、原生审批/重试单发，以及暂停传输按原偏移续传、取消与最终 SHA-256。
- rong 隔离复测约束为 1 核和 512 MiB。Full 链路 23 通过，Lite 链路 19 通过，OpenCode 夹具 26 通过，进程重启 1 通过，Lite 镜像冒烟 1 通过。Stage C 和 E 的真实签名协议双向读写均通过，旧目标拒绝新版票据。将接收端从 E 回退至 C 并使用同一状态目录后，设备身份和原 Operation ID 一致，副作用仍只发生一次。
- ARM64 测试使用 QEMU 7.2.22 和 Node 22.23.5。完成 OAuth 配对、读权限隔离、创建文件、条件更新、短命令及原回执查询。强杀和重启后重新打开读取端口用时 1,673 ms，原操作返回相同 ID，命令只执行一次。进程 VmRSS 取样 337,108 KiB，包含 QEMU。
- 已有客户端回执格式和账号存储继续使用。在没有设备选型和测量数据的情况下，阶段 D 的整机功耗、硬件掉电、MCU 固件和 Rust 换核仍待目标设备验证。QEMU 运行的是 ARM64 Linux 用户态 Node，资源数字含模拟器开销。

原始证据保存在 `_shots/kernel-phase-e-submit/` 与 rong 上 `~/atest/ra-agent-workspace/_shots/ra-stage-d-20261208/phase-e-submit-resume/`。阶段 E 正式记录另见 HANDOFF。
