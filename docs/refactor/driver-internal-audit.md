# 驱动内部调用与重复实现审计

审计产品源码 `repair/v566` 的 `1f1549c`。各节未加前缀的 `文件:行号` 从对应的 `server/drivers/<app>/` 起算，`shared/` 从 `server/drivers/` 起算。PWA 指 WebSocket 会话操作，MCP 区分任务 `submit_task` 与直接 `send_message`。“发送回执”区分原生接受与执行终态。

## 风险顺序与合并方向

| 风险 | 发现 | 合并基准与风险 |
| --- | --- | --- |
| 高 | Devin 两入口共用发送动作，但草稿已写、原生触发、原生接受之间缺少分阶段证据。legacy、shared ACP、Cloud 有不同触发条件，两个入口也有不同观察时序。 | 以现有 `devinSubmitComposer` 为共用入口。保留实际版本支持的原生控件，借鉴 MCP 精确会话/项目校验。把草稿版本确认和单次原生触发变成可观察步骤。不能在证据不全时再次按 Enter 或改走 Fusion 的 ACP 直发，避免重发、串会话、丢失图片/引用。 |
| 高 | Codex 窗口审批有 PWA 卡片/DOM 回退与 MCP 精确请求写入。后台审批设置中 PWA 改当前回合及后续设置，MCP 初始化新任务。 | 共享精确原生请求解析和读回，保留 UI 字段编辑及下一题。按操作意图区分当前/后续设置，保护 MCP 的绑定和审批所有者，避免响应过期请求、扩大原生权限。 |
| 高 | OpenCode 共用发送 POST，但 PWA 的 SSE 待确认与 MCP 原生消息/失败对账分别实现。取消和交互也有独立的新鲜度规则。 | 以 MCP 精确消息和 `session.error` 作为证据基础，兼容 PWA SSE 唤醒、迟到 ACK 和附件清理。共享同一查询边界和请求归属，避免把断线或空闲当成终态。 |
| 中 | Cursor 两入口分别编排插话，两个创建分支重复调用 `createComposer`。 | 取 MCP 的 generation/queue/message 核对，合并在已共用的 `finishCursorSteer` 周围。创建共用写入口，保留 PWA 冷窗口挂载空草稿的意图。风险是把原生队列与 RA 等待混淆，或创建/提升第二次。 |
| 中 | Codex 窗口发送常驻观察与同步等待并存，后台/窗口的读历史和模型目录还各有多处读取。 | 以常驻观察的原请求和 late receipt 恢复为主，保持物理传输独立。共享同传输的读取、请求绑定和分页。风险是选错 owner、丢工具或图片、把有副作用的 attach/resume 当普通读。 |
| 中 | Cursor/Devin 原生设置与交互的写点已合并一部分，入口还使用不同菜单及核对策略。Claude 共用 SDK，但各处生成 append 回执和提升队列。 | 共用原生候选 ID、真实写入及读回，保留 PWA 的菜单/卡片投影和 MCP 的账本授权。Claude 保留 RA queue 与 SDK next-turn 的独立状态，避免同一 append UUID 重复推进。 |
| 低 | 多处读取、清理和故障恢复碰到相同原语。 | 提取同传输的纯请求和精确绑定帮助函数，再保持各调用特有的读限、回退和释放时机。相同原语并不必然代表重复行为。 |

## Devin

