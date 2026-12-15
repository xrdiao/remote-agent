# RallyDeck 的 Agent 执行与协作架构

2026-12-15，v627 [已在五台电脑和固定 Hub 验收](../repair/v627-live-release.md)。当前实现将三种事实分开保存。

| 事实 | 负责方 | Agent 的读取方式 |
|---|---|---|
| 身份、节点权限、委托范围和跨节点路由 | Hub policy 与绑定索引 | list_nodes 可用于选择，执行时重新核验 |
| 任务、原生占用、操作回执、事件 | 节点 Rust Core 与驱动证据 | get_task、operation_status、read_task_output |
| 独立 Agent 身份、消息、游标与投递状态 | Hub 的持久邮箱 | read_inbox、ack_agent_message |

Hub 路由索引只定位原请求，不另判任务是否成功。驱动负责各软件的原生绑定与状态证据。保留普通任务和 Fusion Worker 分池，以及同一原生会话互斥。未引入调度器、进度镜像、额外锁或统一强制编排。保留直连与 Hub 两个拓扑。历史 Peer Workspace v2 文档只供追溯。

## 选择和恢复

应用的安装、可观测、支持、已就绪、权限和当前空位含义不同。MCP 目录统一使用 applications，手机状态和事件按需生成 ready_apps。applications 中 physical_slots 是物理余量，authorized_limit 是授权上限，available 是可派发余量。空位未知时保留 null，只读的可用余量为 0。快照可能过期，竞争时仍以 Core 接纳为准。节点发现不枚举模型或技能，未观测的模型列表不能证明不支持。认证和上游推理仍可能在实际发送时失败。

把样例与可以立即执行的 next_call 分离。包含路径、密钥和示例请求 ID 的写入配方只用于填写。Hub 对节点返回的分页与嵌套请求附带真实节点地址。新客户端使用 rd_read、rd_control。内部动作映射留在协议边界，避免迁移历史收据、授权与路由键。九种工具目录通过同一套 schema 和样例验证。

UNKNOWN 沿原请求核对。只有原始任务、取消操作和原生终态对应时才能查回取消结果。普通任务的原生完成和业务验收分开，缺 Worker 报告时提取输出，避免自动重跑。隔离 Git 合入仍需正式交付证据。结果暂时不可读时保留定位信息。

## 两类邮箱

任务信箱的权限来自任务、派发与 work 身份，适合发起者和 Worker 交换进展、结果与建议。独立邮箱绑定主体和会话密钥，可跨任务、跨机器和离线收件。原生会话关联只用于显示。两种机制共享已有持久化和事件设施，避免让任意消息隐式启动有权限的模型。使用签名回调或游标等待，收件方自行决定是否调用 Fusion。

## 目录、任务接续与等待

将目录从 Hub 动作注册表拆到 server/hub/node-directory.mjs。Hub 连接快照和按需查询共用 resourceDirectory，Hub、Relay 和 Fusion 在最终授权范围内使用同一筛选逻辑。默认省去构建指纹、空标签、零计数和重复 ready_apps，GPU 只给显存余量与利用率。物理槽位、授权上限和原生声明按需读取。签名快照有效期 120 秒，过期或首份快照尚未到达时，dispatchable=true 才为有控制权限的候选补查。失败节点单独返回 issues。普通发现保留未观测状态。

Hub 无目标的 list_tasks 可直接恢复调用者的工作。默认折叠完整且空的响应，保留失败节点和每个目标自己的翻页调用。每台机器独立排序和分页。任务存储和事件源保持唯一。条件长等用任务事件驱动，原生状态补查独立于授权检查。普通输出变化不打断默认决策等待。短结果随终态送达，大段文字经专用接口取回。详见 [任务跟踪与回放](../repair/af628-track.md) 和 [OpenCode 实测](../repair/af628-oc.md)。

## 派发和推理证据

