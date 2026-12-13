# Remote Agent 当前交接

## 正式运行（2026-12-14，北京时间）

- 正式源码标签为 v625（2c41f46e）。lihe Relay、sysu Relay、sysu 固定 Hub 和 lihe 微信持久通道已切换。Hub 服务端指纹为 b1856280d7f3。五台已授权节点在线。发布与分支证据见 [v625 验收](docs/repair/v625-live-release.md)。
- lihe 有 Codex、Cursor/Grok、Devin 底座；sysu 有 OpenCode。NUC、Windows 仍是当前主体只读。rong、NUC、Windows 沿用各自原运行版。lihe 为 Feedback 维护节点，阈值 5 条或 24 小时。
- GitHub Pages 仍为 v624。v625 候选保留远端最新 url.json，见 _shots/rel625/pages/revision。lihe 的 GitHub 凭据读取和推送预检超时。

## 已并入 v625

- Core 邮箱、原生唤醒、派发恢复、决策门、健康升级、隔离合入和权限回执。整合了 PWA 首轮审批及会话恢复、微信通道路由、签名传输和 Feedback 各修复。见 [编排验收](docs/repair/agent-orchestration.md)、[微信和 PWA 核验](docs/repair/weixin-pwa-audit-20261212.md) 与 [Feedback 目录](docs/README.md)。
- 回归 782、契约 169、Rust 21，静态和差分检查通过。配对浏览器对 v625 资源完成签名与缓存核验。旧 v624 现场记录见 [v624 发布](docs/repair/v624-live-release.md)。

## 待复验

- 普通 Mailbox 的 Work 新消息事件与空闲原生会话唤醒仍待实现，和受派发身份的 Core 邮箱能力分别记录。
- Devin / Grok 原生审批认证、Claude 登录、AGY 启动、OpenCode API 426、E3 正式复验、OCE 终态订阅和远程二进制交付的旧限制继续保留。人工 gate 的真实微信投递、Codex 逐路径原生隔离和微信附件自动转交仍待完成。
