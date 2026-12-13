# RA worker 健康监控

每个 Relay 的 ra-core 读取进程启动时的 `RA_HEALTH_CONFIG`，按 app 名称选择配置。以下示例里的时间单位是秒。

```json
{
  "codex": {
    "idle_timeout": 900,
    "stuck_timeout": 180,
    "stuck_patterns": ["approval required", "waiting for input", "press enter", "等待审批", "请输入"],
    "nudge": "请汇报进度，遇到阻塞请向派发方提问。保留原生权限审批。",
    "max_nudges": 1
  }
}
```

省略的数值与模式使用上例默认值。默认提示为同义的英文提醒。无效 JSON 或字段在启动后的首次采样时记录错误并使用默认配置。设 `max_nudges=0` 可直接升级。

## 触发与处理

1. Core 复用普通任务的原生轮次观察。Fusion 由本地观察器转交轮次证据，Core 根据已落账的运行、任务、Attempt 和绑定核验。跨机任务由执行节点监控。通过 `submit_task` 运行的 Feedback 维护会话沿用相同机制。外部 Work 仅领取批次且尚未创建受管任务时，没有原生会话可监控。
2. 同一轮次在 `idle_timeout` 内没有新输出时进入提醒流程。原生审批、输入请求或输出末尾命中 `stuck_patterns` 时使用 `stuck_timeout`。匹配采用不区分大小写的纯文本。进度或心跳可重置空闲计时，无法代替审批。显式 gate 未决期间暂停计时。
3. Core 先在 SQLite 登记提醒 ID，再通过驱动复核授权与会话、消息和轮次身份。支持即时注入的应用优先使用即时模式，其他支持队列的应用排队。没有可用通道时返回 `REJECTED`。提醒从不操作审批按钮。
4. 每经过一个相同超时间隔且仍未恢复，最多提醒 `max_nudges` 次。若提醒是否送达未知，保留 `UNKNOWN` 并在下一次超时时升级，避免重发。达到上限后仍未恢复时，派发方收到一封 `escalation`。本轮相同阻塞只升级一次。协调方决定后续是否开 gate、放弃 UNKNOWN 派发或重派，监控器不会代行这些操作。

## 查询和验证

`ra_read` 的 `get_task` 返回 `worker_health` 样本，包含 `phase`、`reason`、`since`、`nudges`，以及已产生的提醒 ID 和 `delivery`。其中 `since` 为本次观测到相同状态的 Unix 毫秒时间。阶段 `watching`、`nudged`、`escalated` 分别表示观察中、已发起提醒、已记录升级。派发方可通过 `mail_wait` 查看升级消息。核对原生任务状态时仍以 `state` 为准。

```sh
cargo test --offline --manifest-path crates/ra-core/Cargo.toml storage::health
cargo build --offline --manifest-path crates/ra-core/Cargo.toml
RA_RUST_CORE_BIN="$PWD/crates/ra-core/target/debug/ra-core" node --test test/contract/rust-health.test.mjs
```

验收使用实际 MCP HTTP 服务、Core 子进程和隔离 SQLite，原生驱动模拟审批阻塞。测试同时核对不重复执行、席位释放前后的变化、原 UNKNOWN 历史与同键回放。
