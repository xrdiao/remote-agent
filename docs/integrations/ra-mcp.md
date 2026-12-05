# RA MCP — 无 RA 账号的远程接入

## 架构与边界

ChatGPT / Codex / 其他 Remote MCP Harness → HTTPS 入口 → RA Relay 的 `/mcp` → 原有 RA 配对与设备撤销 → 原生 Agent / 文件 / 终端。

RA MCP 不要求单独的 RA 账号。OAuth 用于兼容远程 MCP 客户端，支持 DCR、Authorization Code、PKCE S256、令牌刷新和撤销。授权绑定现有 RA 设备；使用令牌时仍复核设备配对与二次验证状态。MCP 接入不会替代手机端原有配对、PWA 或 WebSocket 工作流。

默认不启用 MCP 入口。MCP 通过 `server/agents/registry.mjs` 选择驱动和传输，按 `server/agents/definitions.mjs` 的能力声明解析软件、项目和会话地址。PWA、MCP、Fusion 和受支持的 peer 动作复用 `server/drivers/<app>/` 的原生操作。OAuth、配对、项目授权、客户端协议、幂等操作和持久任务状态由接入层维护。审批初始化、调度容量和回执分类使用共享策略。

新提交携带稳定请求 ID，回执关联原生会话、请求、消息、轮次或队列项。原生证据不足时，客户端沿原 ID 查询任务和操作账本。明确的原生失败记录为 FAILED，未决写入保留 UNKNOWN。软件和传输的差异落在驱动或声明中。[新增软件接入指南](../refactor/adding-an-app.md)

## 每台电脑单独启用

每台 Windows 或 Ubuntu 电脑运行自己的 RA Relay，使用独立的 HTTPS 地址。在 ChatGPT 中为每台电脑添加一个自定义 MCP 连接，填入该电脑的 `https://<域名>/mcp`，再用该电脑生成的配对码授权。建议用电脑名命名连接，便于发送前核对目标。

在目标电脑的 `~/.agent-remote/config.json` 增加 `mcp` 项。Windows 对应 `%USERPROFILE%\.agent-remote\config.json`。编辑时保留文件里的其他设置。以下是 Windows 项目目录示例：

```json
{
  "mcp": {
    "publicUrl": "https://ra-windows.example.com",
    "workspaceRoot": "D:/projects/my-project"
  }
}
```

Ubuntu 使用本机的绝对目录，例如 `/home/alex/projects/my-project`。`publicUrl` 填 HTTPS 源地址，末尾省略 `/` 和 `/mcp`。让 HTTPS 入口转发到本机 Relay，并保留请求的原始 Host。修改配置后重启这台电脑的 Relay。

`workspaceRoot` 指向一个已存在的项目目录。它限制 MCP 的文件操作、会话与任务选择、以及终端的起始目录。原生 Agent 和终端进程仍按操作系统权限运行。文件工具的 `path` 使用相对路径，目录分隔符写 `/`。Windows 项目可放在 NTFS 或 exFAT 上，RA 配对、任务和回执数据应保留在 NTFS 上的用户目录。

已有部署可以继续使用 `RA_MCP_PUBLIC_URL`，它优先于 `mcp.publicUrl`。省略 `workspaceRoot` 时沿用原规则，文件和任务以用户目录为根，继续按原有配对授权发现会话和创建终端。隔离 QA 的 `RA_MCP_TEST_ROOT` 优先于 `mcp.workspaceRoot`。长期使用请给每台电脑配置固定的 HTTPS 地址。

## 隔离 QA 入口

A 的独立 QA Relay 使用 `127.0.0.1:3961`；正式服务 `3939` 与其分开。当前公网入口读取本次 QA 的记录，不在文档中固定 Quick Tunnel 地址：

```text
_shots/ra-mcp-20261124/evidence/qa-public-url.txt
```

客户端配置使用该记录对应的 HTTPS `/mcp` 地址。入口文件只记录当前 QA 隧道地址；仍应核对隧道和 Relay 的实际运行状态。

本次 QA 根目录为：

