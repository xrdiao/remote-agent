# RD MCP — 无 RD 账号的远程接入

## 架构与边界

ChatGPT / Codex / 其他 Remote MCP Harness → HTTPS 入口 → RD Relay 的 `/mcp` → 原有 RD 配对与设备撤销 → 原生 Agent / 文件 / 终端。

RD MCP 不要求单独的 RD 账号。OAuth 用于兼容远程 MCP 客户端，支持 DCR、Authorization Code、PKCE S256、令牌刷新和撤销。OAuth 通过本机或 Hub 机主的登记窗口批准，并绑定原 client、redirect URI 和 PKCE。手机使用公钥签名登记。两种入口分别保留自己的身份，使用时复核当前授权。

默认不启用 MCP 入口。Node 维护 HTTPS、OAuth、设备授权和 MCP v3 客户端投影。Rust `ra-core` 持有任务、操作回执、原请求键和持久事件。原生执行由 Node Driver Host 完成，Linux 通过私有 Unix socket 与核心通信，Windows 通过继承的 stdio 管道通信。见 [Core RPC 与外部状态](../refactor/kernel-contract.md)。

MCP 软件目录和 Rust 席位使用本机启用的驱动清单。停用的软件停止参与新提交与调度，旧 Task、Operation 和原请求键仍可按授权查询。见 [驱动启用](../refactor/adding-an-app.md)。

Fusion 工作台通过同一 OAuth 入口发现、提交和续接。提交后可直接调用回执的 `fusion_status` 等待交付或待办。待办附带 `fusion_update(op=answer)` 的调用模板，根据实际用户决定填写所需答复。参见 [Fusion Agent 使用与验收](fusion-agent.md)。

## 每台电脑单独启用

每台 Windows 或 Ubuntu 电脑运行自己的 RD Relay，使用独立的 HTTPS 地址。在 ChatGPT 中为每台电脑添加一个自定义 MCP 连接，填入该电脑的 `https://<域名>/mcp`，再在该电脑的登记窗口批准 OAuth 请求。建议用电脑名命名连接，便于发送前核对目标。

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

`workspaceRoot` 指向一个已存在的项目目录。它限制 MCP 的文件操作、会话与任务选择、以及终端的起始目录。原生 Agent 和终端进程仍按操作系统权限运行。文件、搜索、项目和终端可以直接使用授权范围内的目标机绝对路径，也可相对于 `list_devices` 返回的配对根填写。目录 `.` 表示配对根。文件操作在目标机将路径归一成根下路径，继续按现有安全文件服务检查链接、目录穿越和条件写入。终端适用其原有 OS 执行权限。Windows 项目可放在 NTFS 或 exFAT 上，RD 配对、任务和回执数据应保留在 NTFS 上的用户目录。

入口按 `RD_MCP_PUBLIC_URL`、旧变量 `RA_MCP_PUBLIC_URL`、`mcp.publicUrl` 的顺序选取。省略 `workspaceRoot` 时沿用原规则，文件和任务以用户目录为根，继续按原有配对授权发现会话和创建终端。隔离 QA 的 `RA_MCP_TEST_ROOT` 优先于 `mcp.workspaceRoot`。长期使用请给每台电脑配置固定的 HTTPS 地址。

手机动作只有 `mcp.phones` 为布尔值 `true` 时才进入该目录的 `tools/list` 和 `describe`。省略或 `false` 都不暴露 `list_phones` 及 7 个 `phone_*` 动作。其他类型同样不暴露这些动作，并记一条不回显配置内容的诊断；MCP、OAuth、持久派发和 Work 唤醒仍启动。联网、登录和 Armed 仍是运行状态，不改变目录。OAuth scope 不变：读权限看不到控制工具，手机写入仍要求 `ra:control`。

## 升级已有客户端

HTTP MCP 只公布 `rd_read` 和 `rd_control`。升级后刷新客户端的工具与事件目录。缓存的 `ra_read`、`ra_control` 调用沿用同一权限、任务与回执，旧调用返回原工具名。OAuth scope、节点签名、已有存储路径保持不变。CLI 优先读取 `RD_COMMAND_TOKEN`，兼容 `RA_COMMAND_TOKEN`。新建的 Fusion 通道使用 `rd_fusion`、`rd_fusion_read`、`rd_fusion_collaborate`。保留已绑定的内部服务器标识。

## 跨节点通用动作

Hub v3 的跨节点 MCP 使用已登记的 Hub 授权和 `rd_read` / `rd_control`。Fusion 远端 Worker 同样向目标 Core 提交普通任务。已退役的签名直连、工作区和预设 API 返回拒绝或不存在，已有工作记录可按原归属只读查询。

## 同一自建 Hub 的电脑互控

用 `list_nodes` 查看有权访问的节点与能力。选中节点后，在 `rd_read` 或 `rd_control` 顶层用 `target` 传入别名或节点 ID。目标权限由 Hub inbound 和当前主体共同决定。机主可用 `npm run hub -- nodes` 核对 ID，并用 `npm run hub -- set-node "$NODE" '{"inbound":"read"}'` 把目标改为只读。可选择 `off`、`read` 或 `control`。

CLI 和 HTTP 与同一 OAuth 主体的 MCP 共用动作和回执。OAuth 客户端向目标入口的 `POST /api/command` 发送下列 JSON。CLI 用 `RD_COMMAND_TOKEN=<access-token> node cli/command.mjs <HTTPS-origin>` 从 stdin 读取同一 JSON。Standalone 本机省略 `target`。

```json
{"v":1,"target":"build-node","action":"list_app_capabilities","params":{"app":"opencode"}}
```

写操作在 `params` 传稳定的 `client_request_id`。响应超时或接到 UNKNOWN 时，用原授权和 `operation_status` 查询原 `operation_id`，或原 `action` 和 `client_request_id`。目标与请求参数有变化时，按明确的失败回执决定是否创建新请求。已确认的 Core 任务可以沿原 `task_id` 观察和续接。

### 在备用链路继续原操作

在目标的直连 OAuth 上调用 `operation_status`，传入原动作名、`client_request_id` 和 `prepare_write`（原写入参数）。`submit_task`、`approve_task`、`retry_task` 和 `manage_transfer` 可使用返回的 `write_ticket`。在目标的另一条已授权链路调用原动作，保留原 ID 和参数并附票据。普通查询使用 `receipt_ticket`，也可在 `submit_task` 传为 `recovery_ticket`，允许发起端在回执中断后自动查询。票据有效一小时，原 OAuth 撤销后失效。若备用 Peer 的配对根更窄，目标项目或传输目的目录须在该根内。跨根提交使用目标机绝对项目路径。

原路径明确未发送时才会换路发送。若收到 `UNKNOWN`，继续使用原回执票据查询。不要用新请求 ID 重发。旧目标若不支持预授权字段，沿原连接提交和查询。取消任务沿用 `issue_cancel_ticket` 与原 `task_id`。

## 手机直连 Hub

Hub 机主通过本地管理接口开启机主登记窗口，再在终端核对申请并批准。打开手机网页的「菜单 → Agent 与连接 → 自建 Hub」，填写 Hub HTTPS 根地址并申请。网页入口在登记兑换时证明同一公钥和 PKCE verifier。已有手机入口保持原签名身份。

在已直配的电脑网页打开「菜单 → Agent 与连接 → 这台电脑的 Hub 接入」申请节点登记，由 Hub 机主核对指纹后批准。打开该电脑的操控开关后，手机可经 Hub 打开会话、发送消息、使用终端和传输文件。机主管理弹窗可开启电脑或 OAuth 授权窗口、处理待审批请求、撤销电脑和 OAuth 客户端，以及设置 A → B 的只读或可控授权。图形视图显示 Hub、在线电脑及带箭头的互控授权线。

网页通过已签名的 `/c/<computer_id>/api/*` 请求和 `/c/<computer_id>/ws` 握手访问指定电脑。代理只接受已支持的电脑操作路由，文件块继续通过目标中继核对摘要。设备和机主撤权会使对应通道失效。可以在管理弹窗断开当前手机，或在 Hub 主机用 `node server/hub/main.mjs admins` 查询登记后执行 `node server/hub/main.mjs revoke admin <id>`。

## 隔离 QA 入口

使用独立回环 Relay、测试配对和隔离工作区，按本轮运行记录核对实际端口、HTTPS 地址和源码版本。`RA_MCP_TEST_ROOT` 约束文件、会话和项目选择，以及新终端的起始目录。终端命令仍受宿主操作系统权限约束。

2026-11-24 的 `_shots/ra-mcp-20261124/`、旧端口、工作区及 Quick Tunnel 地址均为历史验收材料。隧道重建后应使用本次实际入口。长期连接可使用固定 HTTPS 地址并保留既有配对。

## 配对与客户端连接

使用支持远程 MCP、OAuth 和 DCR 的客户端，配置实际 HTTPS MCP 地址。客户端的安装、刷新和修改连接入口以其当前界面为准；本说明不假定特定菜单名称。

1. 在目标电脑启动对应环境的 RD 配对流程。
2. 在 RD OAuth 页面点击申请授权。机主终端或本机登记窗口显示该请求的客户端、来源和核对码。
3. 核对 OAuth 页面与电脑授权窗口的六位确认码、客户端名称及目标环境，再批准本次配对。过期后重新生成配对请求。
4. 首次连接后，通过 `rd_read` 的 `list_devices` 核对电脑身份和项目根；需要选择应用时用 `list_app_capabilities` 查看就绪态。已核对且未变化的目标与能力可复用，不要求每次派发前重新扫描。
5. 在已授权的测试项目中验证需要的读取与控制操作。工具发现成功、OAuth 成功、原生应用完成任务是不同的验收项。

匿名 MCP 初始化与工具发现只披露协议和工具定义，不能读取设备、会话或文件数据。执行工具必须经过配对授权与对应 scope 检查。读权限不能调用写入、发送、审批或取消操作；有副作用的工具不得伪装为只读工具以绕过客户端限制。

令牌失效时按 OAuth 流程刷新或重新授权。工具目录刷新沿用现有授权，设备配对可在设备管理入口撤销。

## 双工具接口

`rd_read` 提供只读动作和 `describe`，具有控制 scope 的客户端也可调用 `rd_control`。匿名发现显示两项工具定义；只读 scope 仅列 `rd_read`。初始化、工具描述和 `describe.guidance` 按实际入口给出寻址说明，MCP 与 Fusion 沿用相同的任务授权、原生路由和恢复规则。已知动作可直接调用，需要发现或确认契约时按下表选择。

| `rd_read` 的调用 | 返回内容 |
| --- | --- |
| `{action:"describe"}` | 使用说明、当前目录信息和常用动作示例 |
| `{action:"describe",params:{action:"submit_task"}}` | 该动作的说明、`required`、`optional`、字段约束及可用示例 |
| `{action:"describe",params:{action:"submit_task",detail:true}}` | 单个动作的完整参数 schema |
| MCP `tools/list` | 当前授权范围内双入口与全部可用动作名 |

