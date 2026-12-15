# RallyDeck（RD）当前交接

## 正式运行（2026-12-14，北京时间）

- 正式标签 v626（525ce467）。lihe、sysu、NUC、rong、Windows 和 sysu 固定 Hub、lihe 微信通道已切换。见 [发布验收](docs/repair/v626-live-release.md)。NUC 双向控制。Windows 只读，最近查询离线。lihe 为 Feedback 维护节点，阈值 5 条或 24 小时。
- GitHub Pages 仍为 v624。v625 候选保留远端最新 url.json，见 _shots/rel625/pages/revision。lihe 的 GitHub 凭据读取和推送预检超时。

## 已并入 v625

- Core 邮箱、原生唤醒、派发恢复、决策门、健康升级、隔离合入和权限回执。整合了 PWA 首轮审批及会话恢复、微信通道路由、签名传输和 Feedback 各修复。见 [编排验收](docs/repair/agent-orchestration.md)、[微信和 PWA 核验](docs/repair/weixin-pwa-audit-20261212.md) 与 [Feedback 目录](docs/README.md)。
- 回归 782、契约 169、Rust 21，静态和差分检查通过。配对浏览器对 v625 资源完成签名与缓存核验。旧 v624 现场记录见 [v624 发布](docs/repair/v624-live-release.md)。

## 内部试用

- 产品更名 RallyDeck（RD），私库已更名为 rd-core/dev 与 rd-release，发布和更新使用新地址。v625.4.1 双平台安装、配对和升级切换验收通过。新入口 RD.cmd / RD.sh，原数据与 MCP 接口保留。lihe 计时器每五分钟核对正式标签、运行清单与 main 验收记录，见 [发行维护](docs/repair/trial-distribution.md)。

## v626 验收

- v626 已完成正式部署。 前端 APP_VERSION、SW cache 和所有资源版本串已同步到 v626。完整回归 783/0（4 项既有 SKIP），契约 169/0、Rust 27/0、静态六项通过。最终 Core SHA-256 为 `13e4b1a363fc`。见 [v626 切版复验](docs/repair/rd-v626-cutover-20261214.md) 和 [原失败修复报告](docs/repair/rd-v626-regression-20261214.md)。

## dev 候选

- [Agent First 架构与验收](docs/architecture/agent-first.md) 基线 ac186a39，未提交、未推送、未切版。[控件填表与连续操作](docs/integrations/ra-mcp.md#让-agent-操作桌面) X11 的 GTK、Chrome 已验，Windows 待验，Wayland 未支持。831/0，4 跳过，合入另测通过。契约 172/0、Rust 27/0。见 [原生范围](docs/repair/af627-native.md)。
- 既有 [体验工作](docs/repair/rd-agent-experience.md)、[Feedback](docs/repair/feedback-dca07b1f.md) 与 [传输](docs/repair/feedback-dd5d7124.md) 保留。

## 待复验

- 邮箱签名回调和长等已验，外部 Work 唤醒待验。lihe 默认 CLI 已换 OpenCode 1.19.6，免费 Big Pickle 通过，[重试与取消实测](docs/repair/af628-oc.md)。
- [六款 PWA](docs/repair/rd-pwa-all-20261214.md) 允许与拒绝通过，停止、撤回和详情仍有缺口。Windows 文件控制、旧邮箱补列通过。手机真机、E3 正式复验、OCE 终态订阅和远程二进制交付待验。人工 gate 的真实微信投递、Codex 逐路径原生隔离和微信附件自动转交仍待完成。
