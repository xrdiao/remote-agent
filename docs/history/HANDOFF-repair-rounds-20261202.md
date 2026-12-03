# Remote Agent 当前交接

Codex、Cursor、Devin、OpenCode 及公共入口的功能和数据展示见 [Remote Agent 功能与数据展示](docs/feature-catalog.md)。

## 公共层回归修复第 3 步（2026-12-03）

lihe 冻结候选 `_shots/native-regression-repair-20261202/step3-final/candidate`，产品 SHA-256 `39faa98233198b0a06792bc220b9895aa0ae8fd941d47447326299d6a9a6b04c`。以上轮 Codex 三项对齐候选为父版，5 个生产文件，642 个源码文件逐一核验。正反补丁已在独立副本往返应用并核对可执行位。 [修改与测试](_shots/native-regression-repair-20261202/step3-final/RESULT.md) · [冻结清单](_shots/native-regression-repair-20261202/step3-final/FREEZE.json) · [回滚补丁](_shots/native-regression-repair-20261202/step3-final/reverse.patch)

Cursor 的既有审批和提问能力按已有会话报告，与新建能力分开。Cursor 和 Devin 按原请求处理的 Compact 夹具通过，覆盖单次批准、拒绝、结构化提问与错误绑定。Codex 精确历史的选择规则移入 Codex Adapter，恢复 v563 原生额度等可读提示。静态检查和 28 个定向用例通过。Cursor 旧全量夹具父候选 4/13、当前 10/13，余下三个旧队列及立即追加有关的用例在父候选复现。 [独立复核](_shots/native-regression-repair-20261202/step3-work-qa/RESULT.md)

签名 HTTP 概览在安装版 Codex App Server 的普通及归档目录应答被延迟时先返回已有 Cursor 条目。OpenCode 1.18.4 在隔离真实 MCP 链路中创建并发送一次，模型 `opencode/big-pickle` 自然完成，原生会话已删除并读回。正式 3939 只读回 HTTP 200 与 PID `1386`。 [概览日志](_shots/native-regression-repair-20261202/step3-work-qa/overview-native.log) · [OpenCode 原生证据](_shots/native-regression-repair-20261202/step3-work-qa/opencode.27vkzxg3/evidence.jsonl)

第 4 步待用户指示。仍需在最终候选上验收 Codex 双向原 ID 接力、断线原任务结算、Claude NUC 的受保护 launcher 与配对 PWA、公开 MCP、Fusion 主控和 worker、Cursor/Devin 真窗口审批与 Work 回调。按 v563 C01–C17 逐项定级时应区分源码、夹具、原生直连与端到端。

## Codex 三项交互对齐（2026-12-02）

lihe 独立候选 `_shots/native-regression-repair-20261202/codex-three-points-work/candidate`，产品 SHA-256 `4fdfdd4ce90bc5c7beed9444a6a2644f1b095d0c6c6bbdfa1b6e1272e65f22f7`。基于第 2 步修正版 `f9f7f02f`，五个文件。HTTP 概览先返回已有数据，目录后台刷新。Codex 额度与频率错误恢复 v563 中文提示。生成中立即追加可在页面缺少 turn ID 时走原生核对，已知轮次继续按原 ID 提交。签名隔离 HTTP 对照、前端与原生提交函数定向夹具、静态检查通过，正反补丁往返核验 642 文件。 [报告](_shots/native-regression-repair-20261202/codex-three-points-work/RESULT.md) · [冻结清单](_shots/native-regression-repair-20261202/codex-three-points-work/FREEZE.json) · [回滚补丁](_shots/native-regression-repair-20261202/codex-three-points-work/reverse.patch)

原派发 `46c20b42-8a43-4647-98ec-2634e6c88b55` 的原生写入者无法确认，由 Work 在本机独立候选完成本轮。真实 VS Code 窗口追加和最终逐组验收留在第 4 步。