示例中的尖括号内容须替换为实际目标、路径、ID 或证据。

### 多机巡检

只需硬件快照时，调用 `rd_read`，传 `{"action":"list_nodes","params":{"view":"resources"}}`。Hub 复用各节点的签名快照，返回节点身份、在线与授权状态、`relay_profile`、`supports_list_tasks`、CPU 使用率与可用核心数、内存及磁盘可用量和总量（字节）、GPU 显存与使用率。省略 view 还可查看应用与可用席位。检查 `observed_at` 和 `capability_state`，缺失指标代表未观测或旧节点未上报，不能当作零。带目标的 `list_nodes` 默认展开详情，传 `view:"resources"` 仍只取巡检摘要。

- `supports_list_tasks:false` 的节点可跳过任务查询。Lite 仍支持已声明的文件和命令动作。节点能力和当前调用者权限分别看 `supported_actions` 和 `effective_access`。
- `{"action":"get_host_resources","target":"lihe","params":{"view":"resources"}}` 只读硬件，复用短时缓存。改用 `view:"occupancy"` 查看普通池 `by_app` 来源及 Fusion 各池计数。需要模型和技能时省略 view，传 `detail:true`。
- 收到 `authentication_required` 且 `next_action:"reauthorize"` 时，在 MCP 客户端完成授权或重新连接。已授权但只有读权限时会收到 `insufficient_scope`。客户端若在请求到达 RD 前就停在等待授权，RD 无法向其返回工具结果。写操作保留原请求 ID 核实。

用 `list_nodes` 选电脑。可按 `app`、`capability`、`online` 或 `effective_access` 筛选，再用一次带 `target` 的查询读取选中节点详情。`target` 使用节点别名或 `computer_id`。`device_id` 对应 OAuth 配对身份。Standalone 直连省略目标，远端候选的 `execution_surface:"hub"` 指向 Hub 入口。`list_cluster_overview` 留作显式资源诊断。

Hub MCP 把 `target` 与 `action`、`params` 放在同一层。已建立路由索引的任务和回执可以用原 ID 自动寻址。目录已经满足选机条件时，可以直接执行目标动作。只有需要原生模型或细节时才调用能力查询。按 `client_request_id` 查回执时优先沿用原目标，恢复调用见 `next_call`。带目标的 `describe` 按当前授权和 Relay 公布的动作生成示例。`list_app_capabilities` 可按 `app` 查看选定软件，按需读取 `include_models:true`。配置信息和已观测可用性分别标注。只读令牌的目录与示例使用只读 scope。

跨机二进制传输要求源、目标连接同一 Hub 并满足各自的文件授权。数据通道使用目标绑定票据、分块校验和持久上传进度。调用 Hub 的 `transfer_file` 时，顶层 `target` 是接收节点，`params` 包含 `source_computer_id`、`source_path`、`destination_path` 和 `client_request_id`。源机按自己的配对工作区检查读取，接收节点按其工作区检查落盘。新文件默认在授权根内逐级创建缺失的接收目录。若要在目录缺失时直接报告错误，传 `create_parents:false`。覆盖已有文件须传目标原始 `expected_sha256`，覆盖模式不会补建目录。源端探测成功并建立写入回执后才会创建目录，后续中断可能留下空目录。续传绑定已打开的目标目录，目录被替换时需核对原操作。

传输文件保持在机器间通道。启动回执的 `next_call` 沿原 `operation_id` 等待变化。进度、终态和完成后的 SHA-256 都在 `current_transfer`，原路径与配对身份按需用 `detail:true` 读取。暂停后将原 `operation_id` 作为 `transfer_id` 并调用 `manage_transfer(op="resume")`。取消使用 `manage_transfer(op="cancel")`。两者都以各自的 `client_request_id` 防止重复控制，底层复用原分片检查点。候选的 descriptor-relative 安全发布实现在 Linux，其他平台返回 `transfer_platform_unsupported`。原有 PWA 传送沿其各自的平台实现。

参数错误返回业务码和需修正的字段，并可附 `fields`、`field_scope`、`unknown_field_count` 和 `example`。字段名经过限制，示例使用固定占位值。已知动作选错双工具时可附 `correct_tool` 和所需的 `required_scope`，这些提示不赋予权限。路径错误指向目标配对根，按原授权边界修正路径。

经现有配对授权的 Codex 后台会话可在首个 MCP 请求时连接本机 app-server。若桌面正在持有该线程，后台入口返回 `codex_backend_native_owner`，应沿授权目录核对原生所有者，等待持有连接释放后再继续后台写入。

参数错误会附 `required_fields`、`allowed_fields` 和适用的 `field_rules`。可据此直接修改原请求。条件必填项在 `describe` 的 `conditions` 里列出。

`list_files` 的 `limit` 默认 128，可指定 1–512。如果 `create_file` 返回 `parent_not_found`，按 `next_call` 使用 `create_parents:true` 可在授权根内创建缺失目录并排他创建文件。成功打开的 `open_terminal` 回执包含 `terminal_id` 和终端的 `pid`、`cwd`、`cols`、`rows`。

## dev 的最短执行路径

1. Hub 调用 `rd_read`，例如 `{"action":"list_nodes","params":{"dispatchable":true,"app":"opencode"}}`。省略 app 可取全部可派发应用。筛选同时检查在线、控制权限、原生就绪、任务能力和确认余量。普通概览只显示决策所需的应用和 GPU 摘要。`available` 为 0 表示无可用槽位，null 表示未知。要核对物理余量、授权上限和版本，带 target 或 detail。刚连接或快照过期时，Hub 为可派发筛选按需探测，部分查询失败请查看 `partial` 和 `issues`。
2. 选定节点后，顶层 target 配合 `submit_task`，参数给 app、project_path、prompt 和稳定的 client_request_id。需要选型号时用 `list_app_capabilities` 指定 app 和 include_models。AGY 的 model 与 effort 分开传。
3. 跟随 next_call。已索引的 task_id 或 operation_id 可省 target。保留原请求键、目标和游标。事件拉取推进 cursor，处理完成后再 ACK。UNKNOWN 查询原操作。普通任务遇到 awaiting_review 时用 read_task_output 核对，缺报告不自动重试。终态若给出 verify_included_output，直接核对 output_preview.preview。正文超过 1,536 个 UTF-8 字节时按返回的 read_task_output 调用读取。运行中 get_task 的默认版本忽略普通进度刷新，正文变化用 read_task_output 自己的 if_version。上游暂时退避时仍为 RUNNING，waiting_reason 可能是 native_model_unavailable_retry 或 native_provider_retry，此时可等待原任务或主动取消。
4. 与任务 Worker 通信用 mail_send 和 mail_wait，收件地址用 task 或 work。独立会话使用下述 Hub 邮箱，省略顶层 target。read_inbox 按 after_cursor 与 wait_ms 增量等待。支持事件的宿主可订阅 mailbox.message，提醒本身不确认已读。见 [执行架构](../architecture/agent-first.md)。

### 从动作结果继续

Hub 用 `list_nodes` 选电脑。未指定节点的 `list_devices` 也显示集群，带顶层 `target` 才查看该 Relay 的本机设备。查询模型用 `list_app_capabilities`，指定目标和 `params.app`，并设置 `include_models:true`。查询应用列表时可省 app 和 include_models。

- 任务发起者和 Worker 共用任务所属 Relay 的 Task Mailbox。用 `mail_peek` 预览或 `mail_wait` 等待，默认取 5 条，显式 `limit` 取 1 到 10 条。看 `messages` 和未读总数 `unread_count`，按 `next_call` 翻页不改变已读状态。指定 `mailbox` 为 `task:<task_id>`，给工作项广播时使用 `to=work:<work_id>`。
- `mail_read` 默认领取一条，带 `limit` 批量领取，正文在 `result.messages`。领取后未读数即减少。处理完成用 `mail_ack` 传 `message_id` 或同一信箱内的 `message_ids`，最多 10 个，批次整体确认。成功回执可以直接使用。丢失响应时用 `mail_status` 传原 `write_action` 与 `client_request_id`。回执中的未读数是操作完成时的快照。
- 用 `gate_create` 为一个 task_id 或 work_id 创建门禁。Hub 已索引的 `gate_id` 能直接用于 `gate_status` 和 `gate_resolve`。用 `release_file` 传 `lease_id` 释放自己的文件锁。旧索引缺失时给出原节点，写入仍需稳定的 `client_request_id`。附带路径则同时核验项目和文件。
- 用 `params.op` 选择 `manage_session`、`queue_action`、`manage_transfer` 和 `fusion_update` 的子操作。对前三项，原有 `params.action` 也可以识别。同步操作成功显示 `SUCCEEDED`，已接纳仍可能是 `ACKNOWLEDGED`，任务执行完成为 `COMPLETED`。核对内容看任务输出与验证状态。

### 选择最近成功执行过的模型

普通派发用 `dispatchable:true`。它确认调用权限、运行时、创建任务能力和当前空位。需要近期原生结果时，可直接调用一次 `rd_read`。

```json
{"action":"list_nodes","params":{"app":"opencode","verified_only":true}}
```

要精确匹配模型，传 `{"action":"list_nodes","params":{"app":"opencode","model":"opencode/big-pickle"}}`。指定 model 自动要求近期成功和可用槽位。两种筛选都不会发送试探性提示词。检查 `partial` 和 `issues`，空列表也可能意味着没有可见的近期证据。首次使用按普通条件选择，用真实任务积累证据。

`applications` 是节点的唯一应用列表。指定节点并传 `fresh:true` 可更新 Hub 目录，完整主机详情用 `get_host_resources` 和 `detail:true`。指定节点后，`list_app_capabilities` 配合 `app` 和 `include_models:true` 可看各模型的 `inference`。应用级字段表示最近一次观测，单个模型退避不影响同一应用下其他模型。成功记录有效 30 分钟，暂不可用提示显示 5 分钟，用户请求的模型名只作 `requested_model` 记录。只有原生报告的 `model` 能匹配精确筛选。任务详情保留当时的观测。近期成功不能保证下一次的认证、配额或服务状态。

当严格筛选没有命中时，先看 `excluded` 的节点计数。若出现 `issues`，优先核对其中的探测错误。命中时省去排除统计。

| 原因 | 后续处理 |
|---|---|
| `no_verified_result` | 当前范围内无近期成功证据。首次使用可以按普通派发条件选节点。 |
| `model_unconfirmed` | 对该型号的请求成功，但原生回执缺少实际型号。只关心执行器时用 verified_only，必须精确匹配时保留 model。 |
| `temporarily_unavailable` | 观察到提供商退避或失败。可换型号或稍后再查，已提交的任务仍按原 ID 跟踪。 |
| `no_confirmed_slot`、`no_ready_app` | 分别检查席位、任务能力和运行状态。 |
| `offline`、`no_control`、`unobserved` | 核对连接、控制权限或探测结果。 |

节点读取失败时查看 `computer_id`、`effective_access` 和 `hint`。资源查询失败且有近期观测时，`partial:true` 的 `snapshot` 仅供参考，保留原错误。时钟偏差、过期和内核不可用与授权拒绝分别报告。