| 动作 | PWA 到原生 | MCP 到原生 | 行为差异与合并条件 |
| --- | --- | --- | --- |
| 新建 | `ui.mjs:212,482,1072` 本机新建 UI 或项目 `'create'` → `page/session-actions.js:408–431` → `devinSend` 的 `session/new` | `task.mjs:406` → `shared/desktop-task-runtime.mjs:392` → `shared/window-session.mjs:113–159` → `shared/page/session-actions.js:532` `createDispatch` → 同一 `session/new` | MCP 核对项目、窗口、忙碌/草稿及显式模型，并保留已建 ID；PWA 处理焦点和空白界面。以 MCP 写前安全为基准，保留原生默认和 `model_unconfirmed`。 |
| start | `ui.mjs:1277–1284` → `server/agent/chat.mjs:620–673` → `composer.mjs:6–17` → `page/session-actions.js:433,477–478` → `page/devin.js:1303–1344` 原生 `handleSend`、`onSubmit` 或 Cloud `click` | `task.mjs:158–195` → `withNativeControl` → `executeAgentControl(send)` → 同一 `typeDraft/submitPrompt` 及原生 callback | MCP 做额外能力、作用域和栅栏检查。已有会话两侧都调用原生控件，无 thread 时 PWA `composer.mjs:13` 才使用 Enter。Fusion 的 ACP 直发 `page/session-actions.js:477–484` 是另一路。 |
| steer | `composer.mjs:12–16` → `page/devin.js:1307–1344`，可用时原生 `onSubmit` 或先 `onEnqueue` 再 `devinQueueTarget(...,'send')` | `task.mjs:115–129,158–165,197–203` 直接 `send_message when=now` 进同一 composer；带任务的原生 now/queue 在该适配器拒绝 | legacy Devin CLI 不支持可证实的同轮 steer；直接 now 仍在队列会报 `native_immediate_send_unconfirmed_still_queued`。共用原始队列与送达证明，避免把下一轮当本轮。 |
| queue | `composer.mjs:12–16` → `page/devin.js:1281–1301,1319,1333–1343` → 原生 Redux `acp/addQueuedMessage` 或 `onEnqueue`；`ui.mjs:594,616–618` 操作已排队项 | `task.mjs:115–123,197–203,463–467` 直接操作同一原生队列；`submit_task when=queue` 由 `server/integrations/ra-mcp/task-dispatch.mjs:63–123` 等空闲后按原任务在原会话 start | 原生队列和 RA 排队保留各自 ID。共用候选和投递证据，不能因等待而重投。 |
| 发送回执 | `composer.mjs:17–26` → `server/apps/capabilities/window-receipt.mjs:16–90` 读 `nativeSessionInfo(...,'receipt')` 确认 transcript/queue → `server/agent/chat.mjs:690` 发 `sent` | 同一 echo，比对唯一证据、禁止同文队列回执，idle 时并行观察。`task.mjs:190–232,236–293` → `task-native.mjs:141–176,185–261` 核对 ACP 用户消息、turn、waiting/结果或历史恢复 | 5 秒 echo 窗口、125 ms 间隔。PWA 普通发送先等提交 promise，可接受首条匹配；MCP idle 不等 promise 完结，再核对项目和原生轮次。统一原生证据状态机，分别投影 UI 与任务账本的 pending/UNKNOWN。 |
| 取消 | `ui.mjs:1286` → `server/apps/capabilities/window-actions.mjs:22` → `page/session-actions.js:488–517` → `devinLegacyStop` 或 `session/cancel` | `task.mjs:433–453` → `task-native.mjs:281` 精确 ACP turn 预检或旧回执预检 → 同一原生 cancel | MCP 再核对项目、传输、消息、提示、轮次和取消快照，未确认报 `native_cancel_receipt_unconfirmed`。共享精确原生 stop 证据，UI 可选原生当前轮次。 |
| 审批 | `ui.mjs:202–210,1293` → `page/session-actions.js:320,344–370` → `replyDevinWindow` → `handle.respond` | `task.mjs:306,454–457` → `task-native.mjs:101–121` → 同一动作带 `permissionKey`，legacy 走 `devinLegacyAnswer` | MCP 核对唯一当前请求和原生 `allow_once/reject_once` option ID，PWA 以选择卡片和索引为输入。共用选项/归属核对，保留入口授权边界。 |
| 提问 | `ui.mjs:202–210,1287–1291` → `page/session-actions.js:318–342,435` → `replyDevinWindow` 或 `page/devin.js:1346–1354` 的 `submitAllWithText` | `task-native.mjs:80–100`、`task.mjs:455,457` → 同一 ACP elicitation action，带 `questionKey` | 旧/新 ACP 结构化回答共享精确请求和答复证据。编辑器自由文本是不同接口，没有可核对的 task 归属时应保留独立 UI 能力。 |
| 设置读写 | `ui.mjs:197–200,322,467–469` 原生菜单 → `page/session-actions.js:33–38,436–442` → ACP `session/set_config_option`、`picker.onModelSelect` 或 Cloud 回调 | `task.mjs:132–155,345,459–462` → `model-settings.mjs` 与 `page/session-actions.js:443–475` 精确 configId/cwd/readback → 同一 `setDevinWindowSetting` | MCP 写前比较配置快照，写后查 native ACK 与实际值；PWA 多数选择可见标签。共用 configId、原生候选和读回，保留仅有 UI 回调的 provider。 |
| 历史读取 | `server/agent/chat.mjs:558–614` → `shared/page/chat-extract.js:1–25` → `page/chat-extract.js:1` / `page/devin.js` 原生 ACP transcript | `task.mjs:392–394` → `shared/read-desktop-session.mjs:3` → `server/integrations/ra-mcp/session-history.mjs:30–44,60–79` → `nativeSessionInfo(...,'history')` → `nativeConversationChat` | MCP 前后核对项目、20 秒读限、120 条原生上限和绑定游标。PWA 保留图片、工具、可见滚动。共享原生消息读取和绝对 ACP ID，只分别投影字段。 |

### Devin 现场线索对应的代码

