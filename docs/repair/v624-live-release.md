# RA v624 正式发布与在线验收

日期：2026-12-13（北京时间）。本轮为用户授权的切版与定向验收。

## 发布版本

- 正式代码：`v624`，提交 `45842df966fb288f45a0379995764a9a689cca09`；main/dev 已快进到该发布基线。
- 已验收运行源码指纹：`4422d93db93e4bcc44ba102583bc558e787f78c3adc634f020667616a1886f7e`。
- 发行包：`_shots/rel624/v624.tgz`，12,545,527 字节；SHA-256 `df102e728c914d9b37e21c84b9c8a58f0c6953a163d1166bf03733b76a4e1235`。
- 固定 Hub 公开 MCP 版本：`1.0.0+sha256.7f4f01eefe83`。
- GitHub Pages 提交：`026f1554eb7c21057579e675ae1378188e7aac4e`，保留原 `url.json`。

| 入口 | 实际运行状态 |
| --- | --- |
| lihe Relay | v624，PID 2565411，active，NRestarts=0 |
| sysu Relay | v624，PID 519748，active，NRestarts=0 |
| sysu 固定 Hub | v624，PID 524208，active，NRestarts=0 |
| 微信通道 | v624，持久服务 ra-weixin-channel.service，PID 2571952，enabled，NRestarts=0，用户 Linger=yes |
| GitHub Pages | v624，公开资源实读通过 |

lihe 的原 OCE 主控工作项已完成后切换；未停止科研任务。原 Work OAuth、Hub 主体/节点授权、Relay 配对与配置保留。NUC、rong、Windows 未在本轮升级。

## 验证结果

1. 已验收代码的全量回归为 **763 PASS / 0 FAIL**，六项静态检查通过。发布阶段复用这些有效证据，没有因切服务重复整套开发回归。见 `_shots/rel624/regression.log`、`check.log`、`accept-fingerprint.json`。
2. 原 ChatGPT 授权在 Hub 重启后正常 `list_nodes`、读取历史操作和新动作描述。Hub 切换前后主体授权比较一致。lihe 和 sysu 的切换脚本均完成正式确认。
3. Pages 共 **121/121** 请求与 `v624:app` 逐字节一致，其中 117 个 shell 资源和四个额外入口。首页、无版本 core.js、`sw.js?v=617`、`sw.js?v=624` 均返回 v624。没有操作实体 iPhone，不以此声明手机当前缓存已刷新。证据 `_shots/rel624/pages/public-v624-results.json`。
4. 正式 HTTPS MCP 使用微信原独立 OAuth 注册两个临时通信会话，完成双向收发、关联回复、显式已读、发件箱回执及同键重发同一消息。两会话已退役。证据 `_shots/rel624/mailbox-live.json`。
5. 微信原 Mailbox `98b1143c-8829-480e-b48a-076d17a8beb6` 在 Hub 升级后自动注册。消息 `c8f72e58-192b-4175-95c3-6df46c008e9d` 的正式回执为 delivered；平台接受不等于用户已读。证据 `weixin-mailbox-delivery.json`。
6. 真实 Codex 首轮 `when=now` 任务 `8f698036-f66b-4681-8f11-32bb68347631` 已 COMPLETED，原生输出 `V624_NATIVE_NOW_OK`。对应测试线程 `01a26cee-ff02-75b0-b9ae-665de01fd202` 已归档。该终态结果经新通知流发送到微信，适配器记录 09:05:38 的 notice。
7. 外部程序通过 `publish_channel_notice` 发送实际发布记录及结构化文件。事件 1787、1788 的正文和附件均被微信平台接受；09:09:33 的更正文件投递后待发送附件为零。最终文件 SHA-256 `bd749be6b5ba4ef983ec0945b851a7829a5c415bdb5360fcd7eb417e56a82590`。证据 `external-notice-receipt.json`、`external-notice-correction.json` 及微信服务 journal。本轮文件与通道在同一 lihe，未把它算作跨节点媒体传输验收。

