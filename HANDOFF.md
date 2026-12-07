# Remote Agent 当前交接

## RA 体验修复 · 阶段 A

2026-12-07，本轮基线 `a4cb503bc3ec22b84204203e747735be3fd4f17d`，开发分支 `fix/optimization-batch1`。用户确认跳过 OpenCode Go 付费订阅额度实测，记为 `SKIPPED`。lihe 本机无有效 Go 订阅凭据，普通账号可用免费模型，但没有用于本项验收的 Go 订阅额度。其余候选修复和三机验收继续适用原门禁，当前仍为 **NO-GO**。

- 依赖告警修复 `43641ac3` 已提交到候选分支，覆盖 postinstall、GitHub 固定入口配对与地址发布前置检查。sysu 隔离目录 `/home/sysu/atest/ra-v603-gh-verify.qkFA3G` 记录真实缺 gh、模拟未登录，以及隔离 PATH 模拟缺 cloudflared。配对命令在前两种情况下均拒发配对码且未写 pairing.json。缺 cloudflared 在 postinstall 给出告警且正常退出，回执 `2858665a-6846-452d-ae33-5344060b79cb`。
- lihe Grok 现有实现实测取得 1 个额度周期，约 7.08 秒；Devin 原生 ACP 已读到普通模型与 Fusion 组合，现有 Devin ACP 额度返回 `devin_acp_quota_unverified`。Devin Fusion 分层及状态、Grok/Devin 额度、OpenCode 本机凭据回退、前端额度保留及互控仍有工作未完成。
- NUC 额度修复 `5f36702c` 已在隔离目录 `/home/oem/atest/ra-v603-quota-qa.aEgxNwLS` 实测。Claude 主动读取统一 `Claude Pro` 与 `pro` 的订阅标识，并在缺主动结果时回退到近期额度事件，带来源、时间及核实状态。AGY Desktop 路由复用受保护 CLI 和状态栏快照回退。最终真实读回 Claude 3 条额度记录、AGY CLI 与 Desktop 各 2 条，回执 `56a57e74-2abd-4d28-9ab0-0594f109ced6`。config、Claude launcher、AGY launcher、netguard 摘要与保护基线一致。
- lihe `npm run check` 全通过，Claude 离线 16 PASS、额度定向 14 PASS。首轮全量 `826 PASS / 1 FAIL` 的 `lastGood` 回退标记问题已修复并由同源码定向复验通过。修正后完整重跑 `827 PASS / 0 FAIL`，日志见 `_shots/v603-agent-repair/nuc-quota-final-20261207.bXE87Qql/regression.log`。
- F6 `cb623d32`、F7 `1fa73974` / `a49d1962`、v603 `3c5ccbbf` 已包含在基线，阶段 A 新验收未完成。sysu 无原生 Agent，跨机互控还未实测。三台正式目录和配置未修改，服务代次保持，lihe PID 3585031、NUC 1489545、sysu 225367，NRestarts 均为 0。未连接 rong，未 git push。

## 上一轮 MCP 范围

2026-12-07，用户指出本轮应优化 MCP，而非反复扩展验证。主控已停止新增 Fusion 专项、全量复测和 v603 切版；不要根据后文历史准备材料自动续跑。

- 正式 MCP 基线为 `fdedfb45dbed06120963f9907a8136be8dca9848`，PWA v602 / MCP Action API v3。
- lihe 正式：`/home/lihe/adxr_ws/src/remote-agent`，remote-agent.service，3939。本次收尾仍 PID3585031、InvocationID `d114a3fd797e4702bf7e6a276d6e2b3e`、NRestarts0。
- NUC 正式：`/home/oem/atest/ra-v590-sync-20261205/candidate`，ra-nuc-relay-v590-fixed.service，3939。仍 PID1489545、InvocationID `91202824c7a049f1b26197be71138ab2`、NRestarts0，四项 config/launcher/netguard 保护摘要保持。
- 用户要求 **不要在 rong 测试**。本次未在 rong 新增测试、部署或中转。
- 候选 `/home/lihe/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`；源码修复与证据保留，未 push。

## MCP 已完成与实际边界

F1手机动作显式启用、F2/R1原生会话地址/设置及原回执恢复、F3传输平台能力、F4完整短终态输出内联、F5/R2多审批身份保留与可答请求选择已交付于上述正式基线。公开任务统一 submit_task，旧create_task/start_task及调试型公开别名已移除；transfer_file/manage_transfer复用原签名Hub/Peer通路。

已有真实证据直接沿用，不重复跑全套：
- 正式API3目录18读/17写；本会话的lihe/NUC工具定义已在用户刷新后同步。实际读取、宿主命令、受保护编辑及原生管理已使用这些入口。
- fded物理跨机传输8/8 PASS、摘要一致、原operation重放无重复发布；这是禁止rong新测试之前的既有证据。
- NUC Haiku正式三轮新建/自动复用/原task续接PASS；实际claude-haiku-5-5，同线程上下文及短输出正确。
- AGY/Grok真实执行和两次正常once审批PASS；自然请求最多同时pending=1，不能声称真实并发审批已覆盖。
- 810/0/2是fded完整性门禁，不等价于MCP效率指标。Agent真实调用对照见专项报告，后续只针对明确MCP变化补必要验证。