- 人工发送正常，自动失败时提示留在输入框。`4a8b1853-54ef-4622-bace-0ccb83bd8bcf` 的可读原生历史未见对应用户消息，`native_message_id=""`，应定位触发之前或触发本身。`c362865b-058a-423a-8a42-908ee4084383` 已有 `acp13`，它在接受之后缺少可核对结果。存量复测记录在 `native-driver-progress.md:424–434`。通用网络告警没有具体回合 ID。
- `server/agent/chat.mjs:646–673` 在写草稿后仍需通过所选绑定检查。`window-receipt.mjs:24–39` 在调用 CDP 原生 action 前读取基线。`page/devin.js:1218–1240,1309–1323` 的 legacy 路径要从已提交 React fiber 找同一个 `handleSend` 和唯一控件，并检查 `isInputEmpty`、`isSubmitting`、`aria-disabled`、轮次与待办。`page/devin.js:1242–1258,1325–1338` 的 shared 路径要找到同一个原生 session store 的主 composer 及 `onSubmit`。当前证据没有保留实际命中的分支、React props 或异常，不能确定具体是哪道门。
- `task.mjs:187` 在真正输入及触发之前就写提交栅栏。`window-receipt.mjs:35–49` 才发实际原生动作。`task.mjs:192–195` 将多数异常折叠为 `native_send_outcome_unknown`。下次合并应给同一个请求增加草稿在当前 renderer 已就绪、原生 handler 已调用、原生已接受三个证据点，区分确定未触发和原生结果未确认。后者只能按原 ID 对账。覆盖已有草稿但 React 尚未提交、控件拒绝，以及 handler promise 未返回但原生消息已出现。放宽历史匹配无法修复尚未触发的发送。

## Cursor

| 动作 | PWA 到原生 | MCP 到原生 | 行为差异与合并条件 |
| --- | --- | --- | --- |
| 新建 | `ui.mjs:204–235` 冷窗口走工具栏或 `createProjectChat` → `page/session-actions.js:228–245` → `createComposer/openComposer` | `task.mjs:349–368` → `shared/window-session.mjs:113–159` → `createDispatch` → `page/session-actions.js:247–265` 再一次 `createComposer`；兼容地址用 `createProjectChat` | 建议共用创建写点，按意图区分挂载空输入区与登记已建 ID。保留项目/窗口/草稿核对及模型默认回退。 |
| start | `ui.mjs:520` → `composer.mjs:13–42` → `page/session-actions.js:488–521` → `composerChatService.submitChatMaybeAbortCurrent` | `task.mjs:98–158` 经 `withNativeControl` 和 `executeAgentControl(send)` → 同一 composer/native submit | MCP 另带模型、绑定、原生设置初始化和 task 发送栅栏；PWA 操作可见草稿。底层发送已共用。 |
| steer | `composer.mjs:25–54` 取当前 generation，先走原生 enqueue → `steer.mjs:18–48` → `task-native.mjs:275` 提升同一队列 | `task.mjs:99–158,192–209` 外层读目标及 late receipt → 同 `finishCursorSteer` | MCP 闭合 request/turn/generation/queue ID；PWA 显示通用待确认提示。以 MCP 的精确回执合并编排，避免换轮次仍提升。 |
| queue | `composer.mjs:33–42` → `page/session-actions.js:489–518` 原生 enqueue；`ui.mjs:35–43,341–359` 通过 `queueTarget` 处理条目 | `task.mjs:374–375,409–433` 直接队列共用原生 composer；任务 `when=queue` 等空闲走原任务 start | 保留 queue ID 和 RA 等待两层。共享已排队条目验证与投递回读。 |
| 发送回执 | `composer.mjs:36–54` → `server/apps/capabilities/window-receipt.mjs:16–90` 5 秒 echo/native queue + `sent` | 同 echo 路径要求唯一。`task.mjs:155–187` → `task-native.mjs:237,291` 查实际 turn/generation；已得消息 ID 但代际不可读时仍报 `native_submission_receipt_unverifiable` | 共享证据采集。保留 UI 的草稿/附件状态投影，任务审批和终态继续要求精确 generation。 |
| 取消 | `ui.mjs:520` stop → `server/apps/capabilities/window-actions.mjs:22` → `page/session-actions.js:523–539` → `api.composer.cancelChat` | `task.mjs:288–298,378–399` → `task-native.mjs:313` → 同一原生 cancel 后 `task-native.mjs:190` 查终态 | MCP 两次核对 prompt/message/generation/turn/renderer token，错配 `native_cancel_turn_changed`。应共享 native stop 和证据，看见轮次和拥有任务需分别授权。 |
| 审批 | `ui.mjs:520` 的窗口动作进入 `page/session-actions.js:430–464` 或原生 UI 控件 → `replyCursorWindow` → `acceptToolCall/rejectToolCall` | `task.mjs:259–285,401–404` → `task-native.mjs:176–189` 同一 gate，确认精确原生请求 | MCP 只答精确当前代际的已登记请求。共享 request 身份及答复证据，保留 UI 可见按钮。 |
| 提问 | `ui.mjs:20–32` → `page/session-actions.js:344–420` 选项、自由文本、导航、原生提交 | `task-native.mjs:160–175` → 同一 question 分支，带结构化 answers 和代际 → `replyCursorWindow` / 原生 question 控件 | 区分草稿/导航与答复写入。提交统一核对当前请求、选项和代际。 |
| 设置读写 | `ui.mjs` 的原生菜单 → `page/settings.js`、`page/menus.js` 的原生配置选择器 | `task.mjs:53–64,301–315,406–408` → `task-native.mjs:20–35` → `page/session-actions.js:275–298` → `writeCursorWindowSetting` 的 `setModelConfigForComposer` | MCP 写前/后重读 scope 和候选，错配报 `native_settings_receipt_unconfirmed`。共享原生候选和值核对，保留菜单显示名和模式的 UI 呈现。 |
| 历史读取 | `server/agent/chat.mjs:558–614` → `shared/page/chat-extract.js` → `page/chat-extract.js` / `page/chat-native-items.js` 的 Cursor 原生消息服务 | `task.mjs:344–347` → `shared/read-desktop-session.mjs:3` → `server/integrations/ra-mcp/session-history.mjs:30–44` → `nativeConversationChat` | 底层原生记录共用，MCP 使用项目和游标校验，PWA 保留工具/图片、分页及窗口上下文。 |

