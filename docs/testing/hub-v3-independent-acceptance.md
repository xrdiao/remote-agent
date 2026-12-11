# Hub v3 独立复验

先核对本轮 HANDOFF 的 Linux 制品 SHA-256、`ra-release.json` 清单及 `bin/ra-core --release-manifest-sha256`。独立验收保留工具输入输出、原请求键、目标节点、task/session/operation ID、权限拒绝及原生结果。开发回归与实机结果分别记分。

## 隔离启动

1. 在获准的电脑上为本轮新建目录。解包，使用 Node 22 与 `npm ci` 安装锁定依赖。离线需预备 npm 缓存及同版本 Node 头文件，供 `node-pty` 使用。每个测试进程使用独立 `HOME`、`USERPROFILE` 和 `TMPDIR`，测试项目设置 `RA_MCP_TEST_ROOT`。为每台 Relay、Hub 和 Chrome 调试端点分别选空闲端口。记录测试 PID、监听地址、包摘要和 Relay 的设备 ID，开工及收尾只读核对正式服务 PID、重启次数和状态。
2. Hub 命令在解包目录运行。设置隔离 `RA_HUB_DATA_DIR`，以及 `RA_HUB_ISSUER=https://<获准主机>:<端口>`、`RA_HUB_PORT`、`RA_HUB_TLS_CERT` 和 `RA_HUB_TLS_KEY`。已有获准 HTTPS 入口时按实际 TLS 部署配置。运行 `npm run hub -- init`、`npm run hub -- serve`，核对 `/healthz` 的 `protocol_version:3`。将测试证书加入本轮信任环境。
3. Relay 使用 `HOST=127.0.0.1 PORT=<Relay 端口> RA_RUST_CORE_BIN=<解包目录>/bin/ra-core npm start`。纯浏览器和 PTY 先设 `RA_DRIVERS=`。使用独立 Chrome profile 打开同一 Relay，执行 `npm run pair -- --headless --once`，打开输出的登记链接，两端核对码一致后输入 `y`。Chrome 刷新后确认原身份、WS 在线及页面版本。无 Agent 的文件/终端从完整 Relay 的设备详情打开。
4. 真实 Agent 启动前，逐台确认隔离账号、模型许可、网络保护角色、可用配额和合法启动器。lihe Codex 的隔离 HOME 目前缺 `app-netguard/role`，需由环境所有者提供获准的隔离启动条件。NUC 沿用现有网络和账号设置，Claude 实测如需模型只选 Haiku。缺隔离身份、保护启动条件或没有空闲安全运行资源时记 BLOCKED。别把生产会话、正式 RA 或 fixture 的结果计为候选原生证据。
5. MCP 客户端配置真实候选 HTTPS `/mcp`，用客户端的 DCR 和 OAuth 授权入口。Hub 机主先开 Agent 登记窗口，客户端在授权页点申请，终端 `npm run hub -- pending` 核对客户端、权限、范围及可用的校验信息，再按原请求 `npm run hub -- approve <request_id>` 完成批准。客户端完成绑定 PKCE 兑换，先验证只读目录，再验证获准的控制。若工具平台拦截 control consent，保留原拒绝及阶段，等平台正式批准后续测。

## A–F 最小实测

| 项目 | 操作及证据 |
| --- | --- |
| A · Agent/MCP | `tools/list` 匿名与授权各一次。用 `list_nodes` 选择实际目标并查询应用、模型、推理强度和项目。按 `describe` 提交、观察、读取输出、处理审批或提问、续接和取消。保存真实 task/operation/native session 及事件订阅。隔离故障使写响应丢失后沿原键读回，保留失败、next_call 和 UNKNOWN 区别。 |
| B · 目标原生与 PTY | 启用一个受保护的实机应用，在专用项目验证任务、副作用、审批、续接及取消。无 Agent 场景从「设备 → 查看详情 → 本机终端 → 新建终端」进入。展开输入框，在页面底部的命令框输入 `printf '%s\\n' ra-pty-qa > ra-pty-qa.txt; cat ra-pty-qa.txt` 并点发送。核对实际文件及终端回显。停止隔离 Hub 后刷新直连页面，核对同一 PTY 并发送第二个标记，收尾删除测试终端。 |
| C · 双物理节点 | Hub 机主在 HTTPS PWA 的「菜单 → Agent 与连接 → 自建 Hub」开电脑授权窗。每个直配节点从「菜单 → Agent 与连接 → 这台电脑的 Hub 接入」请求，机主对照节点指纹后点批准。保留两台 ID 和在线状态。用已授权 MCP 验证目标别名、跨机命令和文件摘要、原主体、节点重启、原键读回和撤权拒绝。在机主管理节点卡撤销测试节点，确认连接和授权失效。 |
| D · Fusion | 用获准原生应用在专用项目运行一个带真实远端 Worker 的工作项。记录主控和 Worker 的原任务、原生权限与审批、回执、交付结果和恢复轨迹。分别验证所需 scoped 能力或明确授予的普通 Core 权限。 |
| E · PWA 与凭据 | 实体手机/原生壳使用获批 HTTPS origin，按原浏览器登记与机主批准流程连接。验证查看任务、明确审批、后台或断网刷新恢复及撤权。按同一 OAuth 原主体验证 MCP、HTTP 和 CLI 同键回执。另核对无效旧 PIN/Peer 授权仍被拒绝。Chrome 证据仅覆盖浏览器路径。 |
| F · 制品与迁移 | Linux 重验清单、原生依赖与启动。Windows/macOS 缺对应制品或获准环境时记 BLOCKED。真实账本迁移和回退在单独获批的离线副本上核对已登记公钥、主体、任务、回执、事件游标和 UNKNOWN。当前仅有合成迁移证据，真实迁移记 NOT_RUN。 |

完整独立判定由独立主控记录。测试结束关闭本轮 PTY、Chrome、Relay、Hub 和临时批准窗，核对测试监听端口、PID 与正式服务状态。保留原始证据，隔离凭据仅供本轮测试。