`server/agents/executor-availability.mjs` 统一应用就绪、创建权限、占用完整性与空位的判定。静态支持和服务连通都不能把未观测的操作变成已验证操作。节点目录由 Hub、直连和 Fusion 共用，沿途可以收窄授权，最后一次授权检查后再压缩。Hub 实时更新不再返回重复的 probe 或拼接旧快照的活动任务数。任务列表仍是实时核对任务的入口。手机状态在输出处生成就绪名称列表，渠道按 applications 选执行器。

Rust Core 在原任务上记录匹配轮次的结果。原生完成且有结果 ID 才记为推理成功，业务验收独立。明确的提供商退避和特定 HTTP 失败形成暂不可用证据。ACK、普通错误、取消本身和仅有请求模型名都不能证明某个模型成功。OpenCode 读取回答的 providerID/modelID，Claude 使用已有 SDK 回执。其他适配器没有真实模型 ID 时只能筛选到应用这一级。

沿用 capacity_snapshot 的近期索引。Rust Core 在设备、Hub 主体和已授权作用域内按应用、项目、模型及证据类型取 30 分钟内最新一条，保留各项目直到宿主完成工作区过滤。相同毫秒优先保留失败证据。签名快照不传推理记录。请求型号与实际型号分开去重，缺少型号的成功不会覆盖精确证据。失败提示保留 5 分钟，过期后不复活更早的成功。

