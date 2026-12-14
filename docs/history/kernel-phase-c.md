

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](../refactor/core-unify.md) 与 [驱动接入](../refactor/adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](../refactor/core-unify.md) 和 [内核契约](../refactor/kernel-contract.md)。
# 阶段 C 候选验收

分支 `refactor/kernel-phase-c` 基于 B3 收尾 `a193360c`。产品 SHA-256 为 `887a69681c03714bbe8e939519f9612466fc49b97fc87d815e1f52c22177a581`。

## 实现

- 会话身份与原生执行证据集中在 `server/session/identity.mjs` 和 `server/session/execution-evidence.mjs`。MCP、PWA 和 Fusion 共享原生会话写入范围。会话按 app、主机和 Driver 声明的 transport 范围关联，并兼容原有 Codex 窗口别名。任务信号还须绑定原项目、设备、transport 和原生请求、消息、轮次、generation 或队列 ID。
- relay 的占用合并、Task 对会话的持有检查、Fusion binding、工作台清理按同一会话身份核对。工作台清理持有现有会话写入范围并保留逐项原生清理回执。B3 内核继续持有 Task 账本与跨来源席位仲裁。
- 六个 Agent Driver 由 `server/agents/registry.mjs` 注册 `server/drivers/contract.mjs` 的分组契约。各入口保留自己的授权和投影，Driver 保留原生能力、审批集合、取消、跟进与队列语义。
- Claude Agent SDK 在独立 Node Driver Host 内加载和执行，由 relay 按需启动。父子进程使用有版本的私有 IPC 通道，传递原生输入流、回执、审批取消和 Fusion MCP 工具调用。relay 继续管理单写者、请求身份和回执。Host 断线使未决调用回到原回执查询，下一条新调用启动新的 Host。旧版 SDK 的关闭路径收到原 Host 确认后，才能记为已取消。
- 各 Driver 沿用当前原生协议和 ESM 实现。对照架构第 3.2 节，本轮维持现有语言选择。3939、公开 MCP action、WebSocket 投影和账本格式沿用 B3。

## 真实原生验收

lihe 与 NUC 使用隔离 HOME、临时项目、独立 loopback 端口、临时 relay / kernel 用户单元和 B3 独立账本写权。用例只读取临时项目，完成后回收测试进程与临时会话。正式服务的运行代次保持。

| 主机 | Driver | 新建完成 | 原会话复用 | 运行中取消 | 原生审批 | 核对的原生消息 ID |
| --- | --- | --- | --- | --- | --- | ---: |
| lihe | Codex | 通过 | 通过 | 通过 | 通过，按原请求 ID 审批 | 4 |
| lihe | Cursor | 通过 | 通过 | 通过 | 本轮只读任务未触发 | 4 |
| lihe | Devin | 通过 | 通过 | 通过 | 本轮只读任务未触发 | 4 |
| lihe | OpenCode | 通过 | 通过 | 通过 | 本轮只读任务未触发 | 3 |
| NUC | Claude | 通过 | 通过 | 通过 | 通过，临时配置对只读 Bash 请求触发原生审批 | 3 |
| NUC | AGY | 通过 | 通过 | 通过 | 通过，按 ACP 请求及选项审批 | 3 |

21 个原生消息 ID 唯一。21 对 MCP pull 与签名 PWA WebSocket 的终态事件使用同一稳定 event ID。六个 Driver 的原请求 ID 重试都返回原 Task，观察到的重复派发和最终影子差异均为 0。Cursor、Devin 和 OpenCode 的交互路径继续由各自回归用例覆盖，本轮实测所用只读请求没有产生审批。

另在 NUC 对真实 Claude Agent SDK `0.3.334` 校验 `ra-fusion` MCP 工具目录。原生生成一次 tool-use，工具经新 Host 通道进入 relay 后将结果返回给原生轮次。

在另一次临时 Claude 运行中，对已观察到 `RUNNING` 的任务杀掉独立 Driver Host，原操作重试返回同一 Task，并保留原 native message ID。旧任务因缺少可信终态保持 `UNKNOWN`，原因 `claude_stream_closed_without_exact_result`。随后新的隔离任务由新 PID 的 Host 完成。原进程突然消失时，回归也覆盖取消调用无法虚构 close 确认。

前几次执行发现的是隔离测试配置问题。Codex、AGY 的保护入口依赖本机已安装的原生二进制搜索路径，补齐临时 HOME 的原有保护器和可执行文件引用后通过。Claude 和 AGY 的早期联测取样各少收一对取消事件。复测等待两端投递后读回，MCP 与 PWA 的终态 event ID 一致。正式原生配置按原摘要核对，没有变更。

## 证据与部署状态

`npm run test:regression` 通过 865 项，失败 0 项。`npm run check` 全部通过。

| 证据 | 位置 |
| --- | --- |
| lihe 四种原生 Driver | `_shots/kernel-phase-c/{codex,cursor-devin,opencode}/` |
| lihe 回归和静态检查 | `_shots/kernel-phase-c/release-regression.log`、`_shots/kernel-phase-c/release-static.log` |
| NUC 两种原生 Driver 和真实工具调用 | `/home/oem/atest/ra-agent-workspace/ra-stage-c-isolated/_shots/kernel-phase-c/{agy,claude}/` |
| NUC 真实 Driver Host 故障证据 | `/home/oem/atest/ra-agent-workspace/ra-stage-c-isolated/_shots/kernel-phase-c/host-fault/fault-results.json` |

以上为首个候选的隔离验收。lihe 和 NUC 已通过阶段 C 正式灰度，最新提交和实机证据见 [阶段 C 正式灰度](kernel-phase-c-formal-gray.md)。