只查某台机器的型号证据，可给 `get_host_resources` 传 `model`。它只筛选 `recent_inference`，保留主机信息。精确查询在摘要截断前查找，普通摘要最多 12 条。

### 让 Agent 操作桌面

在 Hub 调用时把 `target` 放在 `action` 同级。直连本机 Relay 时省略它。桌面是 Relay 所在的整个交互会话，可能包含工作目录以外的内容。请使用有控制权限的专用桌面，避免与人或其他自动化同时输入。只读授权可用 `computer_observe` 的 `view=status` 查看环境支持情况，无法取得画面或发送输入。

1. 用 `rd_read` 观察。返回一张 JPEG 附件和 `screen` 元数据。图片以左上角为 (0,0)，按返回的宽高选点。默认最长边 1280，允许 320 到 2048，RD 负责还原原生坐标。

```json
{"target":"lihe","action":"computer_observe","params":{"max_edge":960}}
```

2. 使用 `rd_control` 操作并直接读取新画面。把示例中的 `view_id` 换成上一步返回的值，坐标换成实际输入框的位置，为每个新意图指定唯一请求 ID。

```json
{"target":"lihe","action":"computer_act","params":{"view_id":"960-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","client_request_id":"edit-field-01","steps":[{"action":"click","x":120,"y":80},{"action":"key","key":"ctrl+a"},{"action":"type","text":"RallyDeck"}]}}
```

也支持 move、drag、scroll 和 wait。每批 1 到 16 步，等待、按住和拖拽合计最多 5 秒，文本合计最多 2048 个 UTF-16 单元。用 `describe` 查询步骤字段。普通像素操作默认末步后等 150 ms 再截图，显式等待或自适应观察可提前开始。用 `after_ms` 指定固定延迟，`image=false` 只回新画面的元数据。看见新画面再判断应用是否完成，`completed` 统计已完成步骤，包含确认窗口等等待步骤。

- 观察时带上相同的 `max_edge` 和上次的 `frame_id` 作为 `if_frame`，画面未变时只回元数据。操作时传 `if_frame` 会要求输入前像素一致，闪烁的光标也可能触发拒绝。RD 在各步核对视图身份。已知后续窗口可以显式等待或切换，未知窗口先观察再决定。
- 同一请求重放只取回执。遇到 UNKNOWN，沿用原操作身份查询 `operation_status` 并重新观察桌面。部分输入无法回滚。若 `capture_error` 存在，只补做观察。
- 需 Python 3 和 Pillow，可用 `RD_COMPUTER_PYTHON` 指定解释器。Linux X11 需要 Pillow XCB 和 XTest，中文等键盘布局之外的文字还需要 xdotool，这类输入每批最多 256 字符。Windows 使用交互会话的 Win32 输入，受系统权限及桌面隔离限制。Wayland 和无图形会话明确返回不可用。Linux Lite 不提供此功能。

#### 一个操作跨过弹窗和应用（dev）

需要切换应用时，第一次 `computer_observe` 加 `windows:true`。从 `screen.windows` 选择标题对应的短期窗口 ref，`active:true` 表示当前前台。窗口 ref 只给 `focus_window`，控件 ref 只给 `activate` 或 `fill`。切换后 RD 按新的完整活动窗口取景，后续步骤使用名称或键盘。不能沿用之前的像素坐标和控件 ref。需要重新选点时读本次返回的 screen。

例如点开延迟出现的重命名对话框，等它成为前台，再填写、确认、检查原窗口。示例中的标题和控件名称取自隔离验收应用，实际调用时使用所见的标题、view_id 和新的请求键。

```json
{
  "target":"lihe","action":"computer_act",
  "params":{
    "client_request_id":"rename-draft-01",
    "view_id":"1280a-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "image":"auto",
    "steps":[
      {"action":"activate","name":"Rename"},
      {"action":"wait_window","title":"Rename draft"},
      {"action":"fill","name":"New title","text":"周一"},
      {"action":"activate","name":"Apply"},
      {"action":"wait_window","title":"RD desk"}
    ],
    "wait_for":"Saved 周一"
  }
}
```

- `wait_window` 等待精确的前台标题，默认 1500 ms。它不会主动切换应用。需要主动切换时使用 `{"action":"focus_window","ref":"<窗口引用>"}`，仅在系统确认前台后继续。Linux X11 的窗口枚举和主动切换依赖 xdotool。系统拒绝切换时，后面的输入不会发出。
- 以 `key`、`click` 或 `activate` 提交后，若已知弹窗应销毁，可在末尾加 `{"action":"wait_closed"}`。默认等 1500 ms，核对的是提交前那个窗口是否销毁。失焦或隐藏不足以证明关闭，`result.window_closed` 也不能证明业务提交成功。没有新前台时可以只有回执。窗口仍在时先看提示，别再次提交。
- `image:auto` 在末步激活控件后短暂观察标题所在窗口和可见控件的变化。已知结果用 `wait_for` 给出应用证据。Linux 支持的控件会标注 focused、checked 或 selected，避免对已选选项再点一次。
- 遇到未声明的窗口变化，使用回包中的新视图决定下一步。检测到独立的鼠标移动会在步骤边界或可中断等待中停止，交还操作权。没有持续监听键盘，也不保证撤销已发给应用的事件。

#### 让 RD 直接处理连续界面变化

推荐先用 `rd_read` 请求 `{"action":"computer_observe","params":{"view":"active","image":"auto"}}`。Hub 调用还要提供顶层 target。RD 优先返回像素坐标、控件名称、角色和可操作引用。能用控件回答时跳过截图，此时没有 frame_id。控件信息不可用或列表截断时附图。需要检查小图标、遮挡和排版时用 `image=true`。只取控件时同时传 `elements:true` 和 `image:false`。

下面的 `rd_control` 示例在同一个窗口内填写、保存、等待新按钮出现、打开结果并确认标题。用实际视图和界面文字替换示例值。

```json
{
  "target":"lihe",
  "action":"computer_act",
  "params":{
    "view_id":"1280a-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "client_request_id":"draft-01",
    "image":"auto",
    "steps":[
      {"action":"fill","name":"Note","text":"Example"},
      {"action":"activate","name":"Save draft"},
      {"action":"activate","name":"Open draft","timeout_ms":2000}
    ],
    "wait_for":"Opened Example"
  }
}
```

- 名称精确匹配当前视图内唯一、可用的控件。可传 role 消歧，仍有多个候选时使用下方的 ref。当前视图内的即时选择器在输入前一并预检，切换窗口后的选择器在新窗口解析，带正数 timeout_ms 的目标到达该步才查找并等待。等待额度与 wait 步骤、拖拽合计最多 5000 ms。最外层 wait_for 单独确认最终结果。
- `fill` 替换并核对整个字段，用 `ref` 或唯一的 `name` 和可选 `role` 定位。未裁剪活动窗口只有一个可编辑字段时可只传 `text`。`type` 在焦点处插入或替换选区。`key` 用于回车、快捷键和需要真实按键事件的程序。输入文字无需先切键盘布局、锁定键或输入法。
- X11 可编辑控件优先用 AT-SPI。Chromium 网页 input 和 textarea 通过 GTK 3 / GdkX11 发送纯文本拖放。控件必须接受投放。替换非空值时会先选中原文并用 Backspace 清除，页面可能收到清空和插入两个事件。对拦截拖放、自动格式化或重建控件的页面，若回读失败会中止后续操作并返回 UNKNOWN，先检查界面，再决定如何继续。操作不能回滚，也不会自动重放。`type` 在可核验字段内支持最终长度至多 2048 字符。密码字段不在支持范围。
- `text_verified:true` 表示全部 `type` 步骤均已回读，部分核对时 `verified_type_steps` 给出从零开始的下标。X11 无可编辑控件的键盘界面仍可接收按键，原始 Unicode 映射依赖 xdotool，每批最多 256 字符。`keyboard:sent_unverified` 表示已派送按键，提交结果需查应用反馈。可用 `wait_closed` 确认弹窗关闭。Windows 仍用原生键盘和传统控件。
- 匹配失败时查看 result.completed 和从零开始的 result.step_index。自动模式可能随错误附上当前画面，供重新选点。已执行步骤不会回滚，原请求重放不会重做操作。只有确认前序结果后才为剩余动作创建新请求。窗口或焦点改变时先检查回包里的新视图，缺少视图时再重新观察。

#### 客户端没有显示画面时

`image:true` 把 JPEG 放在 MCP 的独立图片内容块里。文本里出现 `image_transport: "attachment"` 表示 RD 已附图。如果宿主只保留文本，使用下面的参数重新观察。将返回的 `image_base64` 解码为 JPEG 交给视觉输入，避免把长字符串直接送进对话。用 `max_edge` 或 `region` 控制大小。截图会重新采集，写操作不要为补取截图而重放。若原先指定了 `if_frame`，补图时去掉它。

```json
{"action":"computer_observe","target":"lihe","params":{"view":"active","image":"base64","max_edge":640}}
```

`auto` 遇到可见 Canvas 或网页中可操作控件过少时会同时返回截图。画布未暴露给无障碍接口且页面有多个控件时，显式要求截图。优先用布尔值，字符串 `"true"`、`"false"` 也可识别。

列表最多返回 32 个控件。`remaining_observed` 仅统计已扫描但未列出的控件。若 `elements_status=truncated`，实际总数未知。根据 `elements_hint` 改用活动窗口、缩小区域或直接查看截图。引用允许同一视图下角色、完整名称和尺寸均不变的唯一控件平移 1 个物理像素，其他失效引用需要重新观察。

#### 连续画面和持续按键

一次按住多个键，把 `{"action":"hold","key":"up+right","duration_ms":350}` 放进 `computer_act.steps`。同时按下至多 6 个不同键，1–5000 毫秒后松开，计入批次的 5 秒预算。末步是 hold 时默认立即截图。焦点改变、外部移动指针或授权中断会提前结束。应用是否响应要看新画面。

需要按画面持续转向或追踪时，在目标机器上运行本地策略。对有控制权限的调用者，`computer_observe(view=status)` 可能返回 `local_live`。它给出解释器 `python` 和模块目录 `python_path`，启动策略时将该目录加入 PYTHONPATH。使用本机 Agent 或既有的 `run_command` 权限。不要把网络往返和大模型推理放进每帧循环。

```python
from rd_live import LiveDesktop

# 仅在测试游戏 RD Pulse 已经位于前台时运行。
with LiveDesktop("RD Pulse 630", fps=60) as d:
    before = d.frame()
    d.act(keys="space", frame=before)
    d.act()  # 松开所有由本次控制按下的键和鼠标按钮
    changed = d.wait_change(before, timeout=1)
    print(changed.seq, changed.image.size)
```

