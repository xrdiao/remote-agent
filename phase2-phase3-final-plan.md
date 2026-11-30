# Remote Agent Phase 2 / Phase 3 最终实施方案
日期：2026-11-27
状态：**用户已认可方向；仅为实施基线，不代表 Phase 2/3 已完工。**

> **验收范围最终调整（2026-11-27，用户明确要求）**：**本轮 Phase 2/3 不做任何手机验收**，包括 OnePlus 真机、Android 模拟器、手机 Armed 30m/2h、手机截图/点击/滚动、手机权限保护、旧版手机 PWA 以及跨 Hub 手机端到端测试。保留 Phase 1 已实现的手机代码及接口，但无需为其重复构建 APK、安装手机或运行手机 QA；若日后需要手机专门验收，应由用户另行安排，不阻塞本轮 Phase 2/3 的完成。Phase 2 的操控日志优先在电脑端操作和隔离的合成回执验证，Phase 3 手机能力仅做可选路由接口设计/静态兼容检查，不能把未经测试的手机链路宣称 PASS。

> **唯一产品路线**：默认继续使用现有**单电脑 RA-MCP**，不强迫普通用户部署 Hub。仅为有 VPS/NAS/服务器的高级用户增加**可选的 RA Hub Adapter + Self-hosted Hub**。Hub 参考 Desktop Commander Remote 的「一个 MCP 入口、多个设备主动接入」体验，但**没有 RA 云账号**：首次以短时配对码建立信任，之后使用设备密钥、OAuth 令牌自动重连。**不要重做 RA 本地 Agent、文件、终端和手机执行器。**
>
> 本文优先于根目录旧 `phone-and-peer-control-redesign-plan.md` 中 Phase 2/3 的过度安全、强制 Hub、Peer RPC 全量改造、Cloudflare Workers 公开托管等设想。Phase 1 最新范围仍依据 `phone-control-minimal-phase1-plan.md`，不得恢复永久授权、整类 App 黑名单或每次操作的手机弹窗。**不把外部 ChatGPT/Gemini 最终验收提前重复做两次**。

## 1. 当前基线与边界

- 现有 Windows `D:\jupyter\remote-agent` 与 rong `/home/rong/atest/remote-agent` 从同一 Git HEAD `78030bc055d4a05e6d0634c7cd08cea6c87000fc` 开发；以 rong 为后续 Phase 2/3 主要开发、隔离测试设备，Windows 作为平台兼容与既有单机 MCP 回归目标。
- 现有 `ra_read` / `ra_control` 两个 compact MCP 工具、OAuth+PKCE、设备配对、原生 Agent 操作、手机 `PhoneCapabilityService`、单写者 Lease、到期停止和 UNKNOWN 幂等均可复用。
- 手机 Armed 只有 30 分钟/2 小时，系统需要 MediaProjection 时仍遵守系统确认和前台服务要求；正常 App 可读可控，已识别的高危秘密字段和 `FLAG_SECURE` 受保护。
- 当前旧 `server/peer/` 具有 Peer Workspace/Ed25519 指纹基础，但部分 Linux-only、预设任务及工作区创建语义不适合当通用 Hub。保留旧接口，**不要**把旧 Peer 全量迁移作为可选 Hub 的前提。
- `gateway/cloudflare/` 是 loopback、read-only、single-device 原型；**不得直接公网部署**。自建 Hub 选择最小 Node.js 服务，不要求 Cloudflare Workers/Durable Objects，不要求用户提供 RA 公共托管账号。
- 单电脑 MCP 不因为用户启用/停用 Hub 而改变地址、OAuth 凭据、配对、能力或运行状态。

## 2. Phase 2：只新增操控日志，不再强化手机限制

**目标（what）**：机主能查到谁在什么时间、通过哪个入口控制了哪台设备，进行何类操作、结果为何。正常截图/点击/滚动不受影响。

最小内容：
1. 在现有执行与回执边界记录结构化元数据：`timestamp`、`computer_id`、`phone_id`（如适用）、`controller_id`、`controller_label`、`source`（本机/旧 PWA/MCP/可选 Hub）、`operation_id`、`action_kind`、`outcome`（SUCCEEDED/FAILED/BLOCKED/UNKNOWN）、`reason_code`（可安全公开时）。
2. 不记录截图、屏幕文字、输入文本、Prompt、密码、Token、配对码、文件内容或任意敏感原始请求；日志文件置于已有私有 DATA_DIR，限制权限、大小和保留条目，默认仅机主可读。
3. 重复操作回执不得重复生成“实际执行”事件；请求已经下发但结果未知时记 `UNKNOWN`，不可将网络超时伪装成失败并自动重派。
4. 可以在既有 RA 设置中以只读方式展示最近记录与清理入口；不建全新管理端、不加常驻通知、不引入通用 AI 隐私分类器、不改变现有敏感规则和每次点击审批。

