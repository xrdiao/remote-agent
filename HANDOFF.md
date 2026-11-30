# Remote Agent 当前交接（2026-11-30）

## 当前正式版本：v558 UNKNOWN 最低调度优先级

- rong `/home/rong/atest/remote-agent` 已从 v557 加载 **v558**，3939 PID **1542251**。统一调度规则：所有 app 的 `UNKNOWN` 只保留为原 ID 审计记录，不占 worker 容量、不参与自动 reconciliation/启动恢复；明确运行中的 `RUNNING/WAITING/ACKNOWLEDGED` 仍正常占席。原 task 不改成终态。
- 实测容量：Devin **0/3**、Codex **0/4**、Cursor **0/3**、OpenCode **0/3**；历史 UNKNOWN 分别出现在 isolated 明细中。定向任务调度、全局容量聚合、311 文件语法、258 模块 imports、协议、196 page exports、app shell 与全量 freeze 均 PASS。
- `scripts/page-exports.json` 哈希保持 `857e88072636fdcd8c5bc926cc9c89992ce906748e6d91c43bf9d4d5139e43a1`。3939 重载一次；Devin PID1513458、Codex daemon PID786381、cloudflared PID2072288 保持。
- 结果：[v558 专项结果](_shots/rong-v557-devin-cursor-tail-20261130/v558-unknown-policy-result.json)。当前正式工作树已提交为 `Release v558: UNKNOWN lowest dispatch priority`（不推送）。lihe 仍为 v538 且有 113 处独立未提交修改，本轮未覆盖同步。

## 当前专项：Cursor / Devin 公共回调修复

- 正式 v557 的 3939 当前 PID `1483268`，产品 `008935f0dcd5581b65f00e72662ba7cdc5821875eb840d81bf12a89a2a422e0f`。原批次 **1/1** 和本次额外 **1/1** 均已使用。新 Relay 正在监听，Devin、独立 Codex 与隧道 PID 及 `page-exports` 已冷读核对。原加载回执保留 `BLOCKED_AFTER_STOP_ENTRY`，短时子进程 PID `1483280` 的历史身份未捕获。19:06 已通过修正后的只读检查补证，确认当前 Relay PID `1483268`、独立 Devin 9223 监听进程 PID `1317593` 及原轮次 `end_turn`。未再次重载。[只读补证](_shots/rong-v557-cursor-devin-callbacks-20261130/supplemental-postload-check-fix/postload-proof.json)[原加载回执](_shots/rong-v557-cursor-devin-callbacks-20261130/supplemental-load-review-fix/attempt-01/load-result.json) · [现场与验收](_shots/rong-v557-cursor-devin-callbacks-20261130/evt_21bc15cabe9e1fd47f6d19bcdeef9abdb03840a2ce5d5c170b436972dbea125c-work.json)
- 加载后检查工具缺陷已在隔离目录修复：停机前才检查Relay全部子进程空闲；加载后改为精确核验Devin进程/9223/独立祖先及原turn完成，兼容原生 `end_turn + terminal.completed`。定向 **2/2 PASS**，正反补丁检查PASS。主控执行的只读补证返回 `READ_ONLY_POSTLOAD_PROOF_VERIFIED`：PID1483268、Devin PID1317593、原task/turn `NATIVE_COMPLETED`。原 `BLOCKED_AFTER_STOP_ENTRY` 回执及PID1483280身份未捕获事实均保留；不把历史异常改写为PASS。补证[原件](_shots/rong-v557-cursor-devin-callbacks-20261130/POSTLOAD-READONLY-CLOSEOUT-20261130.json) · [隔离修复](_shots/rong-v557-cursor-devin-callbacks-20261130/supplemental-postload-check-fix/result.json)。
- Devin 原请求 `eb4d9f67` 的真实审批回调已收到，`once` 原生确认。原命令在同一 turn 完成，原生工具输出 `RA_V557_DEVIN_RECOVERED_NATIVE_OK`，唯一完成事件 HTTP 200 与 Work 实收已对账。公开模型入口实机验证 `swe-2-1-high → swe-2-1-medium → swe-2-1-high`，两次写入均确认并独立冷读，已恢复原值。[审批回执](_shots/rong-v557-cursor-devin-callbacks-20261130/evt_590320b70e8179ec9267e1ddb978c7d43a170fae85e9a35c71febecfde5ee8ce-work.json) · [完成与模型证据](_shots/rong-v557-cursor-devin-callbacks-20261130/evt_21bc15cabe9e1fd47f6d19bcdeef9abdb03840a2ce5d5c170b436972dbea125c-work.json)
- Cursor 自动复用、自动兜底新建及 Cursor/Devin 两条预检失败回调沿用 PASS。Cursor 没有真实审批请求，单次审批保持未验。原 Codex 取消、提问、F06 证据及两条 Devin 历史记录保留，六条项目级订阅继续启用。[批次结果](_shots/rong-v557-cursor-devin-callbacks-20261130/RESULT.md)

