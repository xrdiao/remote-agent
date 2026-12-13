# Remote Agent 当前交接

## 2026-12-13 · Feedback 464ac486 收件箱等待与部署可见性

- `read_inbox(wait_ms)` 支持等待下一条授权消息，保留单独 ACK。目录登记、身份续期及单独 ACK 已补充说明。真正的 Work 新消息事件、空闲原生会话唤醒及原生会话自动注册仍待实现。
- `list_nodes` 随在线节点返回签名服务端 build 和 Hub build，打包时提供 release_commit。旧主机部署单元状态未改。删除空 `server/peer/`，Fusion 文件更名为 `hub-worker-tools.mjs`。运行源码指纹 `99030334d3f6`，候选未发布。见 [批次记录](docs/repair/feedback-464ac486.md)。

只记当前状态，目标 2–3 KB。结束的记录移到 `docs/history/`，专项细节放 `docs/repair/`，原始证据放 `_shots/`。截至 2026-12-13 的完整交接见 [HANDOFF-before-slim-20261213](docs/history/HANDOFF-before-slim-20261213.md)。

## 正式运行（2026-12-13 经 Hub 实测）

- main / tag `v624`（`45842df9`），见 [v624 正式发布](docs/repair/v624-live-release.md)。固定 Hub `https://ra-hub.xrdiao.stream/mcp`，版本 `1.0.0+sha256.7f4f01eefe83`。
- lihe：v624，control，Codex / Grok Build / Devin 就绪；Claude 未登录，AGY 启动器不可用。Feedback 维护节点，阈值 5 条或 24 小时。
- sysu：v624，control，OpenCode。
- rong：ra-core 运行 v624 运行包，control，Codex / OpenCode。systemd 单元描述仍写 v619，残留 v553–v557 切换单元。
- NUC：只读（`node_inbound_read_only`），Claude / AGY；版本未经 Hub 核实。
- Windows DXR：当前获授权的 Work 可见且在线，入站只读。v618 rollout 结果仍未确认。
- 微信：`ra-weixin-channel.service` 常驻，勿再启动第二个接收器。

## dev 候选（未发布、未切换、未 push）

- `6e4b2556` 支持对象与 OAuth 邮箱、原生唤醒、终态与 abandon、隔离合入和租约、决策门与健康升级。dev 工作树检查通过，回归 781、契约 169、Rust 21。见 [用法与验收](docs/repair/agent-orchestration.md)，原始回执在 `_shots/orca-1213/`。
- 其他工作线仍未提交。[72235207](docs/repair/feedback-72235207.md) 修复 Core 导入边界，[b8f01759](docs/repair/feedback-b8f01759.md) 修复目录与传输，[490afcfc](docs/repair/feedback-490afcfc.md) 修复过滤和配对，[147dd924](docs/repair/feedback-147dd924.md) 涉及传输和回调。另见 [微信与 PWA](docs/repair/weixin-pwa-audit-20261212.md)。

## 阻塞与边界

- 单独检出该提交仍缺 72235207 的三处导入修复。lihe、rong 的旧 UNKNOWN 只做隔离回放，线上未释放。人工 gate 已验证 PWA，微信未实投。无动态工具的邮箱受原生本机通信权限限制。
- Devin / Grok 审批认证、Claude 登录、AGY 启动、OpenCode API 426、E3 正式复验、OCE 终态订阅与远程二进制交付仍待处理。未实现 Codex 逐路径原生隔离及微信附件自动转交。
