# Antigravity CLI 接入调研

## 验证范围

NUC 的 agy 探查只通过 `~/.local/bin/agy`，项目位于 `~/atest/agy-accept/` 下的本轮隔离目录。对 `session/list` 的响应在探针进程内按本轮 ID 和项目筛选，其他条目只计数。没有读取会话存储文件。CLI 的存储根为 `~/.gemini/antigravity-cli`，桌面版 `~/.gemini/antigravity` 当前不在 RA 会话目录。安装树下的真实程序 `~/.local/opt/agy/agy` 禁止直接启动。

## 包装器

NUC 的 `~/.local/bin/agy` 是指向包装脚本的符号链接，脚本使用 `exec`。包装脚本 SHA-256 为 `627e55ca00e87a67b3bf7b6180fb200f02d2e652ef0ada092ea16ffd064b044a`。通过用户正常终端的继承环境，`--version` 和 `models` 返回 0。ACP 进程通过 stdin 读 NDJSON，通过 stdout 返回 JSON-RPC，请求可用字符串 ID。关闭 stdin 后进程返回 0。对另一个已握手但未建会话的包装器进程发送 SIGTERM，等待结果为 −15。探查未移除网络环境变量，无法将包装器具体依赖缩小到某一变量。驱动保留完整的中继继承环境，包括 PATH、HOME 和大小写代理变量。使用仓库服务启动器的实例在其 JSON `environment` 中配置需要的代理变量，启动器已允许这些变量及 `RA_AGY_BIN`。本轮 NUC 正式能力读回 `protected: true`，服务配置未改。

在使用网络防护的机器上，由该机服务配置将 `RA_AGY_BIN` 指向包装器的绝对路径。配置后只使用该入口，`list_app_capabilities` 报 `protected: true`。直接指向已知包装器的私有安装目标、不可执行包装器和握手失败分别返回明确错误。未设置时从 PATH 和 `~/.local/bin` 查找 `agy`，支持普通可执行文件，能力报 `protected: false`。找不到时返回 `agy_cli_unavailable`。模型目录和 ACP 共用这一启动选择。

## ACP v1 观察