- 初始化时精确匹配前台标题。可传 `region=(x,y,width,height)` 裁剪窗口。坐标是相对裁剪区域左上角的原始像素。窗口、焦点、几何位置改变或外部移动鼠标时中止，重新观察后再连接。
- `d.frame()` 只取最新的下一帧，`image` 为 PIL RGB，`at` 与 `captured` 是本机单调时钟上的取帧起止时间。用 `d.wait_change(before, region=(x,y,w,h))` 等局部像素变化，悬停变化也会触发，应用目标需自行确认。
- `d.act(keys=["up","right"], buttons=["left"], point=(x,y), frame=f)` 更新完整按住状态。省略的键或按钮会松开，单次点击使用 `click="left"`。保持输入时持续更新，默认 350 ms 无更新则释放并结束。过期画面会被拒绝。退出 with 块时自动释放。
- [实战策略](../../test/regression/fixtures/computer-use-live.py) 从连续画面估计速度和显示滞后，演示接球和追靶。需要真实 X11 桌面、Chrome、Zenity、Pillow 和 XTest，显式运行 `bash test/regression/computer-use-live.sh --real-display` 会占用键鼠和前台。

#### 使用可见控件的临时引用

文字表单可以先用 `rd_read` 读取活动窗口和控件。只需控件时指定 `elements:true` 和 `image:false`。初次接触未知应用时保留图片，便于在应用未提供控件时直接按图操作。

```json
{"target":"lihe","action":"computer_observe","params":{"view":"active","elements":true,"image":false}}
```

在 `screen.elements` 中找到输入框和按钮。控件包含角色、名称和图中中心坐标，可操作控件另带 `ref`。仅将真实返回的 `view_id` 和 `ref` 传回同一目标。以下 `rd_control` 示例展示一次输入、保存和确认。

```json
{"target":"lihe","action":"computer_act","params":{"view_id":"1280a-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","client_request_id":"save-note-01","steps":[{"action":"activate","ref":"aaaaaaaaaaaaaaaa"},{"action":"type","text":"RallyDeck"},{"action":"activate","ref":"bbbbbbbbbbbbbbbb"}],"wait_for":"Saved","wait_ms":2000,"image":false}}
```

- `activate` 重新核对控件位置、角色、名称和可用性后点击其中心。它仍受窗口遮挡影响。切换应用或打开弹窗后，使用回图中的新视图。若控件失效，依据回执中的已完成步数重新观察。
- `wait_for` 精确匹配当前可见控件名称，默认等 2500 ms。只传 `wait_ms` 时等待像素变化，基准为 `if_frame` 或首帧。两种等待最多 5000 ms，可用于观察或操作。启用等待时默认立即开始检查。检查 `screen.wait` 的 matched、timeout 或 unavailable。超时不代表输入失败，不要直接重发。动画也会改变像素，验证保存等结果时应选用保存后才出现的名称。
- `view=active` 截取前台窗口的可见矩形。小目标可用 `region` 指定上次预览图里的 x、y、width、height，保持相同的 view 和 max_edge。RD 取出该范围的原始像素，按最长边上限返回。后续坐标相对新图左上角，直接用新 `view_id` 操作。
- Linux 通过 GI 访问当前会话的 AT-SPI。X11 的 1×1 焦点代理会沿窗口层级解析到实际客户窗口。Windows 仅尝试读取传统 Win32 子控件。每次最多返回 32 项。遇到 `elements_status=none_observed` 或 `unavailable` 时使用图片，无法据此认定页面中没有目标。`elements:true`、`image:false` 且未找到控件时，按 `next_call` 获取同一区域图像。

### 从新会话接手

Hub 的 `{"action":"list_tasks"}` 只查询本调用者的工作，按节点各取 5 条。已确认空的节点计入 empty_nodes，离线、失败、未完成和有后续页的节点单列。用各节点的 next_call 翻页。指定 app、state、order=ledger 或 include_capacity 可展开对应范围。路径、版本条件、详情、游标和超过 10 条的页需指定顶层 target。已知任务 ID 时可直接读 get_task。

## Hub Agent 通信

直接连接已授权 Hub 的 `/mcp`，从 `describe` 查 `register_agent`、`list_agent_sessions`、`update_agent`、`send_agent_message`、`read_inbox` 和 `ack_agent_message`。这些全局调用省略 `target`。首次注册填写 `computer_id`、`app`、`name`，并生成自己的私密 `session_key`（32 个随机字节编码为 64 个小写十六进制字符）。续期或恢复时保留原密钥并更换请求键。通信以独立会话密钥和明确收件人寻址。离线会话仍可收件，退役只停止新的通信，原会话历史可通过游标查回。发送、投递和已读是独立回执。见 [通信契约与图形视图](../repair/agent-mailbox.md)。

## 反馈与批次

用 `rd_control feedback` 记录问题。Hub 的 `list_nodes` 标记 `feedback_maintainer:true`，有唯一维护节点时自动路由。`maintainer_unconfigured` 表示本机保存，暂无处理回调。已配置时可直接执行 `feedback_subscription`。个人进度查原回执，指定维护者用 `rd_read get_feedback_batch` 查状态，或传 `op=history` 查历史并按 `next_call` 翻页。接手批次才执行写入。见[反馈维护](ra-self-adaptation.md)。

## Hub 渠道通知

机主在已有 Hub 管理入口为渠道 Mailbox 配置收件范围、来源主体、电脑及任务范围。原生和 Fusion 使用现有签名事件发布完成通知，外部程序先通过 `rd_read list_channel_routes` 选择当前可发布的 `route_id`，然后 `rd_control publish_channel_notice`。两者都省略 `target`。路由页只返回 `route_id` 和 `computer_id`，默认 30 条，按 `next_call` 继续。收件方用自己的 Mailbox 凭据调用 `pull_channel_notices`，并保留返回的游标。显式产物走现有文件传输权限。见 [微信升级和通知配置](../repair/channel-gateway.md)。

## 协议版本与工具列表刷新

- `initialize.protocolVersion` 是 MCP SDK 与客户端协商的线协议版本。`initialize.serverInfo.version` 包含服务端包版本及可用时的源码指纹短标记。两者与 PWA 静态资源版本各自独立。
- `tools/list` 和 HTTP `rd_read describe` 的 `_meta["remote-agent/discovery"]` 提供 `api_version`、`action_catalog_sha256` 和 `server_build`。`api_version` 标识 RD Action API 版本，当前为 `3`。Action 指纹由当前入口的工具定义、公开动作 schema，以及同源 `describe` 参数 schema、主指引和 `quick_start` 计算；直连有事件、直连无事件、Hub 和目标转发分别按真实动作面生成，OAuth scope 仍单独决定实际可见工具和允许调用的动作。`describe` 正文的 `catalog` 给出该动作目录的版本与指纹。经 Hub 查询目标时，外层 `_meta` 标识 Hub 入口，正文 `catalog` 标识目标 Relay 经该入口可转发的目录。
- `server_build.sha256` 是 MCP 服务创建时读取的 `server/`、`lib/` 运行源码和 npm 包元数据快照，独立于 Git 检出、运行配置和浏览器缓存。读取失败时 `source` 为 `unavailable`，指纹为 `null`。这是进程启动时的磁盘源码观察值，可用于区分候选与旧部署。部署验收仍用部署回执中的完整产品指纹。
- 客户端对同一地址和同一授权记录最近一次 Action 指纹。MCP 重连后重新执行 `tools/list`，Action 指纹或 API 版本变化时丢弃旧动作 schema，并对所需动作重新执行 `rd_read describe`。授权变化时也重新列工具。客户端若仅提供图形界面，使用其刷新工具功能，或断开后重新连接同一地址。仅遇到工具缓存陈旧时无需撤销 OAuth 配对。
- 当前 `/mcp` 使用无状态 Streamable HTTP。服务端不声明 `tools.listChanged`，诊断中 `tool_list_changed_notifications` 为 `false`。`server_event_methods` 表示 Relay 是否公开事件 RPC，宿主实际提供的订阅能力以该宿主为准。`server_event_methods` 报告 Relay 提供事件 RPC 的情况。宿主是否实际开放订阅仍由宿主自身提供的能力判定。客户端主动刷新能力和结果需单独验证。 [MCP 工具通知规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)

## Hub 后台调度

需要在发起会话退出后自动补位时，用 `rd_control` 一次提交一批独立作业。单个任务仍可直接走 `submit_task`。调度动作全局调用，目标放在每个作业内。

```json
{
  "action": "submit_schedule",
  "params": {
    "client_request_id": "study-001",
    "concurrency": 2,
    "resources": {"target":"worker","min_available_mib":4096,"max_cpu_pct":80},
    "jobs": [
      {"id":"a","target":"worker","action":"run_command","params":{"cwd":".","command":"echo a"}},
      {"id":"b","target":"worker","action":"run_command","params":{"cwd":".","command":"echo b"}},
      {"id":"c","after":["a"],"target":"worker","action":"run_command","params":{"cwd":".","command":"echo c"}}
    ]
  }
}
```

把 worker 换成已配对的目标。每批 1–256 项，默认并发 1，可调至 16。可混用多个节点的 `submit_task` 和 `run_command`，参数沿用原动作，去掉内层请求 ID。Hub 由批次、作业和动作生成稳定请求键。依赖 `after` 只引用前面的作业，依赖不成功则跳过下游，其他作业可继续。可选的资源阈值限制新作业入场，使用指定节点的实时 CPU 与可用内存，无法观测时等待，已在执行的作业不受影响。原生 Agent 仍受各自席位限制。

- 将回执 `host_subscription` 中的 `triggers` 和 `run_in_current_thread` 传给 Work 的 `subscribe_to_events`，`schedule.status` 可回放阻塞或终态。仅支持 MCP 工具的客户端可执行 `terminal_subscription` 再用 `pull_events`。订阅支持迟到回读。
- `rd_read schedule_status` 不带参数可找回当前主体和客户端的最近 20 批，带 `schedule_id` 看计数，`detail:true` 看作业、操作和任务 ID。沿原节点的 `operation_status` 或 `get_task` 取结果。无回调时可用 `wait_ms` 等待变化。
- `rd_control manage_schedule` 传 `schedule_id`、新的 `client_request_id` 和 `op`。pause 暂停补位，resume 恢复，resize 需要 concurrency。stop 取消排队项，已启动的作业继续核实并收尾。它不会杀死远端进程。UNKNOWN 占用原作业位置，仅按原身份核对。
- Hub 重启后从 Rust 数据库恢复。目标别名在提交时解析并绑定节点公钥，实际执行仍检查发起者的现有权限。运行中的命令、提示词随计划持久化，终态归档去掉作业参数。不要在命令中放入密钥。
- `run_command` 是短命令，默认以进程退出码为准。后台启动器退出不代表它创建的程序结束。长任务可用原生任务或下述带终态文件的中继。

### 可选双向文件中继

在需要通信的作业内添加以下字段。两端各用本作业独占的空目录，文件名和目录由生产者约定。示例中的路径都在对应机器授权工作区内。

```json
{"relay":{"from":"lihe","to":"sysu","local":"/home/lihe/atest/public/job-a","remote":"/home/sysu/atest/public/job-a"},"relay_timeout_ms":3600000}
```