```text
/home/lihe/adxr_ws/src/remote-agent/_shots/architecture-refactor-v514/_shots/ra-mcp-20261124/workspace
```

`RA_MCP_TEST_ROOT` 约束 MCP 文件 API、会话与项目选择，以及新建终端的初始目录。终端内执行的命令仍受电脑操作系统权限约束；这个设置不是 Shell 沙箱。

Quick Tunnel 地址可能随隧道重建改变。长期使用需要稳定的 HTTPS 入口，例如固定域名和 Named Tunnel；否则客户端保存的旧地址必须按其支持的方式更新。更换入口不应作为删除已有 RA 配对或凭证的理由。

## 配对与客户端连接

使用支持远程 MCP、OAuth 和 DCR 的客户端，配置实际 HTTPS MCP 地址。客户端的安装、刷新和修改连接入口以其当前界面为准；本说明不假定特定菜单名称。

1. 在目标电脑启动对应环境的 RA 配对流程。A 的本次 QA 可使用 `_shots/ra-mcp-20261124/pair-chatgpt.sh`，应先核对脚本指向 QA 环境。
2. 在 RA OAuth 页面输入该电脑生成的完整手动配对码，不将配对码发送到聊天或写入验收报告。
3. 核对 OAuth 页面与电脑授权窗口的六位确认码、客户端名称及目标环境，再批准本次配对。过期后重新生成配对请求。
4. 客户端连接完成后，通过 `ra_read` 调用 `list_devices` 和 `list_app_capabilities`，核对电脑身份、可用应用和项目范围。
5. 在已授权的测试项目中验证需要的读取与控制操作。工具发现成功、OAuth 成功、原生应用完成任务是不同的验收项。

匿名 MCP 初始化与工具发现只披露协议和工具定义，不能读取设备、会话或文件数据。执行工具必须经过配对授权与对应 scope 检查。读权限不能调用写入、发送、审批或取消操作；有副作用的工具不得伪装为只读工具以绕过客户端限制。

该接口版本要求重新完成 OAuth 授权。旧 access、refresh token 和待换取的授权码失效。客户端仍使用同一 `/mcp` 资源，原设备配对可由现有设备管理入口管理和撤销。

## 双工具接口

`ra_read` 提供只读动作和 `describe`。具有控制 scope 的客户端也可调用 `ra_control`。匿名发现显示两项工具定义。只读 scope 仅列 `ra_read`。MCP 初始化提供默认主指引，Fusion 主控使用同源规则。未收到初始化指引时，无参 `describe` 提供指引和动作索引。`ra_read({action:"describe",params:{action:"submit_task"}})` 仅提供该动作的参数 schema 和语义。单次读取直接调用所需动作。

`computer_id` 标识运行 Relay 的电脑，`device_id` 标识当前 OAuth 绑定的配对设备。`list_devices` 原有的 `id` 仍是电脑 ID，能力和操作回执原有的 `device` 仍是配对设备 ID。

经现有配对授权的 Codex 后台会话可在首个 MCP 请求时连接本机 app-server。若桌面正在持有该线程，后台入口返回 `codex_backend_native_owner`，应通过授权目录中的桌面绑定访问。手机专属会话仍由原设备授权名单约束。

## 通用 MCP 事件订阅

已配对的 MCP 客户端可用 `ra:read` 或 `ra:control` 授权，在同一 `/mcp` 连接发送 `events/*` JSON-RPC。先调用 `events/list` 查看事件、过滤条件和投递方式。每条订阅对应一个事件名。工作区、任务归属与续期检查适用于两种投递方式。

