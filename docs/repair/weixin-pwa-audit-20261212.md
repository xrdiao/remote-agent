# 微信审批与全软件 PWA 检查

2026-12-13，lihe 本机 Codex，`/home/lihe/atest/ra-dev` 的 `dev` 工作树，基线 `c15ca633`。rong 工作项 `f42fed1a-f547-482b-b786-8fdad0b2dd7b` 保持停止。已有 E3/Feedback 改动保留。

## 候选修复与原始故障

| 复现 | 修复 | 结果 |
| --- | --- | --- |
| Devin 从 A 所在项目打开 B 的卡片，目录中存在精确原生 ID，后台却在 A 的项目路径中读取 B，返回 `native_session_missing`。 | 共享 ACP 按显式项目或精确原生会话目录解析项目。显式项目仍接受原生归属校验。 | 原配对浏览器完成 A→B→A，同一原生 ID 与项目路径逐项读回。 |
| Devin PWA 已收到新会话 ID，调用目录能随后查到原生记录，而 PWA 总览和清理流程错过本次目录更新。 | 原生创建、释放和目录确认成功后，Devin 把同一条记录放入总览缓存。 | 隔离 A/B 新会话进入 PWA 目录，无需靠再次发送补建。 |
| Devin 返回 A 时短暂显示 A 草稿，读取重绑后的空镜像后清空；总览快速回复随之丢失草稿。 | 共享 ACP 按会话和项目保留草稿。未知镜像不覆盖浏览器内容；发送或排队成功只清除提交时的草稿版本。 | 实测正文与卡片草稿同步、A/B 隔离。 |
| OpenCode 总览「更多」收到了空 HTTP 正文，提示 `Unexpected end of JSON input`，重命名入口缺失。 | OpenCode PWA 读取操作表时直接返回原生动作结果，写操作继续返回原生回执。 | PWA 重命名与原生目录回读通过。 |
| 微信配置指明审批模式时，旧候选把配置字段名原样送给 Command API，公开契约拒绝 `invalid_args`；显式切换后还会从持久路由取到缺失或旧模式。 | 保留 `new_task_approval_mode` 机主配置，提交时从当前配置读取，并只对新会话发送公开字段 `approval_mode`。原生模式和设置由目标驱动校验。 | 公开契约、显式新建、续接、固定会话和旧路由回归通过。 |
| 人工处理通知原先只有 PWA 首页入口。 | 已知精确地址时使用既有 PWA 会话链接。消息同时保留任务 ID、会话 ID 与原生请求。缺少精确地址时保留首页入口。 | 通知回归核对链接的电脑、项目、原生会话和请求。配对浏览器实测同格式链接打开精确 Devin 会话并读出权限。 |

配对验收脚本改用当前页面的本机 Hub 设置、全部会话入口、展开卡片、快速回复和更多操作。它按实际 Command API 回执确认管理动作，并区分 ACP 项目补全及上传回执与桌面接口。Devin 当前原生能力缺少归档，QA 通过原生关闭回执收尾并保留历史。额度检查读取实际的额度对象及 buckets。

## 隔离实机环境

- 独立候选 Relay、QA HOME、OpenCode 服务与 Chrome profile 均在本机。Chrome 默认密钥存储在首次导航等不到 Cookie 密钥，使用独立 QA profile 的本地密码存储后，六位码在 CLI 与浏览器吻合。批准前未配对，批准后签名 `/api/me` 回执和 WebSocket 已确认，PWA v624 及 Service Worker 缓存哈希由 `--mobile` 读回。候选 Relay 重启复用同一签名身份。
- 自动审查拒绝了早期方案中的凭据复制和真实 HOME 包装器。该方案未执行。QA 使用独立空账号配置，沿用本机原生启动器和网络策略。
- Devin ACP `3000.17.16` 与 Grok ACP `2.0.9` 均能完成原生握手。Devin 在隔离目录可真实创建、重命名、关闭会话。Grok 的真实 `session/new` 返回 `grok_acp_authentication_required`。Claude 原生 CLI 认证状态为不可用。Codex 的受保护启动器在隔离 HOME 缺少它所需的环境。Antigravity 未找到可用启动器。隔离 OpenCode 原生版本是 `1.15.5`。
- 配对回执、候选 PID 切换、原生读回、浏览器报告索引与静态结果在 [QA 目录](../../_shots/ra-mobile-qa-weixin-lihe/)。

## 功能矩阵

