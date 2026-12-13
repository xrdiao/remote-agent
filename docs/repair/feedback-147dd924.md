# Feedback 批次 147dd924

lihe dev 基线 `c15ca633`，运行源码指纹 `01629d1b2e3e529a1eafada2186e7b34616d4c5c33098f127970201c3251e466`。本批候选留在 dev。核对时 E3 仍在 `running/verifying`，正式入口继续运行已验收的 v624。

## E3 Fusion 传输

- 原请求 `oce-e3-transfer-bridge-token-v1` 在接收端预检时返回 `transfer_authorization_lost`。按原键通过 Hub 查询没有找到可用操作回执。同项目普通 Work 传输 `62198aed-9d40-4115-93ba-a539e3d3ce6e` 已完成，目标 7317 字节。
- 隔离 HTTPS Hub 与两套独立 Linux Relay 用唯一的接收节点互控授权复现了相同错误。已签名委派以发起 Fusion 的节点为源时，旧策略要求该节点把自己加入出站目标。候选以当前 OAuth 主体的源读取权限检查该节点，同时保留原主体对发起节点的控制权、签名绑定、接收节点写权限及工作项路径授权。
- 同一隔离场景修复后完成传输，核对目标 SHA-256，并以同键找回原回执。源节点降为仅入站读取后，该委派被拒，目标未创建。Hub 的简版 `describe(transfer_file)` 已解释 `expected_sha256` 是目标现有文件摘要，新文件可省略。授权拒绝提示核对源读、目标写、工作项委派并查询原请求。
- 传输 30 项、平台契约 3 项、Hub Feedback 事件 1 项和六项静态检查通过。复现及验证记录位于 `_shots/feedback-147dd924/`，本轮使用隔离文件。

## 回调与工具目录

- OCE Work 项 `0ed5a669-74e3-48d6-af6b-4713594d6582` 已从 Fusion 实读为 `completed/delivered`。当时两次 Work 订阅都在创建前失败，未返回订阅 ID，缺少对应的宿主校验或 RA 注册阶段记录。现有隔离回归覆盖 RA 侧事件契约，本 Work 实际收到了 `feedback.batch_ready`。原 OCE `fusion.main_terminal` 唤醒仍无实机证据，记录为 blocked。
- v624 的 Mailbox 动作、双向通信、幂等、已读和微信投递已有线上证据，见 `_shots/rel624/mailbox-live.json` 和 `weixin-mailbox-delivery.json`。当前会话的工具枚举仍未列出 Mailbox 动作，线上 `describe(register_agent)` 已返回契约。ChatGPT 已打开的会话热更新未确认。新会话可重新选择连接器验证工具目录，具备管理权限的 Business、Enterprise 或 Edu 工作区可对已发布应用刷新工具列表。见 [ChatGPT 自定义 MCP 连接文档](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)。
- 已读 sysu `/home/sysu/atest/ra-v624/feedback-native-trace-note.md`。更正确认 v624 两次 `feedback.resolved` 尝试来自 Chat，归入 Chat 模式前置限制。原 trace 没有 `events/subscribe` 注册记录，此项解释独立于 OCE Work 的终态问题。
