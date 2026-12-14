# RD Agent 使用体验与长任务验证

本次在 lihe 的 dev 工作树开发，基线 d0596c67。没有提交、推送或切换正式服务。最初已存在的 Feedback 修复与历史文档整理保留。接入方式见 [MCP 指南](../integrations/ra-mcp.md)。

## 使用变化

- 普通任务已有 Core Outbox 和 Hub 事件日志。此前 Hub 的原生订阅只投影 Fusion 主控与反馈，现增加普通任务的完成、失败、取消。任务级订阅按主体和节点校验，离线回放核对原节点公钥。提交回执与按原请求键找回的回执提示可选事件和过滤参数。
- Hub 拉取在空页返回带游标的等待调用，同一任务的一页以终态结束时提供原节点的 get_task 调用。历史截断时提示先补查账本。事件等待和结果验收彼此独立。
- Hub 复用 work、run、task 索引定位 Fusion 续做、更新和 Worker 回报。普通邮箱通过原消息 ID 回复时，在原 Rust 事务中核对接收人、推导对端并复查当前授权。显式指定错误对端会被拒绝。原有通信、派发和协作仍可独立使用。
- 对外使用 rd_read 和 rd_control，HTTP 兼容旧名。Fusion 原生工具、CLI、文档、试用包验收和会话展示同步。旧 OAuth scope、签名线协议、服务标识和安装路径保持兼容。发行构建、发布、更新分别核对了 rd-core 和 rd-release 的现有指向。

## 证据

隔离记录位于 `_shots/rd-ux/`。所有真实测试仅用 lihe 的 Codex、独立 HOME 和回环 Hub。真实原生任务要求返回固定短文本，无项目代码变更。

| 项目 | 结果 |
| --- | --- |
| 原生接续与 CLI | native4.log 退出 0。任务 13e3f2b6-1567-46f6-bc94-c97e021a862b 提交后重启 Hub，按原请求键找回同一操作和任务。按原 task 续接 c2cadd82-3114-4559-9465-a6139dcb98f8，两轮 thread 相同、原生消息不同，输出逐项匹配。RD_COMMAND_TOKEN 经 CLI 返回 rd_control 引导。 |
| 断线补投 | 首轮 native3.log 的两轮原生任务通过，测试脚本遗漏驱动清理，进程超时。后续补全清理并通过上述 native4。首轮关闭时第二条终态仅保存在 Core。使用原数据重启 Core、Relay 适配器和 Hub，禁止新派发，Hub 完成事件从 1 条恢复至 2 条，见 reconnect.log。 |
| 回调 | replay.log 使用两条真实持久化终态与隔离接收夹具，签名投递两条，再重启事件模块无重复。定向测试覆盖订阅先后顺序、失败、取消、错误主体、去重与 Fusion 过滤。尚未在外部 Work 宿主验证真实唤醒。普通邮箱沿用主动拉取，不自动启动应用。 |
| 体积 | metrics 比较基线与 dev 的 Hub 初始化说明及两个工具描述，UTF-8 共 3020 → 2544 字节。默认 describe 概览 2594 → 2234 字节。六个此前需要另查的动作直接显示参数。仅测文本字节，未测模型 Token 或平均调用次数。 |
| 回归 | reg2.log 与 finaltest.log 按套件取最新结果，29 套 305 项通过。finalcheck.log 验证语法、导入、架构与 Core/驱动边界，试用版字节码编译 427 个模块。未做双平台安装升级。 |

## 2026-12-14 原生软件接续实测

使用隔离 HTTPS Hub、临时项目与真实原生客户端。首组验证两轮固定输出。下表为另一次上下文盲测，首次提交时生成独立的 48 位随机标记，收到回执后重启隔离 Hub 和适配器，按原 client_request_id 找回相同的任务和操作。首轮完成后订阅保留事件，确认只有一条完成事件。第二轮只传 continue_task_id 和询问标记的指令，不提供答案。五款客户端均在原线程产生不同消息，输出命中标记，各有两条完成事件，CLI 引导正确。耗时含两轮、Hub 恢复和 CLI，仅为单次观察。