以下是本轮 Linux 配对 PWA 样本的结论。PASS 限于单元格描述的实际操作。BLOCKED 表示已有明确的运行前置或样本阻塞。UNSUPPORTED 表示本轮原生能力或现有传输明确未提供该操作。NOT_TESTED 表示该路径没有足够的本轮操作证据。

| 功能 | Devin | OpenCode | Codex | Grok / Cursor | Claude | AGY |
| --- | --- | --- | --- | --- | --- | --- |
| 软件选择和就绪 | PASS，ACP | PASS，独立 API | BLOCKED，受保护启动器 | BLOCKED，原生登录 | BLOCKED，原生登录 | BLOCKED，启动器 |
| 项目与会话新建、切换、归属 | PASS，A→B→A | PASS，A→B→A | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 会话重命名 | PASS，原生回执与目录 | PASS，原生回执与目录 | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 会话关闭、归档、删除 | PASS，关闭且保留历史；归档 UNSUPPORTED；删除 NOT_TESTED | PASS，原生归档；删除 NOT_TESTED | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 历史正文、摘要、分页 | BLOCKED，原生 ACP 对失败轮次样本未回放正文；分页 NOT_TESTED | NOT_TESTED，完整回复样本 | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 实际发送及原生收件 | PASS，原生用户消息 | PASS，原生用户消息 | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 回复和原生终态 | BLOCKED，隔离认证 | BLOCKED，原生模型 API 426 | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 排队、取回或编辑队列、停止 | BLOCKED，需真实可运行轮次 | BLOCKED，需真实可运行轮次 | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 追加、以往消息编辑 | 现有 ACP PWA 追加 UNSUPPORTED，历史编辑 NOT_TESTED | NOT_TESTED | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 正文草稿、卡片编辑及会话隔离 | PASS | PASS | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 模型、强度、速度 | BLOCKED，所选验收会话无相应原生候选 | PASS，模型读取、切换及恢复和强度读取；速度 NOT_TESTED | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 权限设置、人工审批、原生提问 | PASS，PWA 读回 `accept-edits` 和五个原生权限选项；变更和处理 BLOCKED | 原生审批和问题 BLOCKED；权限设置 NOT_TESTED | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 工具卡、参数、输出、详情 | BLOCKED，缺原生工具样本 | BLOCKED，缺原生工具样本 | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 图片上传、取消和预览 | PASS，两保留一取消；发送附件 BLOCKED | NOT_TESTED | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 项目文件引用 | PASS，ACP 项目补全与结构化相对路径；附加到生成轮次 BLOCKED | NOT_TESTED | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 用量、上下文和未知值显示 | PASS，页面保留原生未登录状态与未知值 | PASS，页面显示原生额度不支持与未知值 | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| 文件浏览、预览、保存 | PASS，共享 PWA 操作及磁盘回读 | PASS，同一本地共享入口 | PASS，同一本地共享入口 | PASS，同一本地共享入口 | PASS，同一本地共享入口 | PASS，同一本地共享入口 |
| 项目终端 | PASS，命令、cwd 与输出 | PASS，命令、cwd 与输出 | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| PWA 重连、会话与草稿恢复 | PASS，同一会话及草稿 | PASS，同一会话及草稿 | BLOCKED | BLOCKED | BLOCKED | BLOCKED |

## 原始证据和待补验边界

