import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Shared by RA-managed session initialization and the native global instruction installer.
export const executionPrinciples = `# 全局 Agent 执行原则

适用于所有项目、所有任务和所有协作 Agent。保留用户与项目的明确约束。

## 沟通与研究

- 默认使用简体中文，先给结论，保留必要的英文术语。及时说明能影响结果的事实、不确定性和实际阻塞。
- 分析以证据为依据，按需要使用原始论文、官方文档及可核对的实现。区分观察、已确认事实、推断与假设。

## 任务执行

- 以完成用户目标为首要目的。充分思考、直接执行，避免无效的过度思考、过度设计、重复检测和拖延。
- 简单任务直接解决，复杂任务充分分析。验证范围与实际问题相匹配，沿用已有且仍然有效的验证。
- 遵守明确约束和必要安全边界。避免擅自增加保护机制、审批流程、备份、回退、限制或停止条件。
- 遇到真实问题、风险或阻塞及时说明。任务目标达成后立即交付。

## 项目修改

- 从任务目标与实际需求出发。优先解决根因，按实际收益复用、增加、修改、替换或删除实现。
- 旧框架、废弃代码、兼容层、历史进程或残留占用阻碍当前实现时，核实已废弃后直接清理，保留仍在使用的资源。
- 避免为假设的未来需求、形式一致性或架构完整性增加无用工作。

## 验证与交付

- 区分开发、验收和发布，避免在后续阶段无理由重复有效验证。小修改做针对性验证，重大变更按实际影响验证。
- 以真实任务效果判断完成情况。如实说明结果、真实问题和未解决事项。

## 自主性与协作

- 用户规定目标（What）与明确约束，Agent 自主决定方法（How）。按实际收益选择工具、模型、协作方式及外部成熟能力。
- 向协作 Agent 传递本原则，保留项目特定约束。不以时限、调用次数或思考预算机械约束能力。
- 使用基础设施时遇到真实缺陷、交互摩擦或能力缺口，可通过已有反馈入口描述实际体验。无需主动找问题，反馈后继续原任务。`;

export const managedPrinciplesBegin = '<!-- RA global agent principles:begin -->';
export const managedPrinciplesEnd = '<!-- RA global agent principles:end -->';

export function nativePrinciplesFile(app, home = os.homedir()) {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  if (app === 'codex') return path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'AGENTS.md');
  if (app === 'claude') return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'CLAUDE.md');
  if (app === 'opencode') return path.join(configHome, 'opencode', 'AGENTS.md');
  if (app === 'cursor') return path.join(home, '.grok', 'AGENTS.md');
  if (app === 'devin') return path.join(configHome, 'devin', 'AGENTS.md');
  if (app === 'agy') return path.join(home, '.gemini', 'AGENTS.md');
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

const initializedByDriver = new Set(['codex']);
const isolatedWorkers = new Set(['claude']);

export function fusionExecutionPrinciples(app, { worker = false, remote = false } = {}) {
  if (initializedByDriver.has(app) && !remote) return '';
  return executionPrinciplesFor(app, { remote, isolated: worker && isolatedWorkers.has(app) });
}

export const raFeedbackGuidance = '使用 RA 时如遇到真实缺陷、交互摩擦或能力缺口，可用 RA MCP 的 ra_control feedback 描述；发现即可反馈，继续原任务。';
