# Fusion 终态回调与恢复候选

开发基线为 `f67ed7bb98654`。运行源码指纹为 `b9a3c07a784e2f017c8744fa809fffd8349f2cd4e9ddd43aa0b6dc2410cd73ca`。候选在 lihe 的 dev 工作树。

## OCE E01 主 Agent 终态

反馈 `9141a0d2-2e1f-4f87-8351-ceb3946714ea`。直连 MCP 的原回执 `d315580d-a137-4e72-8244-5dacd4f53587` 和 `e6381688-273d-4cf6-ae23-2e45c52f509b` 均返回 `event_access_denied`。E01 已验收，sysu 的 `/home/sysu/atest/oce-longitudinal-001/manifest.json` 记录接续点 `baseline-00-e02` 及阻塞原因。

固定 Hub 候选新增 `fusion.main_terminal`。Rust Core 在 Fusion 文档事务中投影已确认的原生终态，Relay 用现有签名事件批次传给 Hub。授权主体可以按工作项和 run 精确订阅，指定 attempt 可限定为该轮。取消事件以原生确认的中断为准。Hub 复核任务归属和节点授权，订阅和续订沿用原生 webhook，支持保留事件重放。Feedback 的两个原生事件沿用原路径。

在 OCE Work 会话的原生订阅设置 `run_in_current_thread=true`。部署候选并刷新事件目录后，可使用下列触发器登记 E01 的历史终态。后续实验使用其各自的原始 work/run/attempt ID。

```json
{
  "event": "fusion.main_terminal",
  "params": {
    "target": "9c2edc937b8afeb7",
    "task_id": "30f0a42d-3264-4a87-a037-d1a53868d6ea",
    "run_id": "f71ce054-61dd-40b3-8263-762a93f5170d",
    "attempt_id": "93ad25f0-cbaa-4687-8003-d0236ec55a5e",
    "replay": "retained"
  }
}
```

## G1 恢复与队列可见性

反馈 `13f4a366-a4cd-4e7e-9f42-d7afff8162e5`。Fusion 台账显示自动事件轮次 `afa82bc2-9ce0-4cf5-8d80-7824f0ee6303` 原生结束后，续接轮次 `caee9620-179c-4269-bf2c-eb4f6f15aff3` 才被原生接收。权限续接 attempt `b78c444a-6d9a-4681-bb24-0f9c7f29ee9e` 和 `70a5c1ee-60bb-4cc6-9e5c-60842314dbe1` 保留原会话不可用错误。

被重启回收的工作项可通过一次带 `work_id` 的 `fusion_update resume` 恢复。显式停止仍需明确恢复，UNKNOWN 保留原标识与原生证据。`fusion_status` 给出活跃及已排队主控轮次和适用的 `next_call`。尚未启动的自动审阅让位给已排队的显式主控请求。在权限续接需要绑定原会话时，保留原因及 `requires_original_session`。

## 验证

Rust Core 2 项单元用例、66 项定向回归、静态与架构检查通过。隔离签名 Relay/HUB 验证持久事件和归属，隔离 webhook 验证选择器、拒绝无权限订阅、交付去重与重放。具体日志在 `_shots/feedback-13f4a366/`。正式 Hub 的新事件目录、真实 Work 唤醒和历史 E01 回放待部署验证。实验任务没有重新启动。