**Phase 2 验收**：以电脑端 Agent / 文件 / 终端以及隔离合成回执核对控制者归属、成功/失败/拒绝/断线 UNKNOWN、去重及日志无敏感信息；原有单机 MCP 不回归。**不做手机动作、STOP、手机应用或手机 PWA 的专项验收。** 仅跑变更涉及的定向测试。

## 3. Phase 3：自建 Hub 作为可选接入模式

### 3.1 产品交互（what）

**模式 A｜默认单机**：每台电脑可独立运行现有 RA 和自身 MCP；用户无 VPS/域名仍可通过已有 Tunnel+配对机制使用。单机模式所有旧功能保持，绝不强制下载或登录 Hub。

**模式 B｜可选自建 Hub**：用户在 VPS/NAS/自己的服务器启动 `RA Self-hosted Hub`，该服务提供唯一 MCP URL；Windows、Ubuntu 等 RA 的 `Hub Adapter` 主动通过出站 WSS 接入，注册自身设备、Agent、手机能力。ChatGPT/Gemini 只添加**一个**该用户自己的 Hub MCP。Hub 可列出不同电脑并按 `computer_id` 转发操作，手机以 `computer_id + phone_id` 选目标。

用户设置界面只需：`启用自建 Hub`、Hub URL、`配对`、连接状态、撤销/断开、授权设备列表。不要让用户填写 Ed25519 参数、JWT、OAuth Client ID 或手工修改 JSON。

### 3.2 身份、配对及权限（how）

1. Hub 由用户私有部署，启动时在 Hub CLI/本地管理界面初始化**拥有者设备组**与管理恢复凭据；不需要注册 RA 云账号。服务生成自身独立身份。
2. 新电脑连接 Hub：临时配对码（单次、短期、限速）+ 已授权机主确认或 Hub 管理端确认。成功后本机生成并保留长期设备密钥，Hub 保存公钥/授权关系。重启/短暂断网使用密钥自动重连；撤销则立即失效。**配对码不是长期密码**。
3. ChatGPT/Gemini 仍按远程 MCP 规范使用 OAuth 2.x + PKCE；OAuth 授权页以机主核对配对码/确认替代 RA 云账号登录。短码仅用于初次授权，后续 Token 可刷新/撤销；严禁固定短码做 Bearer Token。Hub 和设备分别检查权限。
4. 设备隔离：`computer_id` 是稳定设备身份，`phone_id` 仅在其所属电脑作用域唯一。Hub 设备列表仅展示显式绑定设备；离线设备可被标识，不应谎报为在线。
5. Hub 只负责验证入口、设备登记、能力发现、路由、短时请求/回执，不直接执行 Agent/终端/文件操作，不默认持久保存操作正文/截图；目标 RA 必须对实际执行权限、工作区边界、配对及授权做最后复核。
6. 不增加“每次普通操作再次批准”的流程，沿用现有本地权限边界。Hub 端不得伪装任意本地已配对设备，须形成可验证的远端控制者身份和最小能力授权。
7. 异地连接必须 TLS/WSS；Hub 自建于 VPS 时可由 Cloudflare Named Tunnel/已有域名暴露单一入口。设备只需要出站连接，无须给每台电脑各配 Tunnel 或打开公网端口。Quick Tunnel 仅作测试选项；不依赖 Cloudflare Workers、VPS 厂商或官方共享网关。
8. 安全说明：自托管 Hub 在无端到端载荷加密的实现下可能接触传输正文，应视为用户信任的基础设施；未来再考虑多租户/端到端加密，不在当前首版承诺“Hub 看不到任何数据”。

### 3.3 统一接口与复用边界

- 对外继续只提供现有两个顶层工具 **`ra_read` 与 `ra_control`**；不按每台电脑注册新插件、不向所有 Agent 上下文自动注入远端工具。
- 旧单机 MCP Schema/行为原样保留。可选 Hub 的工具允许目标标识 `computer_id`；`list_devices` 汇总已授权电脑的在线状态与 Agent/phone 能力。动作在 Hub 按目标路由，在目标机器调用现有能力执行器；不能把 `PeerWorkspace.open` 作为每次调用前提。
- Hub 仅将已授权控制端的设备/权限身份传送给 Adapter；Adapter 使用目标本机现成 Agent/文件/终端/手机代码与配对范围进行实际执行。
- 协议 hello 明确 `protocol_version` + `capabilities`；新版本可发现不可用功能，不能静默执行旧行为，也不要求一次支持所有未来版本。
- `operation_id` / `client_request_id` 沿 Hub→Adapter→实际操作贯穿，同一个 ID + 相同参数只执行一次；相同 ID 不同参数拒绝。已发出但回执丢失标记 `UNKNOWN`，重连后查询原回执，**绝不自动重发写操作**。
- 手机 Lease/Armed/STOP 保留在所属设备管理；Hub 离线/断连不得增加授权期限或重新使用已失效控制许可。
- 当前 `server/ra-core` 的 Node Registry/Journal 与 `server/integrations/ra-mcp` 的现有执行逻辑可尽量复用；避免再建平行的任务调度器、Session Manager、权限持久化和后台 Agent。

