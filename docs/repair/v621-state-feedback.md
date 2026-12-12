# v621 会话状态、工作项观察与 Feedback 接手

2026-12-12，lihe 开发目录 `/home/lihe/atest/ra-dev`，分支 `dev`。在现有 v620 候选及同期原生设置预检、分页提示改动上继续开发。固定 Hub 仍是 v619。本轮没有替换正式服务、提交或发布。

| 复核项 | 候选行为 |
| --- | --- |
| 失败或停止提醒 | 自动已读绑定电脑、会话、运行。目标进入可用的前台聊天后确认。只读打开走摘要，连接失败、被其他会话替代、打开中到达的新失败都保留提醒。原手动已读仍可用。旧测试假定发起打开即成功，现按失败、换轮、成功和显式已读分别断言。 |
| 侧栏与电脑范围 | 同一电脑和宿主的同路径项目合并展示。实际操作继续按原 Agent 和会话标识路由。保留抽屉搜索、折叠、焦点和滚动位置。电脑被移除后恢复全部电脑，提醒按当前范围统计。 |
| Fusion 与刷新 | 工作台、角标和侧栏共用工作项。冷启动先用最近摘要，完整快照到达后接管，空快照也有效。认证后监听增量，删除立即反映到视图，重新连接重新建立观察。跨设备变化按帧合并，聊天内容逐字变化不会触发每字一次全量查询。普通活跃概览保留 4 秒检查，已就绪的空闲页和聊天后台按 30 秒间隔、4 秒粒度补查。 |
| 设备 | 去掉旧 Peer 的工作区与激活权限展示及额外读取，展示当前 Hub 权限并直达管理。保留手机限时远控、本机能力和历史回执。 |
| 工作项与回调 | 按 `fusionAttemptWorkIds` 关联主控轮次。只给相关工作项返回核对建议，保留同一主控轮次服务多项工作的情况。Hub 在提交、恢复原回执及精确读取时提供 `main_terminal_subscription`。这是可订阅参数，不表示已注册或已唤醒。任务是否交付看 `work_status` 和 `work_phase`，`run_status` 表示整个工作台。 |
| Feedback | 授权维护方可用新请求键执行 `feedback_batch(op=status)`，按 `next_call` 找回原批次。状态查询不改已读、不出新批。排队反馈显示前批进度、时间与逾期情况。反馈回执和原 ID 查询均区分拉取订阅与原生 Work 订阅。已结案按原反馈 ID 返回结果。 |

## 证据

- 运行源码指纹 `70e33c37d00edd0129bc98f4dcb38c880b893d6ed8c05f6d98c40cef3e02e53b`。HEAD `167f6476dc017df7a815f737181b60b425a4b1e3`，有未提交改动。`_shots/ra-logic-v620/v621logic.patch` 只含本轮增量，已通过反向检查，不能单独作为 v619 上线包。
- `_shots/ra-liquid-v620/testlogic2.log` 记录 16 组前端回归 128 项通过。`logicFlow.log` 在 320、390、1280 三种宽度各验证 20 项操作。`vislogic621.log` 及 `after/browser-results.json` 记录 71 个离线 Chrome 场景，无溢出、异常及失败。
- `_shots/ra-logic-v620/` 中的 `auditA.log`、`afterA.log`、`auditB.log`、`afterB.log` 对比同一夹具。4 台电脑、23 个会话，无数据变化时活跃页单轮提交由 5 次降到 1 次，渲染遍历由 115 行降到 23 行。`event621frames.log` 按实际绘制帧核验新增、删除时工作台卡片、角标和侧栏同步。空闲及聊天页常规一轮均无读取，模拟 33 秒后恢复补查。以上为隔离页面测量，不代表真实网络耗时。
- `_shots/ra-logic-v620/regression-tap/` 的最终 TAP 结果为 Fusion Attention 7、Hub Agent Routing 17、Hub Feedback Events 1、MCP Final Contract 13、Self Adaptation Batch 6，合计 44 项通过。覆盖维护中断、重启、后批超期、重复读、原 ID 结案及后批接续。`static621.log` 记录语法、导入、协议、应用壳、全局符号和架构检查通过。
- 固定入口复查时 `f1145551`、`206f600e` 已结案，`332823e6`、`a724c08b` 等待出批。未改动线上订阅或强制出批。未做真实 iPhone 连线、正式回调唤醒及全量发布验收。

前置证据见 [v620 工作空间](v620-liquid-workspace.md)、[设置预检与原反馈](v620-feedback-model-overview.md)。维护入口见 [Feedback 接手说明](../integrations/ra-self-adaptation.md)。

## 切版准备

固定 Hub 在 sysu，正式 Relay 在 lihe，均运行 v619-167f6476。lihe 的 v621 首轮运行源码指纹为 `70e33c37d00e`。本次未切换、未重启、未改任务状态。

全量回归首轮 727 项通过、3 项失败，其中 Hub 的父测试与同一个子测试各记一次失败。修正两处旧测试后，Hub Receipt Lifecycle 19 项、MCP Efficiency 17 项均通过。合并其余未变套件，103 组共 730 项通过、0 失败、3 跳过。Claude Native 和 Native Context 各有一个原有显式跳过，Windows ACL 用例仅在 Windows 运行。

- Hub 测试拦截 WebSocket 发包时曾把二进制块当 JSON 解码。现在按协议转发原始块并校验内容和 SHA-256，保留原文件逐字节比对。
- 短命令回执保留原严格比较，增加 shell 跟踪范围、退出观察、退出信号、终止原因四项验证。生产代码未因这两项复测改动。
- 证据在 `_shots/ready-v621-70e33c37d00e/`。首轮为 `full.log` 和 `first-tap/`，两组最终结果为同名 TAP。测试改动独立保存在 `fixture-update.patch`，开发树相对正式 main 的完整差异保存在 `v619-to-v621.patch`，校验和见同名 .sha256。
- 本次检查时普通任务列表显示 0，Fusion 的 OCE P3 R03 主控仍在执行。现场判定应同时查看两者。相关反馈 `bb595404-75b7-41b6-a9b8-1f6909c24c2a`。旧版保留的 Cursor 占位已找到原队列取消证据，处置见下节。

## 正式发布结果

v621 正式标签 `85abdafb`，MCP `1.0.0+sha256.588df32d12f5`。前文为开发期快照。切版使用 `_shots/cut-v621/retry/v621.tgz`，SHA-256 `7cfb0042b4d8315c9ff7b5d7c6604e88de50fa2e61b4c390840abb909013cdc7`。生产基线 v619，最终差异见同目录 `v619-to-v621.patch`。旧候选 67fda339 因静态文件清单缺失触发回退，禁止用它覆盖正式版本。

全量回归 731/0、3 跳过，首包回放和 MCP 合约 14/0。随后仅修正 HTTP 静态资源清单并让回归用例逐项校验首页 CSS，开发与最终制品各 5/0。lihe、sysu 各自从正式端口读取缓存清单全部 117 个资源，并比对首页、核心 JS、liquid.css 和 fusion-session.css。固定 Hub 通过生产入口初始化、授权一致性及原 Work 凭据回读。未在实体手机上验收。

历史 Cursor 任务 `53396379-05ea-4151-b5b3-7ae8346098cb` 切版前核对原操作、请求、队列、设备、会话及项目。原生队列在消息创建前取消。新版巡检结清后经最终正式版再读，任务 CANCELLED、native_queued=false、occupancy_release.reason=native_queue_cancelled，原发送操作仍为 ACKNOWLEDGED，直连占位清单为空。未手改账本、未重发。隔离证据见 `_shots/release-queue-53396379/projection.tap`。
