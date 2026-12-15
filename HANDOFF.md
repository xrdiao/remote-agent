# RallyDeck（RD）当前交接

## 正式运行（2026-12-15，北京时间）

- Hub 实测 lihe、sysu、NUC、rong、Windows 五机在线，均为 c3a4ba24（v629）。Windows 在 Hub 只读，原直连保留控制。NUC 网络保护保持。GPT Work 的「RA Feedback 批次处理」已启用，监听 `feedback.batch_ready`。lihe 缺少 `selfAdaptation.workPrincipal`，当前未公布维护能力。见[维护配置](docs/integrations/ra-self-adaptation.md)。
- GitHub Pages 仍为 v624。v625 候选保留远端最新 url.json，见 _shots/rel625/pages/revision。lihe 的 GitHub 凭据读取和推送预检超时。

## 已并入 v625

- 已上线内容见 [编排验收](docs/repair/agent-orchestration.md)、[微信和 PWA 核验](docs/repair/weixin-pwa-audit-20261212.md) 及 [v624 现场记录](docs/repair/v624-live-release.md)。

## dev 候选

- v629 已含 [Fusion 失败交付和回调](docs/integrations/fusion-agent.md)、反馈及通知修复。dev 新增 [X11 控件直接输入](docs/architecture/agent-first.md#dev-桌面操作的反馈与接管)，[持续按键和实时控制](docs/architecture/agent-first.md#dev-桌面实时控制)已在 lihe 真实 X11 的 Chrome 与 GNOME 扫雷验证，未切版。

## 内部试用

- 产品更名 RallyDeck（RD），私库已更名为 rd-core/dev 与 rd-release，发布和更新使用新地址。v625.4.1 双平台安装、配对和升级切换验收通过。新入口 RD.cmd / RD.sh，原数据与 MCP 接口保留。lihe 计时器每五分钟核对正式标签、运行清单与 main 验收记录，见 [发行维护](docs/repair/trial-distribution.md)。

## v627 验收

- [Agent First 架构与验收](docs/architecture/agent-first.md) 和 [控件填表与连续操作](docs/integrations/ra-mcp.md#让-agent-操作桌面) 已上线。切换前后完整回归各 831/0，4 跳过，Orca 与 Windows DACL 单独通过。契约 172/0、Rust 27/0、差分 148 组一致。六款原生 Agent 已用独立会话核验。旧版见 [v626](docs/repair/v626-live-release.md)。
- X11 的 GTK 和 Chrome 已验，NUC Wayland 暂不支持桌面输入。Windows 桌面状态可用，实际键鼠和重新登录自启待验。Windows 冷启动慢，切换器的超时处理待改。
- 既有 [体验工作](docs/repair/rd-agent-experience.md)、[Feedback](docs/repair/feedback-dca07b1f.md) 与 [传输](docs/repair/feedback-dd5d7124.md) 保留。

## 待复验

- 邮箱签名回调和长等已验，外部 Work 唤醒待验。lihe 默认 CLI 已换 OpenCode 1.19.6，免费 Big Pickle 通过，[重试与取消实测](docs/repair/af628-oc.md)。
- [六款 PWA](docs/repair/rd-pwa-all-20261214.md) 允许与拒绝通过，停止、撤回和详情仍有缺口。Windows 文件控制、旧邮箱补列通过。手机真机、E3 正式复验、OCE 终态订阅和远程二进制交付待验。人工 gate 的真实微信投递、Codex 逐路径原生隔离和微信附件自动转交仍待完成。