## 已完成参考：v557 取消、提问回调与 F06

- rong `/home/rong/atest/remote-agent`，3939 PID **1242975**。加载产品指纹 `8682c200917f2433046006da29ab65804d05b43602f0b13a4865db58ea6c743e`；当前验收工具 QA 指纹 `eaeb14a00fb0906fa6b6df9a061c35f4ed9cadab16297a152398d8c070adc938`。本轮只改两处 QA 和交接/回调说明，产品未改、未升版、未追加重载。独立 Codex daemon PID786381、隧道 PID2072288 仍在；原方案及 page-exports 哈希保持。[冻结](_shots/rong-v557-cancel-question-f06-20261130/freeze.json) · [保护项](_shots/rong-v557-cancel-question-f06-20261130/preservation-final.json)
- **此前恢复的三项全部 PASS，当时已停止继续派发。** 本轮结果在 [RESULT](_shots/rong-v557-cancel-question-f06-20261130/RESULT.md) 和 [state](_shots/rong-v557-cancel-question-f06-20261130/state.json)。原 F06“跳过/不得续验”已被此次明确恢复授权及实际完成结果覆盖；下方旧记录保留其当时结论。
- **原生取消 PASS：** task `cbbb428e-02e0-4ee0-a8a5-55c7c0f674f3` 同一 backend turn 真实中断，账本 `CANCELLED/native_turn_interruption_confirmed`；唯一 event `evt_95979e656e1abd6e798e1cc70178a7af7f08cf452e68ef6af8cd3ba3244aca45`、HTTP200、Work run `a608d210-edac-8329-a520-891c89fa959d` 实收，无恢复/重派。初次 cancel 同步 UNKNOWN 保留原件，不能写成同步 CONFIRMED。
- **原生提问闭环 PASS：** task `14f0cee6-51a2-4947-baae-23fe6ccc05ac`，唯一 question_required `evt_5741a3f69c14a57adbba52c08bba3f71085d1bdba26477ca71b624d4c629d5d0` 唤醒 Work；once 回答同步 `CONFIRMED`；同 turn 输出预期标记，唯一 completed `evt_475e648920b5c6fa72223e17a50e6e50c7f389dcfa21fb7f7b62c54eb5faf1f2` 再次唤醒。最后 Work run `3e09685b-947c-832b-ba89-d0931be1d1bd` 于北京时间13:07:50完成。临时 Plan 已恢复 false。[原始链路索引](_shots/rong-v557-cancel-question-f06-20261130/callback-acceptance.json)
- **F06 PASS：** 复用已交付原 run `f09efab6-fd97-4464-aa29-58cd8c82eaf9`，未重派生成。原生图片引用、签名字节/16×16解码、真实触摸灯箱、双指2.58333倍、恢复1倍、同项目路径预览和返回原详情全部通过；主线程原生权限读回 Approve for me。官方工作台移除完成，主/子 **2/2 原生归档**，刷新目录与活动 rollout 均零残留，PNG证据保留。[媒体](_shots/rong-v557-cancel-question-f06-20261130/f06-v557-final-media-v2.json) · [清理](_shots/rong-v557-cancel-question-f06-20261130/f06-cleanup.json) · [归档冷读](_shots/rong-v557-cancel-question-f06-20261130/f06-native-archive-cold.json)
- QA 改动：`scripts/browser-tests/browser.mjs` 为 nearest 被粘性底栏遮挡时添加 center 后备，保留真实命中与触控；`scripts/browser-tests/blocks/fusion-details.mjs` 在 backend 媒体生成前核对本轮主线程原生权限。两份补丁正反检查、`--only syntax --changed` 和一次 `--freeze` 均 PASS，未重跑旧 A–F。回调文档已同步；AGENTS 长期规则无需修改。
- 原 Work `6b0bcee962f88191bbed5d2e6c8379b7` 已更新为“RA Work–Codex 事件闭环”，六订阅继续启用：completed、failed、approval_required、cancelled、question_required、work.wakeup。原四订阅 ID/过滤保持。收尾指令关闭本次探针与已清理 F06，后续仅依最新授权和真实事件推进。北京时间13:20:32容量 **0/4**，4席可用。[容量快照](_shots/rong-v557-cancel-question-f06-20261130/capacity-final.json)
- 原 D1–D4、Fusion双子与终端 `work.wakeup` PASS 沿用。[v556结果](_shots/rong-v556-work-codex-cutover-20261130/RESULT.md) · [主动唤醒结果](_shots/ra-work-manual-wakeup-20261130/RESULT.md)。自动续期仍待真实窗口：北京时间12月1日06:28起；新增取消/提问约12:00进入续期窗口，未创建轮询。Work UI仅保留[文档待办](docs/work-status-ui-backlog.md)，未实现。