### 3.4 施工顺序

**3A · rong 先行：最小 Adapter + 单机零回归**
在 rong 隔离进程/端口加入 Hub Adapter 的连接、设备身份/能力上报和目标执行适配边界；默认关闭，不碰生产 3939。定向确认原 `ra_read`/`ra_control` 和电脑端 Agent、文件、终端不变；手机只保持既有源码/协议兼容，不执行手机功能验收。不要先写完整公网 Gateway。

**3B · 最小自建 Hub：两台设备的远端执行**
在独立进程/目录启动 Self-hosted Hub；设备 A/B 通过出站 WSS 注册，完成 owner 身份、短时码加入、撤销、离线/重连、read 与写动作路由、UNKNOWN/幂等；用 rong + Windows DXR 真机（或在授权的隔离环境）测一个 MCP 控两台电脑。全部保持本机原服务不变。

**3C · Hub 管理 UI 与可选手机路由接线**
RA 设置增加“可选连接自建 Hub”，支持退出或撤销后回到原单机体验。保留 `computer_id + phone_id` 的目标身份设计，可将现有手机能力纳入能力发现/路由契约，但**这轮只做接口接线和静态/合成协议兼容检查，不做手机截图、节点操作、Armed、Lease、STOP 或真机端到端验收**。不把未经真实验证的手机链路标为 PASS。

**3D · 自建部署包装**
提供独立 Docker Compose/Node 启动、健康检查、备份和恢复说明、Cloudflare Named Tunnel/自有域名配置示例；不捆绑用户现有 VPS 代理配置，不自动部署用户 VPS，不要求 Windows/rong 直接暴露公网入站端口。正式 ChatGPT/Gemini OAuth 只在整个链路完成后统一验收。

## 4. 精简的验收与发布原则

- 每完成 2、3A、3B、3C、3D 只跑变更覆盖的 **静态检查 + 隔离协议/电脑端真实连接定向**；不在每个阶段重复全部外部 ChatGPT/Gemini 配对，**不进行手机验收**。
- **本轮最终验收**覆盖：单机模式（现有 RA-MCP 地址及认证无变化）、Hub 模式 Windows / Ubuntu 两台电脑、一个 OAuth MCP 入口、Device Registry、Agent 会话复用、文件/终端权限、操作日志无敏感明文、撤销、断线/UNKNOWN 以及原有电脑端 OAuth/配对。**所有手机真机、模拟器、跨 Hub 手机控制和旧版手机 PWA 验收明确排除本轮范围；不因其未测而阻塞本轮 Phase 2/3 结项，也不得声称这些手机功能已通过。**
- rong 的实际开发仓库是 `/home/rong/atest/remote-agent`，保持 `benchmarks/local-qwen/*` 和所有 `.omo/`、`.opencode/` 本地已有数据；Windows `D:\jupyter\remote-agent` 只作为兼容检查/回归对照。**严禁未经明确授权启动/重启两边生产 3939，修改已有 OAuth/配对、部署公网、更改 Android 真机 APK、git commit/push/reset/checkout**。
- Git + `HANDOFF.md` 为跨会话真实进度来源。新阶段需先记录基线、变更范围、原始测试及残余问题。若某项限制过于复杂导致普通控制不工作，优先缩小该项能力并标明边界，不扩大整套系统架构。

## 5. 当前实施状态

- Windows Phase 1 的未提交候选源码在 2026-11-27 向 rong 的同 HEAD 工作树做**源码级同步**；另存精确目标文件备份与前后 SHA 于 `_shots/phase23-rong-sync-20261127/`。本方案仅约定后续 Phase 2/3 的开发顺序。
- **Phase 2 操作日志和 Phase 3 Hub Adapter / Self-hosted Hub 尚未实现、尚未发布。** 开发以 rong 为主，先做 Phase 2 的最小操控日志，再做 3A。用户已明确取消本轮手机专项验收。
