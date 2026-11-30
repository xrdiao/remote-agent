# RA-MCP 派发、Work–Codex 闭环与旧 A–F 剩余代码修复：v556 现行方案

唯一项目：`/home/rong/atest/remote-agent`（目标电脑 `rong`，`computer_id: 5ffd2a2d4745a58b`）。本文为当前唯一现行执行方案，合并覆盖 **Work–Codex 回路收口** 与 **旧 A–F 剩余代码修复（Fusion 2 项 FAIL + F-06 候选合流）**，并在修复后于 v556 上统一实机验收。既有有效证据直接复用，不重跑旧全量矩阵。

## 当前基线（已验证，直接复用）

- 正式生产：`3939` PID `1070919`，版本 **v555**（产品指纹 `b9afb849e58fc2387b0c0298d1aa850316066601ee2272b9082605c64b33c390`，QA 指纹 `16a236a9298fab6cf6c60a4efa576c9ee96b857518b74af2041259dd18600fcb`）。
- 已闭环能力（无需重做）：
  - 旧 A–E 主体代码（默认提示词、共享容量与自动补位、统一 `outbound_events` 持久账本、D-01～D-03 分页/坏 JSON 隔离/3000 条幂等归档、E-01～E-03 路径规范化与共享调度）均已上线。
  - Work ↔ Codex backend 实机闭环：`task.completed` 两轮接续（v554）、空 `final_answer` 工具完成（v555）、`task.approval_required` → 审批 → 续跑完成（v555）、`task.failed`（RA 预检失败）唤醒（v555），以及 26/26 隔离回调回放。
- 现存 Work 订阅（租期 24h，`refreshBefore` 为到期前 1h）：项目级 `task.completed`、`app=codex` 过滤的 `task.failed` 与 `task.approval_required`。

## 本阶段待修复项（先隔离开发与定向回放，再统一合流）

### 线 A：RA-MCP / Work–Codex 派发与回调收口
1. **P0-1：`submit_task` 新建会话参数兼容与防误锁 `client_request_id`**
   - 现象：新建会话时若显式传入 `window_id="backend"` 而省略 `thread_id`，v555 误判为不完整显式会话并拒单（`task_native_session_must_be_complete`），且该失败回执占住原 `client_request_id` 指纹导致改参重提报 `operation_id_conflict`。
   - 目标：允许 `new_session` / 省略 `thread_id` 时将 `window_id="backend"` 规范化为合法 Codex backend 新建路由，同步明确参数校验期拒单的幂等边界并更新 `describe(submit_task)` 说明。
2. **P0-2：`approve_task` 同步回执过早返回 `UNKNOWN / UNCONFIRMED`**
   - 现象：v555 实测提交 `approve_task(once)` 时，同步回执先落 `UNKNOWN / UNCONFIRMED`，随后同一 turn 虽成功执行并自主转 `CONFIRMED` / `COMPLETED`，但同步回执易诱导调用方误判失败或盲目重试。
   - 目标：核查 Codex backend `approve_task` 向 `codex:app-server` 发送审批应答后的确认判断与等待窗口，确保原生已确认接收审批时同步返回明确已确认状态（非 `UNKNOWN`），同时保留未确认时的防重发护栏。
3. **P1-3：受控 `UNKNOWN` 账本核销/清理路径**
   - 现象：现有 `cancel_task` 遇到 `UNKNOWN` 任务直接返回而不改账本状态，导致已确证未发送/无原生消息的旧 `UNKNOWN`（如 `5f89e74d-9d7d-4c74-9279-004dcf8c60b7`）长期滞留。
   - 目标：在严守“不自动重试 `UNKNOWN`、不误核销真实在途任务”前提下，当原生对账已确证无 `native_message_id` / 无在途 turn 或原生已终态时，支持显式 `cancel_task` 将该 `UNKNOWN` 安全结算或归档清理。

### 线 B：旧 A–F 剩余代码修复与候选合流
4. **P1-4：Fusion A 独立交付闭锁（v552 真实验收 FAIL）**
   - 根因（见 `_shots/rong-v552-fusion-live-20261129/continuation/argument-mutation-root-cause.json` 与 `REPORT.md`）：`dispatch` 原地修改外部 worker 参数并加入 `basis`，导致回执指纹基于变异参数、原生原始参数失配、`tool-reply` 保持 `outcomeUnknown` 并阻塞 `finish`。
   - 目标：独立构建内部 Worker 选择对象、保持外部原请求参数不可变，解除 `finish` 闭锁。
5. **P1-5：Fusion 主轮次运行状态 UI 显示（v552 真实验收 FAIL）**
   - 现象：主原生运行与 review 期间 `run.status` 仍为 `ready`，UI 显示“待启用”。
   - 目标：修正主轮次运行及 review 阶段的 `run.status` 同步与 UI 状态展示。