8. **正式 Fusion 协作实测通过。** run `1d87f680-6762-404d-b47f-dee3452b27cf`，work `6534f2d8-6997-4cff-a377-41750b50e08b`。主控实际派出独立 Codex Worker；Worker 通过原授予的 sysu 路径只读权限取得正式 core.js，与主控在 lihe 的读取均为 v624，文件 SHA-256 都为 `4d94ad701e32cd71b043c8bed709e13ed75a4db8b52be064febfd0afa742ad38`。READY、MAIN_ACK、WORKER_CONFIRMED 三条消息实际双向投递；MAIN_ACK 在账本有 read_at 和 state=read。Worker 原生结果 completed=true，耗时41,214 ms；主控已交付 FUSION_V624_OK，work completed/delivered，最终 main_activity=[]、run waiting。证据 `_shots/rel624/fusion-live.json`。这是本机 Codex 主控/Worker 加跨机只读的实测，没有将其他厂商组合或跨机写入、文件传输算作通过。

## Feedback

四个既有批次均按原 ID 核验，共20条处理结果：13 candidate、4 explained、2 duplicate、1 blocked。candidate 对应代码已包含于 v624，原历史摘要保留开发时的措辞，不改写原事件。

- `332823e6-6d60-4610-b6ab-db44a2ed128f`
- `86a063e0-2ffc-4595-9b61-07349a99072c`
- `c09e20e2-17db-4a5f-b08c-0c53f0ca4537`
- `fe5e7301-73df-421f-9875-78bba5b480d7`

正式接口实读确认：Feedback提交、原请求键查回、等待批次进度和期限、resolved结果与旧事件拉取；主机活动分项区分普通任务、Fusion主控和Worker；简版命令描述给出8192字符上限。原R04失败尝试和后续完成交付分开保留，旧UNKNOWN没有被重发或改写。新建Codex的when=now已另行完成真实验收。

证据：`_shots/rel624/pages/feedback-batches-live.json`、`feedback-live-api.json`。

### Chat 与 Work 的边界更正

用户确认本轮当前为 **Chat模式**，Work原生事件回调在此模式不可用。因此本轮 `subscribe_to_events` 的创建前拒绝不算RA故障，也不算Work模式回调验收失败。本轮没有证明Work模式自动唤醒。原安全trace保留，开关已关闭。

本轮报告 `7b5f464c`、`b73b67a9` 中错误称当前为Work，已通过原Feedback机制补交更正 `ffc7aa0a-3f96-4efd-b97f-ddca16912037`，要求本轮模式误判按explained处理，不修改正常权限或重复开发回调。Feedback报告不可变，未直接写SQLite或强行结清其他报告。sysu说明：`/home/sysu/atest/ra-v624/feedback-native-trace-note.md`。

另有原待处理反馈 `147dd924`（另一会话Fusion回调）与 `796f248c`（E3跨机传输及回执语义），保留独立核验；不能以本轮Chat模式替代它们的结论。

## 持续运行与能力边界

微信沿用 `/home/lihe/atest/ra-weixin-poc/state` 的原绑定、OAuth和游标。旧临时 `ra-weixin-channel-v624.service` 已停止，改为持久 `ra-weixin-channel.service`。当前配置的两个结果路由为 `weixin-lihe-work-results`、`weixin-lihe-channel-results`，分别接收原ChatGPT来源与微信来源在lihe的task/fusion/external结果，显式允许结果正文和附件。没有扩大微信OAuth的节点权限。

- 自然切换沿用既有实现与有效回归；本轮没有代用户从实体微信发送切换指令。
- 通用Mailbox负责文本和回执，不自动唤醒任意应用执行正文。
- 微信入站附件会保存，尚未自动附加给原生Agent。
- Codex逐路径原生隔离仍未实现，原反馈 `83cac5b3` 保持blocked；v624只改进诊断。
- Grok/Devin等其他厂商的真实异构组合没有在本轮新增验收；沿用其各自已有证据和边界。
