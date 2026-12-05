# 后台统一实机探查

基线为 `repair/v566` 的 `6cbe1bd43b5970cf71b69d51c2eb174ff0c8e148`，开始时工作树干净。`npm run test:regression` 422 通过、0 失败，`syntax,imports,page-exports,protocol,app-shell,arch` 全过。独立 Git 项目位于 `~/atest/backend-accept/{codex,devin,cursor}`。正式中继和正式项目未改动。原始证据位于 `_shots/backend-probe/`。发现与历史使用原生接口，额外的 UI 核对仅定位本轮测试项目和确切会话 ID。历史内容以原生 ID、类型和 SHA-256 记录。未直接读取会话存储文件正文。

## Codex

实际 VS Code 扩展版本为 26.1123.101703，App Server CLI 为 0.173.0-alpha.4.1。用独立 VS Code profile 与单独的 App Server stdio 进程测试。系统钥匙环提示出现在首批隔离窗口，改用独立 D-Bus 和临时 profile 后，Codex 侧栏正常工作。保留原来的网络包装器。App Server 的方法与请求作用域参见 [官方 App Server 协议](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)。

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| VS Code 新建、后台目录与完整历史 | PASS | 侧栏实际发送后，`thread/list({cwd})` 在隔离项目列出同一 `01a240ec-8c01-72a1-b8d5-b98150ba8d7f`，`thread/read(includeTurns:true)` 返回已结束的轮次 `01a240ec-8d0c-7ee3-a27d-fa48bdd14ee7`，原生 `item-1` 和 `item-2` 分别为用户及助手消息，助手标记匹配。见 `codex-window-first.json`。 |
| 后台新建、VS Code 出现及续写 | PASS | 后台线程 `01a240ee-70e9-7550-bc61-1d5045240416` 与种子轮次 `01a240ee-70fb-7ad2-9101-f1ae0f22ddf8` 完成。这个侧栏布局在重载前后都未暴露 Recent chats 控件。重载后同 ID 和 cwd 进入扩展自身的原生目录，使用扩展原生导航打开，界面核对同一线程后发出续写，后台读回续写轮次 `01a240f1-6eac-7f01-a8b0-dc154cc20b78` 已完成。即时在目录出现的时间未单独测得。两轮历史含相同种子 ID 和哈希。见 `codex-backend-for-editor.json`、`codex-editor-backend.json`。 |
| 窗口活动时后台转入同轮 | 原生限制 | 侧栏显示正在运行时，独立 App Server 的 `turn/start` 返回 `-32600`、`thread not found: 01a240ec-8c01-72a1-b8d5-b98150ba8d7f`。已经出现原生审批时尝试 `thread/resume` 又返回 `-32600`、`thread 01a240ec-8c01-72a1-b8d5-b98150ba8d7f already has an active writer`。后台未建新轮次，也未排队。见 `codex-window-busy.json`、`codex-window-active.json`。 |
| 活动审批与提问 | 审批和提问 PASS，后台可见性为原生限制 | 侧栏会话的审批 `item/commandExecution/requestApproval`，请求 `0`、轮次 `01a240ee-d2d9-72e1-bec5-04539f353150`。后台历史照常可读，状态为 `notLoaded`，未收到该请求，历史快照把尚无终态的本轮标为 `interrupted`。窗口原生连接以单次 `cancel` 回应，按同一请求 ID 确认卡片移除。Plan 模式的 `item/tool/requestUserInput` 请求 `1`、轮次 `01a240f2-fc6d-7743-88d6-8c1020c55ba7` 同样仅在窗口回报。后台 `notLoaded`、无待办。窗口按原生选项作答并确认待办移除。见 `codex-window-active.json`、`codex-window-approval-cleanup.json`、`codex-window-question.json`。 |
| 两个 App Server 先后读写同一原生线程 | PASS | 独立 stdio 客户端 A → B → A 在 `01a240e1-0138-7df2-b67b-4ba9fd67fa1e` 保存三轮和六条消息。A 退出后 B 才能接力，重新读回种子和续写的消息 ID 与哈希一致。另有真实后台 → 编辑器 → 后台只读验证。见 `codex-native-processes-handoff.json`、`codex-editor-backend.json`。 |

**Claude 模式部分可达。** 两个入口能共享持久目录和历史。已装载的会话持有原生 writer，另一连接的目录状态和历史快照无法证明该轮的实时状态，也无法接收持有连接的审批请求。推荐以 App Server 作为本地目录和持久历史来源，保留窗口作为所持会话的续写、实时状态和交互路由，按原生身份保持单写者。

### Codex 双向目视与单写者复验

本轮从 `0a3d1127` 开始，在隔离 Git 项目 `~/atest/backend-accept/codex/visual-gate-fbVWPl` 使用独立的 VS Code profile 和 App Server stdio 进程。扩展为 26.1123.101703，App Server CLI 为 0.173.0-alpha.4.1。目视使用原生侧栏，后台调用直接使用本地候选的 App Server 客户端、目录和历史实现。原始证据位于 `_shots/backend-probe/codex-visual-gate/`。

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| App Server 新建，VS Code 列出并打开 | PASS | 线程 `01a241e5-2791-7ae3-b3f8-9c215a1ce9e0`，回合 `01a241e5-27a4-78a3-9823-6d10264bf40c`。重开隔离窗口后可在侧栏按专用标题找到并打开，用户提示及回复与后台一致。完整历史的消息 ID 和哈希见 `seed.json`、`inspect.json`，侧栏截图见 `seed-top-row.png`、`seed-history.png`。 |
| VS Code 新建，App Server 列出并读回历史 | PASS | 线程 `01a241e9-bb85-74f1-8f03-49f99eb424bb`，首轮 `01a241ea-8fea-7e53-bbc3-810bbf12331f`。候选目录以精确 cwd 查到原 ID，完整 `thread/read` 与候选历史返回相同轮次、消息 ID 和哈希。见 `window-history.png`、`inspect.json`。 |
| 窗口活回合与后台争用 | PASS | 原回合 `01a241eb-9f80-7333-bcfa-0dd78b0ff92a` 显示停止按钮时，候选加载返回 `codex_backend_native_owner`，`outcomeUnknown=false`，原生 `-32600` 和 `already has an active writer`。直接复核一次原生 `turn/start`，返回 `-32600`、`thread not found`。没有额外回合或排队。原回合按原 ID 完成。见 `writer-active.png`、`writer.json`、`writer-terminal.png`、`inspect.json`。 |
| 隔离资源收尾 | PASS | 关闭隔离窗口和探针进程。对以上两个线程分别调用原生 `thread/archive`，归档目录按原 ID 核对均为 `listedArchived:true`。见 `archive.json`。 |

编辑器重开后显示了后台更新的标题，本轮未量化即时刷新。窗口执行期间，独立 App Server 仍可能给出 `notLoaded` 和临时的历史回合 `interrupted`。最终按同一回合 ID 读回 `completed`。这印证了窗口应继续负责实时状态和原生交互。本轮保留现有 CDP，正式服务未切换。

## Devin

