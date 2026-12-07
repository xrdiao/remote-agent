# Remote Agent 当前交接

## 当前状态

- 正式基线仍为 `fdedfb45dbed06120963f9907a8136be8dca9848`（PWA v602 / MCP API v3）。lihe、NUC 的 v603 增量尚未切换；已有 v602 CONFIRMED 不可重复执行。
- 候选 `/home/lihe/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`。F6、F7 与 v603 资源版本已提交；Devin 首轮发现的 F7 遗漏已由跟进提交补齐。最终代码门禁目标 `a49d1962e7b9b6babf18d5102525fce72f63dc71`；当前仅主控维护交接文档，未 push。
- **用户要求不要在 rong 测试。所有后续部署和验收限 lihe / NUC。** 不恢复 rong QA，不将其作为 Work 或文件传输中转。
- 当前 ChatGPT 的 lihe / NUC 工具定义已刷新为 API3（18读/17写），含 `transfer_file/manage_transfer`。Work 原生订阅工具仍未出现；这项不再归因于普通工具目录缓存。

## v603 修复、门禁与待办

| 内容 | 证据 |
| --- | --- |
| F6 原生 effort 身份 | `cb623d327f1d367872821696fbedf78d5a8b8bce`。PWA、Fusion 模型目录、派工和 ACP 写入统一保留原生 ID；旧 `High` 仅经唯一原生标签恢复为 `high`，不模糊匹配、不降档；已有值一致时不重复原生写入。 |
| F7 Grok ACP 清理 | 初稿 `1fa7397462a2556e34c0b296784f380fa0a425e4` 后，Devin 独立发现边界遗漏；跟进 `a49d1962e7b9b6babf18d5102525fce72f63dc71` 要求真实历史load及读后release，保留nativeCloseOutcome；仅当前连接证实从未prompt且原生closed的空会话按historyWasEmpty正常关闭，明确historyPreserved=false。missing/UNKNOWN不擅自放行。 |
| 资源版本 | `3c5ccbbf6be8208302588dbb543bd0445f80b452`。PWA、查询串与 Service Worker 同步 v603。 |
| v603最终代码门禁 | Codex `b7e360c9-7139-417f-af9c-0f97cac653b5` 实际 COMPLETED；独立快照一轮全量：98套件、825测试，**823 PASS / 0 FAIL / 2 SKIP**；定向63/63、六项静态PASS。六份内容指纹一致，共享.out未清理。首轮815结果保留为历史。 |
| 独立审查 | Grok首轮报告保留。Devin首轮 `c180cda8-f473-4697-aac7-a98275a614a1` 为F6/版本PASS、F7 NEEDS_FIX；已促成上述跟进。最终F7 delta复核 `5c6c8a20-6985-456a-82c1-97af35e7c963`，沿原Opus5.5 medium + SWE2.1 Sidekick会话，仅审8文件增量，不重跑全量；等实际结论。 |

v603 产品 `1bd6a3db5a3b5776cba095150db1d9b1673f8ac032d63b8c3dcae0bd97d518a5`；QA `fe6df7df46806913938a08ba8c657ee049a694c8baa7ad70fda49802b2f91bac`；regression `93c7d15fb12d8d7c42e5a165d82d5f14772991390e3d21afeecc0f33c98926fc`。六份候选/隔离快照前后摘要一致，最终日志与DELIVERY.txt在 `_shots/v603-fusion-closeout-20261207/codex-f7-followup/`；首轮门禁与NEEDS_FIX原证据保留。

后续顺序：Devin复核F7必要delta → 文档提交并固定完整HEAD → 已审增量材料冻结 → lihe/NUC各自真实空闲、独立切换和CONFIRMED → 同一lihe Fusion失败工作台复验 → 精确QA清理与最终文档。不要仅为提交元数据或文档变化重复全量测试。

部署准备 `_shots/v603-f6f7-release-prep-20261207/`，状态 PREPARED_NOT_FROZEN_NOT_DEPLOYED。主控已审冻结器和lihe gate。NUC helper的两项恢复缺口已修复并经独立二审放行，18/18离线故障检查PASS；helper SHA `b87d4b7df6d2712b3f99110b4045f2be335830877d5f4b469882a3c74e66779d`。若目标不健康且无法取得当前native空闲证明，自动回退在stop前明确阻断，不能声称一定自动恢复。产品F7跟进已过修后门禁、待独立delta结论，**尚未冻结或部署**。不改变正式产品、账户、网络、NUC保护器与launcher。

## Fusion 原失败现场与新验收计划

- 原根因与证据在 `_shots/v602-mcp-closeout-readiness-20261207/lihe-fusion-qa/run-vo2beQ/`。原 run `593d7b61-d725-43d9-a036-4718c64bba96`，Binding `0626681d-4896-4d28-bc82-e457a6535ad4`，main thread `acp/grok/4c004825-9774-407d-adba-25964cab2f36`。
- **原 same-thread resume 方案已撤回，不得运行旧 resume-runner。** 原Grok空会话只在runtime.fresh中驻留，~/.grok/sessions无该UUID；native进程与正式Relay同cgroup。它没有跨restart原生持久化证据。正常MCP marker直发又会被已绑定的Fusion mcpServers不一致明确拒绝；未发送、未绕过。
- 根已在原v602上正常关闭此空provisional，operation `a5a93c0f-2f74-44b9-ae10-b3cd8b698b8f` **SUCCEEDED**，`closed=true,persisted=false`。随后精确读取为native_session_missing，符合临时会话释放；旧Fusion run文件SHA仍 `c7593bef7c993af1bf91479428030934330a5a754f43559bbeef38d1c26a36c6`，High/blocked/stopRequested及零attempt/task/work逐字未改。
- 完整回执：QA根 `OLD-PROVISIONAL-CLOSE-20261207.json`，SHA `27a64b0c8338a820695f962de1666458f293d7b098a2e9b227c3d1c3300e4b6c`；只读生命周期结论在原run的 NATIVE-IDENTITY-READONLY-20261207.json。保留旧失败run与原报告，不伪造removedAt或补写账本。
- QA device `3ae1c992`、CDP38143和独立Chrome/profile保留，原20设备不动。新v603 runner正在准备，须先核对实际正式v603版本、generation、产品/QA/core摘要与上述真实close回执。
- 新版本实际验收：同一QA浏览器身份创建新工作台，Grok4.7 high主控、Grok4.7 high + Devin Opus5.5 medium/Sidekick两个Worker，核对真实并行、review、delivery、三个准确native close和实际历史读取；另加无消息provisional工作台正常remove。旧High恢复只按实际协议回归报告，不能称为原thread跨restart实机恢复。

