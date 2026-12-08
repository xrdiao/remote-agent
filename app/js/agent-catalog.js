// Generated from driver manifests by scripts/generate-agent-catalog.mjs.
const knownAgentCatalog = [
  {
    "app": "cursor",
    "name": "Cursor",
    "role": "executor",
    "connection": true,
    "composer": {
      "queueOnBusy": true
    },
    "chat": {
      "prefetchThinking": true,
      "reopenComposer": true
    },
    "menu": {
      "sharedRead": [
        "model",
        "effort"
      ],
      "hideMode": true
    },
    "context": {
      "windowScopedCache": true,
      "unprefixedNativeThreadId": true
    },
    "capabilities": {
      "model": true,
      "effort": true,
      "fast": true,
      "queue": true,
      "steer": true,
      "queueEdit": true,
      "questions": true,
      "approvals": true,
      "attachments": true,
      "fileReferences": false,
      "editor": true,
      "terminal": true,
      "settings": true,
      "usage": true,
      "fork": false,
      "extraActions": true
    }
  },
  {
    "app": "devin",
    "name": "Devin",
    "role": "executor",
    "connection": true,
    "composer": {
      "actionProfile": "devinActions",
      "countAttachmentPreviews": true
    },
    "queue": {
      "edit": "takeBack",
      "clear": true,
      "send": "immediate",
      "steer": false
    },
    "chat": {
      "nativeDetails": true,
      "queueDeliveryReceipt": true,
      "editReturnsDraft": true,
      "nativeTextQuestion": true,
      "thinkingIcon": true,
      "mediaDiff": true,
      "mathUserText": true,
      "inlineRunDetails": true
    },
    "menu": {
      "threadBoundFast": true,
      "fusionPicker": true,
      "confirmListedModel": true,
      "hideMode": true
    },
    "window": {
      "verifyInitialSession": true,
      "recoverEmpty": true
    },
    "capabilities": {
      "model": true,
      "effort": true,
      "fast": true,
      "queue": true,
      "steer": true,
      "queueEdit": true,
      "questions": true,
      "approvals": true,
      "attachments": true,
      "fileReferences": true,
      "editor": true,
      "terminal": true,
      "settings": true,
      "usage": true,
      "fork": false,
      "extraActions": true
    }
  },
  {
    "app": "codex",
    "name": "Codex",
    "role": "executor",
    "connection": true,
    "composer": {
      "nativeFollow": "codex",
      "nativeMentions": true,
      "nativeCommandSections": true,
      "rememberReceiptInput": true
    },
    "chat": {
      "nativeSendReceipts": true,
      "retryCapacity": true,
      "editUpdatesQueue": true,
      "markdown": true,
      "showExecutionRecords": true,
      "pagedHistory": true,
      "mergeHistoryIncrementally": true
    },
    "menu": {
      "threadBoundPermission": true,
      "standaloneFastMenu": true,
      "confirmListedModel": true
    },
    "window": {
      "editorVersionLabel": true,
      "extensionVersion": true
    },
    "capabilities": {
      "model": true,
      "effort": true,
      "fast": true,
      "queue": true,
      "steer": true,
      "queueEdit": true,
      "questions": true,
      "approvals": true,
      "attachments": true,
      "fileReferences": true,
      "editor": true,
      "terminal": true,
      "settings": true,
      "usage": true,
      "fork": true,
      "extraActions": false,
      "permissionReceipt": true
    }
  },
  {
    "app": "opencode",
    "name": "OpenCode",
    "role": "executor",
    "connection": true,
    "service": true,
    "capabilities": {
      "model": true,
      "effort": true,
      "fast": false,
      "queue": false,
      "steer": false,
      "queueEdit": false,
      "questions": true,
      "approvals": true,
      "attachments": true,
      "fileReferences": false,
      "editor": true,
      "terminal": true,
      "settings": false,
      "usage": true,
      "fork": false,
      "extraActions": false,
      "permissionReceipt": true
    }
  },
  {
    "app": "fusion",
    "name": "Fusion",
    "role": "orchestrator",
    "capabilities": {
      "model": false,
      "effort": false,
      "fast": false,
      "queue": false,
      "steer": false,
      "queueEdit": false,
      "questions": false,
      "approvals": false,
      "attachments": false,
      "fileReferences": false,
      "editor": false,
      "terminal": false,
      "settings": false,
      "usage": false,
      "fork": false,
      "extraActions": false
    }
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
      "append": "claudeCanAppend",
      "uuidRequestId": true
    },
    "chat": {
      "forkFromMessage": true
    },
    "capabilities": {
      "model": true,
      "effort": true,
      "fast": true,
      "queue": true,
      "steer": false,
      "queueEdit": true,
      "questions": true,
      "approvals": true,
      "attachments": true,
      "fileReferences": true,
      "editor": true,
      "terminal": true,
      "settings": false,
      "usage": true,
      "fork": false,
      "extraActions": false,
      "permissionReceipt": true,
      "goalPause": false,
      "goalResume": false
    }
  },
  {
    "app": "agy",
    "name": "Antigravity",
    "role": "executor",
    "connection": true,
    "service": true,
    "onDemand": true,
    "brand": "logo-agy.svg",
    "capabilities": {
      "model": true,
      "effort": true,
      "fast": false,
      "queue": true,
      "steer": false,
      "queueEdit": true,
      "questions": false,
      "approvals": true,
      "attachments": true,
      "fileReferences": true,
      "editor": false,
      "terminal": true,
      "settings": false,
      "usage": false,
      "fork": false,
      "extraActions": false,
      "permissionReceipt": true
    }
  }
];
const publicAgentCatalog = knownAgentCatalog.filter(row => row.role !== 'executor' || ["agy","claude","codex","cursor","devin","opencode"].includes(row.app));