Desktop 3.12.59 随附 CLI 为 `devin 3000.12.59 (0122b42e158c)`。运行 `devin acp` 使用 Local，`--cloud` 是单独的云端传输。新建窗口的 ACP 启动日志记录 `Registering agent "devin-cli"`，隔离 UI 提示 `Devin: Login, Click to log in to Devin`。驱动对已经绑定的会话沿其 provider 路由。新建没有父会话时优先取已连接的 `devin-cli`。目录也单独调用该连接器的 `session/list`。证据见 [窗口创建与 provider](../../server/drivers/devin/page/session-actions.js#L419) 和 [目录调用](../../server/drivers/devin/page/session-actions.js#L160)。这证明代码和新窗口都存在 Local 路径。未登录时界面不能进一步证明某条活会话的 provider，不能把出现注册项当作 Local 与 Cascade 的运行效果相同。

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| `initialize` | PASS | ACP v1，agentInfo 为 `affogato` / `Devin Agent`，认证方式为 `devin-browser`。声明 load、list、close、delete、图片与 embedded context，以及厂商 `midTurnPrompts`。见 `devin-acp-handshake.json`。 |
| `session/new`、`session/list` cwd | PASS | 非空 stdio MCP 配置可以创建 `busy-roast`。精确 cwd 可列到同一 ID，改用父目录的查询不含该 ID。见 `devin-acp-native.json`。 |
| `session/load`、进程退出恢复 | PASS（会话元数据），正文回放待验证 | 先 `session/close` 再结束原进程，新 ACP 进程能按原 ID 和 cwd `load`，回放三条更新，均为会话信息或命令目录。这条会话未能完成首次生成，无法证明正文、图片或消息原生 ID 的回放。最后再次关闭，原生回复 `{}`。 |
| `session/prompt`、权限、取消、排队 | BLOCKED | 第一条隔离提示返回 `-32000`，``Please log in to use Devin. Use `/login` to authenticate again.``。请求从未进入可验证的活回合，审批、取消与厂商 mid-turn 行为均未实测。 |
| `session/set_config_option` | 模式 PASS，模型 BLOCKED | `accept-edits → plan → accept-edits` 均由原生 configOptions 回报。模型项当前值可读，options 为空，未制造候选值。见 `devin-acp-settings.json`。 |
| 图片、项目文件、MCP 工具注入 | 创建与握手 PASS，工具调用 BLOCKED | 握手声明图片和 embedded context。自建本地合成 MCP 接到 `server/discover` 和 `initialize`，未收到 `tools/list` 或 `tools/call`。认证门槛阻止实际发送图片、项目文件及工具调用。 |
| ACP 与 Desktop 互见 | BLOCKED | 原生测试窗口的登录界面与 ACP 发送的认证错误均已确认。未用已有用户会话代替测试。ACP 进程退出后的原 ID 元数据恢复已通过，Desktop 的双向列表、打开与续写仍待实测。 |

**Claude 模式部分可达，当前证实 Local ACP 的创建、保存及重新加载。** Native Local 已有可用 ACP 表面。缺少已登录的 Desktop 与 ACP 互见、活回合控制、附件及工具执行证据。推荐先保留现有 CDP 路由，本轮停在探查，登录后再决定双路或单一路。未把当前认证阻塞推断成产品或原生协议能力缺失。

### Devin Desktop 3.16.16 与已登录 CLI 3000.16.16

续测基线 `2f8bcb1a`，全量回归 430 通过、0 失败，六项 check 通过。仅在 `~/atest/backend-accept/devin-acp/probe-L74RvN` 建立原生会话 `bristle-relish`。会话数据库使用 SQLite 只读模式查询总数和本轮精确 ID。回执在 `_shots/backend-probe/devin-acp-316-*.json`，消息只保存原生 ID 与哈希。

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| 已登录后新建、首发和续写 | PASS | `affogato 3000.16.16 (37875ab7ce1e)`，ACP v1。请求 3、11 均为 `stopReason=end_turn`，精确标记命中。后续请求显式发送 `_meta["cognition.ai/clientMessageId"]`，原生响应 `_meta["cognition.ai/userMessageId"]` 与之相同。 |
| 持久化、按项目发现 | PASS | 首轮结束后全量会话计数 27，与 SQLite 只读总数一致，精确目录只返回 `bristle-relish`，父目录返回 0。 |
| 文本、工具和 ID 回放 | PASS | 从新进程 `session/load` 回放两轮文本、工具块及同一 `toolCallId`。用户事件带 `cognition.ai/clientMessageId` 和 `cognition.ai/eventId`，助手回放带 `cognition.ai/eventId`，新回合的流式助手片段没有 ID。例子为用户事件 `385` 携带 `132c29e8-85a4-47d0-aa4f-e708cd9146ab`，下游助手事件 `390`。 |
| 一次允许和拒绝 | PASS | `accept-edits` 模式下实际触发终端权限。请求 `c3a6f3e6-f84c-4888-9539-151812db97cd` 以 `reject_once` 回答，工具失败且未写拒绝目标文件。请求 `2c6d73c2-b000-41af-a508-e5f2c46c17b5` 仅答 `allow_once`，同一工具读回合成标记。请求里的命令来自 `toolCall._meta["cognition.ai/editableCommand"]`，可与同一 `toolCallId` 在早先 `tool_call.rawInput` 的精确命令核对。 |
| 长工具取消和另一个连接 | PASS，跨连接交互为原生限制 | 请求 6 原生工具进入 `in_progress`；第二连接对同一 ID 的 `session/load` 返回 `-32015`，原文为 `Session 'bristle-relish' is already open in another process (PID 179874). Close the other instance before opening it here.`。原连接 `session/cancel` 后原请求约 1 ms 回到 `stopReason=cancelled`。 |
| 设置 | PASS | `session/set_config_option` 由 `configOptions` 读回 `accept-edits → smart → accept-edits` 和 `swe-2-high → adaptive → swe-2-high`；探查中也验证了 `ask` 模式，但该模式不执行这批终端夹具。 |
| 关闭和所有权 | PASS | `session/close` 返回 `{}`，持久会话 ID 和计数不变。独立 `--process-model daemon` 连接的列表在另一个连接加载后报 `daemon/sessionStatus={state:"idle",held:true}`，关闭后 `held:false`。列表只读，不抢占 holder。 |
| Desktop 侧可见性 | 共享库有证据，GUI 待目视 | Desktop 注册 `devin-cli` 的证据保存在上轮。本轮已登录的 CLI/ACP 和 Muse 确认的 Desktop 会话库共享记录。独立 Desktop 窗口在信任隔离工作区后没有暴露可读的聊天 renderer，本机默认 Desktop CDP 端点也不可达。需要在 Desktop 的该隔离项目会话列表目视核对 `bristle-relish`。未导航用户窗口。 |

**最终判断为部分可达。** 共用持久目录、历史及 daemon，原生持有连接独占写入和活回合交互。可以接入 ACP 作为后台传输，保留 CDP 处理编辑器持有的回合；后台观察使用原生列表的持有状态，外部持有期间不加载抢占。已对测试会话执行原生 `session/close`，持久记录保留用于目视核对。

补查原生 `session/new` 的 `_meta["cognition.ai/persistOnCreate"]=true`。隔离空会话 `cherry-haircut` 在关闭前后都能用精确 cwd 列到。关闭回复为 `{}`。测试会话已关闭，回执为 `devin-acp-316-persist-new.json`。

### Devin Desktop 会话列表与历史复验

基线 `e20d058a`。本轮只用 `~/atest/backend-accept/devin-acp/probe-L74RvN` 的已知测试会话 `bristle-relish`。新 profile 停在 `Welcome to Devin` 的登录页。随后用本机已登录的 Desktop 原生新窗口打开同一隔离目录。工作区是空 Git 项目，使用界面仅信任该目录以启用 Devin 面板，结束时恢复受限模式。

| 项目 | 结果 | 原生证据 |
| --- | --- | --- |
| ACP 创建的会话出现在 Desktop 列表 | PASS | ACP 3000.16.16 以精确 cwd 查到唯一原 ID `bristle-relish`，标题为 `Return the specified backend seed identifier`。用该标题在 Desktop 历史列表找到条目，点击后的原生日志使用 `session=devin-acp_devin-cli_bristle-relish`。按短 ID 直接搜不到条目，因此使用标题定位、原生日志定 ID。 |
| 打开并显示原历史 | FAIL | 出现同名标签和正确项目的输入栏，其正文为空。Desktop 的 `desktop-operations.log` 两次报告 `operation=session_load_local phase=failed`，原生操作 ID 分别为 `15` 和 `25`。第二次在关闭测试标签后重新打开。独立 ACP 在首次失败后以精确 cwd 观察到 `held=false, state=idle`。日志未提供失败的 RPC 原因。 |
| Desktop 原会话续写，ACP 反向读回 | BLOCKED | 原生打开失败，未获得可发送的原会话绑定，因此未从空面板提交。关闭测试窗口后，ACP `session/list` 仍有同一 ID，`session/load` 的 21 条文本事件（包含 ID 和哈希）与验证前完全一致。两次 ACP 加载均按原 ID 调用 `session/close`，返回 `{}`；未新建原生会话。 |

**结论**。ACP 到 Desktop 的会话列表互见已在实机验证。Desktop 的原生历史加载与反向续写在本次环境中仍未通过。原有单写者证据和保留窗口路由的决定仍成立。该失败发生在直接操作 Desktop 时，本轮未加载 RA 候选。隔离窗口均关闭，既有 Desktop 进程未重启。截图及精确原生证据见 `_shots/backend-probe/devin-visual-gate/receipts.json`、`desktop-loads.json`、`history-title-filter.png`、`retry-content.png`、`before.json` 与 `after.json`。

### Devin Desktop 加载失败的关闭前后对照

基线 `eab0c133`。Desktop `3.16.16-1796313491`，CLI `3000.16.16`，ACP 以 `--process-model daemon` 启动。在空 Git 项目 `~/atest/backend-accept/devin-acp/history-check-h9ufun63` 新建两个测试会话。目录按精确 cwd 过滤，原生回放只请求这两个 ID。

| 项目 | 结果 | 原生证据 |
| --- | --- | --- |
| ACP 首发和 Desktop 列表 | PASS | `sulfuric-silkworm` 首轮返回 `stopReason=end_turn`。原生用户消息 ID 为 `4b39093e-db35-4fa3-b1b3-c595b103d0f3`。ACP 列表报告 `held=true, state=idle` 时，Desktop 历史仍能查到该会话。 |
| ACP 仍持有时由 Desktop 加载和续写 | 加载 FAIL，续写 BLOCKED | Desktop 打开同一 ID，原生操作 `window6/id=10` 返回 `session_load_local phase=failed`，提供方的 `session/load` 回 `-32015`。正文未加载，未从空输入框发送。 |
| ACP 原生关闭后由 Desktop 加载 | FAIL | 原连接 `session/close` 返回 `{}`，独立 ACP 列表报告 `held=false, state=idle`。重开隔离窗口后 IDE 视图的 `window7/id=8` 和 Agents 视图的 `window7/id=50` 均返回 `session_load_local phase=failed`，提供方均回 `-32015`。Agents 视图明示 `This session is open in another window or terminal (PID 399799)`。该 PID 属于本轮 ACP 启动的原生 daemon，在 QA ACP 客户端退出后仍存活。 |
| ACP 原 ID 回放 | PASS | `session/load` 回放首轮用户和助手文本事件 `2`、`43`，两个合成标记均匹配。回放后关闭返回 `{}`。 |
| Desktop Local 新建 → ACP 目录与回放 | PASS，需先释放 Desktop 持有 | Agents 视图用 Local 为同一项目新建 `seasoned-afternoon` 并收到预期回复。ACP 精确 cwd 列表确认同一 ID。窗口打开时 ACP `session/load` 回 `-32015`，点名该 QA 窗口的提供方进程 PID `407248`。关闭隔离窗口后，ACP 读取同一 ID，用户和助手的事件 `2`、`43` 与合成标记一致，`session/close` 返回 `{}`。 |

**能力声明建议仍为部分可达。** 已验证共享目录，Desktop 写入的历史可在关闭其持有窗口后由 ACP 回放。ACP 创建的会话在 Desktop 上仍受原生锁限制，且 `session/close` 返回成功和列表的 `held=false` 都不足以确认 Desktop 能接手。沿用单写者规则，以目标传输的原生加载结果确认交接。遇到 `-32015` 时向用户说明原生会话仍被持有，保留按归属传输路由，避免自动抢占或从空面板重发。本次直接操作原生 Desktop 和 CLI，未验证 RA 入口会如何展示这条拒绝。

两条会话均按原 ID 原生关闭，保留持久记录。测试窗口已关闭，原有窗口仍在，隔离目录的信任设置恢复为受限模式。回执在 `_shots/backend-probe/devin-history-followup/receipts.json` 与 `acp-receipts.json`，原生锁提示和反向回放对照截图为 `agents-seed-open.png`、`reverse-local-result.png`。

## Cursor / Grok Build

### 旧 Cursor CLI 的认证门槛

PATH 中原 CLI 为 `2025.10.22-f894c20`，其帮助没有 ACP。按 [官方发行脚本](https://cursor.com/install) 的版本与下载地址，在 `_shots/backend-probe/` 解包独立的 `2026.12.02-8b70b6c` CLI，包哈希保存在 `cursor-2026.12.02.sha256`。没有运行安装脚本，也没有替换系统 CLI。

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| `initialize` | PASS | 新 CLI 的 `agent acp` 握手为 ACP v1，声明 `loadSession`、`sessionCapabilities.list`、图片、HTTP/SSE MCP，embedded context 为 false，认证方式为 `cursor_login`。见 `cursor-acp-handshake.json`。协议要求先核对列表能力。[ACP Session List](https://agentclientprotocol.com/protocol/v1/session-list) |
| `session/list`（cwd）和 `session/new` | BLOCKED | 精确测试 cwd 的两个请求均返回 `-32000`、`Authentication required`，其中新建请求携带非空 stdio MCP 配置。无本轮 Cursor 原生 ID。见 `cursor-acp-handshake.json`、`cursor-acp-native.json`。 |
| `session/load`、prompt、权限、取消、排队和设置 | BLOCKED | 认证前没有创建成功的原生会话。未实测模型和模式写回、权限 optionId、取消终态、历史完整性和消息 ID。 |
| 图片、项目文件、MCP 注入 | BLOCKED | 握手的图片与 MCP 能力和实际执行分开记。非空 MCP 的新建在登录处被拒，未出现 `server/discover`、`tools/list` 或 `tools/call`。 |
| ACP、编辑器、终端 CLI 三向目录边界 | BLOCKED | 隔离项目没有成功的 ACP 会话可用来对照，`session/list` 也未能返回真实列表。不能判定三者隔离或互见。 |

该轮无法判断 Claude 模式的可达性。已实现的 ACP 入口拒绝未经认证的会话创建和目录读取。以下为已登录的 Grok 续测。

### Grok Build 3.32.25 与 CLI 2.0.9

续测从干净的 `repair/v566` 提交 `a8ebf358` 开始。系统安装包仍名为 `cursor`，版本为 `3.32.25-1796160219`。Grok CLI 为 `2.0.9 (a43f92cc35ed, public 1.0.100) [unified]`。用已有登录状态运行 `grok agent stdio`，只操作隔离 Git 项目 `~/atest/backend-accept/grok-acp/probe-985IBP`。本轮唯一的原生会话 ID 为 `2545e85a-671f-427b-8764-b9ead637ac41`。

| 项目 | 结果 | 关键原生回执和边界 |
| --- | --- | --- |
| 握手与认证 | PASS | ACP v1，认证方式 `cached_token`、`grok.com`。`initialize` 声明 `loadSession`、`sessionCapabilities.list/resume/close`、`promptCapabilities.image/embeddedContext` 和 HTTP/SSE MCP。响应未给出 `agentInfo`，CLI 版本来自 `grok --version`。 |
| 首发和多轮续写 | PASS | 原生请求 `4` 和 `10` 在同一 ID 返回 `stopReason=end_turn`，均命中各自的合成输出哈希。原生终态含 `_meta.sessionId/requestId/promptId`，没有验证任意客户端消息 ID 会被原样回显。 |
| 目录与持久化 | PASS | 新建前无过滤列表总数为 0。新建后精确 `cwd` 列到该 ID，父目录过滤返回 0，无过滤列表总数为 1。`~/.grok/agent-host/sessions/` 计数从 3 到 4，本轮 ID 的 `session.sqlite` 和 `meta.json` 存在。编辑器 `~/.cursor/projects/` 计到 290 个项目目录。只检查目录计数和本轮 ID 的文件存在性。 |
| 新进程回放文本、工具、图片 | 内容 PASS，ID 有原生限制 | `session/load` 回放 6 个用户文本块、7 个助手文本块、2 个工具调用和 1 个用户图片块。核对了首发、续写和图片回复哈希。首条用户消息的 `_meta.messageId` 为 `33216104-6bb7-4520-b10d-1482e73115b3`，图片与同轮文本共享 `da189108-7203-49de-a6fe-910e14e8f753`。两个工具块与在线 `toolCallId` 完全一致，其中分隔符是换行。回放的助手块未提供通用消息 ID。握手虽然声明厂商回合索引，两种尝试调用的 `x.ai/session/turns/list` 和 `session/turns/list` 均返回 `-32601 Method not found`。 |
| 一次拒绝和允许 | PASS | `session/request_permission` 的请求 `0` 选择原生 `reject-once`，原轮返回 `cancelled`，拒绝目标文件不存在。请求 `1` 选择 `allow-once`，同一合成工具回报对应哈希并以 `end_turn` 结束。数字 `0` 是有效的原生请求 ID。 |
| 活回合取消 | PASS，工具进程退出未证实 | 在原生请求仍在等待期间调用 `session/cancel`，原请求分别约 36 ms、39 ms 后返回 `stopReason=cancelled`。第二次原生 `promptId` 为 `73aa05cc-2ce5-4721-8246-855c4d8461f4`，`cancellationCategory=MidTurnAbort`。未观察到预期的独立长工具 PID，不能据此确认杀掉了工具进程或验证第二写者。 |
| 模型、模式 | PASS | 模型通过 `session/set_config_option` 读回 `grok-4.7 → default → grok-4.7`。模式来自独立的 `modes` 字段，`session/set_mode` 配合原生 `current_mode_update` 确认 `default → plan → default`。不要把模式当作模型配置项。 |
| 关闭 | PASS | 原连接、重新加载连接与补探连接均取得 `_meta["x.ai/closeOutcome"]="closed"`。关闭后按相同 cwd 仍可列到该 ID，持久化目录保留。 |
| RA 窗口发现、目录和控件 | 该安装版本的原生限制 | [现有发现入口](../../server/drivers/cursor/discovery.mjs) 和 [启动脚本](../../scripts/start-cursor.sh) 依赖 CDP。使用独立 profile 和 `--remote-debugging-port=0` 启动，程序退出 1，原文为 `--remote-debugging-port is not supported in this build. Debugger switches work only in development builds.`。普通启动的同版本对照出现隔离窗口 `probe-985IBP - Grok Build`。本轮没有可用的编辑器 CDP 连接，无法走 RA 核对窗口列表、控件和历史。厂商确认打包版 3.32+ 关闭了这些调试入口。[Grok Build 团队说明](https://forum.cursor.com/t/cursor-fails-to-launch-silently-without-showing-any-gui-error-message-or-crash-dialog/179312/22) |
| 两路目录与反向互见 | 部分实测，GUI 待目视 | 登录后的 ACP 无过滤列表在测试前为空，编辑器项目目录非空。测试后 ACP 仅列到新建的 CLI ID，支持两份目录的判断。独立窗口没有创建编辑器测试会话。Grok Build 普通界面是否显示本轮 CLI ID 仍待在该隔离项目目视，编辑器新建会话能否通过 ACP 原生发现也尚未用新建隔离 ID 验证。 |

**Claude 模式部分可达。** 已登录的 CLI 后台可以执行并读回历史。已观察到两份存储和各自的目录范围，架构归属为范式 B。当前安装的 Grok Build 无法通过 RA 现有 CDP 传输管理，双路并管未达到第二阶段的执行条件。本轮停在探查，未接入 ACP 路由，也未修改旧 Cursor 驱动。

本轮只新建上述一个 CLI 会话，已关闭，保留原生记录用于隔离项目目视核对。两个测试窗口单元均已退出，未启动正式环境切换。机器回执位于 `_shots/backend-probe/grok-209-native.json`、`grok-209-boundaries.json`、`grok-33225-cdp-refusal.log` 和 `grok-33225-desktop.log`。历史仅保存结构、原生 ID、类型和合成内容的哈希。

### Grok Build 编辑器传输复核

基线 `232d981b`，仅在 lihe 使用 `probe-985IBP`。Gro﻿k Build 仍为 3.32.25，CLI 为 2.0.9。旧的 CDP 失败在相同安装版本复用原始启动回执。普通启动分别核对了新 profile 和原有登录环境中的新窗口。新 profile 的欢迎页要求登录，普通窗口的项目选择器可切到隔离项目。未启动正式服务操作。

| 候选 | 判定 | 依据 |
| --- | --- | --- |
| 现有 `cursor:cdp` | 不通 | 旧探查在隔离实例用 `--remote-debugging-port=0` 收到退出 1。厂商确认从 3.32 起阻止打包版的调试启动参数，以防本地进程附加调试器。普通窗口可以完成真正的 Agent 会话。现有调用链为 `server/windows.mjs` → `cursor/discovery.mjs` → `shared/window-discovery.mjs` → `editorWorkbenches`，要求 `/json/list` 提供可附加的 workbench。窗口项目和控件逻辑都位于这一连接之后，修改标题匹配或延长等待无法使连接出现。[厂商说明](https://forum.cursor.com/t/cursor-fails-to-launch-silently-without-showing-any-gui-error-message-or-crash-dialog/179312/19) |
| 内部调试菜单或扩展接入 | 没有已验证的传输 | 现有驱动通过 workbench 服务和 React 读写原生会话。厂商公告说明新版 Agents Window 不再建立在原 VS Code 内部接口上。未找到公开的扩展 API 可按本地编辑器原 ID 列历史、续写及响应审批。[新版 Agents Window](https://forum.cursor.com/t/cursor-is-now-grok-build/179623/1) |
| Remote Control、My Machines、Cloud Agents API | 另一个使用范围 | 厂商的远程入口面向其应用或注册到后端的 worker。公开 HTTP API 按云端 Agent 管理。没有找到这些入口可以让 RA 按原 ID 接管普通本地编辑器对话的契约。本轮未注册设备或开新云会话。[Self-hosted Machines](https://docs.grok.com/build/agents-window/cloud-agent/self-hosted) · [API 概览](https://docs.grok.com/build/agents-window/api) |
| TypeScript SDK、Python SDK、SDK Bridge | 可作为独立 Agent 后台，不能据此接入现有编辑器会话 | 本地列表和恢复使用 SDK 的 store，文档示例创建 `agent-<uuid>`，云端使用 `bc-<uuid>`。SDK 独立鉴权。已有公开契约没有说明能够按本轮编辑器 UUID 读取原对话和实时待办。SDK 本地 headless 工具权限也需要单独适配。本轮未启动 SDK 会话。[TypeScript SDK](https://docs.grok.com/build/agents-window/sdk/typescript) · [SDK Bridge](https://docs.grok.com/build/agents-window/sdk/bridge) |
| 原生 GUI / ACP | GUI 用于本轮验收，ACP 可作为独立后台 | GUI 操作验证了编辑器会话可读写，但 UI 点击缺少可供 RA 使用的会话、回合和审批绑定。可交付的替代方案是另行接入 `grok agent stdio` 单路，能力表声明普通编辑器会话不受管、两路目录不可互见、只允许在原 ACP 会话续写。后台启动沿用可选 `RA_CURSOR_BIN`、PATH 和用户 bin 规则，复用契约、持久队列与单写者。当前代码未接入该替代方案。 |

| 目视和 ACP 对照 | 结果 | 证据 |
| --- | --- | --- |
| 在普通编辑器找 CLI 会话 | 未出现，历史无法打开 | 在已选择 `probe-985IBP` 的窗口里，`Chats` 分别按 `2545e85a-671f-427b-8764-b9ead637ac41` 和合成回复标记的唯一后缀搜索，均为 `No Results`。同一搜索可找到本轮编辑器会话，点击后回读其回复。CLI 独立 `session/load` 能按原 ID 读回合成标记并关闭原会话。 |
| 在同一项目新建普通编辑器会话 | PASS | 选择 `This Computer` 和 `probe-985IBP`，提交一条无工具合成提示，返回预期标记，再经 `Chats` 正对照打开历史。项目专属 `agent-transcripts` 下本轮唯一目录及同名文件标识为 `984da2b7-5669-48d2-9623-e6fed8eeebf3`，只查看文件名，不读取文件正文。 |
| ACP 找编辑器会话 | 未出现 | 新建后按精确 cwd 和无过滤各调用 `session/list`。两次均 1 条、无下一页，均命中 CLI 测试 ID，均没有编辑器 ID。 |

**结论**。同一隔离项目验证了这两个本地入口的双向目录隔离。已安装版本缺少可以交付给 RA 的编辑器传输，双路并管条件仍未满足。旧 `cursor:cdp` 保留给能公开提供 CDP 的兼容版本。当前不调整能力、桌面启动器或产品源码。

编辑器会话 `984da2b7-5669-48d2-9623-e6fed8eeebf3` 使用新 Agents Window 自带的 Archive，界面离开该会话。CLI 会话 `2545e85a-671f-427b-8764-b9ead637ac41` 重新加载后执行 `session/close`，仍保留原生记录。两个 QA 窗口已关闭。原始材料在 `_shots/backend-probe/grok-gate-visual/`，其中 `acp-visibility.json` 只含本轮 ID、计数和哈希，检索截图只保留 QA 结果。默认登录窗口在归档后自动切到另一个会话，立即关闭窗口并丢弃该过渡截图。未展开或查询其它会话历史。

### Grok ACP 接入与候选复测

本地候选在现有软件 ID `cursor` 下注册 `cursor:acp`。CLI 使用 `grok agent stdio`，可以用 Grok 自带的 `agent` 别名启动。PWA 和 MCP 将后台会话标为 Grok ACP，和兼容旧版的 CDP 会话按项目统一展示。会话路由与存储仍各自独立。Grok Build 3.32 起的普通编辑器会话不受 RA 管理，依据是本节之前的打包限制和两个隔离会话的双向目录核对。

| 验证 | 结果 | 原始回执 |
| --- | --- | --- |
| 原生空会话和模式 | PASS | 隔离会话 `19945521-6cd7-4ce1-b912-2d22ee5d96cd` 在首发前的目录计数为 0。原生 `session/set_mode(plan)` 返回 `{}`，`current_mode_update` 确认，关闭重载后仍是 `plan`。恢复原模式后收到 `closeOutcome=closed`。见 `grok-ra-contract.json`。 |
| 候选运行时首发、续写与回放 | PASS | Grok CLI 2.0.9、ACP v1、`protected=false`。隔离会话 `0018090d-d922-4a8f-997f-980d47a53262` 先以本地新建绑定列出。两轮原生结果 `1889420f-465f-49ea-96f2-e11d385c5e45`、`22fddb2e-8fa8-43e4-aefc-9145d94cb79f` 均为 `end_turn`，与用户回放 ID 一致。恢复模式后，最后的原生关闭回执为 `notResident`，会话已释放，持久历史保留。见 `grok-ra-driver-native.json`。 |
| RA PWA 与 MCP 入口 | 离线 PASS | 协议夹具覆盖真实入口注册、PWA 后台发送后 MCP 读回、原生数字审批 ID、取消、持久排队和迟到回执。实机复测直接调用候选运行时，使用隔离 Git 项目。 |

能共享的是 RA 中的项目目录。活回合、权限及设置按拥有会话的传输路由。Grok 历史里没有助手消息 ID，显示键由 RA 生成并标注。普通编辑器没有可交付的按原 ID 管理接口，Grok CLI 作为范式 B 的后台侧接入。旧版 Cursor 在可用 CDP 上继续沿用旧路由。

## Antigravity App / agy

NUC 的 Antigravity App 启动日志报告 `2.38.0`，CLI 包装器报告 `1.5.23`。只用 `~/atest/agy-accept/desktop-probe-3rbJze/project` 的隔离 Git 项目。CLI 沿用本机包装器。桌面创建专用 profile，并用隔离目录覆盖 `~/.gemini` 和 `.config`，保持原网络防护启动入口。探针只记录目标类型、控件计数、原生 ID 和哈希。

| 项目 | 结果 | 证据与边界 |
| --- | --- | --- |
| 桌面启动与 TCP CDP | 监听证实，连接 BLOCKED | 包装器保留实际启动参数。隔离 App 日志显示 `DevTools listening on ws://127.0.0.1:29473/…`，同一外层探查 shell 没有得到 `/json/version`。记录为当前防护环境下的连接边界。应用日志报告的内部 host bridge 是另一条连接。 |
| CDP pipe 窗口发现 | PASS | 同一桌面入口使用 `--remote-debugging-pipe`。`Browser.getVersion` 返回 `Chrome/152.0.7977.167`，应用启动后 `Target.getTargets` 发现三个页面目标（两个 `data:`、一个 `https:`）。探针在专用启动进程持有 pipe，已有桌面窗口的接管能力未验证。初次使用 `--version` 和 `--help` 实际拉起了应用，都由超时终止。应用版本以启动日志为准。 |
| 桌面会话列表、历史、续写、取消、审批、设置 | BLOCKED | 在隔离 renderer 可看到一个编辑器输入框及会话入口，但页面控件检查未找到打开或添加项目的入口，也未读到该隔离路径的归属证据。没有提交桌面提示。缺少新建的隔离桌面会话，因此无法核对这些动作或桌面 ID 格式。 |
| CLI 首发、存储及关闭 | PASS | 经包装器 `initialize` 返回 ACP v1。原生会话 `911636dd-8039-4811-8186-57e07b565d59` 的 `session/prompt` 返回 `stopReason=end_turn`，合成回复匹配。`session/list({cwd})` 共 25 条，只保留该项目的本轮 ID。该 ID 在 CLI 存储下按文件名命中 1 次，在所查桌面目录层级命中 0 次。`session/close` 成功，包装器退出 0，关闭后原 ID 仍可列到。 |
| 原生库与双向互见 | 分库元数据已核对，双向 GUI/ACP 实测 BLOCKED | 桌面 `~/.gemini/antigravity` 和 CLI `~/.gemini/antigravity-cli` 分别存在，顶层目录计数分别为 13 和 12。文件名证据的检索范围为存储根的下一层目录，未读取数据库或历史正文。未新建桌面会话，无法拿桌面原生 ID 对 ACP 反查。普通桌面界面是否展示本轮 CLI ID 也待隔离项目目视确认。 |

Google 文档描述了 CLI `/resume` 的桌面导入流程。导入会把上下文复制到终端会话，适合显式分叉。本轮没有操作导入。文档中支持桌面和 CLI 的 Remote Control 与云端 Remote Agents 也有独立范围。两类官方功能均无法替代对本地 ACP 目录和桌面原 ID 的核对。[桌面导入说明](https://antigravity.google/docs/cli/commands/resume/#importing-from-the-antigravity-app) · [Remote Agents](https://antigravity.google/docs/remote-agents/)

**Claude 模式部分可达。** 已证实 CLI 单路可用、桌面存在可连接的 CDP pipe，存储边界对应范式 B。当前证据不足以通过桌面接入门槛，本地候选仍由 `agy:acp` 提供会话目录与执行。将来若原生探查通过，桌面可配置独立的可选绝对路径覆盖，例如 `RA_AGY_DESKTOP_BIN`，并为显式启动报告保护状态。优先复用机器的正常桌面启动入口，CLI 的 `RA_AGY_BIN` 继续只负责 CLI。两条传输以项目、原生 ID 与传输归属绑定会话，分别持有实时写入和待办。当前未添加桌面配置项或路由。

本轮仅创建一个 CLI 会话，已原生关闭，持久记录保留供目视核对。隔离桌面探针退出时终止本轮进程。NUC 测试终端关闭回执为 `9b2e7fdd-d607-4f1c-b159-df01caad9aef`，`closed=true`。原始证据见 `_shots/backend-probe/agy-desktop-nuc.json`。

### Antigravity App 隔离项目绑定复探

NUC 在 `~/atest/agy-accept/desktop-bind-RSP1uw/project` 新建隔离 Git 项目。桌面入口从已安装的桌面项和 PATH 核对，经同一防护包装器启动。专用 `--user-data-dir`、独立 XDG 目录以及隔离挂载的 `~/.gemini` 和 `~/.config` 防止复用原桌面 profile。CLI 的 `RA_AGY_BIN` 原样保留。本轮只核验包装器配置下的行为。

| 项目 | 可达性 | 原始证据 |
| --- | --- | --- |
| 桌面版本、受保护启动、窗口发现与控件操作 | 可达 | App 日志为 2.38.0，`Browser.getVersion` 为 `Chrome/152.0.7977.167`。隔离进程的 `--remote-debugging-pipe` 可列出目标并触发引导控件，`--user-data-dir` 使用独立 profile。第一轮外层隔离遗漏设备挂载，包装器在打开 `/dev/null` 时退出 1；加入外层 `--dev-bind /dev /dev` 后复现成功，仍经原入口。TCP 沿用上轮的监听与跨命名空间连接边界。已有窗口接管和无防护机器未验证。 |
| 项目绑定与新建发送 | 部分可达，登录门槛 | 将隔离项目绝对路径作为启动位置参数传入后，两个 CDP 快照均未显示该项目或目录控件。用不传位置参数的独立启动走界面路径，通过 CDP 点击 `Explore the new Antigravity`。后续可访问性树在目标 `DCA4A4D40D51FFD53E326857121E77D4` 读到 `Welcome to Antigravity!` 与 `Continue with Google`，仍在登录前引导。操作 `1d85d497-d97b-489d-b699-f94ebe25e158`。该 ID 是 CDP 目标。隔离 profile 未登录，未选择项目，未提交桌面提示。 |
| 桌面列表、历史、续写 | BLOCKED | 登录后才能尝试将测试目录添加到桌面项目，并核对返回的项目路径与原生会话 ID。本轮没有桌面会话 ID，无法核对列表、历史身份或同一会话续写。 |
| 桌面取消、审批、设置 | BLOCKED | 需要已绑定项目的活回合、待审批请求或设置读回。本轮只验证了 CDP 引导控件。 |
| 存储与互见 | 分库元数据可核对，双向互见待实测 | `~/.gemini/antigravity` 与 `~/.gemini/antigravity-cli` 顶层子目录计数分别为 13、12。上轮已关闭的隔离 CLI ID `911636dd-8039-4811-8186-57e07b565d59` 按名称匹配，在所查桌面路径层级为 0、CLI 为 3。文件计数受范围和原生附属文件影响。只检查目录和文件名，未读取会话存储正文。无当前桌面 ID，无法执行桌面与 ACP 的同 ID 双向对照。 |

**判断为部分可达。** 受保护的 CDP pipe 可以连接隔离桌面并操作引导控件，桌面会话驱动目前缺项目绑定及原生回执。继续保留 `agy:acp`。下一轮使用已登录的独立桌面测试 profile，经官方项目入口的 Add Folder 和 Local 模式关联隔离目录，读回规范化项目路径和原生会话 ID 后再提交测试消息。若原生动作和归属验证通过，按范式 B 增加独立桌面传输，按归属路由及维持单写者。跨存储的同步或迁移能力需继续按原生 ID 验证。[Google Antigravity 项目说明](https://antigravity.google/docs/projects)

本轮会话 ID 清单为空。已按原进程关闭隔离 App，回查 CDP 控制 socket 和探查进程均已退出。NUC 测试终端关闭操作 `52f1e05e-b817-4bd6-a9cf-de64d401e686` 返回 `closed=true`。筛选回执与原始文件 SHA-256在 `_shots/backend-probe/agy-desktop-binding-nuc.json`，隔离主机的回执位于 `~/atest/agy-accept/desktop-bind-RSP1uw/`。

### Antigravity App 已登录防护主 profile 复探

NUC 新建隔离 Git 目录 `~/atest/agy-accept/desktop-signed-in-57Hylu/project`。使用当前防护主 profile 的运行实例做只读探查。桌面启动项与 PATH 解析到同一防护入口，桌面 Electron 主进程 `923777` 与包装器子进程在同一网络命名空间。主 profile 的 `SingletonLock` 指向该进程在命名空间内的 PID `2`。依据用户确认使用已登录的 profile，本轮未读取登录状态文件。

| 项目 | 可达性 | 实测依据 |
| --- | --- | --- |
| 受保护的现有桌面进程 | 可达 | 启动项、防护子进程、Electron 所在命名空间和 profile 单实例锁互相吻合。只读预检操作 `35b108e4-6aef-4601-a0d4-6df6e432a1e3`。 |
| 为现有主 profile 建立 CDP 连接 | BLOCKED | 现有进程及正常桌面启动项都没有 `--remote-debugging-pipe` 或 `--remote-debugging-port`。检查到的 profile 未发现 `DevToolsActivePort`。命名空间内两个 loopback 监听未取得 CDP 身份回执。其端口用途未确认。操作 `21884051-2c93-4267-a3ce-8413ad00d538`。 |
| Add Folder、Local 与项目路径读回 | BLOCKED | 同一保护进程在系统无障碍总线可见，能定位一个顶层 frame。按角色探查时，其子节点未返回可访问对象，无法定位 Add Folder。操作 `762368f4-b337-43ec-a716-90e81f5fb7da`。未向界面发输入。 |
| 新建发送和原生会话 ID | BLOCKED | 缺少项目路径读回与可操作的 renderer。未创建桌面会话。 |
| 桌面列表、历史、续写、取消、审批、设置 | BLOCKED | 当前已登录运行实例未提供已确认的 CDP 连接，也没有本轮隔离会话可供操作。 |
| Desktop → ACP、ACP → Desktop 双向互见 | BLOCKED | 没有新建且已绑定的桌面会话，无法取得同项目的双向对照。沿用前两轮分库存储的文件名与目录证据。 |

**驱动可行性仍为部分可达。** 上轮从受保护启动时持有的 pipe 能做 CDP 探查。本轮的主 profile 正由原进程持有，原进程没有可用的 CDP 连接证据。继续保留 `agy:acp`。若下一轮允许单独操作桌面应用，可在确认空闲后正常退出，再经同一防护入口启动已登录 profile，并在启动时由探针持有本地 pipe。登录和项目边界就绪后，再用界面 Add Folder 和 Local 绑定并读回路径、验证原生 ID 及会话动作。通过后按范式 B 接入桌面传输。[Electron 启动参数](https://www.electronjs.org/docs/latest/api/command-line-switches) · [Chromium CDP pipe](https://issues.chromium.org/issues/40684524) · [Antigravity 项目入口](https://antigravity.google/docs/getting-started)

本轮桌面与 CLI 会话 ID 清单均为空。复核原桌面进程仍在原命名空间，NUC 中继 `active` 且 `NRestarts=0`。RA 探查终端已关闭，操作 `215533af-305b-460f-b098-e815699ee8ee`。回执保存在 `_shots/backend-probe/agy-desktop-signed-in-nuc.json`，NUC 原始筛选证据在 `~/atest/agy-accept/desktop-signed-in-57Hylu/`。

### Antigravity 防护主 profile 启动与隔离会话实测

NUC 仅使用新建的隔离 Git 项目 `~/atest/agy-accept/desktop-live-Bf6GqC/project`。启动前没有残留桌面进程或 profile 单实例锁。通过桌面项核对的防护包装器启动已登录的主 profile，探针从启动时持有本地 CDP pipe。原生 App 为 2.38.0，`Browser.getVersion` 返回 `Chrome/152.0.7977.167`、协议 1.3，CDP renderer 目标为 `DB0F94C7AC4A247A282884E1F5CC5B28`。启动操作 `3d78231f-c619-4545-a419-c07106171bba`。CLI 对照使用服务配置中的受保护 `RA_AGY_BIN`，版本 1.5.23、ACP v1。

| 项目 | 可达性 | 实测证据 |
| --- | --- | --- |
| Add Folder 与 Local 项目绑定 | 部分可达 | CDP 点击 `sidebar-add-project-button` 与 New Project 打开系统文件夹选择器，用户选中本轮目录。随后在该项目设置的 `folders[0].resource.uri` 读回完整 `file://` 路径，操作 `f6dc31e8-ea78-49da-a300-8d6ae9ebd800`。会话选择 `This Computer`。前台命令进程的 cwd 与该隔离目录一致，证实实际执行使用 Local 目录。系统文件夹选择已由用户完成，纯 CDP 选目录未证实。 |
| 新建并发送 | 可达 | 仅调用一次 `send-button`，读到同一轮的 `user-message-content` 与 `planner-response-text`，合成回复精确匹配。原生会话 ID `91f454e1-55f8-4cf7-a4ee-de696f8d094a`，首次提交操作 `cedbefe4-3753-4267-a072-2e0cdb05b01b`。 |
| 桌面列表、打开与历史 | 可达 | `conversation-list-sidebar` 中找到该 ID 的原生链接。离开后只按同一链接重开，回读首轮两条内容标记，原生会话 ID 一致。探查操作 `76fc18a4-ca45-4b00-b3ff-b4a40e397b86`。DOM 文本节点未观察到独立的原生消息 ID。 |
| 续写 | 可达 | 同一原生会话里一次提交续写，再次读回匹配的用户与助手标记。续写探查标识 `agy-local-continue-desktop-live-Bf6GqC`，回读操作 `af11624d-c022-48f8-b559-c692e64d93ae`。 |
| 原生审批 | 可达 | `interaction-takeover-card` 显示 `sleep 60`。仅提交值 `1` 的 `Yes, allow this time`，随后验证本项目 cwd 下的对应命令进程启动。审批操作 `2f13843e-dd1b-4e78-a237-8ac60e863fdb`。该回执关联原生会话及精确命令，审批卡未读到独立原生请求 ID。 |
| 停止文本生成与批准后的前台命令 | 可达 | 找到原生 `input-cancel-button`，标签 `Cancel (Ctrl+D)`。文本轮提交、确认后点击该控件，停止控件随后消失。用新的一次许可批准 `sleep 20` 后从同一控件停止，精确匹配隔离 cwd 的进程 `933492` 在点击后约 7 ms 退出，原会话不再忙碌或待审批。复验操作 `6d0d318b-9d4b-4ca3-89cc-9e1756a3cc61`。第一次用旧停止按钮选择条件漏检了 `sleep 60` 的控件，未声称取消了那一轮。 |
| 设置 | 部分可达 | 同一测试会话的原生权限档由 Default 切到 Request Review，CDP 读回后用于审批，验后恢复 Default。模型读回 `Gemini 4 Hydrogen High`。模型写入与独立 effort 的作用域未验证。操作 `7e9067f9-48ef-46f4-8175-c2b5627a0015`。 |

**双向互见。** 同隔离项目的 CLI 原生会话为 `d946c87b-7993-41f3-9465-de8106083bb9`。其 `session/prompt` 返回 `stopReason=end_turn`，合成回复匹配。ACP `session/list({cwd})` 返回 29 项，按本轮项目路径与两个原生 ID 二次筛选，仅命中 CLI ID。桌面默认 picker 的正对照返回一条 `fastpick-item-91f454e1-55f8-4cf7-a4ee-de696f8d094a`；用该 CLI 会话的实际标题精确搜索，返回 0 条并显示无结果。两个方向都核验了本轮测试 ID，结论为 **常规目录分开且本轮未互见**。未测试显式导入或跨传输接管相同活回合。

**驱动建议。** 范式 B 双路并管已有隔离实机依据。保留 `agy:acp`，桌面侧使用从保护入口启动时持有的 CDP pipe。先接入已绑定项目后的原生动作，项目选择保留系统文件夹选择。按规范化项目路径、原生会话 ID 和传输归属建立绑定，使用一次提交、单写者和原 ID 对账。已有桌面进程的事后接管、DOM 消息 ID、审批请求 ID 及模型写入仍需单独验证。项目选择使用系统对话框，符合官方的 Add Folder 和 Local 流程。[Antigravity 项目说明](https://antigravity.google/docs/projects) · [XDG FileChooser](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.FileChooser.html)

**收尾。** 桌面测试会话 `91f454e1-55f8-4cf7-a4ee-de696f8d094a` 已离开视图并归档，活跃目录回查为 0 条同 ID。CLI 会话 `d946c87b-7993-41f3-9465-de8106083bb9` 原生 `session/close` 返回 `{}`，历史保留。探针执行 `Target.detachFromTarget` 成功，并关闭私有控制 socket。Electron 在底层 pipe 断开时会退出，因此独立单元仅保留没有探查入口的 pipe 以维持桌面运行。正式桌面 PID `928796` 仍在防护命名空间，中继 PID `888353`、`NRestarts=0`。探查终端已关闭，操作 `78a58c6d-372e-4963-bf4e-2409af85ab06`。[Electron pipe 生命周期源码](https://github.com/electron/electron/blob/main/shell/browser/electron_browser_main_parts.cc)

筛选后的回执、原生 ID 和校验值见 `_shots/backend-probe/agy-desktop-live-nuc.json`，NUC 原始筛选回执位于 `~/atest/agy-accept/desktop-live-Bf6GqC/`。离线全量回归 479 通过、0 失败，六项 check 全过。

### Antigravity CLI 的 RA 目录与续写复验

本轮按 CLI 单路验收。只用 NUC `~/atest/agy-accept/ra-visual-289nOF`，先由包装器 `agy acp` 新建并发送一轮，再使用原生 `session/close`。已配对的专用浏览器核对 NUC v570 的页面资源和 Service Worker。未加载本地候选到正式服务。

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| CLI 会话出现在 RA 统一目录 | PASS | CLI 1.5.23 / ACP v1 的原生会话 `e24874b6-5a4c-4384-8891-d2d130a74876` 首轮为 `stopReason=end_turn`。RA MCP 按 agy 列出同一 ID 和精确项目，PWA Antigravity 项目下出现同一会话卡片。点击卡片打开并读回 CLI 首轮原生回复。 |
| PWA 在原会话续写 | PASS | 操作 `7ed672d9-9f3a-4517-a0d9-9dd155d8c557`，原请求标识 `1e3b4dc393e64d19af5f38b92a38f6cc`，回执绑定同一项目和会话。PWA 和 `read_session` 都读回两条用户消息和两条助手回复，续写只出现一次。普通历史片段使用 `agy-replay-*` 显示键，不能作为原生消息 ID。 |
| RA 桌面覆盖 | 未接入 | 正式能力回执对 agy 只列 `agy:acp`，`protocol_version=1`、`protected=true`。前次桌面隔离探查能通过 CDP pipe 枚举页面，未拿到项目归属或会话控制证据。同一个前次 QA ID 在 CLI 路径命中 1 次，在所查桌面路径命中 0 次。此证据支持存储与 RA 目录边界，桌面 GUI 的双向互见仍未验证。本轮按范围未打开桌面窗口，也未新建桌面会话。 |

本轮唯一的会话 `e24874b6-5a4c-4384-8891-d2d130a74876` 由 `manage_session(action=close)` 操作 `58769eea-2f0c-43c2-8452-7078a02eeea3` 确认关闭，原生历史保留。专用 PWA 标签和本轮启动的浏览器进程已退出，测试终端关闭操作 `1c379d3f-7a80-4604-a857-4ed093f04684` 返回 `closed=true`。回执和截图见修复树 `_shots/backend-probe/agy-visual-gate/`，原始 PNG 在 NUC 隔离项目的 `evidence/`。

### Antigravity 桌面候选驱动复验

在 NUC 启动了独立候选 pipe owner，启动操作 `5259dd72-83b7-4add-aadb-d112476e3d26`。实际保护入口为已安装的桌面包装器，`protected=true`。Antigravity 2.38.0，CDP 1.3。此前已绑定的隔离项目为 `~/atest/agy-accept/desktop-live-Bf6GqC/project`，原生项目 ID `0627de4d-587c-402a-a213-9067222b58a4`。读取了该项目的原生资源 URI，只打开本轮的测试会话。

| 验证 | 结果 | 证据 |
| --- | --- | --- |
| 新建、目录与历史 | PASS（候选原生驱动） | 操作 `1068c7f3-6c0e-4d6d-b26e-4aae4a0759e6`。先记录发送边界，首次发送绑定会话 `1154068f-f552-4126-9c95-a15ad3f6274b`。回执 `submitted`，终态 `completed`。目录包含同一个 UUID，读回的两条文本记录角色、显示键与哈希均已保存。 |
| 原会话续写和设置 | PASS（候选原生驱动） | 操作 `a71d902b-1236-48de-a880-f2b4fa538543`。续写在原 UUID 完成，合成回复匹配。模型读回 `Gemini 4 Hydrogen High`，权限从 `default` 切换到 `request_review`，验后回到 `default`。 |
| 审批与运行中停止 | PASS（候选原生驱动） | 首次观测到权限卡却无可用选项 ID。原生控件回执 `be0b72bf-852a-41e2-8f49-aaa0997e42ff` 显示 label 文本包含数字序号和换行，候选补上归一化并核对原生选项值。复验 `6d2938f9-4b1c-4184-90be-0a3193d0ac83`，待办 `desktop-permission-1ccf5c27c9d6b12e647a504fac9ddbe4`，只批准本次。由项目 cwd 核对到工具 PID `940602`；点击停止后读回 `cancelled`，工具已退出。 |
| 归档与收尾 | PASS | 同一复验操作返回 `archived=true` 和原 UUID。目录复查该项目的会话为 0，探针连接已关闭，桌面 owner 单元保持 active。3939 仍由原中继 PID `888353` 监听。RA 测试终端关闭操作 `adc66b23-c229-47bb-92d1-e3fce8f93031` 返回 `closed=true`。 |
| 无防护启动 | PASS（隔离夹具） | PATH 发现普通程序后报告 `protected=false`。覆盖握手、第二控制者拒绝、释放后重接与 pipe 保留。NUC 实机沿已配置的防护入口验证。 |
| PWA、MCP 入口 | PASS（隔离回归） | PWA 从概览按原 ID 打开并由共享驱动发送。MCP 挂接首次出现的会话 ID，回归覆盖 WAITING、批准、取消和双路目录。实机候选探针直接调用共享驱动。 |

现有分库和双向未互见的结论沿用上一轮的两侧原生 ID。已有项目的桌面 CDP 接入可行。纯 CDP 选目录、模型写入、独立 effort、完整工具与附件历史继续单独标明。原生会话以 UUID 标识；回执中的消息、轮次和审批观察键来自本轮 DOM 证据。候选原始回执在 NUC 的 `~/atest/agy-accept/desktop-driver-i9eN5e/`，本地筛选回执在 `_shots/backend-probe/agy-desktop-driver-nuc.json`。

## 测试资源与后续门槛

- 一次性探针和机器回执均在 `_shots/backend-probe/`，没有修改产品源文件。测试产物仅包含合成数据。
- Cascade 名称出现在 Desktop 旧导航动作中，Local 结论以 `devin-cli` 连接器、实际 CLI 握手和精确 session ID 为证据。新建账号或改登录状态不属于本轮现有凭据验证。

- Codex 测试线程 `01a240de-f4e9-7690-a77a-1dcb9423c36f`、`01a240e1-0138-7df2-b67b-4ba9fd67fa1e`、`01a240ec-8c01-72a1-b8d5-b98150ba8d7f`、`01a240ee-70e9-7550-bc61-1d5045240416` 已通过 `thread/archive` 归档，并按原 ID 在 `thread/list(archived=true)` 读回。见 `codex-archive-verification.json`、`codex-editor-archive.json`。
- 初轮 Devin 测试会话 `busy-roast` 已原生关闭。旧 Cursor CLI 的认证探查未创建会话。后续隔离会话和窗口的关闭证据见各软件的续测记录。
