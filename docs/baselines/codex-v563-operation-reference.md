# Native Backend First 重构前 Codex 操作索引

对照源码为 v563 的 628 文件归档，产品 SHA-256 为 `faada0c20a700d679adba02a7085fe390b0a743a2b6c22858763c128407202c9`。本索引和 [01–09 专题](README.md) 共同作为其他 Agent 修复的验收基准。软件专用操作允许对应原生等价入口，验收应观察同一用户目标、授权范围、绑定和原生结果。对照源码确认入口，真实运行见证确认结果。

| 编号 | 用户动作与验收判据 | 对照入口 |
| --- | --- | --- |
| C01 | 在 PWA 发现电脑和 Agent，打开正常、空、不同项目；重连和切换仍选中同一身份，陌生设备和过期配对不得写入。 | 03、08，`app/js/session-selection.js` |
| C02 | 新建/打开项目并识别工作目录和信任状态。Windows/VS Code 用窗口、项目和线程三者定位，后台用原生项目和线程定位。等价动作都需正确读写目标。 | 03，`server/session/navigation.mjs` |
| C03 | 找到已有/收藏/最近会话，分页获得历史及媒体。官方客户端或 CLI 和 RA 双向续用原 UUID，旧历史仍在、无重复提交。 | 02、03，`server/apps/codex.mjs`、`server/integrations/ra-mcp/session-history.mjs` |
| C04 | 在 A/B 会话输入和恢复草稿。发送失败、切换或断线时草稿与附件留在原对话，发送确认仅消费对应内容。 | 01，`app/js/composer.js`、`composer-operations.js` |
| C05 | 上传/移除附件，发送图片或图文。使用项目内文件引用、编辑和输入建议，验证媒体、路径、设备与项目归属以及原生的附件读取。 | 01、06，`server/routes.mjs`、`lib/uploads.mjs` |
| C06 | 打开历史图片、工具调用与输出、文件改动与差异，从概览回到该对话。每项对应原生调用与项目，主动查看、复制、打开文件等行为可重复。 | 02、06，`app/js/history.js`、`server/overview.mjs` |
| C07 | 读上下文及可用原生额度；用量来源与模型、轮次相符。容量不足或 Retry 触发时，区分原生重试、RA 调度等待和待核对提交。Retry 只作用于原范围及有资格的轮次。 | 04，`server/apps/codex/account-usage.mjs`、`server/routes.mjs` |
| C08 | 发送并核对原消息、轮次和终态；空闲、忙、断线分别观察。追加只有原生证明两个输入进入同一轮时才是同轮。取消只作用于原轮次，不能据 ACK 当作已终止。 | 01、04，`server/apps/codex.mjs`、`server/codex/state.mjs` |
| C09 | 回答原生问题、提交一次批准或拒绝，返回原请求的回执。相同请求不可被另一会话、设备或迟到结果再次消费。 | 04，`server/routes.mjs`、`server/integrations/ra-mcp/tasks.mjs` |
| C10 | 对会话改名、归档、删除和分叉。分叉后读回新 UUID、项目和父链，原会话不变。完成轮次级分叉还需证明截止位置以后的历史未复制。 | 03，`server/apps/codex.mjs`、会话动作和聊天轮次入口 |
| C11 | 使用 `/goal` 读取、设置、暂停、恢复或清除同一会话目标。核对公开原生结果；版本仅提供部分动作时逐项记录。 | 04，`app/js/composer.js`、`server/apps/codex.mjs` |
| C12 | 在 PWA 或 MCP 读取并选择模型、effort、速度档和权限模式。用原生回执核对当前或下一轮的作用时点。原生拒绝应可见。 | 04，`app/js/sheets.js`、`server/integrations/ra-mcp/schemas.mjs` |
| C13 | 同时从两设备或官方客户端操作，验证 writer 归属和跨项目并行。项目 A 的慢探测不应阻塞 B；自动执行席位按软件与设备及既有共享规则计数。 | 03、04、07，`server/agent/dispatch-capacity.mjs` |
| C14 | 在同会话新增排队、读取/修改/移除精确项、核对排队到提交的身份。重启保留原 ID。显示 RA 等待、原生队列及同轮追加的实际差别。 | 01，`app/js/history.js`、MCP `read_session_queue`/`queue_action` |
| C15 | 通过配对 MCP 发现、读取、管理和发送，核对模型/强度等设置，核对原生图片或授权项目引用。使用稳定 operation ID，审批及终态按原请求对账。 | 01、04、08，`server/integrations/ra-mcp/schemas.mjs` |
| C16 | 用真实 Fusion 主控通过原生工具派发一个 Worker，观察执行、问答/审批和结果回交，再核对原生清理。与普通 MCP 共用已定义并发，工作台本身不作为普通任务软件。 | 07，`server/fusion/controller.mjs`、`server/fusion/agent.mjs` |
| C17 | 验证等待、完成等通知及点击回原项目/轮次，检查重连、缓存、文件预览、终端等共享入口。共享 RA 能力按脚本和授权实际确认，原生差异独立记录。 | 05、06、08、09 |

每一项记录软件、版本、平台、入口、设备/项目、原生 ID 与证据。保留原有实测结果的适用范围。仅有原生签名、capability、ACK 或夹具时，分别记录相应证据，实机端到端结果独立定级。