## Codex 功能恢复第 2 步（2026-12-02）

lihe 前序第 2 步修正版为 `_shots/native-regression-repair-20261202/step2-parity/candidate`，产品 SHA-256 `f9f7f02f3ff493da5c0a97725fa3326b1e3bdb3019766250d02a88d56f4aeafe`。在下述父候选上仅改 Codex 三个文件。二进制解析模块与 v563 原件逐字节一致，恢复原错误语义。目录时序沿用本轮第 2 步前的同架构参数（缓存 5 秒、单页 3 秒、整次扫描 8 秒、失败后可立即重试），保留完整原生查询和历史修复。7 个定向用例、安装版只读探针和静态检查通过，正反补丁往返校验 642 文件。整体行为仍按 v563 的 C01–C17 实机定级。 [修正结果](_shots/native-regression-repair-20261202/step2-parity/RESULT.md) · [冻结清单](_shots/native-regression-repair-20261202/step2-parity/FREEZE.json) · [回滚补丁](_shots/native-regression-repair-20261202/step2-parity/reverse.patch)

lihe 第 2 步父候选冻结，产品 SHA-256 `32bd12c9b956f3d4572965ac4879b4e3e742bd13dcf5d1b0a877520d4c0a992f`，642 文件，19 路径变更。从 Claude `6f137470` 候选继续。恢复完整 Codex 目录与同 ID 历史、v563 最近项目与会话库可见性、旧元数据及二进制选择顺序。恢复原任务精确冷对账和原轮次控制，保留原项目、配对及手机分享约束。正反补丁已实际往返并逐文件核验。 [结果与改动](_shots/native-regression-repair-20261202/step2/RESULT.md) · [冻结清单](_shots/native-regression-repair-20261202/step2/FREEZE.json) · [回滚补丁](_shots/native-regression-repair-20261202/step2/reverse.patch)

目录夹具 4/4、Codex 定向 8/8、静态检查通过。安装版隔离实测覆盖 writer 拒绝与释放后同 ID 接管、改名、effort、暂停态 Goal、空队列、归档删除。Work 用真实 VS Code 历史按原 ID 读回两轮，并用原 task/thread/turn/native item 回执完成只读冷对账。真实在途重新附着、精确取消终态、窗口完整原生链路仍待实机。隔离 VS Code 探针只发现主窗口，未找到 Codex 侧栏 WebView 的 CDP 目标。负责该发现的 `server/windows.mjs` 与 v563 原件逐字节一致。 [独立目录](_shots/native-regression-repair-20261202/preflight/work-native-directory-readback.log) · [原生冷对账](_shots/native-regression-repair-20261202/preflight/work-native-cold-receipt-isolated.log) · [VS Code 探针](_shots/native-regression-repair-20261202/preflight/work-vscode-command-window-readback.log)

本轮 Codex 任务 `ee07cf7a-47c0-4275-8504-2ea08a133ca1` 已取到原生完成回执。正式 3939 读回仍为 lihe v565，PID `1891992`。后续进展见本页顶部。 [工作树与运行读回](_shots/native-regression-repair-20261202/preflight/work-verification.log)

## Claude 对照 v563 Codex（2026-12-02）

lihe 已冻结独立候选 `_shots/claude-codex-parity-20261202/lihe-candidate`。PWA 标签 `v565`，产品 SHA-256 `6f1374702924900f68aab63062229dee3732f196a827b649edc3773bdefa961a`，642 文件。接入 Claude 模型/effort/Fast 会话设置、指定轮次分叉、Goal、PWA PDF、公开 MCP 媒体与稳定操作 ID 原生追加、RA 下一轮队列及独立 Fusion Provider。自动复用改用精确会话版本，原 facade 的 UUID 断言 9/9，Compact 含新增同轮/下一轮/撤回的夹具 12/12。 [本轮结果](_shots/claude-codex-parity-20261202/RESULT.md) · [交付与正反补丁](_shots/claude-codex-parity-20261202/delivery/FREEZE.json) · [长期验收标准](docs/baselines/codex-v563-operation-reference.md)