1. 本端原子发布 `request-0001.json`，对端在 `inbox/request-0001.json` 接收。
2. 对端原子发布 `outbox/response-0001.json`，本端收到同名响应。编号为 4–64 位数字，每轮文件不可覆盖。每个作业依次处理请求，多个作业可并发。
3. 所有请求发布后，本端最后写 `terminal.json`。中继送完对应响应后将终态文件送入远端 inbox。作业执行成功且终态已投递才完成。超时默认 24 小时。业务上的成功与否由应用读取结果判定。

仅中继上述公开文件，不读取私有日志。请使用先写临时文件、再同目录重命名的方式发布。中继通过目录查询和现有跨机传输处理文件，主体内容不进入模型。作业命令在等待对端回复时中继仍可运行，必须为互相等待的作业留出并发位置。

`queue_ms` 是入场前耗时，`elapsed_ms` 是入场至收尾时间，`dispatch_ms` 包括原始调用等待，`call_ms` 是各内部调用耗时之和，可能重叠。中继的 `transfer_ms` 包括回执确认延迟，`wait_ms` 包括应用处理与目录检查间隔。不要将这些数字相加或直接当作网络耗时。

开发验收与耗时解释见[后台调度验收记录](../repair/schedule-5ff8c9b6.md)。

## Hub 长任务与跨会话接续

1. 提交前保存目标与稳定的 `client_request_id`。响应丢失时按原节点、动作与请求键调用 `operation_status`，得到 `task_id` 后沿 `get_task` 读取当前状态。换会话需要同一授权主体。仅在要发送新一轮目标时用 `submit_task(continue_task_id, prompt, client_request_id)`。
2. 主动拉取时，普通任务按 `terminal_subscription`、Fusion 主控按 `main_terminal_subscription` 中的工具名和完整 `arguments` 调用。RD 把 `target` 放在 `action` 同层。推荐调用带 `terminal_only:true`，只等待普通任务的完成、失败、取消，或指定 `run_id` 的 Fusion 主控终态。需要进度或审批事件时使用普通订阅。若要唤醒宿主，改用 `host_subscription.triggers` 调用宿主的 `subscribe_to_events`，补充标题和后续工作说明。每个触发器的 `params.target` 属于宿主契约。先完成后登记也能回放保留事件。按事件 ID 去重，再核对终态、输出与产物。
3. `host_subscription_unconfirmed` 表示宿主是否登记仍未确定。`webhook_verified` 只证明回调挑战通过。宿主是否实际运行需要接收端证据。`pull_only` 需要主动读取，无法自行唤醒对话。
4. Hub 主动拉取可用 `update_event_subscription`，顶层选 `target`，参数传 `op=subscribe`、`task_id` 或 `task_ids`、`replay=retained` 与请求键。换会话后用 `list_event_subscriptions` 找回订阅，用 `pull_events(id)` 重读未确认内容。核验整页后才用新请求键按 `op=ack,id,cursor` 确认。遇到 `truncated`，先回查原任务账本。空页的 `next_call` 可继续等待，读取超时不会取消任务。
5. 已有工作项可直接按索引调用 `fusion_submit` 续做或 `fusion_update` 处理。多目标或未索引时补原 `target`。任务内沟通用 `mail_send`，普通会话互发用 `send_agent_message`，回复仅需给出原消息 ID、正文及自己的会话凭据和请求键。存储回执与实际执行分开核验。

## Work 事件回调与终端主动唤醒

任务事件和人工接续分别登记。`task.completed`、`task.failed`、`task.approval_required`、`task.cancelled`、`task.question_required` 等任务事件由真实原生观察与原任务台账产生，按原 task、project、thread、native turn 对账。`work.wakeup` 表示本机操作者请求 Work 审阅已有授权工作，其 payload 仅含 `computer_id`、`source=manual`、`project_path`、`request_id`，不携带任务状态、不占原生任务席位，也不赋予新的执行授权。

接入顺序：

1. 加载支持该事件的 Relay，在 MCP 客户端刷新工具。宿主用 `events/list` 获取原生订阅的事件定义。只提供工具调用的宿主可以使用下节的拉取入口。
2. 通过该连接的原生 `subscribe_to_events` / `update_subscription` 为 Work 增加 `work.wakeup`，参数为实际 `target` 电脑 ID 与绝对 `project_path`。更新时包含完整原有事件集合，以保留已有回调。RD 本地 `sub_...` ID 用于下方 CLI；不能假定它也是宿主 update 工具可选 `triggers[].id` 的标识。原过滤未变化时使用 event/params 让宿主匹配，并回读确认原订阅仍在。
3. 由平台提供真实接收地址并完成签名挑战。工具明确支持、订阅登记成功、HTTP 投递成功、Work 实际运行分别取证；一般 Automations 事件发现入口失败不代表该连接的原生事件订阅不可用。
4. 在 Linux Relay 的同一操作系统账号下，从项目目录执行：

```bash
node cli/work-wakeup.mjs "$RELAY_PID" wake "$WORK_WAKEUP_SUBSCRIPTION_ID" "$PROJECT" "$REQUEST_ID"
node cli/work-wakeup.mjs "$RELAY_PID" status "$REQUEST_ID"
```

CLI 使用私有数据目录中的按 PID Unix socket，不读取或复制 Work 回调密钥。每次人工意图固定一个 request ID；相同 ID 与参数返回原回执，不重复投递；不同订阅/项目复用该 ID 返回冲突。每个请求只尝试一次网络投递，发送中断保留 `unconfirmed`，不自动重发。订阅失效、撤销或项目不符时拒绝。Linux 之外未验，不宣称支持。

Work 对独立 `work.wakeup` 按 event ID 去重，在最新用户授权及 HANDOFF 范围内检查可执行项，尊重已关闭和跳过范围。不得伪造 `task.completed` 唤醒，不用空任务占席；正常任务仍由真实 task 回调推进。HTTP `accepted` 只代表接收方响应；本地 `platform_wake=not_observable` 保持原义，另用平台 run ID 和实际消费结果证明确实运行。自动回路不以轮询或主动 `get_task` 结算替代回调。

v557 在 rong 已验证终端主动唤醒，以及 Codex backend 原生取消、原生提问→Work 单次回答→同 turn 完成的真实 webhook 闭环。原 completed、failed、approval_required、work.wakeup 四订阅保持，新增 cancelled、question_required，现为六条有效订阅。事件、原生 turn、HTTP 与 Work run 证据见 取消/提问与 F06 结果（`_shots/rong-v557-cancel-question-f06-20261130/RESULT.md`）；当前版本及续期观察见 [HANDOFF](../../HANDOFF.md)。旧 manifest 中“宿主未公开/平台未验”仅描述其制作时点。

## 通过工具拉取任务事件

直连 Relay 启用事件服务后，`tools/list` 和 `describe` 会公开以下动作。同一配对设备内仍按 OAuth 客户端隔离。本节描述直连 Relay 的事件参数，Hub 的拉取与确认见上文。

1. 用 `rd_control` 的 `update_event_subscription`，传 `{op:"subscribe", project_path, client_request_id}`。默认 `name: "task.*"`，一条订阅覆盖完成、失败、取消、提问、审批、阻塞。也可选一个原事件名，或按 `app`、`task_id` 缩小范围。按任务订阅时用 `task_id` 作为选择器。旧字段 `action` 仍可作为 `op` 的别名。项目订阅可传 `project_match:"directory"`。默认回放仍保留的事件，使用 `replay:"from_now"` 将边界设在首次订阅时刻，`result.replay` 返回实际模式和时间。续订须保留选择器及回放方式。`work.wakeup` 单独订阅，须给出项目。订阅 `id` 位于 `result`，`operation_id` 用于读取本次操作回执。在 `refresh_before` 前用相同选择条件和新的稳定请求 ID 续期，订阅 ID 和事件位置保持。
2. 用 `rd_read` 的 `pull_events` 传 `{id, cursor, wait_ms}`。默认每页 50 条，`limit` 可取 1–100，`wait_ms` 为 0–25000。`has_more: true` 时沿返回的 `cursor` 继续读。每条事件给出原事件 ID、时间、项目、`data`、已观测的原生 ID 及绑定本订阅的 `ack_ref`。可沿原任务或 Fusion attempt 核对实际状态。
3. 日常拉取保存每条订阅上一页的 `cursor`。如果连接或上下文丢失，先用 `list_event_subscriptions` 找回订阅，省略 `cursor` 可重放仍保留的未处理事件，按 `event_id` 去重。恢复时可给 `pull_events` 增加 `include_continuations:true`，同一次返回当前匹配订阅范围的 `continuations` 快照，包含任务、项目、线程、`waiting_reason`、`next_action` 和时间；它复用原续派机制，不是按事件游标增量分页的另一套任务状态。普通拉取默认省略该快照，分页和等待返回均支持显式读取。`latest_cursor` 是生产侧位置。如果 `truncated:true`，订阅曾遇到保留上限，应结合精简任务列表和原生证据对账。
4. 核验原生结果并完成所需业务处理后，用 `update_event_subscription` 显式登记，传 `{op:"ack",id,event_id,verification:{ack_ref,evidence},client_request_id}`。使用同一订阅中该事件的 `ack_ref`，`evidence` 填本次实际核验或记录的内容。服务端从持久记录补全原事件和原生身份。相同证据重复 ACK 可取回同一处理时间，证据冲突或引用与现有事件不匹配会拒绝。短回执在 `result` 中返回订阅、事件和处理时间。释放订阅用 `{op:"unsubscribe",id,client_request_id}`。

自定义 `events/ack` RPC 使用完整 `verification`。从原事件复制 `name`、`timestamp`、`project`、可见的两个原生 ID，以及从 `data` 读取的 `computer_id`、已存在的 `task_id` 和 `thread_id`，并附同一业务 `evidence`。该形式仍返回完整处理回执。拉取、游标前移、原生任务完成、实际业务验收与显式 ACK 各有独立语义。

订阅写操作使用 `ra:control`，拉取和查找使用读权限。已有 `events/list`、`events/subscribe`、`events/status`、`events/pull`、`events/ack`、`events/unsubscribe` 自定义 RPC 及 webhook 契约继续可用。宿主自行决定何时调用工具。`task.*` 仅通过工具入口订阅，回执使用各事件的原名称。

Hub MCP 用顶层 `target` 选择订阅节点，参数只携带操作和订阅条件。ACK、拉取和退订沿原订阅 ID。
`describe` 默认给常用入口。需调用陌生动作时，传具体动作名；`detail:true` 返回完整契约。
动作被拒绝时，MCP 正文保留 `error`、适用的 `next_call` 和安全恢复要求。OAuth 质询仍使用标准 MCP 认证错误。

## 任务级工作流

下表中的名称用作 `action`，原参数放在 `params`：