## 已确认的 v602 正式基线与恢复资产

| 机器 | 实际正式入口和北京时间确认 | 证据 |
| --- | --- | --- |
| lihe | `/home/lihe/adxr_ws/src/remote-agent`，remote-agent.service，3939；2026-12-07 13:10:45 CONFIRMED。该次PID3585031，InvocationID `d114a3fd797e4702bf7e6a276d6e2b3e`，NRestarts0。 | `/home/lihe/.agent-remote/deploy/release-027IkS/`；`_shots/v602-mcp-closeout-fixes-20261207/release-fdedfb45-final/lihe-arm/post-cutover-verification.json`。 |
| NUC | `/home/oem/atest/ra-v590-sync-20261205/candidate`，ra-nuc-relay-v590-fixed.service，3939；13:09:58 CONFIRMED。该次PID1489545，InvocationID `91202824c7a049f1b26197be71138ab2`。 | `/home/oem/atest/ra-v602-v3-receive-20261207/` 的switch-status、deployment.jsonl、v2-source-backup和state-backup。 |
| rong | 旧证据保留：cwd `/home/rong/atest/remote-agent`，实际源码 `_shots/v602-mcp-closeout-readiness-20261207/incoming/fdedfb45/source`，13:08:44 confirmed。 | 原incoming、deploy-runs、deploy-preflight和回滚资产保留；本轮不查询或测试其正式服务。 |

PID是历史验收快照；新操作按实际单元与端口定位。基线产品 `72aa271a27f9f26e88e4cee277d7b4bb59c3bb98b23404397319cd07e3c3494d`；QA同上；regression `ec50c098e2f832b423e286b52c0b171daecbd3b497b3f79b11e40b0c13520f2b`。原电脑/设备身份保留。

NUC授权仍覆盖RA宿主执行已审切换；不要恢复被原保护进程D-Bus错误阻塞的旧arm。四项config/Claude/AGY/netguard保护文件保持。NUC本机HANDOFF的合法overlay SHA为 `21c8030333a90d9cd59ebb16d9f0db9181fbc09a40a157aad1ae80b6dc5a5867`，新helper精确认该单文件；不要扩大忽略范围。

## 已完成的 v602 验收与清理

- F1 `6c9c6ec9`、F2/R1 `ed09fef6`、F3 `d90a02be`、F4 `dfc8d200`、F5/R2 `6a9058e0` 已正式交付。旧目标门禁810 PASS / 0 FAIL / 2 SKIP；它不替代v603门禁。
- 真实物理lihe↔rong OAuth POST /mcp传输8/8 PASS、1,049,353B双端摘要一致、原operation重放无重复发布；更早11/11检查点/恢复证据按未变模块沿用。此项在用户停止rong测试之前完成，不重跑。
- NUC正式Haiku新建、自动复用、原task续接三轮PASS；实际模型均claude-haiku-5-5，同线程上下文、短终态输出和原回执关联正确；线程已archive。证据 NUC交付目录 RESUME-NUC-RESULT.json。
- NUC AGY、lihe Grok真实执行和两次正常once审批PASS，分别保持gemini-4-hydrogen/high/default与grok-4.7/high/default。两者maxPending均1，**真实并发审批仍BLOCKED**。Grok原QA脚本遗漏backend造成清理FAIL已按确切原线程补close，原失败不覆盖；cleanup-recovery.json记载有效结论。原生会话、独立Relay和临时OAuth已清理。
- 旧物理QA OAuth、双向peer、两个QA device已正常撤销；lihe旧QA Relay/Hub、artifact gateway/tunnel已停止，4端口释放。rong仅精确停止既存QA Relay、清理其TTL和已撤销凭据，没有测试。报告 `_shots/v602-work-v3-closeout-20261207/CLEANUP-RESULT.md`。正式源、旧备份、UNKNOWN、原生历史不删。

## Work 事件仍待宿主能力

正式lihe/NUC initialize与tools/list已实证 `events:{}`、server_event_methods=true、API3及catalog `84fce4330d6ba94382038272e060043fc89ee774bf7afaa5d9698e5f9c2d532e`。用户刷新后本会话普通动作定义已更新；仍未注入lihe/NUC `subscribe_to_events/update_subscription`。通用automation发现工具也没有RA connector枚举，不能猜造参数。

当前结论为 HOST_NATIVE_EVENT_ENTRYPOINT_MISSING，事件发现/导入或授权根因尚未核实。未新建Work automation、订阅、wakeup或原生A/B任务，原paused自动化保持；禁止用业务事件轮询或rong中转代替真实宿主唤醒/续派。lihe-only断点和实际发现证据在 `_shots/v602-work-v3-closeout-20261207/`。

Windows/Android/iOS未新增实机验证，不宣称通过。

[现行MCP契约](docs/integrations/ra-mcp.md) · [专项报告](docs/repair/v602-mcp-closeout.md)