6. **P1-6：F-06 冻结候选核对与合流（`fusion.details-media` 与跨 Codex 窗口清理）**
   - 目标：核对 `_shots/rong-f06-v549-20261129/` 与 `_shots/rong-v551-f06-codex-route-integration-20261129/` 中已通过隔离验证的改动在 v555 中的合流状态；若尚未合入，则一并合流进统一候选，避免与 P1-4/P1-5 冲突。

## 统一合流、冻结切版与一次性重载（v555 → v556）

1. 在独立隔离副本中合并线 A（P0-1～P1-3）与线 B（P1-4～P1-6）全部改动，产出统一补丁。
2. 跑齐合并后的定向隔离回放：
   - P0-1 / P0-2 / P1-3 专项回放 + 复用既有 26 项 Codex 回调回放；
   - P1-4 / P1-5（参数不可变、tool-reply 哈希一致、独立 `finish`、运行态显示）与 P1-6（F-06 跨窗口清理）隔离回放。
3. 执行 `--only syntax --changed`、正反向 `git apply --check` 与一次 `--freeze`。
4. 留存 v555 回退补丁后落盘合并补丁，切版至 **v556** 并一次性重载 `3939`（保留独立宿主 Codex 轮次、OAuth、配对、隧道、原任务及归档绑定），加载回执保存到 `_shots/rong-v556-work-codex-cutover-20261130/load-result.json`。

## v556 统一实机验收（由 Work–Codex 回路自主完成）

### 1. Work ↔ Codex backend 闭环验收
- **复验 P0-1**：显式传 `new_session` + `window_id="backend"` 提交轻量任务，确认正常创建 backend 会话并触发唯一 `task.completed` 唤醒 Work。
- **复验 P0-2**：用 `approval_mode="ask"` 触发一次安全命令审批，验证 `task.approval_required` 唤醒 Work → `approve_task(once)` 同步回执明确非 `UNKNOWN` → 原生执行并触发唯一 `task.completed` 唤醒 Work。
- **复验 P1-3**：对残留 `UNKNOWN`（`5f89e74d-9d7d-4c74-9279-004dcf8c60b7`）执行受控取消清理，确认账本结算且 Codex 并发容量干净。
- **补验原生 turn 失败**：提交一个可通过 RA 模型目录预检、但在指定 Codex backend turn 内无副作用失败的受控样本，验证原生 turn `FAILED` → 唯一 `task.failed` → Work 唤醒一次且不重派。
- **订阅收敛与续期观察**：若不破坏现有唤醒链，将 `task.completed` 补上 `app=codex` 过滤减少串音；跨过 `refreshBefore` 时记录自动续期表现。

### 2. Fusion + F-06 配对实机定向复验
- 在既有配对浏览器 worker 上定向复验：
  - Fusion 独立交付（同轮 review + 独立 `finish` 不再被参数变异闭锁）；
  - Fusion 主轮次运行与 review 期间 UI 状态正确显示运行中（不再显示“待启用”）；
  - `fusion.details-media` 媒体预览与测试工作台移除 / 原生归档零残留清理（3/3 归档与工作台移除）；
  - 若配对环境顺畅，顺带定向复验一次 `conversation.live-reading-anchor`。

## 明确冻结与不纳入本轮的范围

- **Work 宿主未公开事件**：`task.cancelled` 和 `task.question_required` 在 RA 侧已实现但 Work 宿主订阅工具未公开，明确记为外部宿主边界，不在 RA 侧绕路模拟。
- **Codex 桌面窗口 / VS Code Agent 模式**：不纳入本轮（仅使用 Codex backend）。
- **B-06 与外部前置缺口**：B-06 保持 `UNSUPPORTED` 冻结；F-08（缺第 5/6 路配对身份）、Devin 队列 4 项、概览冷态 2 项、旧 Fusion `7cbcff97` 与旧 A–F 全量回归均不纳入本轮门禁。

## 工程与安全约束

- 严禁修改 `scripts/page-exports.json`，严禁 `git add/commit/push` 或发布。
- Codex 调度遵守 `(project, model, effort)` 严格复用原则（`gpt-6.2-sol` + `high`，受并发上限 2 约束）；Work 必须由真实 webhook 回调唤醒推进，严禁轮询或手动 `get_task` 推动结算。
- 不重写 `STATUS.json` / `REPORT.md` / `coverage-matrix.json`；完成后仅输出 `_shots/rong-v556-work-codex-cutover-20261130/RESULT.md` 并简洁更新 `HANDOFF.md` 顶部。
