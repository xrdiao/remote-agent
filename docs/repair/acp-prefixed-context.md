# ACP 会话上下文与窗口标题

Grok Build 和 Devin 的 PWA 会话保持规范的 ACP 会话 ID。原生读取入口校验并剥离各自的前缀，同时接受裸原生 ID。挂载、用量查询和轮次终态沿同一会话绑定返回上下文。Grok 终态会刷新短时缓存。

Grok CLI 的 usage 按轮和模型累计多次调用。会话的 turnModel 可记录 `default`，而历史消息标签没有逐调用的 token 数据与同轮绑定。上下文读数仍要求单次模型调用以及已知的模型上限。

前端 v609 同时识别 Grok Build 与旧 Cursor 的窗口标题后缀。

Grok 1.x 的平铺模型缓存和 agent-host 缓存可并存。按当前模型和模式寻找可用上限，避免较旧的缓存遮住平铺数据。文件面板仍用 `cursor` 桌面存储键查找工作区，窗口标题兼容 Grok Build 和 Cursor。