- Devin 修复前：[PWA 打开失败和目录登记延后](../../_shots/browser-tests/2026-12-13T10-42-34-304Z-linux-46802/report.md)。修复后：[跨项目新建、切换](../../_shots/browser-tests/2026-12-13T10-47-53-105Z-linux-54110/report.md)、[重命名、重连与终端](../../_shots/browser-tests/2026-12-13T10-50-07-344Z-linux-55691/report.md)、[草稿、图片、未知额度与设置缺项提示](../../_shots/browser-tests/2026-12-13T10-54-57-575Z-linux-59279/report.md)、[项目文件引用](../../_shots/browser-tests/2026-12-13T10-59-09-395Z-linux-63547/report.md)。
- Devin 原生失败轮次的 PWA [发送操作](../../_shots/browser-tests/2026-12-13T10-45-04-269Z-linux-51907/report.md)取得 ACK。对同一会话的[原生 ACP 回读](../../_shots/ra-mobile-qa-weixin-lihe/devin-native-replay.json)显示相同原生用户消息 ID 存在于隔离存储，`session/load` 只返回配置和状态更新；没有用户正文或助手回放帧。独立 QA 原生提示词探测记录 `devin_acp_authentication_required`。本轮没有从数据库补造 PWA 对话。
- OpenCode [跨项目 PASS 与会话菜单空响应](../../_shots/browser-tests/2026-12-13T10-56-09-834Z-linux-62329/report.md)在同轮复现。修复后通过[重命名、模型读取、额度、草稿、终端和重连](../../_shots/browser-tests/2026-12-13T10-59-21-736Z-linux-64030/report.md)，以及[空会话原生持久化、归档和模型切换恢复](../../_shots/browser-tests/2026-12-13T11-04-14-939Z-linux-67080/report.md)。[发送原生读回](../../_shots/ra-mobile-qa-weixin-lihe/opencode-native-readback.json)核对唯一原生用户消息及同一会话中的助手 `APIError`，状态码 426。回复、生成队列、停止、工具和审批需可用模型或可核对的真实原生样本。
- [共享 PWA 操作](../../_shots/browser-tests/2026-12-13T10-49-53-563Z-linux-55273/report.md)通过签名连接、v624 客户端版本以及文件编辑和实际磁盘字节核对。
- [隔离资源收尾](../../_shots/ra-mobile-qa-weixin-lihe/cleanup.json)读回 20 个 Devin QA 会话均无活跃或持有状态，现存 5 个 OpenCode QA 会话均已归档。独立 Relay、OpenCode 服务和 Chrome 已退出，配对 profile 和 registry 保留。
- [精确 PWA 链接及权限菜单读回](../../_shots/ra-mobile-qa-weixin-lihe/pwa-link.json)使用新标签打开隔离 Devin 会话，签名电脑、原生会话 ID 及所选权限均匹配。
- 已知模式来自 Codex 原生声明的 `ask` / `approve_for_me`。仅投影了现有微信配置的默认软件和审批模式字段，目标软件是 Codex，`new_task_approval_mode` 未配置，也没有固定会话。未修改该配置。当前没有可供核对的微信显式模式原生初始化回执。没有读取微信授权令牌，也没有向真实微信发消息、批准原生请求或代答原生问题。
- 需要恢复的前置包括独立 QA 的受保护 Codex 启动入口、Grok 与 Claude 的有效原生登录、AGY 启动器、可以返回完整轮次的 Devin 与 OpenCode 模型、已获授权的微信发信和实际待审批样本。正式服务、既有账号、网络隔离、节点权限和用户工作区不在本轮操作范围。

## Devin 和 Grok 首轮审批与恢复专项

用户在真实 PWA 观察到总览显示待审批，进入相应会话却缺少可处理的审批卡，尤其容易发生在新建会话。以下为 lihe 的后续增量。上表继续记录真实原生环境的状态。

| 环节 | 证据与修复 |
| --- | --- |
| Grok 首轮重复审批请求 | 配对浏览器与受控 ACP 回放观察到卡片短暂出现。原生夹具随后收到 RA 对相同 JSON-RPC ID 返回的 `cancelled`，用户尚未点击。Grok 现在忽略同一请求的重复帧，Devin 与 Grok 共用已有的轮次响应记录，收到工具进展后仍识别本轮的重复帧。原始记录见 [修复前浏览器记录](../../_shots/ra-mobile-qa-weixin-lihe/approval/before-browser.json)。 |
| Devin 原生目录等待 | `session/list` 的 `waiting` 只携带目录状态。它曾直接映射为 PWA 待审批，无法指出请求 ID、类别或处理端。总览和正文现在从同一个已绑定请求投影等待状态。原生外部持有另有提示，已终结轮次清除旧状态。 |
| 新建与重连 | Grok 在原生 `session/new` 一返回，即用该 ID 和确认目录登记总览，覆盖原生列表还未持久化的首轮。AGY 同步使用已建立的原生会话目录项，异步检查新建与终态时丢弃已过时的目录快照。 |
| 精确审批与授权 | 同一配对端通过会话、项目、连接代次、轮次和请求定位 PWA 卡片。切换后回放的旧按钮无法回答复用 RPC 编号的新轮次。总览可处理计数只包括本端可提交的问题或单次审批。原生只有不支持的选项时，页面显示可停止本轮。权限范围和原生确认流程继续生效。 |
| 原生回执与后续发送 | 点击结果随原请求返回。确认依据为同一工具的原生进展，或 Grok 原有的精确拒绝终态回执。终态后的下一次发送如遇 Core 仍登记原任务，先用既有的配对主体重读同一设备、项目和原生会话的任务，交由 Core 重新观察和核对占用。 |
| AGY 与其他软件 | AGY ACP 的前置授权期间也会占会话位，现核对对应原生 `session/prompt` 已经在途才认领权限或提问。Codex、Claude、OpenCode 的原生审批走各自传输，使用现有 PWA 回归覆盖共享显示。 |