| 用途 | 动作 |
| --- | --- |
| 发现能否派发 | `list_app_capabilities` 一次读取就绪、提交方式和调度席位 |
| 查看设备与资源 | `list_devices`、`get_host_resources`、`list_cluster_overview` |
| 读取、搜索和编辑文件 | `read_file`、`grep_files`、`patch_file`、`save_file` |
| 执行短命令 | `run_command`（`rd_control`） |
| 创建并立即执行任务 | `submit_task` |
| 查询任务与读取结果 | `list_tasks`、`get_task` 的终态预览，完整账本输出用 `read_task_output` |
| 恢复订阅与拉取变化 | `list_event_subscriptions`、`pull_events`、`update_event_subscription`（写） |
| 原生交互与任务控制 | `approve_task`、`cancel_task` |
| 明确失败或派发前取消后的新尝试 | `retry_task` |
| 恢复原操作 | `operation_status`，包含关联任务、原生观察或传输进度 |
| 会话、设置、队列与可用动作 | `read_session` 的 `view` 选择对应信息，控制使用 `set_session_setting`、`manage_session` 或 `queue_action` |
| 跨机文件 | `transfer_file` 发起，`operation_status` 观察，`manage_transfer` 续传或取消 |

按当前信息选择调用：

1. 目标电脑、`app` 和 `project_path` 已明确且任务已授权时，直接调用 `rd_control({action:"submit_task",params:{app,project_path,prompt,client_request_id}})`。正文只写本轮目标、必要变化或约束、交付或停止条件。RD 按现有规则自动路由、复用匹配空闲会话和检查容量，不要求先扫容量、会话或手工构造窗口 ID。原请求和任务记录保留；复用会话继承已有上下文，新会话只补所缺的必要信息。仅检查或仅切换时，按用户给的条件收尾。
2. 目标或执行器尚未确定时，再用 `list_devices`、`list_cluster_overview` 或 `list_app_capabilities` 获取需要的信息。`list_app_capabilities` 可按 `app` 限定探查；只有核对具体原生动作时才用 `{app,detail:true}`，需要人为选择或核对精确会话时才使用分页的 `list_sessions`。
3. 也可提供发现结果中的精确 `window_id` 与 `thread_id`，或传同设备的 `continue_task_id`。沿原任务继续时，`submit_task` 只需这项 ID、新一轮 `prompt` 和本次调用的稳定 `client_request_id`，`app` 与 `project_path` 从该任务推导。省略精确绑定时优先复用同设备、同软件、同传输、同项目且符合所请求模型和思考强度的空闲会话，找不到安全匹配时独立创建。默认传输分别为 Codex App Server、Claude Agent SDK、Cursor/Grok ACP、Devin ACP、OpenCode HTTP API、Antigravity ACP。Cursor/Grok 和 Devin 继续兼容 `window_id: "backend"`。可以用 `transport` 指定传输，显式选择桌面时也要提供真实 `window_id`。`session_policy: "new"` 明确要求创建新会话。
4. 恢复工作时用 `list_tasks`  合并读取原任务、待处理事项和各应用调度席位；已有事件订阅时按游标读取变化，恢复上下文时可同时请求 continuations。需要原生证据时用 `get_task`，`wait_ms` 可选，范围 0–25000；这可能主动核对并结算任务。真实 webhook 自动回路依赖任务事件，使用原账本和 `read_task_output` 核验已保存结果，不用主动结算冒充自主回调。分别核对 ACK（原生接收回执）、原生终态、功能验收和整体交付。
5. 原生等待权限或问题时，读取当前结构化 pending request，仅对已授权的确切任务与 request ID 使用 `approve_task`。权限请求的 `get_task.next_call` 含一次性批准所需输入。拒绝使用 `decision:"reject"`，回答问题使用 `answers_json`。动作结果和原生状态需要一致。
   ACP 表单按 `pending.fields` 顺序提交 `answers_json`，单选与普通文本可用字符串或单元素数组，多选用字符串数组。使用原 `task_id` 读取后续状态。`UNCONFIRMED` 表示响应已尝试发送，等待原生同回合进展或终态证据。URL 型或其他无法安全映射的表单保留等待并提供原因，只能在 RD 中拒绝，或在原生 Agent 处理。
6. 仅在需要诊断、验证或直接操作文件时使用低层文件与终端接口，避免把原生 Agent 已能完成的完整任务拆回大量上层命令。

长期工作用稳定需求 ID 关联项目、范围、判据、状态、依赖、任务、证据和下一动作。每次结果更新整个授权范围内相关工作，保留未验收项和下一触发。证据按原对象、相关指纹和失效条件复用。同一路径连续两次查询无新增证据时，改用其他路径或记下具体阻塞和恢复条件。执行派发、取消或加载前按动作需要读新鲜状态。

在 Git 工作区中，任务与订阅默认用 `project_match:"workspace"`，普通子目录纳入该 checkout 的范围，linked worktree 独立。使用 `project_match:"directory"` 只查询或订阅确切目录下绑定的任务。响应 `scope` 返回实际绝对路径和匹配方式，范围扩大时附 `requested_project`。这些选择只影响读取过滤和订阅，授权边界及自动复用保留现有项目和传输校验。`get_task(detail:true)` 的 `project_scope` 是台账中的工作区范围，`project` 是原生运行目录。指定 `continue_task_id` 时沿用原任务的线程和原生目录。

每个项目由一个主控接续，分别保存工作项和订阅。处理 `task.*` 回调时核对 `computer_id`，按原 `task_id` 回读项目和线程。Fusion 回调还使用 `run_id` 和 `attempt_id` 定位原工作项。同机重载前检查所有受影响项目的在途任务及原生会话，记录待恢复的原任务 ID。重载后按原 ID 对账，保留未确认结果。

### 任务结果、回执与历史视图

常规动作省略展示参数。需要更多证据时，在该动作公布的 schema 中使用 `detail:true`。选择展示范围不影响任务身份、派发、授权和幂等。

| 查询目的 | 默认结果与详细证据 |
| --- | --- |
| 提交或恢复原操作 | `operation_id`、`operation`、操作 `state` 和适用的 `task_id`。历史任务快照在 `result`，任务 ID 只在外层。`operation_status.current_task` 提供已确认关联的授权账本快照，原生核验用 `get_task` |
| 当前任务与原生请求 | `get_task` 返回当前状态、观察时间、任务／会话和 pending；终态带最多 1536 UTF-8 字节的 `output_preview`，含输出版本、截断和存储上限标记。用实际输出核对业务目标。`detail:true` 读取针对执行判断的会话、模型和原生身份详情 |
| 恢复多项工作 | `list_tasks` 默认使用 attention 顺序，每页最多 10 条。历史 UNKNOWN 通过 `state:"UNKNOWN"` 或 `order:"ledger"` 查询。指定 `app` 时附该应用的席位，跨应用统计用 `include_capacity:true`。分页保持配对身份、过滤条件、页大小和顺序，遇到 `task_cursor_stale` 时重新读第一页 |
| 原生历史与已存输出 | `read_session` 默认返回消息页及分页边界，`detail:true` 额外提供原生摘要。已完成且两段内容相同的任务输出保留 `output` |
| 席位与可执行性 | `list_app_capabilities(app)` 返回原生 readiness 与 `dispatch.remaining_slots`，`list_tasks` 可同时读任务及席位 |
| 原生执行证据 | `get_task(detail:true)` 读取会话、消息、turn、模型证据与有限原生错误说明 |

历史操作的 `ACKNOWLEDGED` 记录该次操作确认。读取回执只查原始操作和关联账本，保留记录的操作 ID、状态及历史结果。任务当前状态、事件处理和业务验收分别核对。

任务与长操作使用原 `task_id` 或 `operation_id` 观察。可继续观察时，直接执行回执中的 `next_call`。手动调用 `get_task` 或 `operation_status` 时可传上次的 `version` 作为 `if_version`，并设 `wait_ms`（0–25000）。窗口内无变化时返回 `unchanged:true` 和 `timed_out:true`。窗口超时只结束当次观察，任务与传输继续执行。终态不再建议等待。权限或机主授权错误不会建议重复调用。

`list_tasks`、`read_session` 和 `list_app_capabilities` 也支持基于 `version` 的简版重复查询。保持同一目标、过滤条件和展示范围。原生历史继续分页，后台持续观察可使用现有事件订阅。

`read_task_output` 返回台账当前保留的 `progress` 与 `output` 字符串。后续传上一回执的 `if_version`，正文相同就返回 `unchanged:true`，同时保留当前状态、错误和更新时间。正文变化时返回整个当前保留快照。版本绑定原任务及两段正文，可以在重连后使用。`stored_char_limit` 是台账字符串上限。`progress_at_limit`、`output_at_limit` 表示已达到上限，旧记录仅凭长度无法判断是否有更多内容。需要验证原始内容时，沿绑定会话使用 `read_session` 的历史分页，并检查其原生保留边界。

`list_sessions` 保留无参调用和 `sessions` 数组，优先返回有最新活动时间的已授权本机会话。调用 `list_sessions` 或 `read_session` 时，可用 `detail:true` 查看已有的原生传输和路由证据。`app` 按 Agent 筛选，`active_only: true` 仅返回运行中或待确认的会话，`workspace` 按目录边界匹配项目及其子目录。`limit` 为 1–150，默认 10。保持配对、过滤条件和页大小一致，将 `next_cursor` 原样传作下一页的 `cursor`。`next_cursor: null` 表示读完。目录成员或排序变化导致 `session_cursor_stale` 时，从第一页重新遍历。

精确会话可直接使用 `list_sessions` 返回的 `session_id`。将它传给 `send_message`、`read_session`、`submit_task`、`set_session_setting`、`manage_session` 或 `queue_action`。历史默认折叠无正文占位和已识别的 RD 注入内容，需要核查时用 `detail:true`。Hub 可从该 ID 选择节点，显式 `target` 需要指向同一节点。使用 `send_message` 取得原操作回执，使用 `submit_task` 在该会话中开始一个受跟踪的轮次，再用返回的 task ID 或事件订阅观察。ID 随原生会话地址稳定，解析后仍执行现有节点、工作区及会话校验。精确原生地址与 `continue_task_id` 仍可独立使用。

`read_session` 和 `set_session_setting` 可用 `app`、`thread_id` 与该传输所需的 `project_path` 寻址。Codex 的后台窗口由注册表确定。存在多个窗口传输时，中继按授权目录和原生线程查找唯一窗口。无法确认唯一窗口时，按错误中的 `list_sessions` 建议查找精确 `window_id`，再保留原视图、设置类别和线程。显式窗口仍决定传输归属。所传项目路径必须与原生会话一致。

设置优先使用 `read_session(view:"settings", kind:...)` 返回的原生 `items[].value`。速度也接受唯一候选的显示标签，大小写不影响标签匹配。例如原生返回 `label:"Standard"` 和 `value:"default"` 时，`standard` 与 `default` 选中同一档位。多个候选匹配时拒绝操作。已绑定的写入继续沿原请求 ID 查回执。根据信息修正参数后发起新的写入时，使用新的 `client_request_id`。