**登记 pull 订阅。** 使用 `list_devices` 返回的电脑 ID，并指定授权工作区或原任务 ID。可选 `app` 进一步缩小范围。`work.wakeup` 要求 `project_path`。下面以完成事件为例。

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "events/subscribe",
  "params": {
    "name": "task.completed",
    "arguments": { "target": "COMPUTER_ID", "project_path": "/absolute/path/to/checkout" },
    "delivery": { "mode": "pull" }
  }
}
```

保存响应中的订阅 `id` 和 `refreshBefore`。pull 无需回调 URL 或密钥。首次用 `events/pull` 和 `{ "id": "sub_…", "cursor": "0", "wait_ms": 25000 }` 拉取，之后按各订阅的 cursor 顺序处理。

`wait_ms` 可省略，取值为 0–25000 的整数，单位为毫秒。省略或传 0 时即时返回。传正数时，如果 cursor 之后已有事件，立即返回；否则等待匹配的新事件，事件进入保留队列后立即返回。超时仍无事件时，响应带空 `events` 和订阅当前的 cursor。非法值返回 JSON-RPC `-32602`，原因是 `invalid_wait_ms`。退订、到期或事件服务关闭会结束等待，并在连接仍可响应时返回 `-32024`。

先核对原任务和项目，再逐条 ACK。客户端只保存连续处理并确认的 cursor，收到空响应或处理完本批事件后立即发起下一次拉取。两个订阅的 cursor 相互独立。同一订阅的并发拉取可以读到同一事件，客户端按事件 ID 去重。

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "events/ack",
  "params": {
    "id": "sub_…",
    "event_id": "evt_…",
    "verification": {
      "name": "task.completed",
      "timestamp": "2026-12-04T08:00:00.000Z",
      "computer_id": "COMPUTER_ID",
      "project": "/absolute/path/to/checkout",
      "task_id": "ORIGINAL_TASK_ID",
      "thread_id": "ORIGINAL_THREAD_ID",
      "native_message_id": "ORIGINAL_NATIVE_MESSAGE_ID",
      "native_turn_id": "ORIGINAL_NATIVE_TURN_ID",
      "evidence": "Verified original task, native result and acceptance"
    }
  }
}
```

`verification` 中的身份字段来自原事件。按 `data` 读取 `task_id` 和 `thread_id`，原事件缺少字段时省略对应字段。待拉取事件的 `reason` 是 `pull_pending`。成功 ACK 返回 `handled: true` 和 `delivery: "handled"`，从待拉取队列移除该条事件。相同证据的 ACK 可在回执保留期间重试。重新拉取旧 cursor 用于补查未确认的条目。若 `truncated: true` 或 `events/status.retentionExhausted` 有记录，按原任务台账补查保留容量用尽期间的事件。

默认有效期一天，`ttlMs` 上限七天。到 `refreshBefore` 前，用相同事件、过滤条件和模式重新调用 `events/subscribe`，续期沿用订阅 ID 和客户端的消费 cursor。`events/unsubscribe` 使用原登记参数中的 `name`、`arguments` 和 `delivery`。webhook 是另一种投递方式，需要 HTTPS URL、签名密钥和挑战验证。ChatGPT Work 使用下节流程。

## Work 事件回调与终端主动唤醒

任务事件和人工接续分别登记。`task.completed`、`task.failed`、`task.approval_required`、`task.cancelled`、`task.question_required` 等任务事件由真实原生观察与原任务台账产生，按原 task、project、thread、native turn 对账。`work.wakeup` 表示本机操作者请求 Work 审阅已有授权工作，其 payload 仅含 `computer_id`、`source=manual`、`project_path`、`request_id`，不携带任务状态、不占原生任务席位，也不赋予新的执行授权。

接入顺序：

1. 加载支持该事件的 Relay，在 MCP 客户端刷新工具。宿主从 `events/list` 获取事件定义；`ra_read describe` 只描述动作，不代替事件发现。
2. 通过该连接的原生 `subscribe_to_events` / `update_subscription` 为 Work 增加 `work.wakeup`，参数为实际 `target` 电脑 ID 与绝对 `project_path`。更新时包含完整原有事件集合，以保留已有回调。RA 本地 `sub_...` ID 用于下方 CLI；不能假定它也是宿主 update 工具可选 `triggers[].id` 的标识。原过滤未变化时使用 event/params 让宿主匹配，并回读确认原订阅仍在。
3. 由平台提供真实接收地址并完成签名挑战。工具明确支持、订阅登记成功、HTTP 投递成功、Work 实际运行分别取证；一般 Automations 事件发现入口失败不代表该连接的原生事件订阅不可用。
4. 在 Linux Relay 的同一操作系统账号下，从项目目录执行：