## Codex

`ui/index.mjs` 为 2329 行，同一文件承担后台、挂载 WebView、窗口回执、设置和卡片。App Server 与 WebView 是两种原生传输，以下比较在各自传输内进行。

| 动作 | PWA 到原生 | MCP 到原生 | 行为差异与合并条件 |
| --- | --- | --- | --- |
| 新建 | 后台 `ui/index.mjs:223–249` → `app-server/state.mjs:530–542` `thread/start` + `thread/name/set`；窗口 `ui/index.mjs:1216,1769–1786` 点击原生新建按钮，识别空 composer 或新线程 | `task/adapter.mjs:100–106` → `task/task-transport.mjs:84–117` → `task/environment.mjs:110` → 同一 App Server `thread/start` | MCP 新建绑定后台并检查授权、目录、独立原生线程及迟到回执。共享后台创建证据，保持窗口新建草稿的独立语义。 |
| start | 后台 `ui/index.mjs:1158–1214` → `operations.mjs:10–14` → `app-server/state.mjs:1167–1267` → `#submitTurnRequest` 的 `turn/start`。窗口 `ui/index.mjs:1378–1456` → `window/page/chat-codex-dispatch.js:38–108` → 原生挂载 composer `submit(options)` | `task/adapter.mjs:20–32,117` → `task/task-transport.mjs:122–198` 的 `withNativeControl/executeAgentControl` → 同一后台或窗口发送 | MCP 核对项目与精确 owner，后台用原 task UUID 登记发送并确认新建审批模式；PWA 负责草稿和附件。共享原生写前身份和回执，不能因为桌面在线阻止后台发送。 |
| steer | 后台同一 `send` → `#submitTurnRequest` 的 `turn/steer`；窗口 `ui/index.mjs:1383–1394` 查当前轮次 → `submitCodexMessage('steer',...)` | `task/adapter.mjs:118` 传 `when=now` 后复用。`task/task-transport.mjs:194` 仍在队列时记 `native_immediate_send_unconfirmed_still_queued` | 统一 native turn/request 校验和回执解释，保留证据不足时沿原 ID 对账。 |
| queue | 后台 `app-server/state.mjs:1228–1234` `thread/queue/add`；`ui/index.mjs:476–488` 选队列 → `state.mjs:1150–1164` `thread/queue/start`。窗口走 composer queue intent | `task/task-transport.mjs:122–198,484–495` → 同 native queue/add 或窗口队列；`task/adapter.mjs:144–145` 复用队列管理 | 共用 `thread/queue/start` 参数与队列归属，保留主动选中某条和取消后核对精确中断、自动取队首的区别。 |
| 发送回执 | 后台 `ui/index.mjs:1179–1211` 投影 RPC 与迟到回执。窗口 `1395–1452` 用 `source.registerSend` 常驻观察；无 source 时 `1454–1477` 用同步 `waitCodexReceipt`，CDP 读限 6 秒 | `task/task-transport.mjs:25–40,170–194,201–238` 投影 sent 后对账；`task/task-native.mjs:57–99,340–479` 分窗口/后台复核 | MCP 窗口启用 `trackClientId`。后台保存 native message/turn/queue ID，窗口以常驻观察和 late receipt 为主，临时读取作为同一观察的补证。断连不触发重发。 |
| 取消 | 后台 `ui/index.mjs:352–362` → `operations.mjs:19–21` → `stop/cancelTurn` → `state.mjs:472` `turn/interrupt`；窗口 `ui/index.mjs:2318–2322` → `window/page/session-actions.js:433–453` `interruptConversationWithOutcome` / manager interrupt | `task/task-transport.mjs:418–466` → `task/task-native.mjs:258–306,692–715` 原任务/项目/消息/轮次预检 → 同两个 native stop | PWA 停当前所选轮次，MCP 需证明精确 task 原生回合。共享中断终态和 native error，保留 `continueQueue` 的显式任务上下文。 |
| 审批 | 后台 `ui/index.mjs:452–467` → `operations.mjs:24–27` → `state.mjs:1038–1065` `client.replyToRequest`；窗口 `ui/index.mjs:2277–2295` → `window/page/codex.js:730` 卡片/DOM 回退 | `task/adapter.mjs:57–68` → `task/task-transport.mjs:378–414` → `task/task-native.mjs:513–561` → 同后台 reply；窗口 `window/page/session-actions.js:262–343` → `replyCodexWindow` 原生请求 | 后台 MCP 多查原生命令、审批 owner 与延迟执行证据。窗口同传输两个写路径。以 MCP 精确请求作为共同输入，保留经过校验的 PWA 回退。 |
| 提问 | 后台同 `ui/index.mjs:452–467`；窗口 `2277–2295` 经 `codexRequestField/codexRequestAction` 或 `answerComposerQuestion` | `task/adapter.mjs:137–140` → `task/task-native.mjs:513–561` → `window/page/session-actions.js:282–327` 校验问题、选项及原生回执，或后台 reply | UI 逐字段编辑与 MCP 完整答案结构分别保留。提交共用原生请求 ID、问题规格与结果核对。 |
| 设置读写 | `ui/index.mjs:394–450,997–1006` 与 `ui/model-settings.mjs:155` → `operations.mjs:30–32` 的 `thread/settings/update`。后台 PWA 可写 `turn/settings/update`；窗口 `window/page/session-actions.js:12–14,350–385` 写原生 WebView | `task/adapter.mjs:142–143` → `task/task-transport.mjs:469–482` → `readAgentSetting/setSetting`；创建/自动路由额外用 `task/task-settings.mjs` 确认设置 | PWA 当前轮次原生修改有 1500 ms 通知限。MCP 创建仅确认有效模式并保留 sandbox。共享设置 owner 和读回，分开已运行轮次与下轮设置。 |
| 历史读取 | 后台 `ui/index.mjs:154–168,385–392` → `state.mjs:675–688,1275` 和 `chat` 保留工具/图片；窗口 `ui/index.mjs:849–856` → `window/page/chat-codex-history.js:640–665` `getConversation/loadOlderConversationTurnsPage` | `task/adapter.mjs:95–97` → `shared/read-desktop-session.mjs:3` → `server/integrations/ra-mcp/session-history.mjs:30–71`；窗口 `overview.mjs:132` 表达式，后台 `overview.mjs:196–203` → `app-server/directory.mjs:49–68` `thread/read/turns/list` | MCP 支持精确后台 ID 及窗口读失败后的后台读回，项目错配仍拒绝。共享同传输历史读取/分页定位，PWA 富投影与 MCP 文本游标分别保留。 |

