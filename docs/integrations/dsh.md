# DeepSeek Harness（DSH）ACP 接入

DSH 通过 [Agents Anywhere Agent Bridge](https://github.com/anywhere-labs/dsh-agent-bridge) 的 ACP stdio 启动器接入 RD。驱动目录为 `server/drivers/dsh/`，应用 ID 为 `dsh`，传输 ID 为 `dsh:acp`。

## 前置条件

- 目标电脑已安装并运行 DeepSeek Harness，且已启用 `@agents-anywhere/dsh-agent-bridge` 插件。
- 插件会在 `~/.agents-anywhere/dsh-agent-bridge/bin/` 写入 `dsh-agent-bridge.json` 和启动器。RD 默认读取该启动描述并以 `--protocol acp --no-start` 连接已运行的 DSH；未运行 DSH 时 probe 会报告不可用。
- 可选环境变量：
  - `RA_DSH_BIN`：启动器的绝对路径，用于测试或受保护包装器；设置后不再读取默认启动描述。
  - `RA_DSH_BRIDGE_HOME`：覆盖 `~/.agents-anywhere/dsh-agent-bridge` 目录。
  - `RA_DSH_AUTOSTART=1`：去掉 `--no-start`，允许启动器按其自身规则启动 DSH。

## 能力

- ACP：`session/list`、`session/new`、`session/load`、`session/close`、`session/delete`（归档）、`session/prompt`、`session/cancel`、`session/set_config_option`。
- 设置：`model`（值是 `JSON.stringify([provider, model])`）、`reasoning_effort`、`permission`。
- 原生交互：`session/request_permission` 审批，以及 `elicitation/create` 表单提问（RD 在 initialize 中声明 `elicitation.form`）。
- 排队：RD 的空闲队列 `dsh-next-turn.json` 负责跨轮排队，不使用 DSH 的原生 prompt 队列。
- 未启用：原生队列/插话（steer）、Fusion、原生 CLI 模型目录（模型从会话 configOptions 读取）。

DSH 会话与 DSH Desktop 共享；RD 使用原生会话 ID，不添加前缀。历史回放没有原生消息 ID 时，RD 使用 `ra_display` 显示键。

## 验证

- 仓库检查：`node scripts/check.mjs`
- ACP fixture 回归：`bash test/regression/run.sh dsh-acp`（需要与当前源码匹配的 Rust Core）。
- 真实原生验收待安装 DSH 后进行，重点核对会话列表/加载、发送与停止、审批与表单提问、模型/强度和权限设置、归档和重连恢复。当前未在 lihe 上安装 DSH，因此 fixture 回归通过不等同于真实 DSH 原生验收。