Codex、Cursor、Devin 的 `read_session` 返回所选会话的结构化 `messages`，按原生顺序从旧到新排列，每条含 `id`、`role`（`user`、`assistant` 或 `status`）和 `text`。单页最多 30 条，可传 `limit` 缩小页面。将 `next_before` 原样传给同一会话的 `before` 读取更早一页。游标所指消息离开近期窗口时，重新读取第一页。

`next_before: null` 表示当前近期窗口读完。`native_earlier: true` 表示原生端仍可能有更早内容。空会话返回 `history_status: available` 和空列表，原生历史暂不可读时返回 `history_status: unavailable`。历史读取沿用现有配对会话授权。Codex App Server 和 Claude 在原生仍提供历史时，支持按原地址阅读归档会话。归档会话继续从普通活跃目录隐藏。原生历史已不可读时，按原 `task_id` 查询 `read_task_output` 获取保留的台账输出。OpenCode 保留原有最近消息接口。

`read_file` 可用从 1 开始且包含两端的 `start_line`、`end_line` 读取片段。`max_bytes` 最多 256 KiB，有切片参数时可检查最多 8 MiB 的 UTF-8 文件。`total_lines`、`size` 和 `sha256` 描述整个文件，`truncated` 表示所选片段超过输出上限。只有返回完整文件且大小在写入上限以内时，`editable` 才为 `true`。切片继续提供全文件 `sha256` 供版本核对。重复读取同一路径和同一范围时，可传上一回执的 `if_sha256`。中继按原授权打开文件。全文件哈希匹配时返回 `path`、`sha256`、`size` 和 `unchanged:true`，可沿用上一回执的正文和切片信息。需要另一范围时直接读取该范围。

`grep_files` 在目标电脑的授权目录内按 `pattern` 搜索 UTF-8 文本。默认按字面匹配，`regex:true` 开启正则，`glob` 匹配文件名或相对路径，`max_matches` 限制结果数。每条结果保留 `file`、从 1 开始的 `line` 和 `text`；短行返回完整文本，长行返回围绕命中的最多 512 个 UTF-16 码元的片段，并附 `text_truncated:true`、`match_column` 和 `text_start_column`。两种列号均从 1 开始，按原行的 UTF-16 码元计数，不是 UTF-8 字节位置；需要完整行时用 `read_file`。搜索默认跳过依赖、构建与产物目录（如 `.git`、`node_modules`、`target`、`dist`、`build`、`_shots`）、常见二进制扩展名和符号链接。`exclude_glob` 按文件名或相对搜索起点的路径排除文件与子目录，可以和 `glob` 同时使用。用 `complete` 区分完整无匹配与仅扫描了部分内容；响应保留 `skipped`、`skipped_count`、`budget_reached` 和单文件预算 `file_max_bytes`。根目录、表达式或搜索执行无法开始时返回明确错误。

`save_file` 和 PWA 编辑器复用文件版本检查。编辑器预览返回的 `sha256` 也可用于 MCP 的 `expected_sha256`。遇到版本冲突时先重新读文件对照草稿，再提交基于新版本的修改。

大文件或局部改动使用 `rd_control` 的 `patch_file`。先用带行范围的 `read_file` 取目标文本和整个文件的 SHA-256，再传 `path`、`old_text`、`new_text`、`expected_sha256` 和稳定的 `client_request_id`。只替换一处精确匹配，换行和空白也参与匹配。删除时传空字符串作为 `new_text`。文件上限为 8 MiB。无匹配返回 `patch_text_not_found`，多处匹配（含重叠）返回 `patch_text_ambiguous`，版本过期返回 `expected_sha256_mismatch`。恢复时读原回执。签名直连、Hub 和 Linux Lite 使用同一动作契约。

短命令使用 `rd_control` 的 `run_command`，传 `cwd`、`command` 与可选的 `timeout_ms`（允许 1–60000 毫秒，默认 15000）。`cwd` 是目标机已有目录，必须位于 `list_devices` 给出的配对根内，使用相对路径、根内绝对路径或 `.`。若目录越界，请联系宿主所有者授权包含该目录的工作区。校验约束命令的起始目录，进程继续使用宿主账号的权限。回执外层 `state` 表示 RD 操作结果。`result.process_state` 表示实际子进程成功、非零退出或超时，`exit_code`、`timed_out`、`duration_ms`、`stdout`、`stderr` 和截断标记可进一步核对。超时结果另含 `timeout_ms` 和 `timeout_parameter`，后者给出参数名及最小、最大值。短命令的子进程 PATH 加入运行 Relay 的 Node 目录与存在的用户 Cargo 目录，并保留已有 PATH 项和其他环境变量。断线后用 `operation_status` 沿原 `operation_id`，或原 `action:"run_command"` 和 `client_request_id` 读取既有回执。交互式终端继续使用原入口；`read_terminal` 可带 `since_seq` 拉取增量，或用 `tail_lines` 取末尾几行，增量已掉出保留窗口时返回 `truncated:true`，可重新读取快照。

`send_message` 和任务提交支持显式 `when`：`idle` 仅空闲发送，`queue` 请求原生排队，`now` 请求原生立即追加。Codex 使用原生 Steer；Devin 的立即发送遵循原生中断语义；Grok 与 Devin 的 ACP 后台支持 RD 排队，均不提供 `now`。旧桌面传输的即时输入以具体窗口能力为准。OpenCode 无 Queue、Steer 或 Fast。不会用 Stop 加重发模拟 Steer。

### 资源概览与会话摘要

`list_app_capabilities` 默认包含应用就绪态、创建能力、提交模式和已观测会话计数。传 `app` 可只探查该应用，`detail:true` 增加原生动作、兼容性与传输证据，以及共享规则计算的 `effective_actions`。传 `include_sessions: true` 可附带已授权的会话条目，在 detail 中也附带受限条目。运行状态为 `ready` 时，局部目录或动作限制列在 `limitations` 和 detail 的实际动作／传输证据中；`runtime_availability.reason` 说明非就绪状态。检查 `can_create_task` 或具体有效动作来判断所需操作是否具备条件。`dispatch` 给出单独计算的席位及 `dispatchable`。该字段为 `null` 时，当前证据不足。能力探查共用约 3.5 秒等待预算。失败或超时的应用含 `runtime_availability.state: "unknown"` 与原因，计数为 `null`，返回的 `partial` 为 `true`。其他应用仍保留自己的结果。

MCP 工具响应在一个 `content` 的文本块内提供 JSON 对象。程序消费方解析该文本；`isError` 标识工具失败，图片作为独立内容块。直连、Hub 和 Peer 使用相同表示。RD Action API 版本与 MCP 握手的线协议版本独立。业务对象和传输字节都应与宿主实际 token 分开计量。

`get_host_resources` 返回本机 CPU、内存、工作区文件系统容量、可观察的 GPU 和已就绪的 Agent。`list_cluster_overview` 同样默认展示已就绪的 Agent，其他 Agent 计入 `unavailable_agent_count`，节点离线和超时状态继续单独报告。两项查询都可用 `detail:true` 查看完整应用列表和运行证据。应用是否就绪和调用设备是否有空闲席位分别通过 `state` 和 `dispatchable` 表示。

机主可在本机 `config.json` 的 `skillDirectories` 中配置绝对路径。每个路径可指向包含 `SKILL.md` 的 Skill 目录，或包含这些目录的父目录。快照返回名称、目录和短描述。`get_host_resources` 默认省略模型与 Skill 清单，传 `detail:true` 时返回。

`list_cluster_overview` 在本机 MCP 返回本机及当前配对身份经 Hub 获得 `ra:read` 授权的电脑。Hub MCP 可省略 `computer_id`，一次读取该 Hub OAuth 入口可见的已登记电脑。优先使用对应目标的直连入口，以该入口上的 `local:true` 确认目标。已授权的 `route:"paired_direct"` 供无法使用目标直连入口时调用。节点的 `name` 优先取已配置的显示名，其次取授权响应里的真实主机名，最后回退到 `computer_id`。签名直连可选在本机 `peer.json` 的 `targetAliases` 中配置以 `computer_id` 为键的别名。调用始终用原 ID 寻址。节点并行查询，共享约 3.5 秒等待上限，分别标为 `online`、`offline`、`timeout` 或 `unavailable`。节点的 `latency_ms` 是本次快照查询耗时。会话统计来自当前可观察的原生状态，`sessions.partial` 表示存在未完成的探查。

`read_session` 可传 `view:"summary"` 获取摘要，沿用精确地址与授权。它返回项目、原生模型、运行与待确认状态、观察到的改动文件数，以及最近用户消息和助手回复各最多 360 个字符的摘录。未观测到的字段返回 `null`，摘录通过 `truncated` 标识截断。摘要处理只使用正常历史读取的近期窗口。

先通过 `list_app_capabilities(app)` 检查 `dispatchable`、`dispatch.remaining_slots` 与观察时间。具体项目的任务和席位可用 `list_tasks` 一起读取。

旧 Cursor/Devin 桌面原生队列回执与持续跟踪的任务分别处理。Grok 和 Devin ACP 的后台排队可沿原任务查询。Codex App Server 支持原生消息 ID 绑定的 Queue 和 Steer。

`read_session` 默认返回分页历史。指定 `view:"summary"` 获取用途和最近状态，`view:"settings"` 与 `kind` 获取原生设置和候选，`view:"queue"` 查看原生队列，`view:"actions"` 查看可用操作及限制。非历史视图无需读取会话正文。写设置时沿用当前传输返回的值。精确会话地址、队列动作和支持范围由原生 Driver 决定。Claude 显式模型的实际执行证据在任务 `model_evidence` 中。

已确认不在队列的项返回 `queue_item_not_found`，跟随 `next_call` 刷新队列。排队项操作以原生队列回读的最新 ID 为准；部分 Codex 桌面版本编辑时会生成新 ID，并由原生保留顺序和草稿。任务 prompt 保持不可变，编辑原生队列不等于修改原任务。`cancel_task` 只中断可证明归属的当前已接纳轮次；尚未晋升的原生排队项用 `queue_action` 的 `remove` 删除，不能通过 Stop 队头代替。

### 幂等、超时与结果未知

每个写意图使用调用方持有的 `client_request_id`，取 1–160 位字母、数字、点、下划线、冒号或连字符。Relay 返回 `operation_id` 用于回执观察。沿原入口、目标、action 和 request ID 查询，或以原 `operation_id` 查询。相同身份只重放原意图，变化的执行参数返回冲突。Hub 使用目标规范化后的路径意图绑定，源与目标权限继续独立检查。

直连文件写在请求绑定前按配对根归一化路径，同一文件的授权绝对路径和相对路径可使用同一请求 ID。Hub 目标同样先归一再绑定。已持久恢复的既有回执仍可直接按原 ID 读取。

同一 ID 携带不同参数时返回 MCP 工具错误 `isError: true`，JSON 文本中的业务码为 `operation_id_conflict`。原操作与回执仍可用。上层客户端若只显示通用错误，可查询原操作 ID 核对回执。同主体、同目标、同意图的并发写等待原派发，不同 detail 投影会在原派发返回后读取对应的回执。