NUC 在冻结的 `8728a3b0` 上取得真实 Adapter 高 effort、单次许可原回执、同轮 A+B、同 UUID 续发及轮次级分叉证据，两条专用会话已清理。最终构建的 ClaudeState 与公开入口有增量。独立浏览器等待机主允许，最终 PWA、公开 MCP、跨设备/重启和 Fusion 闭环仍待实机。NUC 的 8728 原分片保留，升级用 `delivery/` 内的 `8728-increment`。正式 3939 维持现状。 [Adapter 原日志](_shots/claude-codex-parity-20261202/NUC-ADAPTER-8728a3b0.log) · [验收矩阵](_shots/claude-codex-parity-20261202/BASELINE-MATRIX.md)

## Claude 功能恢复第 1 步（2026-12-02）

lihe 合成候选已冻结在 `_shots/v565-claude-restore-20261202/lihe-candidate`，PWA 版本标签 `v565`，产品指纹 `72f86c20c97a3d3f2b9afbf5e867200491b1a0dc0242e4a0e2235fa6fe51f358`（636 文件）。已合入 NUC PWA 恢复、lihe SDK profile 准入和 NUC 概览 revision，补齐项目间探测隔离、公共概览后台刷新、PWA 审批模式入口及旧设置兼容。NUC 原样离线测试 11/11，lihe 定向用例 5/5，既有 Claude native/facade 回归 14/14 和 9/9。正式运行见下节。

下一步由 NUC 使用冻结指纹、原受保护 launcher 和独立配对浏览器，在专用项目和会话核对图文及纯图、历史与工具详情、模型和审批模式、概览及用量、重命名、斜杠建议和项目文件操作。共享入口按受影响范围做增量验证。 [合流报告](_shots/v565-claude-restore-20261202/FINAL.md) · [冻结指纹](_shots/v565-claude-restore-20261202/STEP1-FREEZE.json)

## 三机正式 v565（2026-12-02）

lihe、rong、NUC 的正式 3939 均已切至 v565 并完成重启，产品指纹 `8d0e92031f78eb7ec1e40565f3ccfeb74d850cd3aad1d7ff17d935385694ddc6`（630 文件）。切换后 PID 依次为 1891992、3838007、260036，三台的 HTTP 和原配对 MCP 均已读回。lihe 与 rong 由本机 Codex 重启。NUC 由本机 Claude 准备独立目录，经用户授权，Work 在 NUC 宿主终端切换，保留受保护 Claude 入口。运行和回退证据在各机 `_shots/native-rollout-20261202/` 下的 LIHE.md、RONG.md、NUC.md。旧验收和自动派发继续暂停。

## 四软件原生后端重构（停止时的验收记录）

本轮 Work 自动派发已停用。停止验收时冻结候选 `45b635747b1d`，630 个源码文件已核验。Codex 官方插件 → 公开 MCP 同 ID 续写与配对浏览器读回通过，见[定向实测](_shots/native-backend-first-20261202/unified-lihe/ACCOUNT-DISPLAY-RESULT.md)。反向插件续写、候选 Work 外部投递和 OpenCode 独立续发终态尚未证实。两台机器完成 Devin/Cursor 迁移探针，两款保留 Desktop Adapter。Claude 官方客户端接力按用户要求跳过。以下为实施背景与历史记录。

主仓库在 lihe。以 Native Backend First 收敛会话目录、历史读取与任务执行，复用 Registry、Task Adapter、Owner 检测和事件账本。产品通过当前用户环境、官方能力探测和显式 RA 配置定位软件。历史可读、运行实例和写入权分别核验。