```bash
node cli/work-wakeup.mjs "$RELAY_PID" wake "$WORK_WAKEUP_SUBSCRIPTION_ID" "$PROJECT" "$REQUEST_ID"
node cli/work-wakeup.mjs "$RELAY_PID" status "$REQUEST_ID"
```

CLI 使用私有数据目录中的按 PID Unix socket，不读取或复制 Work 回调密钥。每次人工意图固定一个 request ID；相同 ID 与参数返回原回执，不重复投递；不同订阅/项目复用该 ID 返回冲突。每个请求只尝试一次网络投递，发送中断保留 `unconfirmed`，不自动重发。订阅失效、撤销或项目不符时拒绝。Linux 之外未验，不宣称支持。

Work 对独立 `work.wakeup` 按 event ID 去重，在最新用户授权及 HANDOFF 范围内检查可执行项，尊重已关闭和跳过范围。不得伪造 `task.completed` 唤醒，不用空任务占席；正常任务仍由真实 task 回调推进。HTTP `accepted` 只代表接收方响应；本地 `platform_wake=not_observable` 保持原义，另用平台 run ID 和实际消费结果证明确实运行。自动回路不以轮询或主动 `get_task` 结算替代回调。

v557 在 rong 已验证终端主动唤醒，以及 Codex backend 原生取消、原生提问→Work 单次回答→同 turn 完成的真实 webhook 闭环。原 completed、failed、approval_required、work.wakeup 四订阅保持，新增 cancelled、question_required，现为六条有效订阅。事件、原生 turn、HTTP 与 Work run 证据见 [取消/提问与 F06 结果](../../_shots/rong-v557-cancel-question-f06-20261130/RESULT.md)；当前版本及续期观察见 [HANDOFF](../../HANDOFF.md)。旧 manifest 中“宿主未公开/平台未验”仅描述其制作时点。

## 任务级工作流

下表中的名称用作 `action`，原参数放在 `params`：

| 用途 | 动作 |
| --- | --- |
| 发现真实能力 | `list_app_capabilities` |
| 创建并立即执行任务 | `submit_task` |
| 分阶段准备和启动 | `create_task`、`start_task` |
| 查询任务与读取结果 | `get_task`、`list_tasks`、`read_task_output` |
| 对账并释放陈旧名额 | `ra_control` 的 `reconcile_task` |
| 原生交互与任务控制 | `approve_task`、`cancel_task` |
| 明确失败或取消后的新尝试 | `retry_task` |
| 查询操作回执 | `operation_status` |
| 原生会话设置 | `read_session_setting`、`set_session_setting` |
| 原生会话管理 | `list_session_actions`、`manage_session` |
| 原生队列 | `read_session_queue`、`queue_action` |

推荐流程：

1. 调用 `list_app_capabilities`，根据实际原生服务、会话和动作能力选择应用。安装了应用、发现窗口、可执行动作与已经验收通过不能互相替代。
2. 对已授权的执行任务，调用 `ra_control({action:"submit_task",params:{app,project_path,prompt,client_request_id}})`。正文只写本轮目标、必要变化或约束、交付或停止条件。复用会话继承已有上下文，新会话只补所缺的必要信息。仅检查或仅切换时，按用户给的条件收尾。原请求和任务记录保留。
3. 也可提供发现结果中的精确 `window_id` 与 `thread_id`，或传同设备的 `continue_task_id`。省略精确绑定时自动尝试复用同软件、同项目、同原生模型及思考强度的空闲会话，找不到安全匹配时独立创建。`session_policy: "new"` 明确要求创建新会话。
4. 交互式状态查询可用 `ra_read` 的 `get_task`，`wait_ms` 可选，范围 0–25000；这可能主动核对并结算任务。真实 webhook 自动回路依赖任务事件，使用原账本和 `read_task_output` 核验已保存结果，不用主动结算冒充自主回调。分别核对 ACK（原生接收回执）、原生终态、功能验收和整体交付。
5. 原生等待权限或问题时，读取当前结构化 pending request，仅对已授权的确切任务与 request ID 使用 `approve_task`。动作结果和原生状态需要一致。
6. 仅在需要诊断、验证或直接操作文件时使用低层文件与终端接口，避免把原生 Agent 已能完成的完整任务拆回大量上层命令。