| 机器 | 软件 | 首轮任务 | 接续任务 | 耗时 |
| --- | --- | --- | --- | --- |
| lihe | Codex | eb9c0322-e1e5-47a4-8bbb-f86791e51ac2 | 5a1907f9-72a0-4024-9dfa-1d9437f5fffd | 19.9 s |
| lihe | Devin | a23f2dbb-6146-4dac-9f90-f61b5768a0e7 | 74232c47-0dd0-4d03-930a-7b1dabce880f | 13.0 s |
| lihe | Grok（cursor） | f377e1d5-b616-4f6d-b366-e7df3c5ed7d9 | d5aaf28e-8d3e-442c-9939-bea987914864 | 53.7 s |
| NUC | Claude | 2f235c35-ac9e-43c0-9b81-2d8c6a43166f | 9b086ac8-aaf9-4ca7-bcc7-55081bbaf3e4 | 14.7 s |
| NUC | Antigravity（agy） | 538a888c-7ac6-4338-b120-1a2906fc60a8 | 90f048cc-ff2b-4992-85cb-f710b50c6451 | 17.5 s |

日志在 lihe 的 `_shots/rd-ux/` 和 NUC 的 `/home/oem/atest/rd-ux-1214/`，盲测文件为 `<app>-recall.log`。NUC 沿用原有受保护启动器。OpenCode 无可用账号，只跑离线驱动测试，8 项通过，见 opencode-offline.log。以上未重启原生客户端或整机，未验证外部 Work 实际唤醒。

## 2026-12-14 Windows 与手机 PWA 控制

- lihe 上的隔离 Relay 使用已有签名配对，Chrome 模拟 390 × 844 触控屏。五个前端脚本哈希与 dev 一致。Grok 与 Devin 各从新会话触发两次真实原生审批。总览进入、刷新重连后仍为同一请求，一次允许后写入指定测试文件，另一次拒绝后文件不存在，四次回到总览均为空闲且无待审批。Grok 的 No 按钮直接拒绝，Devin 的 Reject 触发确认。首次自动检查误等 Grok 二次弹框，随后按原请求回执、终态、总览与文件核实。Devin 首次认证失败源于 QA 的 XDG 目录，恢复启动器正常配置路径后成功。未使用物理手机或测试 Windows 原生 Agent。
- 证据在 lihe 的 `_shots/rd-ux/pwa/`。confirmed-browser.json 汇总四次原生决定。rd4-browser.json 与 restored-browser.json 为协议夹具的重复请求、拒答、停止和空草稿验证。Devin 刷新时测试脚本与自动返回会话竞争，改为等待自动恢复后用原卡片完成。reg.log 共 150 项通过，Windows 用例在 Linux 跳过。
- Windows 实机在配对根的 rd-qa-1214 目录经现有直连完成中文空格路径的创建、读回、按哈希修改与命令核验。dev Windows 文件驱动在该机实测保留 DACL、拒绝旧哈希，见该目录 acl.log。未升级 Windows 的正式 Relay。
- 旧 QA 数据库存在 mail_inbox 但缺少 wake_turn 和 wake_after，邮箱持续报 journal_unavailable。Core 在原启动事务补齐缺列，保留未知投递状态。22 项 Rust 测试通过，含旧表未决消息及重复初始化。用原 QA 库重启后两列均在，整个夹具测试期间错误未再出现。该问题与审批卡显示独立。测试结束无遗留待处理轮次，隔离端口已关闭。

## 宿主边界

Webhook 挑战通过、HTTP 接收成功、Work 实际执行和业务交付各有单独证据。宿主未提供事件订阅时，活动会话可等待 next_call，后续会话可按原授权读取游标和任务。离开会话后的主动唤醒取决于已登记的宿主回调或已有定时任务。终端命令派生的独立进程仍需项目自身记录退出状态和产物。