**仍未闭合：Work原生事件订阅入口。** 两端服务器已实际广告events:{}，本会话普通v3工具目录已刷新，但lihe/NUC仍无宿主原生subscribe_to_events/update_subscription。2026-12-07本次读取的两端连接授权均含ra:read、ra:control；事件服务与server.mjs从正式fded到当前候选无差异，未找到可确认的v3回归。仍缺宿主授权events/list的实际结果与事件导入结果，不能归因为缺scope、缓存或已证实的宿主故障。现有诊断跳过ChatGPT连接或只记录subscribe，不能以无日志证明无调用。未创建Work automation、wakeup或原生测试，原paused自动化保持，不用轮询或rong中转替代回调。断点仍为HOST_NATIVE_EVENT_ENTRYPOINT_MISSING；仅在原生入口可用或取得明确失败证据后继续该项。

本次交接收尾已完成：lihe正式HANDOFF从旧v2状态校正为fded/v3，正式AGENTS同步现行read_session(view:"settings")及v3指引；NUC删除“宿主仍缓存v2”的过时结论。仅文档补丁，正反向检查与隔离往返通过；两端服务PID/InvocationID/NRestarts及事件源码摘要保持。候选产品代码未改，沿用既有同内容门禁，按已收束范围不重跑全量。[脱敏证据与文档回执](_shots/v602-work-v3-closeout-20261207/handoff-sync-20261207/BOUNDARY-EVIDENCE.json)。

## 额外 Fusion 修复已保留，暂停交付

F6 `cb623d32` 修正High/high原生设置身份；F7 `1fa73974` 及跟进 `a49d1962e7b9b6babf18d5102525fce72f63dc71` 修正关闭后的真实历史加载/释放、空provisional与notResident语义；`3c5ccbbf` 为候选v603资源版本。这些属于本轮扩展工作，不能继续自动扩大为新的验收目标。

- 代码内容门禁823 PASS / 0 FAIL / 2 SKIP，定向63/63、六项静态通过；完整日志 `_shots/v603-fusion-closeout-20261207/codex-f7-followup/`。此前815结果保留历史，不能当另一轮MCP效率验证。
- 最终可选Devin delta任务 `5c6c8a20-6985-456a-82c1-97af35e7c963` 已按范围纠偏正常 **CANCELLED/finished**；取消operation `be7fdf2e-64d2-471e-a15e-bb081e9631df`。原线程idle、无等待、历史可用。已有19/19与4/4局部结果保留，**没有最终delta verdict，不记最终审查PASS**。
- 文档准备提交 `d267e20c95fb33ba54a660721f7bf4218fbfd3ba` 已仅冻结为材料；1138文件、补丁往返核验通过，**没有传输、stage或正式部署**。目录 `_shots/v603-f6f7-release-prep-20261207/frozen-d267e20c95fb33ba54a660721f7bf4218fbfd3ba/`。
- 候选产品 `1bd6a3db5a3b5776cba095150db1d9b1673f8ac032d63b8c3dcae0bd97d518a5`，QA `fe6df7df46806913938a08ba8c657ee049a694c8baa7ad70fda49802b2f91bac`，regression `93c7d15fb12d8d7c42e5a165d82d5f14772991390e3d21afeecc0f33c98926fc`。正式仍为fded内容。
- 新Fusion runner未执行。不要运行旧same-thread resume：原空Grok没有native持久化记录，已正常close，operation `a5a93c0f-2f74-44b9-ae10-b3cd8b698b8f` 返回closed=true,persisted=false。原失败run/证据保留，未补写removedAt或修改ledger；同thread跨restart从未验收。
- 本轮未使用传输key已清理，HTTP/tunnel从未启动；接收脚本、源码、准备与清理回执保留。结果 `_shots/v603-f6f7-release-prep-20261207/delivery/UNUSED-KEY-CLEANUP.json`。
- 临时QA浏览器和device3ae1c992已正常清理；设备21→20，其余20身份逐项摘要不变；owned Chrome scope已退出、CDP38143释放，正式服务代次与旧run摘要保持。回执 `_shots/v602-mcp-closeout-readiness-20261207/lihe-fusion-qa/FINAL-CLEANUP-20261207.json`，operation `79dc1258-5765-4e7b-aa00-d7f6b667145e` SUCCEEDED。新QA从未运行。

## 后续原则

继续围绕Agent的真实MCP意图：发现入口、提交/复用、结果读取、审批、失败恢复与文件传输。优先消除实际遇到的参数摩擦、冗余回包和重复调用。已有同内容证据复用，只有具体改动或故障才补针对性验证。Fusion专项、v603部署和已暂停的Work计划不自动续派。

[现行MCP契约](docs/integrations/ra-mcp.md) · [专项报告](docs/repair/v602-mcp-closeout.md)