长期工作用稳定需求 ID 关联项目、范围、判据、状态、依赖、任务、证据和下一动作。每次结果更新整个授权范围内相关工作，保留未验收项和下一触发。证据按原对象、相关指纹和失效条件复用。同一路径连续两次查询无新增证据时，改用其他路径或记下具体阻塞和恢复条件。执行派发、取消或加载前按动作需要读新鲜状态。

Git 工作区的根目录和子目录共用任务与事件的项目范围。每个 linked worktree 有独立范围，普通非 Git 目录以其真实路径为范围。`get_task` 的 `project_scope` 表示项目范围，`project` 表示原生工作目录。指定 `continue_task_id` 时沿用原任务的线程和原生目录。

每个项目由一个主控接续，分别保存工作项和订阅。处理 `task.*` 回调时核对 `computer_id`，按原 `task_id` 回读项目和线程。Fusion 回调还使用 `run_id` 和 `attempt_id` 定位原工作项。同机重载前检查所有受影响项目的在途任务及原生会话，记录待恢复的原任务 ID。重载后按原 ID 对账，保留未确认结果。

`list_sessions` 保留无参调用和 `sessions` 数组。默认按 Agent 轮流取经过授权的本机会话，每个 Agent 内按窗口和会话身份稳定排序。可用 `app` 仅看一个 Agent，`limit` 为 1–150，省略时为 150。使用相同配对、`app` 和 `limit`，将上一页的 `next_cursor` 原样传作 `cursor`。`next_cursor: null` 表示读完。授权范围内的目录身份变化时会返回 `session_cursor_stale`，请从第一页重新遍历。

Codex、Cursor、Devin 的 `read_session` 返回所选会话的结构化 `messages`，按原生顺序从旧到新排列，每条含 `id`、`role`（`user`、`assistant` 或 `status`）和 `text`。单页最多 30 条，可传 `limit` 缩小页面。将 `next_before` 原样传给同一会话的 `before` 读取更早一页。游标所指消息离开近期窗口时，重新读取第一页。

`next_before: null` 表示当前近期窗口读完。`native_earlier: true` 表示原生端仍可能有更早内容。空会话返回 `history_status: available` 和空列表，原生历史暂不可读时返回 `history_status: unavailable`。历史读取沿用现有配对会话授权。OpenCode 保留原有最近消息接口。

`when: "idle"` 只在空闲时发送。`send_message` 的 `when: "queue"` 使用软件支持的队列，Claude 使用 RA 的下一轮队列，可通过 `queue_action` 读回原 `queue_id`。Codex 使用原生 Steer，Cursor 的 `now` 要求能核对同一 generation，Devin 的立即发送遵循原生中断语义。OpenCode 不支持 Queue、Steer 或 Fast。

Cursor、Devin、Claude 的任务提交支持 `when: "queue"`。RA 绑定已有会话，等它空闲后用原任务 ID 发送，通过 `get_task` 或原操作 ID 查询。可用 `thread_id` 或 `continue_task_id` 指定会话，`session_policy: "new"` 不适用于空闲队列。Codex 任务使用可通过原生 ID 核对的 Queue 和 Steer。

Devin Local 的 ACP 后台地址为 `window_id: "backend"`。新建时把该地址与 `project_path` 一起传给 `submit_task`；续写使用原地址和 `thread_id`，或使用原 `continue_task_id`。未指定后台地址的新建沿用 Desktop。用 `list_sessions` 的 `transport` 与 `route_reason` 识别当前归属。ACP 后台支持 `idle` 和持久 `queue`，活回合留在原持有连接。独立原生客户端持有会话时返回 `native_session_claimed`，保留请求 ID 等待释放。模型和模式经 `read_session_setting` / `set_session_setting` 读回，模式选项以该会话的原生列表为准。

