// Generated from publicAgentCatalog in server/agents/definitions.mjs.
const publicAgentCatalog = [
  {
    "app": "cursor",
    "name": "Cursor",
    "role": "executor",
    "connection": true,
    "composer": {
      "queueOnBusy": true
    }
  },
  {
    "app": "devin",
    "name": "Devin",
    "role": "executor",
    "connection": true,
    "composer": {
      "actionProfile": "devinActions"
    },
    "queue": {
      "edit": "takeBack",
      "clear": true,
      "send": "immediate",
      "steer": false
    }
  },
  {
    "app": "codex",
    "name": "Codex",
    "role": "executor",
    "connection": true,
    "composer": {
      "nativeFollow": "codex"
    }
  },
  {
    "app": "opencode",
    "name": "OpenCode",
    "role": "executor",
    "connection": true,
    "service": true
  },
  {
    "app": "fusion",
    "name": "Fusion",
    "role": "orchestrator"
  },
  {
    "app": "claude",
    "name": "Claude Code",
    "role": "executor",
    "connection": true,
    "service": true,
    "onDemand": true,
    "composer": {
      "queueOnBusy": true,
      "append": "claudeCanAppend"
    }
  },
  {
    "app": "agy",
    "name": "Antigravity",
    "role": "executor",
    "connection": true,
    "service": true,
    "onDemand": true
  }
];
