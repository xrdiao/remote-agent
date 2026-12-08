import { claudeUi, claudeDriver, createClaudeTaskAdapter, claudeOverviewHooks, fusionClaude,
  authorizeClaudeQueueMcp, startClaudeQueue } from './index.mjs';
import { readClaudeQuota } from './quota.mjs';

export default definition => ({ driver: claudeDriver, overview: claudeOverviewHooks, implementation: claudeUi,
  discover: claudeUi.discoverClaude, task: createClaudeTaskAdapter(definition),
  fusionQuota: readClaudeQuota, fusion: { sdk: fusionClaude },
  lifecycle: { start: startClaudeQueue, authorizeQueue: authorizeClaudeQueueMcp, close: () => claudeDriver.runtime.close() } });
