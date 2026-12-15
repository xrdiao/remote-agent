# AF628 OpenCode 1.19.6 兼容与终态

## 原生证据与判定

| 样本 | 原生证据 | dev 驱动判定 |
| --- | --- | --- |
| PWA 停止 2de7320b | 同一会话内，助手记录以该轮用户消息为父项，带完成时间和 `MessageAbortedError / Aborted`。Core 原记录为 `UNKNOWN`，没有取消操作 ID。 | `CANCELLED`。当前轮须经原生状态与待办回读确认已静止，历史轮须有精确的中止记录。 |
| PWA 拒绝 da8c8b27 | 同一轮最后一条助手记录为 `finish: tool-calls`。其 Bash 工具已结束，原生错误为 `The user rejected permission to use this specific tool call.`。Core 原记录为 `UNKNOWN`。 | `FAILED`，错误码 `native_permission_rejected`。核对会话、用户消息、助手消息与工具调用 ID，且该轮仍是当前轮、原生已空闲、无待办。 |
| 工具拒绝后继续 | 隔离夹具覆盖重试、仍有待办及后续回复。 | 重试或待办仍在时继续观察。最终回复存在时按该回复取终态。问题被原生明确驳回且整轮停在该工具时，错误码为 `native_question_rejected`。 |
| 推理上游失败与观察中断 | 夹具覆盖带完成时间的原生助手 `APIError`（HTTP 426），以及读取中断、无完成时间的中止记录和错绑工具。 | 完整的原生失败证据产生 `FAILED` 及 `native_provider_http_426`。读回失败或证据不完整时保留未确认状态。 |

本地 `/global/health` 与驱动初始化分别决定服务可用和会话操作就绪。provider 连接数、模型及变体目录用于发现和设置。推理成功需要该请求的原生结果。HTTP 426 等上游状态由该轮自己的助手错误进入 Core。

## 验证

- 对既有 PWA 隔离数据库做只读提取，保留 ID、角色、时间、终态与工具状态。使用离线 REST 夹具重放这两条记录，经当前 driver 和 Core 使用的进度投影得到 `CANCELLED` 与 `FAILED`。两条旧账本记录保持原样。[原生提取](../../_shots/af628/oc-pwa-terminal-evidence.json) · [重放](../../_shots/af628/oc-replay.log)
- 独立回归 6 项、既有 OpenCode 驱动回归 8 项通过。测试使用隔离 HOME 和仓库的离线网络保护。修改文件语法检查及驱动差异空白检查通过。[独立回归](../../_shots/af628/oc-af628-opencode.tap) · [既有回归](../../_shots/af628/oc-opencode-driver.tap)
- 主控的 1.19.6 隔离日志记录了健康、目录、建会话和读取。真实 RD 取消达到 `CANCELLED`，同一任务仅收到一次终态事件。原提交回执在隔离 Hub 和 Relay 重启后可查回，推理完成窗口内仍是 `RUNNING`。其他免费模型样本也有读取超时。该轮推理完成、真实 PWA 停止和拒绝的改后复验、队列撤回仍未验证。[服务及目录](../../_shots/af628/oclive.run) · [RD 原生测试](../../_shots/af628/ocrd.run) · [免费模型样本](../../_shots/af628/choices.run)

## 隔离 HTTPS 与真实推理复验

lihe 的交互式命令和 RD 新启动的 OpenCode 均解析到 1.19.6。使用本机已有 npm 缓存离线恢复该 CLI，旧版保留在 ~/.opencode/bin/opencode-1.15.5。桌面应用、现有服务进程和账号配置保持原样。已启动的进程可能仍在使用旧版。

- 免费模型 opencode/big-pickle 实测通过。独立 Hub 和 Relay 接收随机标记，重启二者后沿原 client_request_id 查回，原 task_id 和 operation_id 一致。第二轮仅通过原生上下文回忆标记。独立流式任务取消后回查原回执，终态事件唯一。该轮共 19.84 s，重启与查回 30 ms，见 _shots/af628/big.run。
- 短任务已选定执行器后沿回执完成提交和一次等待，共 2 次调用、2,531 B HTTP 响应体，约 13.21 s，见 _shots/af628/fast.run 及对应目录 opencode.metrics.json。发现动作单列。
- GLM 免费端点回报模型不可用且自动重试。首次长等约 2.56 s 收到 RUNNING 与 native_model_unavailable_retry。旧测试的操作 8e01e49e 只收到取消确认，随后为 UNKNOWN。只读核对其隔离库发现助手空回复于 1797260060550 ms 关闭，落在该次中断的 1797260060518 至 1797260060553 ms 窗口内。操作原样保留，未重发。
- Core 给已确认中断保留请求时间区间。驱动只在同一原生轮次重试中、已确认中断、空回复在窗口内关闭、原生空闲且无待办时识别该特殊终态。已完成回复、明确失败及时间不符不走该判定。新样本 35f97021 在重试中取消后查回同一操作，CANCELLED 事件恰好一条。见 _shots/af628/provider2.run 与 provider3.run。驱动专项现为 8 项。
- 这些结果限定于本次所选模型与原生版本。真实 PWA 停止、拒绝按钮改后未重测，不能由 MCP 取消推断。
