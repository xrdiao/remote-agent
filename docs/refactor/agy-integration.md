# Antigravity CLI 接入调研

## 验证范围

NUC 的探查只执行 `~/.local/bin/agy`，用 `~/atest/agy-accept/` 下两个新建目录。对 `session/list` 的响应在探针进程内按本轮 ID 和项目筛选，其他条目只计数。没有读取会话存储文件。CLI 的存储根为 `~/.gemini/antigravity-cli`，桌面版 `~/.gemini/antigravity` 不属于本接入。安装树下的真实程序 `~/.local/opt/agy/agy` 禁止直接启动。

## 包装器

NUC 的 `~/.local/bin/agy` 是指向包装脚本的符号链接，脚本使用 `exec`。包装脚本 SHA-256 为 `627e55ca00e87a67b3bf7b6180fb200f02d2e652ef0ada092ea16ffd064b044a`。通过用户正常终端的继承环境，`--version` 和 `models` 返回 0。ACP 进程通过 stdin 读 NDJSON，通过 stdout 返回 JSON-RPC，请求可用字符串 ID。关闭 stdin 后进程返回 0。对另一个已握手但未建会话的包装器进程发送 SIGTERM，等待结果为 −15。探查未移除网络环境变量，无法将包装器具体依赖缩小到某一变量。驱动保留完整的中继继承环境，包括 PATH、HOME 和大小写代理变量。使用仓库服务启动器的实例在其 JSON `environment` 中配置需要的代理变量，启动器已允许这些变量及 `RA_AGY_BIN`。NUC 服务配置由后续上线轮处理。

NUC 应使用 `RA_AGY_BIN=/home/oem/.local/bin/agy`。用户设置的绝对路径必须解析到可执行包装脚本。检测到直接安装程序、不可执行包装器或握手失败时返回明确错误。未设置时只从用户的 PATH 和 `~/.local/bin` 中选取包装器。

## ACP v1 观察

握手得到 `protocolVersion=1`、`agentInfo.version=1.5.23`、`loadSession=true`、`promptCapabilities={image:true,embeddedContext:true,audio:false}`。会话能力含 `resume`、`close`、`load`、`list`、`additionalDirectories`、`fork`。认证方法含 `oauth-personal`、`oauth-business`、`gemini-api-key`、`agent-platform`。规范参见 [ACP v1 会话设置](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/docs/protocol/v1/session-setup.mdx) 和 [ACP 方法定义](https://agentclientprotocol.github.io/typescript-sdk/variables/methods.html)。

| 动作 | 方法、字段及实测 |
| --- | --- |
| 新建 | `session/new({cwd,mcpServers:[]})` 返回原生 UUID、`models`、`modes`、`configOptions`。首轮发送前可能尚未出现在目录中。 |
| 列会话 | `session/list({cwd})` 返回 `sessionId,cwd,title,updatedAt`，即使带 cwd 也返回其他项目。必须按规范化 cwd 二次过滤。发送后两种调用均能找到本轮精确 ID。 |
| 历史 | `session/load({sessionId,cwd,mcpServers:[]})` 在响应前重放 `session/update`。样本保留用户及助手文本，普通文本更新无原生消息/轮次 ID，也无此类 `_meta`。图片已发送成功，但回放只有文本块。驱动保留工具块的 `toolCallId`，真实工具回放待核。 |
| 发送 | `session/prompt({sessionId,prompt})` 的字符串请求 ID 在原响应中回显。实时样本流出一个或多个 `agent_message_chunk`，最终响应只有 `stopReason=end_turn` 和 `usage`。完成回执可核对 JSON-RPC 请求 ID，不能把它称为原生历史消息 ID。 |
| 取消 | ACP v1 是同一会话的 `session/cancel` 通知，原 `session/prompt` 返回 `stopReason=cancelled` 才能证实取消。第一阶段在协议夹具里验收。 |
| 权限 | ACP v1 客户端接收 `session/request_permission`，返回原请求的 `optionId` 或 `cancelled`。软件特定权限交互待隔离实机验收。 |
| 模型、effort、模式 | 原生选项 ID 为 `model`、`thought_level`、`mode`。样本是 `gemini-4-hydrogen`，effort 选项 `low/medium/high/xhigh`，模式 `default/accept-edits/auto/plan`。用 `session/set_config_option({sessionId,configId,value})` 将 high 改为 low 并改回，两个响应读回了实际值。 |
| MCP 注入 | 当前握手未声明 MCP 传输能力，只验证了空 `mcpServers`。主控能力保留为未验证。 |
| 图片与文件 | PNG 作为 ACP 图片块随隔离文本成功完成，原生历史样本没有重放该图片。项目文件用 ACP embedded resource，在夹具中核对；真实回放待验。 |
| 关闭 | 两个测试会话均执行 `session/close` 成功。关闭会话资源，原生 CLI 目录仍可保留历史。 |

| 隔离项目 | 测试会话 ID | 回读及退出 |
| --- | --- | --- |
| `phase1-acp-6wl61lx8` | `889f0585-e133-4029-b8d1-df9f5da48b2a` | 回放两块文本，关闭成功，EOF 退出 0 |
| `phase1-options-c3ll85y5` | `c6eb2dcb-3c7d-4256-ac63-423df365c4ca` | 回放四块文本，按项目筛到原 ID，关闭成功 |

权限默认沿用原生模式。ACP v1 未提供同轮插话、快速档、稳定文本历史 ID 或可读回的图片历史。RA 的持久排队按自己的原操作 ID 记录；协议断开后证据不足的在途发送只沿原 ID 查询。

原生文本回放块只记录 SHA-256。第一组用户块为 `1697e0c5d09bbf2b77e17d2622dbe831a2f8f2e577e815ad28335af5d5d216c1`，助手块为 `c892a0c2db9dd387610855d9e13af9d17ab97581951a747ef4d86c875691608f`。随后图片轮的用户文本块为 `49c01b046dc368c4cbbaba859164ce01aac92d7db65a3743446780aa5743552f`，助手文本块为 `f44eae19c33736c6c076b50ba84dbb5bc86fb70352db1fddc8cd78921223eb42`。

任务回执使用 `native_submit_observation.receipt_id_kind=acp_request` 区分 ACP 请求标识与历史消息标识。缺少原生结果 ID 时保留空值。文本回放投影使用 `id_kind=ra_display`；原生历史发回 ID 时可直接使用。跨进程后仅凭无 ID 的回放和正文不能证明原任务已送达。确定终态取自同一 ACP 请求，原生拒绝和缺证据分别处理。夹具新建的项目和会话仅使用合成数据。
