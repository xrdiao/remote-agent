# 后端重构阶段 1，统一后台会话绑定

- Session 使用 `nativeTransport` 和统一的后台判定。Codex App Server 的绑定值为 `backend`，与现有 wire 地址保持一致。进入会话、路由选择、后台读取、焦点锁、订阅和断线接续共用该判定。绑定更换会废止旧观察，释放动作收到切换前的绑定。
- Codex 的命令串行、会话归属切换、后台轮次取消栅栏、设置窗口和空闲线程释放由 Codex 驱动处理。WebSocket 快速停止仍绕过待办队列，同时进入会话的归属校验。终端刷新继续走终端订阅。Devin 和 Grok ACP 随原生绑定释放清空会话视图。Codex 的后台文件路径及 RA Core 会话身份也由驱动提供。
- 本地 Codex 目录使用 App Server 的会话记录。打开 PWA 会话目录时，窗口原生元数据补齐实时运行情况和远程条目。App Server 正常时优先读现有窗口数据，减少弹出 Recent 菜单的次数。数据未就绪时保留普通会话目录的桌面回退。
- Codex Fusion 的本地主控与 Worker 统一走 App Server。已有本地工作台保留原生线程 ID，由 App Server 核对线程与项目。若旧创建记录缺少原生线程 ID，创建结果仍待核对。选到远程路径时，主控配置和 Worker 派发都会提示在目标机器的 Remote Agent 上运行 Fusion。移除了旧 Fusion 窗口提供方及其专用注入代码。普通 VS Code 同步和特殊设置读取继续走 CDP。
- 阶段提交以已跟踪完整驱动的 `repair/v566` 提交 `01ef2b46` 为父版本，存于独立本地分支。现有工作区同时应用本阶段源码差异，其原有未提交底座继续留在工作区。
- 运行时源码指纹（`scripts/source-fingerprint.mjs` 的 `diffSha256`）
  - 当前工作区 `900f65a7ab09746c09c3c3305f9464e7d37416cb41db4e341c35f32f608bcb63`
  - 独立提交候选 `3d3a24be44e830b2662281eee23aa4fd2fd8d36e40f232219984e020948d98fe`
- 离线全量回归在当前工作区通过 608 条，在独立提交候选通过 503 条，两处均无失败。`npm run check` 及六项检查和 `app-globals` 均通过。arch 的核对结果为 5 处专属分支、42 处入口直接导入、24 项动作计数均在基线内。