握手得到 `protocolVersion=1`、`agentInfo.version=1.5.23`、`loadSession=true`、`promptCapabilities={image:true,embeddedContext:true,audio:false}`。会话能力含 `resume`、`close`、`load`、`list`、`additionalDirectories`、`fork`。认证方法含 `oauth-personal`、`oauth-business`、`gemini-api-key`、`agent-platform`。规范参见 [ACP v1 会话设置](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/docs/protocol/v1/session-setup.mdx) 和 [ACP 方法定义](https://agentclientprotocol.github.io/typescript-sdk/variables/methods.html)。

| 动作 | 方法、字段及实测 |
| --- | --- |
| 新建 | `session/new({cwd,mcpServers:[]})` 返回原生 UUID、`models`、`modes`、`configOptions`。首轮发送前可能尚未出现在目录中。 |
| 列会话 | `session/list({cwd})` 返回 `sessionId,cwd,title,updatedAt`，即使带 cwd 也返回其他项目。必须按规范化 cwd 二次过滤。发送后两种调用均能找到本轮精确 ID。 |
| 历史 | `session/load({sessionId,cwd,mcpServers:[]})` 在响应前重放 `session/update`。样本保留用户及助手文本，普通文本更新无原生消息/轮次 ID，也无此类 `_meta`。图片已发送成功，但回放只有文本块。驱动保留工具块的 `toolCallId`，真实工具回放在下节记录。 |
| 发送 | `session/prompt({sessionId,prompt})` 的字符串请求 ID 在原响应中回显。实时样本流出一个或多个 `agent_message_chunk`，最终响应只有 `stopReason=end_turn` 和 `usage`。完成回执可核对 JSON-RPC 请求 ID，不能把它称为原生历史消息 ID。 |
| 取消 | ACP v1 是同一会话的 `session/cancel` 通知，原 `session/prompt` 返回 `stopReason=cancelled` 才能证实取消。第一阶段在夹具验证，后续见本机账本与 NUC 原生回执。 |
| 权限 | ACP v1 客户端接收 `session/request_permission`，返回原请求的 `optionId` 或 `cancelled`。NUC 隔离实测使用 `allow_once` 对应的 `optionId=allow`。 |
| 模型、effort、模式 | 原生选项 ID 为 `model`、`thought_level`、`mode`。样本是 `gemini-4-hydrogen`，effort 选项 `low/medium/high/xhigh`，模式 `default/accept-edits/auto/plan`。用 `session/set_config_option({sessionId,configId,value})` 将 high 改为 low 并改回，两个响应读回了实际值。 |
| MCP 注入 | ACP 握手未声明 HTTP/SSE。非空 stdio `mcpServers` 用 MCP 2026-07-28 协议成功发现和调用工具。详见下节。 |
| 图片与文件 | PNG 作为 ACP 图片块随隔离文本成功完成，原生历史样本没有重放该图片。项目文件用 ACP embedded resource 发送成功，加载时回放为 `resource_link`。 |
| 关闭 | 两个测试会话均执行 `session/close` 成功。关闭会话资源，原生 CLI 目录仍可保留历史。 |

| 隔离项目 | 测试会话 ID | 回读及退出 |
| --- | --- | --- |
| `phase1-acp-6wl61lx8` | `889f0585-e133-4029-b8d1-df9f5da48b2a` | 回放两块文本，关闭成功，EOF 退出 0 |
| `phase1-options-c3ll85y5` | `c6eb2dcb-3c7d-4256-ac63-423df365c4ca` | 回放四块文本，按项目筛到原 ID，关闭成功 |

权限默认沿用原生模式。ACP v1 未提供同轮插话、快速档、稳定文本历史 ID 或可读回的图片历史。RA 的持久排队按自己的原操作 ID 记录；协议断开后证据不足的在途发送只沿原 ID 查询。

原生文本回放块只记录 SHA-256。第一组用户块为 `1697e0c5d09bbf2b77e17d2622dbe831a2f8f2e577e815ad28335af5d5d216c1`，助手块为 `c892a0c2db9dd387610855d9e13af9d17ab97581951a747ef4d86c875691608f`。随后图片轮的用户文本块为 `49c01b046dc368c4cbbaba859164ce01aac92d7db65a3743446780aa5743552f`，助手文本块为 `f44eae19c33736c6c076b50ba84dbb5bc86fb70352db1fddc8cd78921223eb42`。

任务回执使用 `native_submit_observation.receipt_id_kind=acp_request` 区分 ACP 请求标识与历史消息标识。缺少原生结果 ID 时保留空值。文本回放投影使用 `id_kind=ra_display`；原生历史发回 ID 时可直接使用。跨进程后仅凭无 ID 的回放和正文不能证明原任务已送达。确定终态取自同一 ACP 请求，原生拒绝和缺证据分别处理。夹具新建的项目和会话仅使用合成数据。


## NUC 补测与接入结果

原生版本仍是 agy 1.5.23 / ACP v1。所有新会话位于 `~/atest/agy-accept/followup-YLqRyv/` 的隔离子目录。探针只保留本轮会话和请求 ID、帧类型及哈希。原始证据位于修复树的 `_shots/agy-followup/native-receipts.json`，本地账本回执位于 `_shots/agy-followup/wire/local-ledger.jsonl`。

| 项目 | 实测及驱动处理 |
| --- | --- |
| 原生授权 | 第一轮请求 `1` 和工具 `call_8405689332079661723` 使用 `rawInput.CommandLine`，旧代码只读 `rawInput.command`。探针未批准无法核对的命令。修复后，隔离 RA 任务 `1ea53059-1531-4202-98b5-767afb728372` 进入 WAITING，核对命令后只选择原生 `allow_once` / `optionId=allow`，审批操作 `46143e1a-9a8e-4f9c-ad71-22c3e7f4870d` CONFIRMED，原任务 COMPLETED。 |
| 真实取消 | 直接探查的原请求 `qa-cancel-02` 在工具开始后发送 `session/cancel`，以同一请求 ID 在约 4 ms 返回 `stopReason=cancelled`。隔离 RA 路径中，任务 `78e0ff7b-857d-454b-bee9-724ceba8933c` 的取消操作 `7308c3ef-4551-4b5d-ba1a-65aa8fb00314` 先为 RUNNING，收到原请求终态后成为 CANCELLED，原因 `native_turn_interruption_confirmed`。采样未出现 UNKNOWN。 |
| 续写与队列 | 多轮 ACP prompt 均在原生会话内按原请求 ID 回显。隔离 RA 的 `when=queue` 任务 `97401b62-3072-4c0d-b586-8776d66c5e0a` / 操作 `09f8c486-a3c5-4ebd-907e-56229f040f17` 先为 QUEUED。持有轮取消后，以该任务 ID 在同一会话发送一次并 COMPLETED，离线账本容量归零。 |
| 历史工具块 | `session/load` 重放原 `toolCallId`，例如 `call_13812095973153810846`，并携带 `content[].content.type=text`。修复后 MCP 保留工具 ID 和块，PWA 可显示原生命令及输出。普通消息仍没有原生消息 ID。 |
| 图片与 @ 文件 | 模型识别合成红色 PNG，也在不用工具的情况下读出 embedded resource 的随机标记。原生 replay 未返回图片块。文件 replay 以 `resource_link` 返回原 `uri` 和 `name`，不含正文或 MIME。驱动保留该链接。 |
| Fusion 主控注入 | 非空 stdio `mcpServers` 创建成功。原生先发 `server/discover`，旧初始化型测试服务器只能启动进程。适配 MCP 2026-07-28 后，`tools/list` 在 prompt 前已完成。随后工具 `call_13383432806311205799` 经原生一次许可进入 `tools/call`，返回并消费测试标记。另一次回读确认完成工具块的文本与 MCP 结果一致。 |
| Fusion 接入验证 | 驱动通过每个工作台独享的 Unix socket 承接 stdio。工具目录就绪后才接受主控首轮。工具请求要与活动会话、轮次、原 `toolCallId` 和参数匹配，结果按同一原生工具块核对。模型添加的 `toolSummary` 不属于 MCP 工具参数。已验证 NUC 的原生注入，以及离线 Fusion Provider 的 stdio 目录、工具回调和精确回执；正式中继上的主控派发、子任务闭环和 PWA 操作留到 Prompt 3。 |

隔离 RA 账本在 lihe 的修复工作树运行，原生帧通过测试传输接入 NUC 包装器。为容纳跨机测试转发，夹具将取消确认时限设为 90 秒。原生毫秒级测量来自独立的 NUC 直连探针。两者的测试结果分别记录。

| NUC 隔离子目录 | 原生会话 ID | 结尾 |
| --- | --- | --- |
| `native` | `23f6e15a-ca00-4b44-ae10-e3da078cd40f` | 工具、取消、图片和文件回读，已关闭 |
| `injection` | `e406e540-2118-44d7-b5cb-e3ccce3e5030` | 旧握手对照，已关闭 |
| `inject-framing` | `ef5ac8a9-8eac-4de7-ab83-e5344efd7ead` | 帧格式对照，已关闭 |
| `inject-methods` | `d6d96e21-7855-482f-af46-5a95a95ef8b9` | 捕获首个 `server/discover`，已关闭 |
| `inject-modern` | `c37e6ea1-359a-41bc-b753-b33eb878d4da` | 工具目录与原生权限对照，已关闭 |
| `inject-approved` | `34070cd2-81c7-4a46-9f2e-4116bff4870a` | 真实 MCP 工具一次审批及结果，已关闭 |
| `inject-ready` | `4ab2b0b2-c41a-4be3-ab82-35fde876053d` | 首轮前目录就绪和结果回读，已关闭 |
| `wire` | `dfe9d716-9655-458e-912b-647cc90bca1f` | RA 真实审批、取消、续写与排队，已关闭 |

接口依据见 [ACP 会话设置](https://agentclientprotocol.com/protocol/v1/session-setup) 和 [MCP 2026-07-28 Discovery](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/server/discover.mdx)。

## 桌面传输探查

NUC 的 Antigravity App 2.38.0 经正常防护入口启动，隔离进程的 CDP pipe 可返回浏览器版本及页面类型。现有 CLI 工作区会话可以按原 ID 从 ACP 回读。桌面会话的可操作界面、原生列表和回合控制尚未通过隔离实测，双路接入停在探查。`agy:acp` 仍是 RA 的实际传输。详见 [NUC 桌面与 CLI 探查](backend-unification-probe.md#antigravity-app--agy)。

已用 NUC v570 的专用配对 PWA 验证 CLI 创建的会话可在 RA 目录打开，续写和回读保持同一原生会话。正式能力仅列 `agy:acp`。测试不加载本地候选。见 [目录与续写复验](backend-unification-probe.md#antigravity-cli-的-ra-目录与续写复验)。

## 桌面传输

`agy:desktop` 与默认的 `agy:acp` 按范式 B 并管。PWA 统一目录显示 Desktop 与 ACP，MCP `list_sessions(app=agy)` 返回传输归属。桌面收录已加载本地项目的侧栏会话。新建任务指定 `window_id=desktop` 和已绑定的 `project_path`，首次发送确认原生会话 ID 后才绑定原任务。续写与控制以同一项目、窗口、原生会话 ID 及受管回合为准。 MCP 归档传入 `window_id=desktop`、`project_path` 与原生 `thread_id`，以原生会话的 `archived=true` 回执为准。

| 配置 | 桌面启动行为 |
| --- | --- |
| 两个 `*_BIN` 均未设置 | PATH 或 `~/.local/bin` 发现 `antigravity`，报告 `protected:false`。 |
| 显式 `RA_AGY_DESKTOP_BIN` | 使用该绝对路径的可执行包装脚本，报告 `protected:true`。同时配置的 `RA_AGY_BIN` 仍需通过 CLI 包装器校验。 |
| 只设置 `RA_AGY_BIN` | 验证 CLI 包装器。若命名为成对的 `agy-<family>` 和 `antigravity-<family>`，使用同一家族已解析的桌面入口。其他包装布局需显式指定桌面入口。 |
| 配置目标错误或握手失败 | 能力返回具体原因，禁止回退到普通程序。 |

保留包装器所需的桌面会话环境、PATH 和代理变量。桌面进程由本地 owner 持有 FD 3/4。关闭中继控制连接会释放 renderer 会话及单控制者租约，桌面进程继续运行。需要跨中继服务重启保留同一个桌面进程时，可将 owner 作为独立的用户进程或用户单元运行。默认 socket 位于 `XDG_RUNTIME_DIR`，可用绝对路径 `RA_AGY_DESKTOP_SOCKET` 关联既有 owner，目录和 socket 都要求同用户私有权限。正式服务配置本轮未变更。Windows 的 pipe 未验证，返回明确的不可用原因。

桌面能力覆盖已绑定项目内的文本发送、续写、可见文本历史、停止、仅当前请求的审批、权限档读写、模型读取和归档。纯 CDP 选择项目目录、模型写入、独立 effort、原生消息与回合 ID、工具与附件历史、编辑器 GUI 发起回合的 RA 控制尚无对应证据。现阶段桌面路由也未提供插话、队列、空会话预留、附件发送、提问与 Fusion。CLI 和 Desktop 双向未互见。实测和收尾见 [候选驱动复验](backend-unification-probe.md#antigravity-桌面候选驱动复验)。