`UNKNOWN` 表示副作用尚未确认。使用写回执的 `next_call` 读取原操作，或用原 `task_id` 查看任务证据。收到 `review_unconfirmed_operation` 时核对原连接、请求身份和实际效果，再决定是否有依据执行新操作。原生证据不足会保留 UNKNOWN。直接连接 Hub 的普通写入已派发但未收到回复时，Hub 在同一连接上按原键读取一次权威回执，最多额外等待一秒。经配对源 Relay 发起的 Fusion 写入沿用发起端的原键恢复。若仍无法确认，返回原身份的查询动作。写入等待期间若被撤权，返回当前权限问题。原写可能已经到达目标，仍保留原键，恢复授权后再核对。

传输完成时，`operation_status.state` 为 `SUCCEEDED`，`current_transfer.state` 为 `COMPLETED`，并附已确认的 `offset` 和 `sha256`。如果取消时文件已经落盘，取消回执保留完成状态和哈希，并给出 `cancel_outcome: "already_completed"`。失败或取消会给出对应终态。传输中断并保留检查点时，`current_transfer` 为 `PAUSED` 并带已确认偏移。用 `manage_transfer` 的 `resume` 动作和新的稳定请求 ID 续传同一文件。`CANCELLED` 是终态。对它请求续传会返回 `transfer_cancelled`。仍需传输时，保留原源端与目标端参数，用新的 `client_request_id` 调用 `transfer_file`。

普通 MCP/PWA 自动派发按目标电脑、配对设备和软件计数，默认配额 `dispatchConcurrency=3`。Fusion Worker 按宿主和软件使用独立的 `fusionWorkerConcurrency`，默认 3，配置在 Relay 启动时载入。Fusion 主控轮次按 `runId` 串行，保留同轮等待 Worker 的 `wake=inline`。普通任务、主控和 Worker 对同一原生会话仍保持互斥。

具备持久派发授权时，`submit_task` 或 `retry_task` 通过原调度器进入自动派发与补位。席位满时已授权的等待任务保持 `QUEUED`，并附 `await_automatic_dispatch`。实际执行前复核原设备、OAuth 客户端、项目和原生目标。原生审批由对应软件处理。
确认原任务失败或在队列中取消，且重试不会重复既有副作用后，使用 `retry_task`、原任务 ID 和新的稳定请求 ID 授权一次新尝试。新任务记录 `retry_of`，在当前授权下提交或排队。不能持久等待且尚未提交的情况保留确定的准入结果。历史已准备任务可查询及取消。原任务 `UNKNOWN` 时继续沿原身份观察。

`list_tasks` 的 `matched` 与 `counts` 按授权范围和过滤条件统计。Hub 仅列本调用者的任务，直连按配对设备列出，覆盖分页前的台账记录。`active` 仅统计该范围内正在执行或等待原生确认的任务。默认 attention 页略过超过一天未写入的 UNKNOWN，当前页条数可能低于 `limit`。归档任务可以用原 `task_id` 查询。沿 `next_cursor` 翻页可继续读取后面的当前任务。

`list_tasks`、`list_app_capabilities` 和 `list_cluster_overview` 从同一 Rust 调度快照取得席位统计。`in_use` 是普通池的整机按应用去重占用，`device_in_use`、`limit` 和 `remaining_slots` 按配对设备与应用计算。新版 `caller_in_use` 仅计当前可见任务占用。Hub 默认列表即使 `tasks` 为空，也在有占用时返回 `host_ordinary`。传 `app` 或 `include_capacity:true` 则查看 `capacity`，传 `include_capacity:false` 省略席位。`seat_sources` 将席位按当前调用者可见任务 `caller_tasks`、其他任务 `other_tasks`、共享席位 `shared`、其余声明或预占 `claims_or_reports` 依次去重归类，零值省略。统计不受任务分页和状态筛选影响，不包含其他调用者的任务 ID、项目、提示词或会话。旧节点无来源明细时，不能由设备计数推断任务归属。跨设备占用可能大于单设备限额。支持独立池的节点会附 `fusion_workers`，其中 `limit`、`in_use`、`remaining_slots`、`complete` 和 `capacity_scope:"host_app"` 描述该应用的 Worker 池。较早的 Peer 可能省略该对象。拓扑的 `available` 同样表示该节点查询身份可用的设备席位。应用条目以 `capacity_scope:"host_app"` 标注整机占用，以 `limit_scope:"device_app"` 标注调用设备的限额及剩余槽位。

任务的 `updated` 是台账写入时间。`detail:true` 的列表视图保留查询时刻 `observed_at`，以及可用的索引与运行证据。`state_source:"native_observation"` 和 `state_observed_at` 表示这次读取获得了可关联的原生观察，详情的 `fresh` 只描述该次原生观察。终态直接返回已确认的台账结果。非终态如果本次读取缺少实时凭据，`fresh:false` 附带 `freshness_reason`。收到 `await_task_update` 时可等待任务事件，或按返回的 `suggested_wait_ms` 再确认。收到 `review_pending_approval` 时检查原审批或提问。调用回执保留原 `operation_id` 与 `task_id`，原生线程、消息、轮次和详细失败记录可用 `detail:true` 读取。

`UNKNOWN` 的 `recovery.stale` 表示原记录至少一天没有写入。`native_check_possible` 表示有足够身份/回执线索来尝试原生对账，结论取决于真实结果。`unavailable`、缺失绑定或归档记录保留原状态，优先阅读既有记录。页查询和陈旧程度不会修改任务状态。

发送处理开始之前的项目、绑定、授权或就绪检查明确失败时，任务为 FAILED；一旦开始原生发送，无法确认实际结果就保留 UNKNOWN。操作已执行但最终回执存储失败时，也必须保持未知语义与去重边界。已返回的 task ID 或原生回执可用于查询，不能据此重复派工。

原生任务被中断时，即便 `CANCELLED` 已确认，已写入的文件等副作用也可能存在。`task_retry_not_safe` 会说明原任务状态和拒绝原因，沿 `next_call` 核实原任务，再决定是否单独提交尚未完成的部分。原生执行成功但缺少 Worker 结案时，普通任务和合成结果均提示 `awaiting_review`，先核验输出。超时处理同样先核对状态，必要时对原任务执行确切取消，不能无限等待或自动重复发送。

### 跨设备核实与结清占位

使用目标 Relay 的直连 MCP 入口，并持有 `ra:control`。调用 `rd_read.list_task_occupancy` 查看本机 Rust 任务占位，可传 `app` 和 `limit`，默认 10 条。翻页时把 `next_cursor` 传入 `after`。条目只包含 `task_id`、`app`、`ledger_state` 和脱敏标记，覆盖已离线或已撤销配对设备的占位。

用 `rd_control.settle_task_occupancy` 传原 `task_id` 和稳定 `client_request_id`。Relay 查询原绑定的原生状态，Rust 用同一事务核对待结清任务及保存回执。确定原生终态时保存该终态。确认归档、原生绑定消失或确已空闲但缺少终态时，在原 ID 下保留 `UNKNOWN` 和释放依据。活跃任务返回 `task_occupancy_active` 及可确认的原生状态，证据不足返回 `task_occupancy_unconfirmed`。请求只观察原生执行并结清台账，原生任务和审批保持原有权限。

用 `operation_status` 传 `action:"settle_task_occupancy"` 和原请求键查回执。发现、结清回执和重复查询均只返回脱敏信息，其他设备的项目、原生标识、提示词和输出仍按原权限读取。正常启动与后台巡检沿同一证据规则自动处理。

### 应用能力与原生请求

能力以当前 `list_app_capabilities` 的动作结果为准。下表说明接入边界，不代表每个运行环境或每种原生版本都已验收：

| 应用 | 任务与会话控制 | MCP 原生交互边界 |
| --- | --- | --- |
| Codex | App Server，原生队列、Steer、精确取消 | 单次审批和结构化提问按原生请求处理；VS Code 持有活回合时受单写者约束 |
| Claude Code | Agent SDK，RD 队列和精确取消 | `canUseTool` 处理权限与 `AskUserQuestion`，设置以 SDK 与已选 CLI 能力为准 |
| Cursor / Grok | 默认 ACP，兼容旧 CDP 窗口 | Grok 后台支持单次权限和 ACP 提问，无 Steer、Fast 或归档 |
| Devin | 默认 ACP，按原生绑定兼容 Desktop | ACP 提问等待原生确认。Devin CLI 3000.16.16 的 ACP 可读写 effort，关闭释放会话并保留历史，归档由实际传输能力决定 |
| OpenCode | 本机 HTTP 与 SSE，无 Queue、Steer 或 Fast | 原生权限和问题按当前服务返回的请求处理 |
| Antigravity | 默认 CLI ACP，独立 Desktop 地址 | CLI 的设置和输入取决于 ACP 握手及原生选项。Desktop 仅空闲发送，支持权限档和归档，模型只读 |

权限审批只允许受支持请求的单次批准或拒绝，不提供持久 `always`、会话全局放行或 bypass。授权用户可单次答复手机端能够处理的当前原生请求；MCP 不再额外维护命令／路径白名单。设备、授权工作区、任务／消息／轮次和原生选项校验仍保留。请求归属、原生消息、项目路径、参数和可选动作变化时，应拒绝旧请求；不能根据界面文字猜测另一个请求或放宽权限。

能力缺失、未适配、登录失效、模型配额耗尽、网络错误和产品缺陷分别记录。原生模型没有生成问题或权限请求时，不能将普通回复当作交互闭环通过；原生确认取消后，也不能把该轮记为自然完成。

## 验收状态与发布前置条件

当前状态见 [当前交接](../../HANDOFF.md)，截至 2026-12-13 的候选与历史部署验收证据见 [交接归档](../history/HANDOFF-before-slim-20261213.md)。本文新增的 Agent-Native MCP 契约按候选源码记录，本轮未切换正式中继；连接旧部署的托管宿主仍以实际发现的版本和动作 schema 为准。既有配对 Chrome 验证了浏览器交互和条件保存，MCP HTTP 验证了接入与任务流程，其中 ACP 和桌面原生响应来自协议夹具。历史真实软件的版本和通过项见[驱动契约](../refactor/external-contracts.md#历史原生软件证据)。

发布前需要完成：

- 核对拟发布源码、运行服务与客户端资源版本一致，确认最终修复已经在验收环境生效。
- 用已有配对浏览器完成本次要求的统一功能检查，覆盖原生应用、共享 RD 功能和受影响交互；修复新的失败后复验。
- 核对实际支持的应用动作、审批与问题范围，与能力发现、文档及错误反馈一致。
- 配置稳定 HTTPS 入口和对应 `RD_MCP_PUBLIC_URL`，明确授权范围、持久数据目录及恢复方式。
- 保留 OAuth 设备撤销、scope、文件条件写入、原生请求绑定、操作幂等和未知结果边界。

QA 通过不等于已经部署正式服务。手机真机、其他操作系统、其他 Harness 或跨机 Fusion 的结论，只能由各自的实际证据支持，不能从当前单机浏览器或 MCP 结果推断。
