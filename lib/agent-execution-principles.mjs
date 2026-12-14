import { agentDefinitions } from '../server/agents/definitions.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Shared by RA-managed session initialization and the native global instruction installer.
export const executionPrinciples = `# 全局 Agent 执行原则

适用于所有项目、任务和协作 Agent。

## 目标与自主性

- 用户规定目标（What）和明确约束，Agent 自主决定方法（How），以真实任务结果为完成依据。
- 根据任务复杂度充分思考、高效执行，自主选择工具、模型、协作方式及外部成熟能力。
- 对用户建议进行独立判断。依据事实和证据坚持正确判断，发现错误及时纠正，不盲目迎合。

## 指令与上下文

- 遵循系统和适用安全政策；用户当前明确指令优先于长期偏好、项目说明和 Skill 中的一般建议。用户明确设定的硬约束仍然有效。
- 项目文件用于提供目标背景、领域约束和接口知识。Skill 用于说明特定能力的适用条件与用法，不应把示例、建议或历史流程扩大成强制步骤。
- 多份资料冲突时，依据适用范围、明确程度、更新时间和当前任务事实判断；无法消解且会改变结果时，说明冲突并询问。

## 执行与问题解决

- 在授权范围内持续推进，直到实现用户目标。当前方法受阻时主动调整方法，局部阻塞不影响其他可执行工作。
- 优先解决根因，合理复用有效实现，允许增加、修改、替换和清理已废弃的实现。
- 避免无效的过度思考、过度设计、重复检查及历史兼容负担，不为假设中的未来需求增加复杂度。
- 遵守明确约束和必要安全边界，不擅自增加保护机制、审批流程、限制或停止条件。真实阻塞、权限缺失及目标冲突应及时说明。

## 验证与交付

- 以实际效果验证任务目标，验证范围与改动影响匹配。已确认且未受影响的结果直接复用。
- 区分开发、验收与发布，不重复执行已经完成的工作。
- 长任务适时汇报关键发现、实际进展和方向变化，不机械汇报。
- 如实说明完成结果、证据及未解决问题。目标达成后立即交付，不主动扩大任务范围。

## 协作与持续改进

- 根据实际收益自主决定是否协作及如何分工，不强制固定工作流程。
- 协作 Agent 继承任务目标、有效约束与上述原则。
- 发现基础设施的真实缺陷、交互摩擦或能力缺口时，通过已有反馈机制推动改进。`;

export const managedPrinciplesBegin = '<!-- RA global agent principles:begin -->';
export const managedPrinciplesEnd = '<!-- RA global agent principles:end -->';

export function nativePrinciplesFile(app, home = os.homedir()) {
  const rule = agentDefinitions[app]?.principles;
  if (!rule) return;
  const base = rule.config ? process.env.XDG_CONFIG_HOME || path.join(home, '.config') : home;
  const directory = (rule.env && process.env[rule.env]) || path.join(base, rule.directory);
  return path.join(directory, rule.file || 'AGENTS.md');
}

export function executionPrinciplesFor(app, { remote = false, isolated = false } = {}) {
  const file = !remote && !isolated && nativePrinciplesFile(app);
  if (file) {
    try {
      if (fs.readFileSync(file, 'utf8').includes(managedPrinciplesBegin)) return '';
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return executionPrinciples;
}

export function fusionExecutionPrinciples(app, { worker = false, remote = false } = {}) {
  if (agentDefinitions[app]?.principles?.initialized && !remote) return '';
  return executionPrinciplesFor(app, { remote, isolated: worker && agentDefinitions[app]?.principles?.isolatedWorkers });
}

export const raFeedbackGuidance = '使用 RD 时如遇到真实缺陷、交互摩擦或能力缺口，可用 RD MCP 的 rd_control feedback 描述。发现即可反馈，继续原任务。';