## Claude

| 动作 | PWA 到原生 | MCP 到原生 | 行为差异与合并条件 |
| --- | --- | --- | --- |
| 新建 | `ui.mjs:156–181,349–361` 先绑定空视图，首条发送分配 UUID → `driver.mjs:98` → `state.mjs:725–751` `sdk.query({sessionId})` | `task.mjs:283–306` → `driver.mjs:62–69` 预留未占用 UUID，原生为 `persisted:false`，首条发送才用相同 SDK query | 可共用 UUID 预留与物化证据。不得把预留会话当作 SDK 已持久化记录。 |
| start | `ui.mjs:349–369` 组装文件/图片、本机设置 → `driver.mjs:79–102` → `state.mjs:725–765` `sdk.query({prompt:turn.input()})` | `task.mjs:321–348` 将 task/operation UUID 设为 SDK 消息 ID，用 `prepareContent/beforeSubmit` 后进入同一 driver | SDK 写点共用。可复用文档、图片及消息身份验证，附件来源、任务授权及提交栅栏保留。 |
| steer | `ui.mjs:299–336` → `driver.mjs:92–96` → `state.mjs:810–827,88–99` 同一 SDK 流的 `priority:'next'` | `task.mjs:360–391` 只允许直接 `send_message` 的稳定操作 ID，登记原生消息 ID 后走同一 append | 都使用约 2500 ms 短回执，分别解释 UI/账本 pending。共用 append 状态和 `same_turn/next_turn` 证据，保留原 UUID、不重复追加。 |
| queue | `ui.mjs:284–296` → `driver.mjs:84–89` → `queue.mjs:97,136–150` 等空闲后调用 `claudeCode.start` | `task.mjs:446–464` 直接 queue 使用同一队列并携带 client；`submit_task when=queue` 由 MCP 任务层等空闲后走 task start | 两层都用同一 SDK start，但提升和回执消费分开。可共用原生 launch/readReceipt，保留原账本与授权。 |
| 发送回执 | `ui.mjs:374–403` → `driver.mjs:104–109` 20 秒内原生 ACK，超时后可由事件更新 UI | `task.mjs:349–357` 同一 readReceipt 默认 20 秒，`125–158` 查确切 query、磁盘结果或 SDK history | `state.mjs:930–942` 接受证据共用。MCP 另保存 AUTH 错误和原生错误。共用终态投影基础，UI 草稿/附件消费另处理。 |
| 取消 | `ui.mjs:404–409` 取当前可交互 query → `driver.mjs:116–122` → `state.mjs:1015–1038` 的 `query.interrupt()` 或精确关闭旧 query | `task.mjs:395–433` 核对原任务/query 后同一路径，带 `cancel_requested/cancel_waiting` 以及原生终态证据 | 共用 SDK 中断证据和等待工具原因。SDK ACK 与终态不同，维持旧 SDK fallback。 |
| 审批 | `ui.mjs:444` → `driver.mjs:32–39,124` → `state.mjs:957–979` 结算 SDK `canUseTool` 回调 | `task.mjs:175–205,437` 先精确准备 task/native request，默认等待 4500 ms，再走同一驱动 | 共享原生 SDK 应答与工具执行证据的分离，保留 MCP 的归属和迟到对账。 |
| 提问 | `ui.mjs:455–462` → `driver.mjs:125` → `state.prepareRequest/answer` 结算 `AskUserQuestion` | `task.mjs:175–205,438` 绑定原任务后同 `answerQuestion` | 原生回调/答案校验共享，入口分别检验当前可见请求或原账本请求。 |
| 设置读写 | `ui.mjs:493–509` → `driver.mjs:127–133` → `session-settings.mjs:9–45`；模型、权限可改当前交互 query，`state.mjs:991–993` `query.setModel/setPermissionMode` | `task.mjs:465–478` 同设置实现但 `applyLive:false`，报告 `applies_to:'next_submission'` | 共用原生候选与读回，当前/下轮是显式策略，不能把活动轮次的权限变更扩大到 MCP。 |
| 历史读取 | `ui.mjs:98–122,156–177,417` → `driver.mjs:61` → `state.mjs:691–697` `sdk.getSessionMessages` → `chat.mjs:38,85` 原生图片/工具 | `task.mjs:260–281` 同 SDK 历史，额外使用绑定游标与字段界限；`145–158` 使用历史对账原提交 | 共享 SDK 读和过滤，UI 富投影、MCP 已接受/终态证明分开。 |

