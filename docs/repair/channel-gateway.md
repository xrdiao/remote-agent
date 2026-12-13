
# 通用 Channel、微信与统一通知（dev 候选）

## 微信对话和运行状态

微信适配器使用一个 `ConversationGateway`。普通文字进入当前已授权会话。可以直接说“用实验机的 Claude，概括进展”“打开会话 周报：继续上一项”“新建 Claude 会话”“切回默认助手”。单独切换只选会话，有逗号、冒号或换行时后面的文字进入所选会话。节点名来自当前 Hub 授权目录，现有会话名或 ID 来自 `list_sessions`。跨机新建会话使用该机配置的默认工作区，无法唯一确定时提示选择。原生默认助手可以使用自己已有的通信工具。也可向微信明确说“联系审阅 Agent：请检查结果”，通道使用自己的 Mailbox 身份发现并联系唯一匹配的 Agent。

- 微信身份、固定 Mailbox 电脑、当前对话和通知授权分别保存。切换对话不会改变 Mailbox 或已有任务的目标。续接按稳定的节点、软件、工作区和原生会话身份计算。
- 入站文字和原请求键先写入私有运行目录，再提交 RA，然后才允许推进微信接收游标。已提交但结果为 UNKNOWN 时沿原请求键查询，后续输入仍可保存。明确拒绝给出用户可见结果。
- 当前通道只用一个既有 Hub 任务订阅。截断、订阅消失或定期对账时按原任务和原节点读账本。收到终态并投递后移除本地任务关联，旧逐任务订阅清理失败时继续重试。收发回执仍由 RA 保存。平台接受和用户已读分别记录，进程断电到本地回执落盘之间使用稳定微信请求 ID，微信真机的去重语义待验。
- Mailbox 首次注册绑定配置的 `mailbox_computer_id`，已注册身份用原密钥恢复。在线运行续租，正常退出标记离线，由 Hub 原生命令处理退役。普通收件内容只发送给微信用户。

## 一次配置与升级

- 从制品根目录执行 `npm run channel:weixin:setup` 安装嵌套锁定依赖。配置 `RA_HUB_URL` 为已批准的 HTTPS issuer。新运行目录默认是 `~/.agent-remote/channels/weixin`，可用 `RA_CHANNEL_STATE_DIR` 覆盖。已绑定微信或旧 POC 继续把它设为原私有目录，保留微信账号、接收游标、上下文和独立 OAuth。原 issuer 须保持一致。
- `channel-config.json` 提供 `hub_url`、默认 `target`、`app`、`project_path`，或通过 `target` 和 canonical `session_id` 固定原生会话。可选 `new_task_approval_mode` 用于新建原生会话，转换为 Command API 的 `approval_mode`，由目标软件按原生支持的模式校验。固定会话与任务续接保留原有设置。省略时沿用原生配置。可选 `projects` 将授权电脑别名或 ID 映射到各自的默认工作区。可选 `mailbox_computer_id` 固定通信身份所在电脑，已有 Mailbox 优先保留原绑定。启动入口为 `npm run channel:weixin`。
- 新账号可在 `server/channels/weixin` 下运行 `tsx adapter.ts login` 扫码，`npm run oauth -- register`、`begin`、机主审批、`finish` 完成原 OAuth 流程。发布程序使用自己的 OAuth 运行目录和 `npm run channel:publish -- ROUTE_ID REQUEST_ID`，从标准输入读文本。追加 `--json` 接受对象 `{ "text": "...", "artifacts": [{ "path": "results/plot.png", "sha256": "…" }] }`。
- 保留腾讯 MIT 通信原件和 LICENSE，文字与媒体使用原有发送接口，并提供稳定的客户端发送 ID。原有 quote-store 仍由结构化发送的缓存代码引用，本轮保留该模块。OAuth、命令和状态目录移至通用 Channel 模块。原 `ChannelHost` 和每来源的常驻通知进程已从候选实现移除。

## 机主通知路由与产物

机主在现有 Hub 管理 socket 通过 `node server/hub/main.mjs set-channel-route '<JSON>'` 设置，`channel-routes` 查看，`{"id":"route-id","remove":true}` 撤销。现有签名机主接口也接受同名管理动作。路由包含以下字段。