| 本次审批路径 | Devin | Grok / Cursor ACP | AGY ACP |
| --- | --- | --- | --- |
| 真实原生登录、审批产生和人工决定 | BLOCKED，提示词原生认证 | BLOCKED，原生创建认证 | BLOCKED，启动器 |
| 首轮重复帧、总览打开、PWA 重连、同一请求身份 | PASS，签名配对浏览器和协议夹具 | PASS，签名配对浏览器和协议夹具 | 早到帧与会话身份 PASS，离线 ACP 夹具；浏览器 BLOCKED |
| 同意、拒绝、拒答、停止、原轮次终态、同会话再发 | PASS，签名配对浏览器和协议夹具 | PASS，签名配对浏览器和协议夹具 | PASS，离线审批与提问回归；浏览器 BLOCKED |
| 从空项目首次发送、挂接审批及停止 | PASS，签名配对浏览器和协议夹具 | PASS，签名配对浏览器和协议夹具 | PASS，离线 PWA 夹具；浏览器 BLOCKED |
| 原生 ACP 传输断线清除无效请求 | PASS，离线 ACP 夹具 | PASS，离线 ACP 夹具 | NOT_TESTED |

配对浏览器通过既有 QA 签名连接访问隔离候选 Relay。页面操作包含总览点击、刷新后恢复、卡片一次性决定、拒绝确认及停止。两款夹具独立复用本会话的 RPC 编号，PWA 按轮次生成不同卡片。选项和终态从原协议帧回读，测试期间夹具未执行命令。见 [浏览器操作及协议记录](../../_shots/ra-mobile-qa-weixin-lihe/approval/verified-browser.json)、[Devin 卡片](../../_shots/ra-mobile-qa-weixin-lihe/approval/verified-devin-pending.png)、[Grok 卡片](../../_shots/ra-mobile-qa-weixin-lihe/approval/verified-cursor-pending.png)。

Core 只读核对两款各三条 `COMPLETED`、两条 `CANCELLED`，十条原任务的待处理字段均已清空。两个前次夹具轮次也通过 PWA 停止，隔离 Relay 和 Chrome 端口退出，签名配对保存。收尾前后的正式 Relay PID、启动时间和重启计数一致。见 [Core 回执与 QA 收尾](../../_shots/ra-mobile-qa-weixin-lihe/approval/cleanup.json)。

真实 CLI 复跑中，Devin 已创建隔离会话 `acp/devin-cli/maddening-painter`，原请求 `ra-lihe-native-approval-20261213-devin` 返回 `devin_acp_authentication_required`，未接收轮次或产生请求。之后目录读回空闲和无持有，原生关闭回执确认历史保留。Grok 在 `session/new` 返回 `grok_acp_authentication_required`（RPC `-32000`）。AGY 仍缺启动器。真实服务端生成与人工决定保持 BLOCKED。见 [原生回执](../../_shots/ra-mobile-qa-weixin-lihe/approval/native-preflight.json)及 [Devin 关闭回读](../../_shots/ra-mobile-qa-weixin-lihe/approval/native-readback.json)。


## 静态与定向回归

初次全软件审计的运行源码指纹为 `65e3da1f172b9ce6b5c40db109322699ef629740d1d976084abf2c7b8b266e0d`。后续审批专项实测运行源码指纹为 `b6de73135fafe1e148cb90314e7a19be5c8901a41784559139bbf1f1eef73c03`。实际前端字节指纹见 [配对 QA 运行记录](../../_shots/ra-mobile-qa-weixin-lihe/approval/runtime.json)。候选使用原 v624 版本号，仅刷新隔离 QA 源码缓存。

初次审计的 lihe 宿主隔离回归为 119 PASS。后续审批专项共 158 PASS、0 FAIL，覆盖 ACP、AGY PWA、PWA 问题及审批卡、总览、Channel，六项增量静态检查通过。浏览器报告保留早先的失败与重跑记录。各矩阵结论沿用对应的已验证用例。正式服务继续运行原版本，候选留在 dev。