## OpenCode

| 动作 | PWA 到原生 | MCP 到原生 | 行为差异与合并条件 |
| --- | --- | --- | --- |
| 新建 | `ui.mjs:168–186` → `driver.mjs:87–91` → `state.mjs:123–124` `POST /session` | `task.mjs:394–422` 核对模型、项目、配对并持久登记 native create ID，再用同一 createSession | 共用已创建会话的目录/ID 证明。保留 UI 首次发送物化与 MCP preflight。 |
| start | `ui.mjs:212–257` 解析命令/附件、分配 messageID → `driver.mjs:107–118` → `native-operations.mjs:5–12` `POST /session/{id}/prompt_async`、`command` 或 `summarize` | `task.mjs:129–179` 核对目录、原生 idle、模型、提交边界 → 同一 driver POST | 两边均显式传 `providerID/modelID`，HTTP POST 30 秒。PWA 处理附件，MCP 核对写前 idle 和授权。共同模型、命令与原生参数生成可以共享。 |
| steer | `ui.mjs:212–255` 固定 `mode:'start'` | `task.mjs` 的 validate/send 仅接受 idle，`driver.mjs:108–112` 拒绝非 start | 没有软件原生 steer 能力，不能用并行 POST 模拟插话。 |
| queue | 无原生 queue 原语，走普通 start | `driver.mjs:108–112` 无原生 queue；RA 调度等待由共享层处理 | 保留 `native_operation_unsupported`，不把 RA 等待包装成原生队列。 |
| 发送回执 | `ui.mjs:68–107,235–287` 订阅 SSE，匹配原 messageID 和文字/附件。3 秒补 GET，15 秒释放本地 pending 观察，明确 4xx UI 发 `sendFailed` | `task.mjs:171–207,210–286` 默认 ACK 4500 ms，先等最多 3 秒再读历史，相关 `session.error` 且无新用户消息时确认为 `native_opencode_submission_failed` | 共用原生 ID/失败/终态 tracker，保留 PWA 迟到 ACK 与附件消费。MCP 仅在明确原生失败时落 FAILED。`summarize` 无可关联用户消息 ID，不把 HTTP 成功当执行结果。 |
| 取消 | `ui.mjs:292–301` 核对所选会话/目录 → `driver.mjs:123–128` → `native-operations.mjs:15–16` `POST /abort` | `task.mjs:329–353,432–448` 用原消息的 native turn/status 预检 → 同 POST → `task-cancellation.mjs:12–59` 回读请求和原生结果 | PWA 的已请求停止不是终态。MCP 错配 `native_cancel_turn_changed`，只有精确原生中断终态才确认。共用新鲜读回与原生 abort 证据。 |
| 审批 | `ui.mjs:401–423` 从 SSE 权限缓存核对 `sessionID` → `driver.mjs:33–42,130` → `native-operations.mjs:19–24` `POST /permission/{id}/reply` | `task.mjs:305–326,449–452` → `task-requests.mjs:12–65` 核对原消息、工具调用、请求后使用同一原生接口 | 以 MCP 的新鲜归属为共同写前证明，保留单次权限约束与原生非 true 的未确认语义。 |
| 提问 | `ui.mjs:425–440` 核对本机问题与答案 → `driver.mjs:131` → `native-operations.mjs:19–24` `POST /question/{id}/reply` 或 `reject` | `task.mjs:305–326,449–452` → `task-requests.mjs:30–65` → 同 native reply/reject | 共享答案规格、当前请求归属与 `true` 回执，不用过期 SSE 缓存充当 task 证明。 |
| 设置读写 | `ui.mjs:384–399` 以 `menu:true` → `driver.mjs:135–138` → `task-settings.mjs:32–81` 从原生目录生成候选，写本机 state selection | `task.mjs:454–461` 校验项目后同一实现。`task-settings.mjs:83` 送之前读回实际模型选择 | PWA 菜单允许标签，MCP 使用原生值。选择在后续原生 POST 中生效。继续共用选择函数，保留入口 validation。 |
| 历史读取 | `ui.mjs:131–154,303–321` → `state.mjs:336` 原生 GET `/session/{id}/message`，投影中继滚动历史与工具、图片 | `task.mjs:383–391` → `driver.mjs:83–85` → 同 `state.loadMessages`，最近 30 条文本。原始消息核对用 `task-requests.mjs:16` | MCP 当前拒绝自定义 limit/before。共享 HTTP message 构造和项目绑定，保留 raw、分页和缓存策略的区分。 |

