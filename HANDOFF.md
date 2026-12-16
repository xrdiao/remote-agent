# RallyDeck（RD）当前交接

## 正式运行（2026-12-16，北京时间）

- Hub 实测 lihe、sysu、NUC、rong、Windows、VPS 六机在线，Hub 与节点均为 5bbf9675（v631，2026-12-16）。Windows 在 Hub 只读，原直连保留控制。NUC 网络保护保持。GPT Work 的「RA Feedback 批次处理」已启用，监听 `feedback.batch_ready`。lihe 缺少 `selfAdaptation.workPrincipal`，当前未公布维护能力。见[维护配置](docs/integrations/ra-self-adaptation.md)。
- GitHub Pages 仍为 v624。v625 候选保留远端最新 url.json，见 _shots/rel625/pages/revision。lihe 的 GitHub 凭据读取和推送预检超时。

## v631 切版验收（2026-12-16）

- 实际部署提交：`5bbf96757db3fdf74888dbfe1dc62d1be9e59f8d`。六台 Relay、本地微信辅助服务和 sysu Hub 均通过正式健康检查。Windows MCP 指纹 `1.0.0+sha256.3577a8826b69`，Hub MCP 指纹 `1.0.0+sha256.5c7d3b591159`。
- 静态与契约检查通过；完整回归 841 PASS / 7 FAIL / 1 SKIP（隔离路径过长及缺少测试目录），不改代码换短路径复测四组全通过，合并有效结果 872 PASS / 0 FAIL / 1 SKIP。
- lihe 生产库隔离副本 151 条 workbench 历史记录全部恢复；延续 64 MiB 本地接收帧临时修复，仍需后续做有界分页/分块调取。保留旧服务及数据库备份。独立 OCE 队列迁移到同用户 scope，原有 Codex 运行和排队任务身份保留，已向原运行会话发送“继续”并获得原生确认。
- Hub 旧进程退出等待 90 秒达 systemd 原停止超时，随后新服务正常运行，数据库副本迁移与权限范围比较通过，六节点回连成功；Windows Hub 只读和 NUC 网络保护不变。
- GitHub Pages 未执行发布更新。本次只完成集群正式切换与本地 dev 记录，未向外部发行仓库推送。
- 验收回执：`_shots/rel631-preflight-20261216/`；各对端 `rd-v631` 或 Windows `release-v631`。

## 已并入 v625

- 已上线内容见 [编排验收](docs/repair/agent-orchestration.md)、[微信和 PWA 核验](docs/repair/weixin-pwa-audit-20261212.md) 及 [v624 现场记录](docs/repair/v624-live-release.md)。

## dev 候选

- v630 已含桌面实时控制。dev 新增 [Hub 后台调度](docs/integrations/ra-mcp.md#hub-后台调度)、双向文件中继和[多机巡检与占用来源](docs/integrations/ra-mcp.md#多机巡检)。v631 修正 [画面透传与引用](docs/integrations/ra-mcp.md#客户端没有显示画面时)、交付收尾、晚取消和节点读取降级，已切版。
- DSH ACP 驱动已加入 dev（未切版）：通过本机 Agents Anywhere Agent Bridge 连接已运行的 DeepSeek Harness，支持会话目录/加载/关闭/归档、发送/取消、原生权限与表单提问、模型/强度/权限设置和 RA 空闲队列；fixture 回归与仓库检查通过，尚无真实 DSH 原生验收。见 [DSH ACP 接入](docs/integrations/dsh.md)。

## 内部试用

- 产品更名 RallyDeck（RD），私库已更名为 rd-core/dev 与 rd-release，发布和更新使用新地址。v625.4.1 双平台安装、配对和升级切换验收通过。新入口 RD.cmd / RD.sh，原数据与 MCP 接口保留。lihe 计时器每五分钟核对正式标签、运行清单与 main 验收记录，见 [发行维护](docs/repair/trial-distribution.md)。

## v627 验收

- [Agent First 架构与验收](docs/architecture/agent-first.md) 和 [控件填表与连续操作](docs/integrations/ra-mcp.md#让-agent-操作桌面) 已上线。切换前后完整回归各 831/0，4 跳过，Orca 与 Windows DACL 单独通过。契约 172/0、Rust 27/0、差分 148 组一致。六款原生 Agent 已用独立会话核验。旧版见 [v626](docs/repair/v626-live-release.md)。
- X11 的 GTK 和 Chrome 已验，NUC Wayland 暂不支持桌面输入。Windows 桌面状态可用，实际键鼠和重新登录自启待验。Windows 冷启动慢，切换器的超时处理待改。
- 既有 [体验工作](docs/repair/rd-agent-experience.md)、[Feedback](docs/repair/feedback-dca07b1f.md) 与 [传输](docs/repair/feedback-dd5d7124.md) 保留。

## 待复验

- 邮箱签名回调和长等已验，外部 Work 唤醒待验。lihe 默认 CLI 已换 OpenCode 1.19.6，免费 Big Pickle 通过，[重试与取消实测](docs/repair/af628-oc.md)。
- [六款 PWA](docs/repair/rd-pwa-all-20261214.md) 允许与拒绝通过，停止、撤回和详情仍有缺口。Windows 文件控制、旧邮箱补列通过。手机真机、E3 正式复验、OCE 终态订阅和远程二进制交付待验。人工 gate 的真实微信投递、Codex 逐路径原生隔离和微信附件自动转交仍待完成。
