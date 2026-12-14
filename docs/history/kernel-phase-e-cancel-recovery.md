# 阶段 E · 跨链路取消与执行恢复

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](../refactor/core-unify.md) 与 [驱动接入](../refactor/adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](../refactor/core-unify.md) 和 [内核契约](../refactor/kernel-contract.md)。

基于 `refactor/kernel-phase-e@59786358`。本批将同一笔取消操作延伸到已授权的备用链路。目标 Relay 核对原 OAuth 授权、目标机、工作区、Task 和取消请求 ID，使用原身份进入现有取消路径。Ledger 写入及原生调用仍由原 Task 所有者处理。

## 调用方法

在目标机的直连 OAuth 控制连接上，用 `ra_read` 为已拥有的 Task 预领票据，`client_request_id` 填这一次取消的请求 ID。

```json
{
  "action": "operation_status",
  "params": {
    "action": "cancel_task",
    "task_id": "<原 Task ID>",
    "client_request_id": "cancel-task-once-001",
    "issue_cancel_ticket": true
  }
}
```

返回的 `cancel_ticket` 和 `receipt_ticket` 分别用于执行和查询，有效期均为一小时。签名直连 Peer、经 Hub 的 Peer、Hub MCP 都沿用已有的目标访问授权。经备用路径取消时，在 `ra_control` 使用原 Task 和同一个请求 ID。

```json
{
  "action": "cancel_task",
  "computer_id": "<票据中的 computer_id>",
  "params": {
    "task_id": "<原 Task ID>",
    "client_request_id": "cancel-task-once-001",
    "cancel_ticket": "<执行票据>"
  }
}
```

查询或连接失败后的回读使用随票据签发的 `receipt_ticket`，调用 [跨链路回执恢复](kernel-phase-e-receipt-recovery.md) 所述的 `operation_status`。可先从直连取消，换路后继续查询或显式重放同一取消请求。也可先在备用链路执行，再从直连用原请求 ID 读回。自动选路仅处理查询。Linux Lite 通过能力目录提供主机操作回执，Task 取消由完整配置提供。

## 绑定和恢复

- 执行票据限定一个 Task 和一次取消请求。目标在执行前校验两条链路的授权和原工作区，验证原生对象后再次校验授权。票据篡改、原配对授权撤回或备用链路缺少控制授权时，取消被拒绝。
- 同一取消请求经不同路线汇合到目标机原请求绑定和原 `operation_id`。排队状态可以直接取消。运行中的 Task 仍按既有 Driver 契约校验原生会话和轮次，先持久化取消意图，再请求取消。
- Relay 在提交原生取消后、拿到回包前退出时，启动恢复沿已持久化的 Task 和取消 ID 观察原生证据。有精确终态时回读关联终态，并保留原回执状态。证据不足时保留 `UNKNOWN`。已持久化的原生中断由恢复流程查询，避免重复发送。

## 验收范围

跨路测试使用真实本地 HTTP、签名 Peer 和 TLS Hub，覆盖初次取消从备用链路到达、直连取消回包丢失后跨路查回、原请求稳定重试、错误 Task 或请求 ID、只读访问及撤销授权。运行中取消通过 OpenCode 驱动的隔离接口夹具核对一次 `/abort` 和精确原生终态。强杀使用真实子进程，原生回包和状态由夹具提供。

冻结补丁 SHA-256 `b6ce7e7e4c5b012e8056b0cb674f515c9a47b41dad1365079bcd1ba7a14f9325`。产品内容 SHA-256 `4c41ba2e6360c0e66c6b4494c38bc21755eb508ca47a036e714e1e855f0586f0`。

## rong 验收

2026-12-08（UTC+8），在 1 核、512 MiB 的隔离容器完成最终候选验证。

| 用例 | 通过 | 失败 |
| --- | ---: | ---: |
| 完整配置的签名 Peer、Hub、丢包和传输专项 | 19 | 0 |
| Linux Lite 的配对与传输专项 | 17 | 0 |
| OpenCode 驱动接口夹具 | 25 | 0 |
| Relay 强杀与启动恢复 | 1 | 0 |
| Linux Lite 打包镜像 OAuth 与主机操作冒烟 | 1 | 0 |

直连回包丢失后，Hub 查询和重放得到相同的取消操作。经备用链路发起取消后，直连重放也使用同一个操作。运行中的 OpenCode 夹具核对一次原生 `/abort`，随后用已保存的同轮终态查回原取消操作。强杀测试在夹具收到中断但尚未返回时结束 Relay，启动对账后原生中断记录仍只有一次。另一项夹具证实，授权在预检后撤销时没有发出中断。

Claude 兼容性回归暴露了普通取消回执的历史语义要求。普通查询保留原超时回执；票据查询可同时提供原回执与已确认的同任务终态。修复后 Claude 专项 42 项通过。

原始日志在候选树 `_shots/kernel-phase-e-cancel/`，rong 验收日志以 `rong-` 开头。

完整仓库回归 873 项通过，0 失败。syntax、imports、page-exports、protocol、app-shell、arch 静态检查全通过。