Claude 原生插话从 `send_message` 的 `when: "now"` 发起，仅支持文本，要求当前 SDK 回合支持原生 priority next 和消息归属标记。已有任务占用会话时，插话须由原任务所属设备发起。回执用原 `operation_id` 读取，`native_append.disposition` 区分 `same_turn` 和 `next_turn`。运行时查看 `actions.steer`，任务可用模式查看 `task_submission_modes`。

Codex 桌面提交回执未确认时，`get_task` 可以用同一任务已取得的原生消息 ID 对账。只在原生记录明确确认同一线程与轮次后更新任务状态。原任务仍在运行时保留占用，原生终态得到确认后释放占用。缺少原生消息 ID 时保持 `UNKNOWN`；原操作回执保留，查询不会再次发送。

Model/Effort/Fast 从手机同一菜单读取真实候选，选择后再次读取确认。设置回执只保证后续提交采用该会话设置，不能改变已经执行中的轮次，也不修改全局默认配置。会话管理仅提供手机原生概览返回的动作。

排队项操作以原生队列回读的最新 ID 为准；部分 Codex 桌面版本编辑时会生成新 ID，并由原生保留顺序和草稿。任务 prompt 保持不可变，编辑原生队列不等于修改原任务。`cancel_task` 只中断可证明归属的当前已接纳轮次；尚未晋升的原生排队项用 `queue_action` 的 `remove` 删除，不能通过 Stop 队头代替。

### 幂等、超时与结果未知

控制动作可显式提供 `operation_id`。省略时由服务端生成并返回原操作 ID。网络重传沿用同一显式 ID，或在首次调用时提供稳定的 `client_request_id`。服务端按客户端、设备和动作持久保存请求 ID 与操作 ID 的对应关系。使用 `operation_status` 查询持久回执。

同一 ID 携带不同参数时返回 MCP 工具错误 `isError: true`，业务码 `operation_id_conflict` 同时包含在 `structuredContent.error` 和兼容的 JSON 文本中。原操作与回执仍可用。上层客户端若只显示通用错误，可查询原操作 ID 核对回执。

`UNKNOWN` 表示副作用尚不能确认，不表示没有执行。不能换新 ID 重发或另建同等任务。先对照任务和原生状态；只有匹配原任务、会话、消息及原生 turn 的证据才能收敛状态。没有足够证据时保留未知，不伪造成功或失败。

自动派发容量按目标电脑和软件（app）配置。同一电脑的 MCP 和 Fusion 跨项目共享该软件的容量，Codex、Cursor、Devin、OpenCode 分别默认 3。使用 `dispatchConcurrencyByApp` 逐软件配置，例如 `{"codex": 3, "cursor": 3, "devin": 3}`。已有的 `dispatchConcurrency` 用作未单独配置软件的默认值。各软件独立准入，显式原生续接沿用原语义，已进入 RA 台账的续接占用计入该软件。

默认为 idle 的自动路由或强制新会话，在 `submit_task` 或首次 `start_task` 时把授权执行意图与原任务一起落盘。容量满时返回 `QUEUED`，同软件容量释放后自动补位，重启恢复原队列。各项目当前可执行的等待任务公平领取，Fusion 保留项目内优先级。每次实际执行前重新核验原设备、OAuth 客户端、项目和原生目标。已授权任务可以跨连接等待。原生审批仍由原生软件处理。
`create_task`、`retry_task` 创建的任务需要用同一 `task_id` 调用 `start_task`。`next_action: "await_automatic_dispatch"` 表示在回执对应的状态下已有持久执行授权，等待自动启动并沿原 ID 查询。`review_dispatch_capacity` 表示本次准入未能启动且没有持久执行意图，应等有新的容量证据再处理该任务。准入检查实际看到容量满时，`waiting_reason` 为 `dispatch_capacity_full`。显式原生 `when: "queue"` 沿用原生语义。已确认未启动的等待任务可用原 `task_id` 取消。用稳定 `client_request_id` 取回原提交回执，用 `get_task` 查当前状态。若进程中断导致操作回执保持 `UNKNOWN`，可在本人任务列表用 `dispatch_operation_id` 关联已落盘任务。已进入原生提交的记录继续按原 ID 对账。

