# 阶段 E · 跨链路回执恢复

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](../refactor/core-unify.md) 与 [驱动接入](../refactor/adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](../refactor/core-unify.md) 和 [内核契约](../refactor/kernel-contract.md)。

本批从 `refactor/kernel-phase-d@c2615d43` 切出 `refactor/kernel-phase-e`。直连 OAuth 已执行但回包丢失时，调用方可换签名直连 Peer、经 Hub 的 Peer 或 Hub MCP，按凭证查目标机原始回执。

## 调用顺序

1. 在目标机的**直连 OAuth**连接上，确定原动作和 `client_request_id`，用 `ra_read` 先领取回执票据。
2. 按原方式发出 `ra_control`，继续用同一个 `client_request_id`。
3. 回包丢失后，在已授权的备用链路调用 `ra_read` 的 `operation_status`，传原 `receipt_ticket`。Hub MCP 与 Peer 转发还需要指定票据返回的目标 `computer_id`。

领取票据的 `ra_read` 参数示例。

```json
{
  "action": "operation_status",
  "params": {
    "action": "run_command",
    "client_request_id": "check-workspace-once-001",
    "issue_receipt_ticket": true
  }
}
```

备用链路的 `ra_read` 参数示例。

```json
{
  "action": "operation_status",
  "computer_id": "<票据中的 computer_id>",
  "params": {
    "receipt_ticket": "<原票据>"
  }
}
```

票据由目标机签发，有效期一小时，绑定签发目标、OAuth 客户端、配对设备、工作区、动作和请求 ID。查回执时仍校验原授权和备用链路授权。票据只授予对应回执的读取能力。撤销原授权、票据被篡改或备用工作区范围不同时，返回 `operation_not_found`。原始记录缺少足够证据时返回 `UNKNOWN`。

Peer 转发在 Hub 首选链路出现传输失败且存在已配对直连 Peer 时，会尝试用直连查同一张票据。明确的权限拒绝和已有原操作回执沿原结果返回。原写入、普通回执查找和幂等账本继续使用现有身份。票据存储只新增目标机的密钥文件，操作记录仍只有一份。

## 验收方法

- 在 rong 的隔离环境，代理观察到目标机的成功回执后直接断开客户端 TCP，客户端看到 `ECONNRESET`。然后分别通过三条备用链路查询，核对原 `operation_id`、状态和工作目录中的一次执行痕迹。
- 验证预先领票但写入尚未发生时为 `UNKNOWN`，普通 Hub 账本没有同名请求时不猜测结果。验证同一请求重试沿用原回执，票据和普通查询选择器互斥。
- 覆盖篡改票据、撤销原配对授权、备用工作区缩小、Hub 传输失败回退到签名 Peer，以及 Hub 明确拒绝权限时返回原拒绝。Linux Lite 和完整配置使用同一用例。
- 票据回读使用已保存的证据。下一批完成了 [跨链路取消与执行恢复](kernel-phase-e-cancel-recovery.md)，包含原 Task 和取消回执的精确关联。

冻结补丁 SHA-256 `f63df14470c0007f95b905e2d4a6ec186f1d3ef9ca037f85100f6bdf0068bdcc`。产品内容 SHA-256 `1cb874b329f741c3695d53df68122a168cedc55f0b7d0e79dd361ad8e4df133f`。

## 结果

2026-12-08（UTC+8），在 rong 的 x86_64 隔离容器内使用 1 核、512 MiB，完整配置与 Linux Lite 各 17 项通过，0 失败。打包后的 Lite 镜像通过本地 OAuth 和主机操作冒烟。

丢包用例中，代理已收到成功回执，调用方收到连接重置。三条查询路径均读回原操作 ID，磁盘执行痕迹各为 1 次。自动回退使用模拟的 Hub 传输故障，备用签名 Peer 使用真实本地 HTTP。授权撤回、票据篡改和工作区限制用例均通过。

完整仓库回归 870 通过，0 失败。静态检查 syntax、imports、page-exports、protocol、app-shell、arch 全通过。

原始日志在候选树 \`_shots/kernel-phase-e/\`。rong 专项为 \`rong-full.log\`、\`rong-lite.log\`、\`rong-image.log\`，其中完整和 Lite 测试分别用独立的进程与配对身份。正式实例继续走各自现有部署。
