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