中继默认每 30 秒用原绑定核对占用中的任务和 holder，可用 `RA_DISPATCH_OBSERVATION_INTERVAL_MS` 调整。能匹配原生终态时实时写到账本。确认原生已空闲但缺少结果、会话消失或查询脱离时，记 `UNKNOWN` 并释放名额。暂时无法读取时，连续缺少原生证据超过两个核对周期的任务也会释放。内存占位超过三个周期没有原生观察或有效的启动保留时不再计入容量。来源读取出错会显示在诊断中。该错误本身不占名额。

`list_dispatch_capacity` 的 holder 含来源、绑定、`native_observed_at` 和 `stale`。过期 holder 和未决任务在 `isolated` 中可查。其他所有者的绑定详情按设备与工作区权限隐藏。

遇到陈旧任务时，可调用 `ra_control` 的 `reconcile_task`，传原 `task_id` 和稳定的 `client_request_id`。如能证明该回合仍在运行或等待，保留占用。若无法重新核实则转为 `UNKNOWN`，并在 `occupancy_release` 保留原因、此前状态、核对时间和操作 ID。这个动作不会发消息、重试或取消。可继续用原任务 ID 读取后来到达的原生结果。

任务的 `updated` 是台账写入时间。`state_source: "native_observation"`、`fresh: true` 和 `state_observed_at` 表示这次读取中取得了可关联的原生观察。台账、输出和操作回执的快照用 `fresh: false` 表示。对审批或提问，先用 `get_task` 核对当前请求及授权，再按原请求 ID 处理。

发送处理开始之前的项目、绑定、授权或就绪检查明确失败时，任务为 FAILED；一旦开始原生发送，无法确认实际结果就保留 UNKNOWN。操作已执行但最终回执存储失败时，也必须保持未知语义与去重边界。已返回的 task ID 或原生回执可用于查询，不能据此重复派工。

`retry_task` 只接受已明确 `FAILED` 或 `CANCELLED` 的任务，并产生一次新的尝试；应先确认失败原因及实际副作用。超时处理同样先核对状态，必要时对原任务执行确切取消，不能无限等待或自动重复发送。

## 应用能力与原生请求

能力以当前 `list_app_capabilities` 的动作结果为准。下表说明接入边界，不代表每个运行环境或每种原生版本都已验收：

| 应用 | 任务与会话控制 | MCP 原生交互边界 |
| --- | --- | --- |
| Codex | 已接入原生会话创建、发送、读取及精确取消 | 已接入真实问题回答；答案须有原生消费回执。桌面和后台审批复用手机原生执行器，命令决策须由精确原生请求和执行／拒绝回执确认 |
| Cursor | 已接入原生会话创建、发送、读取及精确取消 | 支持原生多题、多选和自定义答案；权限适配仅处理能核对原生决策回执的当前请求，实际可用性以能力发现为准 |
| Devin | 已接入原生会话创建、发送、读取及 ACP 精确取消 | 权限和结构化问题均调用手机原生执行器；真实问题事件的验收状态另见增量记录 |
| OpenCode | 通过实际原生 HTTP 服务提供会话与任务控制 | 权限和问题适配以真实当前请求及安全校验为前提；服务、模型和请求必须实际可用 |

权限审批只允许受支持请求的单次批准或拒绝，不提供持久 `always`、会话全局放行或 bypass。授权用户可单次答复手机端能够处理的当前原生请求；MCP 不再额外维护命令／路径白名单。设备、授权工作区、任务／消息／轮次和原生选项校验仍保留。请求归属、原生消息、项目路径、参数和可选动作变化时，应拒绝旧请求；不能根据界面文字猜测另一个请求或放宽权限。

能力缺失、未适配、登录失效、模型配额耗尽、网络错误和产品缺陷分别记录。原生模型没有生成问题或权限请求时，不能将普通回复当作交互闭环通过；原生确认取消后，也不能把该轮记为自然完成。

