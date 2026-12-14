# RallyDeck v626 正式部署

2026-12-14 北京时间 20:32，固定 Hub 复核 lihe、sysu、nuc、rong、win 全部在线，release_commit 均为 525ce46778326e38907c221f76388ae2472bc2bc。四台普通节点服务端指纹前缀 1ed46c4c9a7e，rong 使用无源码运行包，指纹为 6ee9b71e90ec。Linux 正式包 SHA-256 为 63fe2f882f013a18cbc03c7b34641f925543da9cfb3c52786d11c47e0c2b15a8。

标签回归 783 通过、0 失败，保留 4 项既有跳过。契约 169、Rust 27 通过。main 工作树缺少 Hub 原生模块，指定正式包的 Hub 模块及 Core 后契约复验通过。

lihe、sysu、NUC、rong 的服务切换均通过页面、配置与绑定核对。rong 两个空闲终端随重启关闭。sysu 固定 Hub 对照切换前后主体授权一致，公网 MCP initialize 指纹匹配。lihe 微信通道已重启并保持运行，未发消息测试。Windows 保留原自启任务，校验清单及原生模块，MCP 实测为新版本且绑定未变。旧 Fusion 窗口传输会话提示需新建后台工作台。切换证据在 lihe 的 _shots/rel626、各 Linux 目标 atest/rd-v626 及 Windows release-v626。试用包按独立定时流程发布。