以下为历史版本记录，只描述当时状态；当前状态及下一步以上述 v557 条目为准。原本轮接手与增量交接原件已保存在本轮证据目录。

## v556 实机验收结果（2026-11-30）
- rong 正式 3939 已加载 **v556**，PID **1149102**，重载一次。产品指纹 `42271acfe29086c042a5dbc50f4ab25c49b340d5e494ffbc434effceeeb86592`，QA 指纹 `16a236a9298fab6cf6c60a4efa576c9ee96b857518b74af2041259dd18600fcb`。独立 Codex daemon、OAuth、配对、隧道、原任务与归档绑定已核对保留。[加载回执](_shots/rong-v556-work-codex-cutover-20261130/load-result.json)
- D1 backend 新建及真实完成回调通过。D3 历史 `5f89e74d…` 已沿原 ID 同步 `CANCELLED`，确认不在 holders。D2 审批与完成均真实唤醒，原生 echo 退出 0，但原轮次在 Work 批准前已结束，批准回执为 `native_approval_not_current`，同步确认未通过本轮验收。
- D4 缺经证实的安全原生 FAILED 触发。Fusion/F06 实机缺 backend 主控；切版时共享上限误写为 2，已按用户原授权于 10:35 恢复为 **4**，实时容量为 **0/4 占用、4 席可用**，未追加重载。三条订阅仍启用，自动续期待观察。[结果和证据](_shots/rong-v556-work-codex-cutover-20261130/RESULT.md)

## v555 Work 非完成事件专项（2026-11-29 PST）
- 两次 Kickoff 均由 Codex backend 自主完成，RA 记录 HTTP 200，Work 实际唤醒。原 `completed` 及新增 Codex `failed`、`approval_required` 订阅保持。
- A 原生 `ask` 审批、单次批准、同一 turn 执行安全 echo 及自主 `completed` 回调均通过。B 的 `failed` 已唤醒 Work，错误来自 RA 模型目录预检，原生 `modelNotFound` 未验。提问、取消与自动续期未验。专项已停止派发，订阅继续启用，旧 UNKNOWN 保留。[专项证据](_shots/rong-v555-work-codex-events-20261130/RESULT.md)

## v555 Codex 回调修复增量验收（2026-11-30）
- 正式 v555 PID 1070919，冻结指纹一致；五个相关源码文件与已冻结候选逐字节一致，候选 26 项定向回放 PASS。
- Codex backend 两个真实任务均自主结算 `COMPLETED`，工具命令 exit 0、final_answer 为空；各生成唯一 `task.completed`，HTTP 200 accepted，Work 均实际唤醒且未重复派发。两个 turn 均仍有简短 commentary，故“完全无 assistant 文本”未验；纯 imageGeneration 未验。
- Codex desktop 专用线程 `01a229e6-7e23-7080-af24-aa4a4bbe7126` 派发前被 `native_send_failed` / `native_window_busy_waiting_or_draft` 阻断。原 task `5f89e74d-9d7d-4c74-9279-004dcf8c60b7` 保留 `UNKNOWN`，无 native message ID、无事件；旁读确认未见消息，未重发。桌面 timer/event 正式路径 BLOCKED，待核实并清除原生 draft 后沿原 ID 对账。详见 [_shots/rong-v555-codex-cb-cutover-20261129/INDEPENDENT-ACCEPTANCE.md](_shots/rong-v555-codex-cb-cutover-20261129/INDEPENDENT-ACCEPTANCE.md)。

