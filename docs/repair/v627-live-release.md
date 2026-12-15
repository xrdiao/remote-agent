# RallyDeck v627 集群验收

2026-12-15 北京时间。正式标签 v627 指向 1409338e643c20b470e712475c5c4bb24d9023e9。五台主机的 Relay、sysu 固定 Hub 和 lihe 微信通道已切换。保留 v626 回退目录，开发工作树和正式工作树通过本地快进同步。未推送远端或更新 Pages、分发仓库和移动端安装包。

## 服务和实际路由

| 位置 | 服务构建指纹前缀 | Hub 权限 | Computer Use 状态 |
|---|---|---|---|
| lihe | bd836a529358 | 控制 | X11 |
| sysu | bd836a529358 | 控制 | X11 |
| NUC | bd836a529358 | 控制 | Wayland，输入不可用 |
| rong | 2c5d5c7ed91b | 控制 | X11 |
| Windows | bd836a529358 | 只读 | Win32，直连有控制权限 |

rong 使用打包运行时，快照摘要与标准包不同，发布提交相同。四台 Linux 配置和绑定一致，服务启动后均为 active，NRestarts 为 0。固定 Hub 备份账本并核对主体、作用域和目标列表，公网 initialize 通过。五个直连入口均可查到 computer_observe 契约。Hub 的 describe(submit_task) 建议 list_app_capabilities，执行后五台均 ready，partial=false。Windows 的 Hub 调度视图三款软件可派发数均为 0。

Windows 旧切换器的启动检查超时，尝试回退时 v627 已持有数据目录，v626 被单实例保护拒绝。对照启动日志、进程及 HTTP 实测，3939 唯一监听 PID 为 2996，MCP 和页面均为 v627。核对配置及绑定不变后将原计划任务启动路径校正到 release-v627，并读回原有触发器。旧 cut.status 为失败，最终核对见 release-v627/action-verified.json 和 check.json。没有重启 Windows 操作系统，登录自启未实测。下次切换应在判定冷启动失败前查询在途进程和本机健康状态，避免过早回退。

## 验收结果

切换前后独立跑完整回归，两次均 831 通过、0 失败、4 跳过。静态检查、172 项契约、Core 22 项、Hub 5 项通过。socket 与 stdio 差分对照 148 组，0 差异。Orca 隔离合入单独跑 3 项通过。Windows 文件权限用例在真机首次触发 PowerShell 10 秒超时，仅将隔离测试等待放宽到 45 秒后通过，包括保留 DACL 和拒绝过期哈希。仍跳过两个历史用例，涉及 Claude profile 与原生上下文错配。

- lihe 隔离 HTTPS Hub 和真实原生会话验证派发、原键恢复、终态事件、跨轮接续和取消。Codex 16.05 秒，Devin 25.93 秒，Grok 38.50 秒，均为整组耗时。OpenCode 1.19.6 使用免费 Big Pickle，按下一步调用得到 COMPLETED 并核准随机标识。
- NUC 上 Claude Haiku 与 AGY gemini-4-hydrogen 各完成两个真实请求，恢复、事件和同线程回忆通过。旧脚本最后一条 CLI 断言假定直接写入，在两端均失败。按 v627 契约单独复测 CLI，执行建议的只读能力查询，两端通过。未修改 NUC 网络保护。
- 正式 Hub 上在隔离路径重复提交文件创建，核对同一操作回执。lihe 向 NUC 传输，自动建立两级目录，读回内容一致。
- 隔离 X11 桌面、原生 GTK 与 Chrome 多步表单通过。线上各机只查桌面状态，未操作个人桌面。Windows 未验证实际键鼠，NUC 仍可用原生 Agent 和文件接口。未复验手机、实际微信投递、外部 Work 唤醒。

## 复核位置

lihe 开发树下 _shots/rel627 保存发布差异、清单、切换前备份、回归日志、post/、native/run-6UpRSU 和 nativeoc.run。其余 Linux 切换记录在各机 ~/atest/rd-v627，NUC 的 qa/ 内有原始日志和 CLI 复测。Windows 在 D:/jupyter/remote-agent/release-v627，权限用例记录在 qa/。备份保持节点本地，勿提交。