严格目录查询先匹配模型再生成摘要。主机摘要每个应用最多 12 条，保留近期成功样本。原生模型目录超过 12 条时优先展示近期成功的型号。严格筛选无命中时以 excluded 统计每台节点的一项原因，探测异常单列 issues。Fusion 先排除任务只读目标，再把筛选条件交给 Hub，返回前复核授权。详见 [选择与排查](../integrations/ra-mcp.md#选择最近成功执行过的模型)。

## 用量实测

- 2026-12-15，隔离账本 260 条成功记录、15 个模型，末尾 246 条来自同一型号。旧 Core 最近 128 条只覆盖 1 个模型，新 Core 返回 15 条，15 个型号均命中。两版各预热 5 次并采样 30 次。内部 inference JSON 为 17,153 B → 1,987 B，capacity_snapshot 中位数 1.964 → 1.694 ms。见 _shots/af630/measure.mjs 和 measure.run。仅计夹具上的本地调用，未测宿主 Token。
- _shots/af630/hubbusy.run 通过隔离 HTTPS Hub、Relay、Core 逐个查询上述夹具，并覆盖其他主体、未确认型号和连续 20 条其他型号退避。mixed.run 单独验证 lihe 原生 OpenCode 免费模型的成功、重启、退避与取消。lihe Codex 0.177.4 的 ThreadReadResponse 将 thread.model 定义为当前或最近配置，Turn 与回答均无逐轮型号，故继续保留应用级证明。

- 上一轮用同一五节点夹具固定其他字段，详细节点列表带两份别名时为 5,793 B，单份 applications 为 3,978 B，减少 31.3%。见 _shots/af629/size.mjs。这是字段开销对照，默认摘要仍为 1,662 B，未估算 Token。
- lihe 隔离 HTTPS Hub、Relay、Core 和 OpenCode 1.19.6 的混合验证见 _shots/af629/mixed.run 及该日志首行指向的 opencode.metrics.json。首次严格筛选为空。Big Pickle 回复随机标记后，按完整模型 ID 查询耗时 4 ms，HTTP 响应 693 B。Hub 重启后仍命中。GLM 5.3 Flash Free 退避时只能选中成功的模型，取消后按原键找回回执，终态事件只有一条。整套脚本 24 次调用含诊断与故障验证，普通发现、提交和跟踪三次调用分别用时 459、206、10,084 ms。

- 五节点同一份 v626 响应回放，JSON 字节 3,889 → 1,662，选可派发节点时 1,239。旧样本无 GPU 字段，不能据此预测带 GPU 实时页大小。复跑入口 _shots/af628/size.mjs。
- 冷启动隔离 Hub 实测从发现到验证仅三次调用。list_nodes 按应用筛选耗时 452 ms，submit_task 用筛选结果的节点 ID 耗时 208 ms，直接执行 next_call 的 get_task 耗时 7,572 ms，短回复命中随机标记。合计 8.232 s，HTTP 响应体 3,128 B，见 _shots/af628/workflow.run 指向的 opencode.metrics.json。
- 同一跟踪夹具中，8 次普通进度刷新和 3,750 字符的 Worker 摘要原需 9 次查询，现需 2 次。响应内容从 35,182 B 降到 808 B。该项计量排除了协议外层。无相同分词器和计费数据，未推算 Token。模型延迟随提供商波动，实测单次用时不代表加速比。

## 桌面观察与操作

完整 Relay 通过 [computer_observe 和 computer_act](../integrations/ra-mcp.md#让-agent-操作桌面) 实现截图和按图输入。沿用 Hub 节点授权、Relay 控制权限、Core 幂等回执和原有审计。独立的短生命周期 Python 进程连接当前交互桌面。单个 Relay 串行处理观察和输入，整批预检后逐步确认授权。视图绑定机器、控制者、显示范围、缩放和初始焦点，像素条件由调用方选择。这里没有跨进程独占，其他进程和人的操作仍会改变现场。

屏幕和输入文本不进入操作回执。截图仅通过当次 MCP ImageContent 返回。回执描述已送入系统的步骤，应用结果通过下一帧验证。部分执行后失联返回 UNKNOWN。输入确认后取图失败只需重新观察。没有引入桌面会话账本或新的远程桌面服务，已有仿真窗口流保持独立。

## 当前 dev 验收

桌面动作遵循 Agent 优先原则。判断改进的依据是从发现目标到确认结果的整条路径，包含失败时要补几次查询。保留两种 MCP 动作以及原有的授权、回执和审计。窗口与控件引用只在调用现场解析。对于需要多次点击才能完成的业务，Agent 可以将已知步骤、各步的定位条件和最终验收条件交给目标机。

- `image=auto` 优先从活动窗口获取可访问控件。控件信息完整且足以返回时不采图，视觉条件和信息不足时使用截图。名称和角色在完整扫描结果内精确匹配，拒绝歧义。输出最多列出 32 项，执行时的匹配独立于这 32 项。扫描预算用尽时禁止推断唯一性。带正数 timeout_ms 的目标可在前一步之后出现。
- Linux 桌面优先执行控件提供的 click、press 等动作。文本替换优先用可编辑接口，其次确认焦点后走键盘，写入后在本地核对内容。内容不符时返回 UNKNOWN，不继续保存。ref 模式沿用原有中心点击。桌面操作不会自动跨窗口追随焦点。Chrome 走 AT-SPI，未依赖调试端口、浏览器插件或网页注入。
- 操作前能明确知道目标缺失时返回失败步骤索引和已完成数。自动模式可同时携带同一视图下的最新图片和控件。后端失联等无法判断输入状态的情形仍走原请求回执。当前限制包括没有无障碍树的画布、名称频繁变化和未暴露输入接口的页面。Windows 沿用传统控件与视觉操作，本轮未实测，Wayland 不可用。

lihe 私有 Xvfb 和 D-Bus 上的 GTK 应用、独立临时用户目录的 Chrome 本地表单都通过了 HTTPS Hub 与 Relay 端到端测试。从填写、保存，到等待新按钮、打开并核对内容，共两次 MCP 调用。GTK 三组配对对照沿用相同应用和 380 ms 延迟，用前版后端与临时 ref 测得 3 次请求、2338 B、中位 649 ms，当前按名操作为 2 次、1305 B、中位 570 ms。响应体减少 44.2%，统计不含模型推理，未估算 token。Chrome 单次成功链路 2 次、1305 B、722 ms。缩短输入长度的反例验证了收到 UNKNOWN 后不会点击下一步。证据在 `_shots/cu633/` 的 pairs.run、formFinal.run、webFinal.run 和 limited.run。

复验可运行 `bash test/regression/computer-use-x11.sh`，另带 `--gtk` 或 `--chrome` 分别检查原生应用和浏览器。Chrome 测试需 /opt/google/chrome/chrome、xdotool 及 Linux 桌面依赖，只加载项目测试表单并使用临时配置。证据见 fixed.run 与 browser.run。首次契约测试发生 SQLite 写入争用，已给隔离测试的批量造数连接配置有限等待，使用 BEGIN IMMEDIATE 并保留所有断言。生产数据库行为没有变化。

最终完整回归 831 PASS、0 FAIL、4 SKIP，契约 172/172，Rust Core 22/22，Rust Hub 5/5。静态检查、差分检查与 5 条文档示例的公开 Schema、执行端参数校验通过。Orca 隔离合入另测 3/3，剩余跳过项是旧版 Claude UID 判断、已退役的只读 App Server 和 Windows DACL。记录在 `_shots/cu633/recheck/`、final.run、latest-static.log、orca.log、doc-check.log。本轮完成开发和隔离验收，生产服务未切换。

## CU632 窗口和控件验收基线

新增活动窗口和区域取景、控件定位与条件等待，仍使用原有两个 MCP 动作。取景参数编码在 view_id 中，重新计算几何与调用者绑定。控件 ref 根据视图、名称、角色和位置生成，先预检整批，点击前再核对。控件树只是当前画面的可选信息，没有单独缓存或持久化。显式长等观察不占住输入队列，后端约每 90 ms 取样一次。激活动作为中心点击，无法消除遮挡、应用重绘和其他操作者的竞争。活动窗口模式在每一步前核对视图。画面变化只表示有像素变化，业务确认优先等待特定名称。

隔离 lihe HTTPS Hub、配对 Relay、Core、Xvfb、私有会话总线和 GTK 记事应用完成输入、保存及结果复核。两轮各三组对照，同一应用 380 ms 后显示 Saved。旧视觉方式使用已知坐标、800 像素预览、固定等 500 ms，控件方式从名称取得 ref、等待 Saved、关闭返回图片。每组都是两次 MCP 请求。响应体合计 30002 B 和 1457 B，降低 95.1%。六组请求合计耗时的中位数分别为 658 ms 和 579 ms。测试未计模型推理，不推算 token 或通用速度提升。原始数据见 `_shots/cu632/pair2.run` 和 `comparison.run` 及各自输出目录的 desktop.metrics.json。

全量 830 PASS、0 FAIL、4 SKIP，契约 172/172，Core 22/22，Hub 5/5，合入补测 3/3。目录校验累计 432 个动作定义、456 条调用和 628 个缺字段场景。跳过项同下方基线。无障碍总线失效时增加 Gio 探测，改后复跑静态检查、桌面回归、Tk 和 GTK 实测，未重复跑无关的全量用例。证据在 `_shots/cu632/` 的 full.log、accept.run、final-check.log、final-targeted.log、desktop2.run、gtk4.run 和 recheck.run。用 `bash test/regression/computer-use-x11.sh --gtk` 复跑活动窗口、过期控件、并发等待和移动窗口场景，需要 Xvfb、dbus-run-session、GTK 3、pyatspi、Pillow 和 XTest。普通 Tk 模式另验无障碍服务失效时仍有截图。

Windows 只在原生 Python 3.11 上核对了 Win32 INPUT 结构大小、UTF-16 代理对、滚轮、组合键和模拟负坐标屏幕映射。未发送真实桌面输入。传统子窗口枚举无法覆盖所有应用，尚未接入完整 UI Automation。Wayland 暂不可用。

## CU631 桌面验收基线

完整回归 829 PASS、0 FAIL、4 SKIP，跳过项与下方基线一致，Orca 隔离补测 3/3。静态检查、差分检查通过，契约 172/172，Rust Core 22/22，Rust Hub 5/5。九种目录累计 432 个动作定义、456 条示例及发现调用、628 个缺字段场景。证据在 `_shots/cu631/` 的 accept.run、full.log、check.log、contracts.log、rust.log、hub.log 和 orca.run。首次全量的两处目录数量断言已经更新并复验。

lihe 通过隔离 HTTPS Hub、配对 Relay、Core 和 Xvfb 上的真实 Tk 应用验收。在 1200×800 桌面返回 600×400 图像的单次样本中，观察 56 ms / 8834 B，同帧再读 45 ms / 354 B，九步操作含回图 434 ms / 10308 B。后者含 150 ms 拖拽、50 ms 等待及 150 ms 稳定时间。字节为响应体大小，无法直接换算视觉 token。覆盖幂等、冲突、查回执、旧画面、越界、无效键、错误视图、中文输入与无图返回。见 final-gui.run 及其首行目录的 desktop.metrics.json。可用 `bash test/regression/computer-use-x11.sh` 复跑隔离桌面测试，需要 Xvfb、xauth、Tk、Pillow 和 XTest。附加测试连续三次通过，含跨调用者拒绝和中途撤权。Windows 后端未在交互桌面实测，Wayland 暂不可用。未改正式服务。

## AF630 验收基线

最终完整回归 825 PASS、0 FAIL、4 SKIP。隔离合入和真实冲突另用当前 Core 补跑通过。Windows DACL 沿用上一轮独立验证。余下两项分别依赖已替换的 Claude UID 判断和已退役的只读 App Server 模式。静态检查和差分检查通过。契约 172/172，Rust Core 22/22，Rust Hub 5/5。九种 MCP 目录累计检查 418 个动作定义、442 条示例及发现调用和 607 个缺字段场景，含跨目录重复。证据在 _shots/af630/ 的 full.log、check.log、contracts.log、rust.log、hub.log 和 orca.run。本轮原生发送在 lihe 仅用 OpenCode，其他驱动沿用专项记录。

全量中途发现两处测试假设过期。只读来源不能获得控制委托，现分别断言拒绝与授权通过。传输旧断言禁止 create_parents，现校验可选布尔值、默认开启及真实行为。双隔离节点签名传输 31 项通过，涵盖缺失父目录和断点恢复。原生覆盖范围分列在下方专项记录。正式环境仍运行 v626。

## 验收索引

- [MCP 契约和路由](../repair/af627-contract.md)
- [Task 与 Fusion](../repair/af627-life.md)
- [Agent Mailbox](../repair/af627-mail.md)
- [文件和传输](../repair/af627-file.md)
- [真实原生验收](../repair/af627-native.md)

专项文档描述各自开发时的局部环境。后续完整验收覆盖了此前受限的监听测试。_shots/af627/full.log3 记录 800 PASS、0 FAIL、4 SKIP。补测 Windows ACL 和 Orca 双 Worker 合入及真实 rebase 冲突通过，后者见 orca4.run。另两项是已替换的 Claude UID 假设和已退役的 App Server 只读模式。contractfinal.run 记录 171 个契约测试，rust.log3 和 hub.log3 分别为 22、5 个 Rust 测试，check.log3 为静态检查。双主体回环 HTTPS 实测重启两次、增量等待 108 ms、签名回调重试、原生误派发 0 次。外部 Work 真实唤醒未验。

_shots/af627/measure.mjs 用同一份 lihe 六应用摘要回放 ac186a39 和候选投影，去掉设备和版本外层后 3299 B 降至 1589 B。仅统计这一页 UTF-8 JSON 字节，不推算模型 Token 或整体加速比。