### Grok CLI 后台

Grok CLI 保留软件 ID `cursor`。查 `list_app_capabilities.apps.cursor.acp` 确认是否可用，兼容性中的 `cursor:acp` 条目包含版本、协议与 `protected`。用 `submit_task` 新建后台会话时显式传 `window_id=backend`，省略 `thread_id`。续写可用 `continue_task_id`，也可以使用同一 `window_id` 和 `acp/grok/<UUID>` 线程 ID。读取历史及设置用同一窗口和线程地址。模型与 effort 使用原生值，模式用 setting kind `permission`。

后台支持 `idle`、`queue`、取消和一次性审批。提交仍沿原任务 ID 核对。审批使用任务给出的 `pending.id`，例如 `grok:n:0`，驱动会回复原生请求。普通 Grok Build 3.32+ 编辑器会话不在后台目录内。旧版 Cursor 的 CDP 路由和原新建默认保持。没有兼容窗口时查看 `cursor:acp` 的动作可用性，`cursor:cdp` 可独立报告 `native_window_not_ready`。见 [原生边界与验证](../refactor/backend-unification-probe.md#grok-acp-接入与候选复测)。

Devin 的 `devin:acp` 兼容性条目用 `support_boundaries` 分别报告共享目录、ACP → Desktop 历史交接和 Desktop → ACP 历史交接。原生 `-32015` 表示目标会话仍被其他连接持有。关闭回执成功后，目标端仍须通过原生加载确认交接。见 [Devin 关闭前后对照](../refactor/backend-unification-probe.md#devin-desktop-加载失败的关闭前后对照)。

### Antigravity Desktop 会话地址

对 `list_sessions` 中归属 `agy:desktop` 的会话，按返回的原生 `thread_id`、`window_id: "desktop"` 和 `workspace` 构造管理请求，其中 `workspace` 作为 `project_path`。用 `manage_session` 的 `action: "archive"` 请求原生归档，并核对同一 `thread_id` 的 `archived: true`。创建和发送使用 `submit_task`，按原 `task_id` 核对终态。ACP 会话使用 `project_path` 和 `thread_id`，省略 `window_id`。

## 验收状态与发布前置条件

ChatGPT 的真实配对与 MCP 调用已有验收记录，四种应用的基本任务也已有真实结果；Cursor 原生问题回答、Devin 权限单次批准／拒绝及精确取消已有独立原生证据。本轮还取得 Codex 真实 Plan 问答与精确取消、Cursor 多题多选及自定义回答、OpenCode 问题和权限交互的独立原生证据。Cursor 权限分支沿用已有真实原生审批证据，未修改的分支不重复触发。这些记录不代表当前最终候选已经完成全功能验收。

最新修复、尚未闭环的原生控制与 Fusion 边界，以及实际执行的测试证据，以 [HANDOFF.md](../../HANDOFF.md) 和 `_shots/ra-mcp-20261124/evidence/`、`_shots/ra-mcp-20261125-release/` 、本轮 `_shots/ra-agent-control-20261125/` 及相邻验收目录中的对应记录为准。历史记录只证明当时的版本与范围；单元或静态检查、MCP 调用和配对浏览器验收分别记账，未执行或环境受阻不得计为通过。

发布前需要完成：

- 核对拟发布源码、运行服务与客户端资源版本一致，确认最终修复已经在验收环境生效。
- 用已有配对浏览器完成本次要求的统一功能检查，覆盖原生应用、共享 RA 功能和受影响交互；修复新的失败后复验。
- 核对实际支持的应用动作、审批与问题范围，与能力发现、文档及错误反馈一致。
- 配置稳定 HTTPS 入口和对应 `RA_MCP_PUBLIC_URL`，明确授权范围、持久数据目录及恢复方式。
- 保留 OAuth 设备撤销、scope、文件条件写入、原生请求绑定、操作幂等和未知结果边界。

QA 通过不等于已经部署正式服务。手机真机、其他操作系统、其他 Harness 或跨机 Fusion 的结论，只能由各自的实际证据支持，不能从当前单机浏览器或 MCP 结果推断。
