# Liquid Glass 实施与验收（2026-12-10）

## 范围

- lihe `/home/lihe/atest/ra-dev`，dev / 3cd439d1，前端版本 v617；未提交、未升版、未发布、未切换服务。
- 与 Hub v2 共用开发树。保留 Hub 的只读节点、权限、路由、连接与会话管理改动；overview.js 仅调整主机选择器的标签与在线点。静态资源白名单仅增加指定本地模块。未修改 scripts/page-exports.json。

## 实现

- `app/vendor/liquid-glass-engine.mjs`：上游 bilalgursen/liquid-glass 固定提交 bd3f6213581817b8f376e4183882c1b5e5683b1c，保留 MIT 声明，将 engine.ts 与 dom-snapshot.ts 的核心转为原生 ES Module；141903 bytes，gzip 39262 bytes。SHA-256 97dac377974c0bf115940c1f74e4d1f3b60e07c3ce33e849e1c90baa09baae84。
- glass-gather.ts 作为按需采样调度参考，其独立全屏 WebGL2 上下文不引入；RA 使用共享 controller 和单一 renderer。
- `control-surfaces.js`：保留既有 CSS 滑块及 footer overlap，增加 Lens Segment / Glass Surface / Glass Button 注册、动态可见性预算（最多六个）、弹簧与按压回弹。背景快照在 composer 同尺寸、同主题连续更新时至少间隔 180ms；新尺寸/主题首帧例外。仅采样本地内容平面，原生元素保留交互。
- `glass-{tokens,controls,composer,fields}.css` 与 `css/overview.css`：双主题玻璃及无障碍 CSS 回退，透明顶栏、主机单槽选择器、8px 动作间距；不改变业务权限、正文结构或纯色背景。
- index.html、sw.js、server/http/static.mjs：同源模块预加载、SHELL 缓存及精确静态文件放行。无新增运行时 npm 依赖。

## 最终验证

证据：`_shots/liquid-glass-20261210/`。

- check-final.log: npm run check 全部通过（含语法、app shell、协议和架构）。
- regression-final.log / regression-final.status: 独立输出目录运行原全量离线回归逻辑，683 通过、0 失败、退出码 0；与当前 Hub 工作树合流验证。平台不适用用例仍按原 runner 行为跳过。
- control-surfaces-final.tap: 4/4。
- smoke-results-phone.json / smoke-results-wide.json: 390x844 和 1280x720，暗/浅主题，态势/会话，WebGL2/CSS fallback 共 16/16 场景断言通过，控制台错误 0，活跃表面最多 6；可用 WebGL 场景仅一个上下文，动效收敛后 450ms 内新增 GPU draw/RAF 均为 0。
- smoke-results-special.json: reduced motion、reduced transparency、动态偏好恢复、WEBGL_lose_context 4/4；故障降级后原生发送按钮可用。
- JPG 为上述独立 Chromium 页面夹具截图，使用实际 HTML/CSS/控制器及合成会话内容，不等同于真实 Hub 连接或实体 iPhone 端到端验收。最终手机矩阵 8 项断言通过，退出阶段发生临时 Chrome profile 清理竞争，已清理并修复测试夹具；横屏退出成功。
- 尚未验证实体 iOS Safari/PWA、真实长期流式输出负载及真实会话数据；方案约定的 references/ 概念图未实际存入仓库。180ms 节流由代码实现，尚无独立真实流量性能测量。未修改生产或 Hub 业务逻辑。