## v555 加载与前序验收记录
- rong /home/rong/atest/remote-agent，3939 PID **1070919**，**v555** 于 2026-11-30 00:06:54 UTC 一次性加载。产品 `b9afb849e58fc2387b0c0298d1aa850316066601ee2272b9082605c64b33c390`，QA `16a236a9298fab6cf6c60a4efa576c9ee96b857518b74af2041259dd18600fcb`，均与冻结一致。原 Codex 轮次、OAuth、配对、隧道、原任务及归档绑定已核对保留，`scripts/page-exports.json` 哈希一致。回退基线为 v554。[加载回执](_shots/rong-v555-codex-cb-cutover-20261129/load-result.json) · [冻结](_shots/rong-v555-codex-cb-cutover-20261129/freeze.json) · [回退补丁](_shots/rong-v555-codex-cb-cutover-20261129/rollback.patch)
- 主控两处提示词已保留。正式 MCP `initialize` 和 `describe(submit_task)` 均读回新指引。Codex backend 的原生重连、取消释放和单次补位沿用 v553 已有通过证据。[本轮 MCP 与 OpenCode 回执](_shots/rong-v554-guidance-opencode-20261129/result.json) · [Codex 已验结果](_shots/rong-v553-formal-20261129/result.json)
- OpenCode 两个原 `UNKNOWN` 启动后自动释放两席，原 ID 与状态保留。切换前满额等待的专用样本沿原 task/operation ID 自动提交，原生一条用户消息。样本未在窗口内返回结果，收尾取消后保留 `UNKNOWN` 并释放，第三席原共享记录未处理，最终可用 **2/3**。[派发时间线](_shots/rong-v554-guidance-opencode-20261129/qa.jsonl) · [只读收尾](_shots/rong-v554-guidance-opencode-20261129/evidence/closeout.json)
- 当前主控与 Fusion 授权范围见顶部 v556 本轮记录；B-06 的历史结论继续保留。

## v553 Codex 双向调度验收（23:12 UTC）

- **RA 自动补位通过。** 在原 3939 进程上将 rong 的 Codex 并发上限从 4 调为 2，收尾仍为 2。提交时已有一席占用，A 启动，B、C 因满额排队。A 完成时 B 自动开始，C 随后在 B 运行期间获得席位。B、C 均沿原 task 和 operation ID 启动。三个独立任务均返回预期结果，每个原生 turn 各有一条匹配的用户消息，账本各有一条对应的完成事件。[变更、排队与补位时间线](_shots/rong-v553-formal-20261129/work-loop/evidence.jsonl) · [原生 task、turn、event ID](_shots/rong-v553-formal-20261129/work-loop/evidence.jsonl#L23)
- **Work 外部闭环阻塞。** 本次已授权真实订阅验收。正式 RA-MCP 已列出完成、失败和取消事件，验收前后有效订阅均为 0。当前会话没有 Work 原生订阅入口，四个已登记 QA 浏览器均无 Work 页签。三类事件的 Work 实收、自主唤醒、根据结果派发第四项及重复事件下的派发次数均未验。第四项未提交。完成、失败、取消的内部持久事件和原 ID 另有正式证据。[入口与订阅核对](_shots/rong-v553-formal-20261129/work-loop/evidence.jsonl#L26) · [三类内部事件](_shots/rong-v553-formal-20261129/callback-gap/evidence.jsonl)
- 续验需要可操作的 Work 测试会话，能以其自身身份订阅 rong 的 RA-MCP 并查看触发活动。建立订阅后，沿同一 event ID 核对 Work 的接收和运行记录，再关联第四项的 operation、task 和原生 turn。

## 本轮 Fusion 真实验收（15:38 UTC）
- 原配对 Worker 4 创建独立测试工作台，Codex 主控 + 2 个 Luna low 子 Worker 完成实际执行。三项 review、C 待答时 D/B 自动补位、B/D 自动主控续跑 finish、原生 thread/message/turn/attempt 绑定及工作台移除、3/3 原生归档通过。原 ID、账本、UNKNOWN 和测试文件保留；Worker 3 同 profile 替换故障页签并更新 registry，原身份和原选择恢复，Worker 4 已回概览。未修改正式源码、未重启中继、未重复静态测试。
- **FAIL：A 独立交付闭锁。** dispatch 修改外部 worker 参数并加入 basis，随后回执指纹基于变异参数；原生原始参数不匹配，tool-reply 保持 outcomeUnknown，A 结果事件被隐藏却仍阻塞 finish。最小建议为独立构建内部 Worker 选择对象、保持原请求不变；由主控决定修复及历史 UNKNOWN 定向恢复。另记录主轮次运行时 UI 仍显示“待启用”。
- 本轮业务发生于外部主控 15:14 切换之后，结果归属当前 **4a0cca3d**；不能记为原冻结 **92e77ec1** 整体构建通过。[逐项报告和修复建议](_shots/rong-v552-fusion-live-20261129/continuation/REPORT.md) · [当前覆盖](_shots/rong-v552-fusion-live-20261129/continuation/coverage.json)。current-items 与覆盖矩阵已同步，历史目录结论保留。

## 证据与历史
- 原交接全文保留于 _shots/rong-cleanup-20261129/HANDOFF-before-v552-doc-cleanup.md；其中原始回执、候选、回退和未决记录索引继续有效，但旧待办不构成本轮门禁。
- 44 份旧文档归档于 _shots/rong-cleanup-20261129/obsolete-docs-v552.tar.gz，已逐文件验证。
