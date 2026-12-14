# RallyDeck（RD）当前交接

## 正式运行（2026-12-14，北京时间）

- 正式源码标签为 v625（2c41f46e）。lihe Relay、sysu Relay、sysu 固定 Hub 和 lihe 微信持久通道已切换。Hub 服务端指纹为 b1856280d7f3。五台已授权节点在线。发布与分支证据见 [v625 验收](docs/repair/v625-live-release.md)。
- lihe 有 Codex、Cursor/Grok、Devin 底座；sysu 有 OpenCode。NUC、Windows 仍是当前主体只读。rong、NUC、Windows 沿用各自原运行版。lihe 为 Feedback 维护节点，阈值 5 条或 24 小时。
- GitHub Pages 仍为 v624。v625 候选保留远端最新 url.json，见 _shots/rel625/pages/revision。lihe 的 GitHub 凭据读取和推送预检超时。

## 已并入 v625

- Core 邮箱、原生唤醒、派发恢复、决策门、健康升级、隔离合入和权限回执。整合了 PWA 首轮审批及会话恢复、微信通道路由、签名传输和 Feedback 各修复。见 [编排验收](docs/repair/agent-orchestration.md)、[微信和 PWA 核验](docs/repair/weixin-pwa-audit-20261212.md) 与 [Feedback 目录](docs/README.md)。
- 回归 782、契约 169、Rust 21，静态和差分检查通过。配对浏览器对 v625 资源完成签名与缓存核验。旧 v624 现场记录见 [v624 发布](docs/repair/v624-live-release.md)。

## 内部试用

- 产品更名 RallyDeck（RD），私库已更名为 rd-core/dev 与 rd-release，发布和更新使用新地址。v625.4.1 双平台安装、配对和升级切换验收通过。新入口 RD.cmd / RD.sh，原数据与 MCP 接口保留。lihe 计时器每五分钟核对正式标签、运行清单与 main 验收记录，见 [发行维护](docs/repair/trial-distribution.md)。

## v626 切版候选

- **v626 已完成最终提交后验收，待 fast-forward main 并创建 tag；尚未部署正式服务或发布试用包。** 前端 APP_VERSION、SW cache 和所有资源版本串已同步到 v626。完整回归 783/0（4 项既有 SKIP），契约 169/0、Rust 27/0、静态六项通过。最终 Core SHA-256 为 `13e4b1a363fc`。见 [v626 切版复验](docs/repair/rd-v626-cutover-20261214.md) 和 [原失败修复报告](docs/repair/rd-v626-regression-20261214.md)。

## 其他 dev 工作

- Feedback 增加维护者历史筛选、分页和结案统计。26 项定向回归通过；PWA 剩余终态差异待原生复验。见 [本批反馈](docs/repair/feedback-dca07b1f.md)。
- [RD Agent 使用体验](docs/repair/rd-agent-experience.md) 已在 dev 工作树验证。lihe 的 Codex、Devin、Grok 和 NUC 的 Claude、AGY 均通过真实两轮接续与随机标记盲测，含隔离 Hub 重启找回、事件回放和 CLI。Codex 另验断线补投。305 项定向回归通过，另有 OpenCode 离线驱动 8 项通过，未登录实测。普通任务的 Hub 回调已用隔离接收端验证，外部 Work 实际唤醒及双平台升级待验。
- 传输授权续验无响应时可沿原 ID 续取，Hub 预检区分连接更换和无响应，原生已完成但缺 Worker 报告的任务引导核验输出。67 项定向回归通过，候选 `ecf8fe867d26` 待发布。见 [本批反馈记录](docs/repair/feedback-dd5d7124.md)。

## 待复验

- 普通 Mailbox 的 Work 新消息事件与空闲原生会话唤醒仍待实现，和受派发身份的 Core 邮箱能力分别记录。
- [六款 PWA](docs/repair/rd-pwa-all-20261214.md) 允许与拒绝通过，停止、撤回和详情仍有缺口。Windows 文件控制、旧邮箱补列通过。手机真机、E3 正式复验、OCE 终态订阅和远程二进制交付待验。人工 gate 的真实微信投递、Codex 逐路径原生隔离和微信附件自动转交仍待完成。
