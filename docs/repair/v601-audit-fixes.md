# v601 主动审计修复

审计基线为 `e122a3424ba86da95cfbd0b0c435bf15181dd58c`，范围固定为 23 项产品问题和 3 项 QA／文档问题。原审计使用独立短路径回归，714 PASS、0 FAIL、2 SKIP。 [总报告](../../_shots/full-project-audit-v601-20261206-0808/resume-e122a342/REPORT.md) · [起测指纹](../../_shots/v601-audit-repair-20261206/baseline.json)

## 测试与导航修复

| 编号 | 根因与改动 | 定向验证 |
| --- | --- | --- |
| #24 / QA1 | `test/regression/run.sh` 从已选 suite 构建执行表。零匹配先返回失败，保留已有 TAP。 | 修前空筛选返回 0，修后返回 1 并报告筛选值。正常匹配、无筛选与合法 skip 继续通过。 |
| #25 / QA2 | `scripts/source-fingerprint.mjs` 暴露独立的 `regressionSuiteFingerprint(root)`。测试输入与浏览器 QA 分别标识，`qaSha256` 原口径保留。 | Git 夹具确认新增、修改和删除均改变 suite 指纹，忽略的 TAP 和临时 HOME 不影响身份。 |
| #26 / QA3 | 功能基准和浏览器说明指向当前主动审计、覆盖表与实际用例。旧结果引用保留可核实的 Git 历史路径。 | 链接目标存在，`npm run qa:browser -- --list` 列出当前用例及 refs 编号。 |

[修前记录](../../_shots/v601-audit-repair-20261206/qa/before.log) · [定向 TAP](../../_shots/v601-audit-repair-20261206/qa/qa-regression-contract.tap) · [用例清单](../../_shots/v601-audit-repair-20261206/qa/browser-list.log) · [内容身份](../../_shots/v601-audit-repair-20261206/qa/fingerprint.json)

QA 批次提交前静态门禁通过，arch 为 5／35／24。全量离线回归 716 PASS、0 FAIL、2 SKIP。 [静态](../../_shots/v601-audit-repair-20261206/qa/static.log) · [回归](../../_shots/v601-audit-repair-20261206/qa/regression.log) · [SKIP](../../_shots/v601-audit-repair-20261206/qa/skip-evidence.txt)

## Hub、Peer 与 OpenCode

#12、#18–19、#22–23 合并交付。OpenCode 的 Peer 结算使用公共 Driver 的原生证据。Hub 持久化目标分配的原 UUID，引用原 action 和请求 ID 仍有效。确定在写前失败的参数错误保留原 ID 的续用机会，不确定的发起仍沿原记录处理。Hub 只声明本入口具备的事件服务，回执查询共享参数校验。

合流静态门禁通过，全量离线回归 726 PASS、0 FAIL、2 SKIP。独立 HTTPS Hub、SQLite 和签名 Peer 定向测试已验证。真实跨机和 OpenCode 实机待验。 [逐项结果](../../_shots/v601-audit-repair-20261206/interfaces/result.md) · [合流门禁](../../_shots/v601-audit-repair-20261206/validation/interfaces/gates.status)

## Fusion、原生终态与共享调度

#7–11、#13–17 合并交付。Fusion 结算采用已保存的准确原生终态，用户停止范围单独保留，Worker 事件经已有 outbox 恢复并按原身份去重。OpenCode 仅在确定止于写前并有原派发授权时续接。共享 ACP 终态分类保留原生原因。预检先登记容量席位，队列持久化保序，清晰区分 UNKNOWN、传输地址和读取故障。

独立进程重启、原回执、事件 ACK 和隔离签名 webhook 均有反例及正向对照。已安装客户端、真实外部 Work 唤醒仍依赖后续环境。 [逐项结果](../../_shots/v601-audit-repair-20261206/backend/result.md) · [合流门禁](../../_shots/v601-audit-repair-20261206/validation/backend/gates.status)

## 文件、终端、通知及 PWA v602

| 用户编号 | 处理结果 |
| --- | --- |
| #1 | 上传和下载检查点按记录校验。隔离 Relay 带坏记录继续启动，健康传输跨进程恢复。 |
| #2 | Worker 安装校验两个入口 HTML 与资源版本，已安装的离线壳不会被在线下一版入口覆盖。 |
| #3 | Editor 以同一规范化视图比较草稿，空保存保留原字节，编辑保留已有换行和 BOM，冲突保留草稿。 |
| #4 | 共享文件发布前按现有策略复原 POSIX 模式位。MCP、Work、PWA 与 Peer 保留各自既有的链接及冲突校验。 |
| #5 | 在途记录参与全局容量，完成回执按原记录保留。覆盖跨设备标识与单设备、全局限额。 |
| #6 | 已发送未回执的同一终端草稿占用原提交，明确失败可以重试，结果未知保留草稿。 |
| #20 | Web 与原生桥待处理通知使用同一定位路径，优先于冷启动恢复终端。 |
| #21 | 页面订阅与聊天观看分别计算。终端前台持续订阅，同线程实际观看时仍抑制提醒。 |

分线原始记录按缺陷标题定位。分线文档中的通知 #4、#5 对应用户 #20、#21；上传容量 #20 对应用户 #5；权限模式 #21 对应用户 #4。 [分线证据](../../_shots/v601-audit-repair-20261206/ui/result.md)

最终候选将 core、Service Worker 和相关资源引用统一冻结为 v602。冻结轮保留浏览器基线断言、通知线协议回读以及旧版本硬编码造成的首轮回归失败，修正测试夹具后复验。最终 Chromium 结果包含 v602 离线启动、模拟 v603 完整升级、回滚到 v602、真实 Bash PTY、文件字节和终端前台的通知目标路由。冷启动使用生产函数夹具。Chrome 通知验证使用合成目标，真实系统通知与手机壳另验。 [Chromium](../../_shots/v601-audit-repair-20261206/validation/final/browser.jsonl) · [冻结版定向 TAP](../../_shots/v601-audit-repair-20261206/validation/final/frozen-pwa-targeted.tap) · [首轮回归证据](../../_shots/v601-audit-repair-20261206/validation/final/initial-gate/regression.log)

## 冻结验收

v602 最终静态门禁通过，arch 5／35／24。全量回归 759 PASS、0 FAIL、2 SKIP。两个 SKIP 来自 e122a342 的静态声明。Claude 旧 profile UID 规则已由 `claude-profile.test.mjs` 覆盖，Codex 旧的外部只读 App Server 连接模式已退役。冻结版隔离 Chromium 及真实 Codex MCP 的 16 项断言通过。后者覆盖完成事件早于主动查询、原生历史、自动复用、显式续接及事件 ACK。 [最终门禁](../../_shots/v601-audit-repair-20261206/validation/final/gates.status) · [回归](../../_shots/v601-audit-repair-20261206/validation/final/regression.log) · [真实 Codex 索引](../../_shots/v601-audit-repair-20261206/validation/final/native/latest.json) · [工程状态](../../_shots/v601-audit-repair-20261206/delivery.json)