本轮所有软件共用一条账号规则。账号、登录和订阅状态仅用于展示。读取、发送与控制使用现有原生 SDK、CLI 或 API 的实际结果。继续核对设备配对与私有范围、原项目与会话 ID、精确 writer。NUC Claude 继续复用既有受保护 launcher 与现有授权。本轮验收沿原有账号执行，范围为 Codex 原生同 ID 读取与续用，以及受影响的公共入口。按用户要求跳过本轮 Claude 官方客户端与 RA 的会话接力测试，记为未实测，后续回调不再派发或重试此项。双账号、账号切换、重新登录和账户权限测试不在本轮范围。

| 路线 | 本轮任务 ID | 主验点 |
| --- | --- | --- |
| Codex | `15e8532a-2c27-49c7-8a3e-d162f55083df` | App Server 原生目录和历史；跨连接可读或 notLoaded 时独立核对 writer |
| Claude | `b5a81f8b-5c37-4d26-897d-1f0dbe67ef21` | SDK/CLI 同 ID 恢复、外部 writer 检测；NUC 使用已有受保护启动入口 |
| Devin / Cursor | `6f4a1156-74d7-4f3f-a0c4-583e12f46ee2` | 分别实测 CLI/ACP 与桌面双向续写，按会话类型决定迁移范围 |

接手时按原任务 ID 查最新回执并检查实际工作树。本轮 lihe Codex 使用 gpt-6.2-sol / high / ultrafast，软件专项材料位于 `_shots/native-backend-first-20261202/`。各路线先做最小能力探针和定向回归；完成修改并冻结后统一做官方客户端、配对浏览器、Work/MCP 和 OpenCode 兼容性验收。旧验收已暂停。保留未提交工作，正式 3939、提交、推送和部署按用户授权执行。

当前候选从 [Native Context](_shots/native-backend-first-20261202/native-context/RESULT.md) 叠加 [账号状态展示增量](_shots/native-backend-first-20261202/account-display/RESULT.md)。Codex 与 Claude 已合流。Codex 隔离 App Server 已取得同 ID 读取、writer 拒绝与释放后恢复的原生证据，官方客户端非空历史接力仍待补测。Claude 的 RA 冷恢复沿用已有效的回执证据，官方客户端与 RA 的原 ID 接力已移出本轮结项条件。[Devin / Cursor 探针](_shots/native-backend-first-20261202/devin-cursor/CROSS-MACHINE.md) 已完成 lihe 部分，两款暂保留 Desktop Adapter；rong 兼容探针为 `3b676f84-f732-4707-83a0-86ca95e25578`。OpenCode 本轮核对现有原生入口兼容性。

## 起点、证据与回退

- Git 基线 `8a6cd8f`。本轮启动时分支为 `candidate/registry-20261202-8a6cd8f`，628 个受控源码文件匹配冻结候选 `faada0c2…02c9`。这两个标识分别对应 Git 提交和含未提交修改的候选。源码包、SHA、正反补丁与回退说明见[交付索引](_shots/registry-20261202/final-qa/FINAL-DELIVERY.md)。
- 上轮整包证据对应 `a704afce…d44b`。五软件与 Fusion 的覆盖范围见[验收矩阵](_shots/registry-20261202/final-qa/MATRIX-FINAL-INTEGRATED.md)。最后一次 rong Cursor 3.22.12 公开 Steer 实机任务 `f892622b-68d6-4ea5-bfb8-cea1415c59b7` 为 BLOCKED，原操作保持 UNKNOWN，3/3 测试会话已归档。原件在 rong 仓库的 `_shots/registry-20261202/s4-cursor-native/steer-transition-replay/RESULT.md`。
- 并行专题与早期未决项，包括 OpenCode 普通会话删除投影、媒体受众、版本差异及各轮正式验收，按原日期、原任务和候选查看[历史交接全文](docs/history/HANDOFF-before-native-backend-20261202.md)。

[文档导航](docs/README.md) · [长期协作规则](AGENTS.md)
