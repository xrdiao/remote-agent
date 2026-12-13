# Feedback 批次 464ac486

lihe dev 运行源码指纹 `99030334d3f6d27d31fb373c9c6c8f23763843d237c76e69789778230ab96d3f`。调整保留在 dev，正式 v624 继续服务。原科研工作项、配对与正式订阅未改。

| 原反馈 | 核实与交付 |
| --- | --- |
| `464ac486` | Mailbox 目录枚举登记过、当前联系人策略可达的身份。原生任务单独保存执行身份。30 分钟仅是 active 状态窗口，原 session_key 和 OAuth 主体可续期恢复同一 agent_id，较早离线会话可用 `visibility=all` 查询。说明独立 ACK 和续期语义。自动登记原生会话和授权恢复仍需要会话归属规则。 |
| `4d9548d2` | 候选提供 `read_inbox(wait_ms, after_cursor)`。消息落账后唤醒同一收件箱的活动读取，实时权限仍由原 OAuth 主体、Mailbox 所有权、session_key 及联系人规则验证。隔离 HTTPS 测试确认原主体可收到消息、其他主体被拒，读回后 delivered_at/read_at 仍为空。宿主 `mailbox.message` 及空闲原生会话自动唤醒尚未支持。 |
| `9461fc6d` | 并入 `b8f01759` 的任务查询修复。已核实有 target 的 `list_tasks` 实际转发到目标 Core，Core 按主体检查行级归属。路由索引的历史导入状态无法解释该读取的范围。候选显示 `scope=caller_only`，直连 Relay 显示 `scope=paired_device`。 |
| `30025453` | 候选 `list_nodes` 返回当前已连节点的签名 build 和固定 Hub 自身 `hub_build`，打包版可额外提供 `release_commit`。包版本或相同 release commit 适用于对应版本比较，源码 SHA 表示实际服务端快照。正式查询确认五个节点在线。Windows 入站仅读，活动 Core 版本未确认。rong 旧服务描述与遗留单元基于原反馈报告，未改动现场。现有统一部署入口已用 `systemd-run --collect` 回收临时单元。 |
| `3c7a85cd` | 删除确认空的 `server/peer/`，Fusion 模块更名为 `server/fusion/hub-worker-tools.mjs`。原 `ra_fusion.peer` 调用契约及授权保留。 |

回归证据在 `_shots/feedback-464ac486/`，覆盖 Hub 路由、HTTPS OAuth Mailbox、Fusion Worker、MCP 契约和签名传输。