| 字段 | 用途 |
| --- | --- |
| `id`、`recipient` | 独立路由名和微信 Mailbox ID。领取方使用现有 OAuth 与会话密钥验证身份。 |
| `source_principal`、`computer_id` | 原任务的确切 Hub 主体 ID 和签名 Relay 电脑 ID。来源和收件主体须保有该节点的读授权。 |
| `kinds` | `task`、`fusion`、`external` 中需要的类别。 |
| `task_id`、`project_path`、`all_tasks` | 原生或 Fusion 通知显式选择单一任务、精确工作区或 `all_tasks:true`。外部程序使用指定路由 ID。 |
| `share_result` | `true` 允许分享结果正文与显式产物。省略时仅交付完成状态及引用。 |

普通任务和 Fusion 原生终态由现有已签名 Event 批次进入统一通知流，外部程序在同一 Hub 以自己的主体调用 `publish_channel_notice`。Hub 不代来源读取任务、执行命令或复用来源凭据。未携带可核对 Hub 主体的原生历史不进入跨主体的自动通知，可由获授权程序显式发布。专用正文和产物留在授权通知流内。修改授权路由从当前 Hub 游标生效，历史超过 Hub 保留范围时提示用户查阅 RA 原结果。

产物由发布者用结构化字段明确给出来源相对路径和 SHA-256。微信配置 `artifact_relay_id`、`artifact_receive_dir` 和本机对应的私有 `output_root`，用已经授权的 `transfer_file` 获取文件并核对原摘要。文本通知先发，产物独立重试，发送前重新核对通知授权。现有命令和文件路径权限继续生效。图片和其他文件走腾讯现有媒体发送，普通消息正文不触发传输或执行。

微信遇到需要人工确认的原生请求时，通知保留原任务 ID、可用的原生会话 ID 和原生请求详情。回执含完整电脑、项目与会话地址时，PWA 链接直达对应会话，机主可在该会话核对原生请求后自行决定。普通微信文字继续作为对话输入。

## 当前验收边界

上一候选的真实微信 POC 使用原绑定和独立 OAuth。此次仅修改 lihe dev 候选，POC 接收器和正式 RA 的运行服务均未重启、切换或重新扫码。本轮的真实 Hub、模拟来源与微信传输、已有二进制传输链路分别验收。真实微信客户端收发、媒体上传与接收，以及正式 Hub 与新路由联动，需要原已绑定微信和已授权机主操作。实际联动前置与测试证据见下节。

## 验收证据

- 运行源码指纹 `afd9480c7c8c`，基线 `9e624dd4`。完整源码、QA 和用例指纹见 `_shots/channel-convergence/source-fingerprint.json`。
- `channel.tap` 的 13 项夹具覆盖普通文字首轮与续接、电脑和软件切换、精确会话、新会话、切回默认、UNKNOWN 后输入保留、任务原节点查询、截断及清理故障。产物夹具核对结构化传输请求、恢复回执、私有暂存和文件摘要。
- `hub-receipt-lifecycle.tap` 通过隔离真实 HTTPS、独立 OAuth、签名 Relay 事件夹具和 Command API，核对原生任务、Fusion、外部发布共享一个收件流，以及其他主体读和发被拒。Rust Hub 进程重启、路由撤销和正常事件的正文隔离另见 `channel.tap`。`mcp-agent-transfer.tap` 的 29 项使用隔离 Hub 和 Relay 验证实际二进制传输。真微信终端的文件接收留待联动。
- Core 契约 166 项，包含 Fusion 原生终态的原 Attempt 结果投影。相关回归共 135 项，Rust Core 2 项和 Rust Hub 5 项单测通过。静态检查及 `git diff --check` 通过。
- 在 Linux 候选制品快照通过嵌套锁文件离线安装，启动隔离 `adapter.ts status` 成功。见 `package-manifest.json`、`package-setup.log`、`adapter-status.json`。运行源码、文档和证据留在 lihe，未使用 lihe Codex。
