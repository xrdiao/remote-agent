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

## Cursor

PATH 中原 CLI 为 `2025.10.22-f894c20`，其帮助没有 ACP。按 [官方发行脚本](https://cursor.com/install) 的版本与下载地址，在 `_shots/backend-probe/` 解包独立的 `2026.12.02-8b70b6c` CLI，包哈希保存在 `cursor-2026.12.02.sha256`。没有运行安装脚本，也没有替换系统 CLI。

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| `initialize` | PASS | 新 CLI 的 `agent acp` 握手为 ACP v1，声明 `loadSession`、`sessionCapabilities.list`、图片、HTTP/SSE MCP，embedded context 为 false，认证方式为 `cursor_login`。见 `cursor-acp-handshake.json`。协议要求先核对列表能力。[ACP Session List](https://agentclientprotocol.com/protocol/v1/session-list) |
| `session/list`（cwd）和 `session/new` | BLOCKED | 精确测试 cwd 的两个请求均返回 `-32000`、`Authentication required`，其中新建请求携带非空 stdio MCP 配置。无本轮 Cursor 原生 ID。见 `cursor-acp-handshake.json`、`cursor-acp-native.json`。 |
| `session/load`、prompt、权限、取消、排队和设置 | BLOCKED | 认证前没有创建成功的原生会话。未实测模型和模式写回、权限 optionId、取消终态、历史完整性和消息 ID。 |
| 图片、项目文件、MCP 注入 | BLOCKED | 握手的图片与 MCP 能力和实际执行分开记。非空 MCP 的新建在登录处被拒，未出现 `server/discover`、`tools/list` 或 `tools/call`。 |
| ACP、编辑器、终端 CLI 三向目录边界 | BLOCKED | 隔离项目没有成功的 ACP 会话可用来对照，`session/list` 也未能返回真实列表。不能判定三者隔离或互见。 |

**本轮环境无法达到 Claude 模式。** 证据是已实现的 ACP 入口拒绝未经认证的会话创建和目录读取，缺少测试凭据。推荐保持 CDP，暂不新增默认 ACP、目录合并或隔离能力声明。需要已登录的隔离 CLI 核验存储边界后才能判断长期可达性。

## 测试资源与后续门槛

- 一次性探针和机器回执均在 `_shots/backend-probe/`，没有修改产品源文件。测试产物仅包含合成数据。
- Cascade 名称出现在 Desktop 旧导航动作中，Local 结论以 `devin-cli` 连接器、实际 CLI 握手和精确 session ID 为证据。新建账号或改登录状态不属于本轮现有凭据验证。

- Codex 测试线程 `01a240de-f4e9-7690-a77a-1dcb9423c36f`、`01a240e1-0138-7df2-b67b-4ba9fd67fa1e`、`01a240ec-8c01-72a1-b8d5-b98150ba8d7f`、`01a240ee-70e9-7550-bc61-1d5045240416` 已通过 `thread/archive` 归档，并按原 ID 在 `thread/list(archived=true)` 读回。见 `codex-archive-verification.json`、`codex-editor-archive.json`。
- Devin 测试会话 `busy-roast` 已原生关闭。Cursor 没有创建成功的测试会话。所有本轮创建的 GUI 测试单元均已关闭。
