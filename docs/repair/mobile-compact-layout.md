# 手机紧凑布局

## 2026-12-12 · 手机紧凑排版开发验证

- 以 v617 密度调整首页、聊天、Fusion，保留 v621 功能和主题。只变更 app 的 4 个文件，增量见 `_shots/compact-622/compact.patch`。与同树 Feedback 工作分开；发布时已将网页及缓存版本升至 v622。
- 390×844 中文样例中待办 158→86 px，输入区 196→152 px。128 项 UI 回归、71 个浏览器场景、三宽度操作验证通过。手机待办原整行按钮检查改为右侧至少 44px 热区检查，保留辅助文字。

## 2026-12-12 · v622 手机紧凑布局已发布至 Pages

- 正式 main 和 v622 标签为 `9c0d44d7`，只发布前端 13 个文件，未混入并行 Feedback 工作。固定手机入口 https://xrdiao.github.io/remote-agent/ 已发布 `4d087f19`，url.json 原样保留。公网抽取全部 117 项预缓存资源及三个 Service Worker 入口，逐字节与 v622 一致。静态检查通过，隔离回归修正测试环境后合计 731/0，3 跳过。
- 交接时 lihe 正在运行 OCE R06、R07 和另一条 Codex 任务。两台机器已启动一次性用户单元 `ra-cut-v622-on-idle.service`，lihe 空闲后切换，sysu 等 lihe 公网 v622 再在本机空闲时切换；旧目录变化时退出，验收失败回退。勿重复切换；读各自 ship.exit、ship.log、relay.log、pwa.log 与实际进程确定最终状态。lihe 目录 `_shots/rel622/`，sysu 目录 `/home/sysu/atest/ra-v622/`。固定 Hub 无改动。

正式制品 SHA-256 `3c717bc9bab7ae2ddc57b991d53a3cb56c6061764f419a5c52c5e027e0a1d50c`。公网回读见 `_shots/rel622/pages/results.json`。未在用户实体手机上验证。