## 驱动内原生原语指标

`node scripts/arch-metrics.mjs --json` 输出 `driverInternalDuplicates`。扫描范围包含五个驱动目录中的所有入口代码，按软件、传输和已识别的原生原语分组。同组每增加一处可识别的直接调用记 1，同函数的两条分支也纳入。静态匹配覆盖脚本声明的原语写法，动态别名、DOM 直点和只调用共用封装的重复编排仍需看上面的调用链。计数包括合理的探测、清理和回退。`check --only arch` 检查总数及每个软件的基线，现有动作、驱动外分支及直接导入指标保持原值。

| 软件 | 重复原语组 | 额外调用点 |
| --- | ---: | ---: |
| codex | 11 | 27 |
| claude | 4 | 5 |
| cursor | 1 | 1 |
| devin | 1 | 1 |
| opencode | 6 | 11 |
| 合计 | 23 | 45 |

| 原语 | 调用点 | 合并方案与风险 |
| --- | --- | --- |
| claude sdk `importSessionToStore` | `fork.mjs:26`、`state.mjs:670` | 共享按项目加载原生记录，保留 fork 的截断点与活会话 owner 守卫。共用时若丢掉截断点会导入原分支后续消息。 |
| claude sdk `getSessionInfo` | `session-management.mjs:21`、`state.mjs:480` | 共享目录/归属验证和只读解析，保留管理入口对已归档会话的处理。 |
| claude sdk `query` | `state.mjs:551`、`state.mjs:751` | 保留原生 metadata 探测与真实投递的两个生命周期，可共用 SDK 启动选项生成。探测返回不能当作真实消息接收或重开活 query 的依据。 |
| claude sdk-query `close` | `state.mjs:600`、`state.mjs:917`、`state.mjs:1020` | 可共用精确 query 的幂等关闭；保留元数据清理、流迭代 finally、旧 SDK 中断回退三种触发条件。普通清理不能成为取消确认。 |
| codex app-server `thread/read` | `app-server/directory.mjs:53`、`app-server/state.mjs:183`、`app-server/state.mjs:1450`、`fusion/app-server.mjs:79`、`overview.mjs:167`、`task/task-settings.mjs:32` | 以 directory 的只读分页和 state 的精确线程读取为基础，显式区分元数据、turns、超时与是否允许唤醒。错误归并可能读取错误 owner 或意外 attach。 |
| codex app-server `thread/name/set` | `app-server/state.mjs:542`、`app-server/state.mjs:1449` | 共用原生重命名写入并保留新建分阶段回执。线程已创建而命名失败时仍应登记原 ID。 |
| codex app-server `thread/queue/start` | `app-server/state.mjs:1126`、`app-server/state.mjs:1164` | 共享原生队列写点和确认，保留取消后精确 turn 比对及用户选指定 queue ID 两个前置条件。 |
| codex app-server `model/list` | `fusion/app-server.mjs:69`、`task/environment.mjs:82` | 共用原生模型目录分页与过滤，保留 Fusion 的设备绑定和任务路由的有效模型核对。 |
| codex app-server `config/read` | `task/environment.mjs:76`、`task/environment.mjs:99` | 共享 CWD 绑定的请求构造，保留显式设置后的新鲜读回，避免读到工作区默认缓存。 |
| codex window `getConversation` | `window/page/chat-codex-history.js:418`、`window/page/chat-codex-history.js:649`、`window/page/codex.js:564`、`window/page/fusion-tools.js:23`、`window/page/fusion-tools.js:119`、`window/page/model-settings.js:16`、`window/page/session-actions.js:50`、`window/page/session-actions.js:89`、`window/page/session-actions.js:202`、`window/page/session-actions.js:419`、`window/page/session-actions.js:460` | 以历史的原生对象读取为基础共享绑定与错误映射。侧栏 renderer 生命周期、Fusion 工具审批和历史分页各需自己的新鲜度，旧缓存可能写错轮次。 |
| codex window `loadOlderConversationTurnsPage` | `window/page/chat-codex-history.js:657`、`window/page/chat-codex-history.js:665` | 共用分页请求，保留指定 anchor 与向历史开头探测的区别，防止重复页或跳过工具项。 |
| codex window `getLatestTurnId` | `window/page/fusion-tools.js:20`、`window/page/fusion-tools.js:120`、`window/page/fusion-tools.js:138` | Fusion 内共用精确 thread/turn 只读解析，工具写入之前仍需重新核对。 |
| codex window `getDynamicToolTurnContext` | `window/page/fusion-tools.js:21`、`window/page/fusion-tools.js:137` | Fusion 内共用绑定与工具上下文读取，调用者继续校验工具上下文和请求所有者。 |
| codex window `model/list` | `window/page/model-settings.js:35`、`window/page/session-actions.js:151` | 共用原生目录读取及分页，保持菜单选项与任务模型确认的筛选要求。 |
| codex window `readThread` | `window/page/session-actions.js:22`、`window/page/session-actions.js:132`、`window/page/session-actions.js:399`、`window/page/session-actions.js:473` | 抽取同窗只读元数据，保留 CWD、冷启动和改名后的不同确认条件，避免旧缓存冒充刚写入的结果。 |
| cursor composer `createComposer` | `page/session-actions.js:234`、`page/session-actions.js:255` | 保留 MCP 的项目归属与创建确认，共用原生写点并显式传入是否挂载空草稿，避免 PWA 冷窗创建两次。 |
| devin composer `onSubmit` | `page/devin.js:1332`、`page/devin.js:1334` | 先决策提交类型，再单次调用 handler。保留没有 onEnqueue 的原生兼容条件和显式排队，记录实际分支与触发结果，禁止以超时试第二次 handler。 |
| opencode http `/config` | `driver.mjs:53`、`state.mjs:79` | 共享原生配置读取，保留目录与缓存刷新边界，避免 PWA 目录缓存掩盖实际任务配置。 |
| opencode http `/config/providers` | `driver.mjs:56`、`state.mjs:78` | 共享 provider 目录读取，区分全局和当前项目范围以及原生配置缺失。 |
| opencode http `/session/status` | `driver.mjs:103`、`state.mjs:95`、`task-cancellation.mjs:17`、`task-progress.mjs:31` | 以任务状态的新鲜观察为基础，共用明确带 directory/timeout 的读取。取消、SSE 初始化与回执仍各自判定是否为当前消息。 |
| opencode http /session/{id} `/message` | `driver.mjs:84`、`task-progress.mjs:30`、`task-requests.mjs:16` | 共用原生消息 endpoint 和目录证据，保留可分页历史和精确任务核对所需原始字段，不能用投影后截断的数据判终态。 |
| opencode http `/permission` | `state.mjs:96`、`task-cancellation.mjs:18`、`task-progress.mjs:31` | 共用按目录读取原生权限请求。取消和答复需再按当前 native message/turn/request 归属核对，不能用 SSE 缓存替代。 |
| opencode http `/question` | `state.mjs:97`、`task-cancellation.mjs:19`、`task-progress.mjs:31` | 与权限同样共用原生读取，保留结构化选项、工具绑定和取消时的终态判断。 |

## 验证

- `npm run test:regression` 全部通过，299 例。新增覆盖同函数多分支、传输分组、忽略注释和字符串及指标超基线。
- `node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch` 全部通过。
- 本次为静态路径审计，Devin 的现场线索沿用既有原生记录。具体未触发分支仍缺失败当时的 renderer/handler 证据。
