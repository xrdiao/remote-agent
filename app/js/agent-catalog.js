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
    "queue": {
      "restoreDraftAfterSend": true,
      "steerOnSend": true
    },
    "chat": {
      "prefetchThinking": true,
      "reopenComposer": true,
      "pruneEmptyToolDetails": true,
      "nativeQuestionReceipt": true,
      "readOnlyQuestions": true,
      "branchHistoryOrder": 1
    },
    "menu": {
      "sharedRead": [
        "model",
        "effort"
      ],
      "hideMode": true,
      "modeWhenToolbarHidden": true,
      "autoCloseEffort": true
    },
    "window": {
      "desktopEditorFallback": true,
      "preferredDesktop": true
    },
    "context": {
      "windowScopedCache": true,
      "unprefixedNativeThreadId": true
    },
    "icons": {
      "dark": "logo-cursor-dark.svg",
      "light": "logo-cursor-light.svg"
    },
    "assets": [
      "logo-cursor-dark.svg",
      "logo-cursor-light.svg"
    ],
    "versionedIcons": false,
    "translations": {
      "en": {
        "Cursor 当前只有一个原生会话，清空不能代替删除或归档": "Cursor has only one native conversation here. Clearing it is not deletion or archiving.",
        "没有找到 Agent 列表。请在电脑上打开 Cursor 的 Agents 窗口。": "No agent list found. Open Cursor's Agents window on the computer.",
        "直接看电脑上的 Cursor": "Look at Cursor on the computer",
        "Cursor 设置": "Cursor settings",
        "切换 Cursor 窗口": "Switch Cursor window",
        "「Agents」是 Cursor 专门跑 Agent 的窗口；其他是普通编辑器窗口（IDE 模式），SSH 远程窗口也在这里。": "\"Agents\" is Cursor's dedicated Agent window; the others are regular editor windows (IDE mode), including SSH remotes.",
        "这个 Cursor 版本没有 MAX Mode 开关": "This Cursor version has no MAX Mode toggle",
        "没有找到 Cursor 窗口，确认 Cursor 是以 --remote-debugging-port=9222 启动的": "No Cursor window found; make sure Cursor was started with --remote-debugging-port=9222",
        "连不上 Cursor：Cursor 没有用 start-cursor.sh 启动（调试端口未开启）": "Cannot reach Cursor: it was not started with start-cursor.sh (debug port is off)"
      },
      "patterns": []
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
      "countAttachmentPreviews": true,
      "localReferenceFallback": true,
      "scopeCancellation": true,
      "resyncOnInput": true,
      "convertWebpAttachments": true
    },
    "queue": {
      "edit": "takeBack",
      "clear": true,
      "send": "immediate",
      "steer": false,
      "refreshAfterMutation": true,
      "matchEchoByText": true,
      "scopedDetails": true,
      "confirmActiveTurn": true
    },
    "chat": {
      "nativeDetails": true,
      "queueDeliveryReceipt": true,
      "editReturnsDraft": true,
      "nativeTextQuestion": true,
      "thinkingIcon": true,
      "mediaDiff": true,
      "mathUserText": true,
      "inlineRunDetails": true,
      "commandOutputDetails": true,
      "maintainBottomFollow": true,
      "locateRevertEditor": true,
      "showNativeEditCard": true,
      "branchHistoryOrder": 0
    },
    "menu": {
      "threadBoundFast": true,
      "fusionPicker": true,
      "confirmListedModel": true,
      "hideMode": true,
      "modeAsPermission": true
    },
    "window": {
      "verifyInitialSession": true,
      "recoverEmpty": true,
      "desktopEditorFallback": true,
      "conversationTitle": "Devin agent",
      "legacyTabPrefix": true,
      "notificationReplies": true,
      "bodyClass": "devin"
    },
    "icons": {
      "dark": "logo-devin-dark.svg",
      "light": "logo-devin-light.svg"
    },
    "assets": [
      "logo-devin-dark.svg",
      "logo-devin-light.svg"
    ],
    "versionedIcons": false,
    "translations": {
      "en": {
        "Devin 未提供该会话的后台删除能力": "Devin does not provide background deletion for this conversation",
        "告诉 Devin 下一步…": "Tell Devin what to do next…",
        "电脑端 Devin 界面": "Desktop Devin interface",
        "Devin 设置": "Devin settings",
        "发给 Devin…": "Message Devin…",
        "Devin 在问你": "Devin is asking you",
        "没找到这个标签的关闭按钮（可能 Devin 版本不同）": "Close button for this tab not found (your Devin version may differ)",
        "没有关掉，Devin 可能在等你确认，请到电脑上看一下": "Not closed; Devin may be waiting for confirmation, check the computer",
        "Devin 会切换工作区并重新载入这个文件夹，需要几秒钟，正在运行的任务可能被打断。": "Devin will switch workspace and reload this folder, which takes a few seconds; running tasks may be interrupted.",
        "正在切换工作区，Devin 会重新载入文件夹…": "Switching workspace; Devin is reloading the folder…",
        "没有停下来：电脑上的输入框里还有没发出的文字，Devin 没有停止按钮。清空输入框，或在电脑上按 Ctrl+Alt+C": "It did not stop: the prompt on the computer holds unsent text, so Devin has no stop button. Clear the prompt or press Ctrl+Alt+C on the computer",
        "清空 Devin 的排队消息？": "Clear Devin's queued messages?",
        "没找到清空排队消息的按钮（可能 Devin 版本不同）": "Clear button not found (your Devin version may differ)",
        "没找到会话搜索按钮（可能 Devin 版本不同）": "Session search button not found (your Devin version may differ)",
        "没找到回退按钮（可能 Devin 版本不同）": "Revert button not found (your Devin version may differ)",
        "没找到回退确认按钮（可能 Devin 版本不同）": "Revert confirm button not found (your Devin version may differ)",
        "没找到排队消息的操作按钮（可能 Devin 版本不同）": "Could not find the queue buttons (your Devin version may differ)"
      },
      "patterns": [
        [
          "^Devin 在问你（(\\d+)\\/(\\d+)）$",
          "Devin is asking you ($1/$2)"
        ],
        [
          "^把 Devin 的工作目录换成「(.+)」？$",
          "Change Devin's working directory to \"$1\"?"
        ]
      ]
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
      "rememberReceiptInput": true,
      "localReferenceFallback": true,
      "nativeMentionContext": true,
      "nativeCommandPicker": true,
      "bindActiveTurn": true
    },
    "queue": {
      "serverDraftAfterEdit": true
    },
    "chat": {
      "nativeSendReceipts": true,
      "retryCapacity": true,
      "editUpdatesQueue": true,
      "markdown": true,
      "showExecutionRecords": true,
      "pagedHistory": true,
      "mergeHistoryIncrementally": true,
      "nativeFileChangePanel": true,
      "explainMissingDiffCounts": true,
      "lazyToolDetails": true,
      "mergeStreamSnapshots": true,
      "blockStaleMenus": true,
      "nativeToolbar": true,
      "keepNativeOrder": true,
      "showNativeEditCard": true,
      "passiveImagePreview": true,
      "branchHistoryOrder": 2,
      "statementSourceFallback": true
    },
    "menu": {
      "threadBoundPermission": true,
      "standaloneFastMenu": true,
      "confirmListedModel": true,
      "confirmFullAccess": true,
      "modelUsesNativeId": true,
      "perAccountQuota": true,
      "permissionWithoutActiveTurn": true,
      "autoRetry": true,
      "instructionSettings": true,
      "showInlineSettings": true,
      "refreshPermissionAndFast": true,
      "inlineSettingsNavigation": true,
      "inlineFastChoice": true
    },
    "usage": {
      "showCacheRate": true,
      "deriveTokenIntervals": true
    },
    "window": {
      "editorVersionLabel": true,
      "extensionVersion": true,
      "resumeThreadSocket": true,
      "legacyThreadActions": true,
      "compositeThreadKey": true,
      "desktopEditorFallback": true,
      "defaultFusionController": true,
      "legacyReview": true
    },
    "icons": {
      "dark": "logo-codex-dark.svg",
      "light": "logo-codex-light.svg"
    },
    "assets": [
      "logo-codex-dark.svg",
      "logo-codex-light.svg"
    ],
    "versionedIcons": false,
    "translations": {
      "en": {
        "Codex 扩展版本": "Codex extension version",
        "Codex 需要 VS Code 和 Codex 扩展；调试端口未开启不代表没有安装。": "Codex requires VS Code and its Codex extension. A closed debug port does not mean it is uninstalled.",
        "请在电脑端安装对应应用；Codex 需先安装 VS Code，再安装 Codex 扩展并登录。": "Install the app on your computer. For Codex, install VS Code and the Codex extension, then sign in.",
        "已找到 VS Code，Codex 扩展待确认": "VS Code found; Codex extension unconfirmed",
        "没找到 Codex 的额度查询": "Codex usage query was not found",
        "发给 Codex…": "Message Codex…",
        "Cursor、Devin 和 Codex 都在这里。点一个就切到那个程序。": "Cursor, Devin, and Codex are all listed. Tap one to switch to that app."
      },
      "patterns": []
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
    "chat": {
      "lazyToolDetails": true,
      "structuredQuestionFallback": true
    },
    "window": {
      "manualServerEndpoint": true
    },
    "icons": {
      "dark": "logo-opencode-dark.svg",
      "light": "logo-opencode-light.svg"
    },
    "assets": [
      "logo-opencode-dark.svg",
      "logo-opencode-light.svg",
      "logo-opencode.svg"
    ],
    "versionedIcons": false,
    "translations": {
      "en": {
        "请在电脑运行 scripts/start-opencode.sh": "Run scripts/start-opencode.sh on the computer"
      },
      "patterns": []
    },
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
      "uuidRequestId": true,
      "localReferenceFallback": true,
      "refreshAfterRestore": true,
      "serviceFileReferenceFallback": true
    },
    "queue": {
      "localQueueFallback": true
    },
    "chat": {
      "forkFromMessage": true,
      "openForkedThread": true,
      "lazyToolDetails": true,
      "appendNotices": true
    },
    "menu": {
      "standalonePermission": true,
      "modelUsesNativeId": true,
      "goal": true
    },
    "icons": {
      "dark": "logo-claude-dark.svg",
      "light": "logo-claude-light.svg"
    },
    "assets": [
      "logo-claude-dark.svg",
      "logo-claude-light.svg"
    ],
    "versionedIcons": false,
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
    "context": {
      "cachePerTransportProject": true,
      "orderingTransports": {
        "desktop": "agy:desktop",
        "default": "agy:acp"
      }
    },
    "brand": "logo-agy.svg",
    "icons": {
      "dark": "logo-agy.svg",
      "light": "logo-agy.svg"
    },
    "assets": [
      "logo-agy.svg"
    ],
    "versionedIcons": true,
    "translations": {
      "en": {
        "请在电脑上安装 Antigravity CLI": "Install Antigravity CLI on the computer",
        "请在电脑上安装 Antigravity 桌面应用": "Install the Antigravity desktop app on the computer",
        "请在电脑上登录 Antigravity CLI": "Sign in to Antigravity CLI on the computer",
        "请在电脑上登录 Antigravity 桌面应用": "Sign in to the Antigravity desktop app on the computer",
        "请在 Antigravity 桌面应用中添加本地项目": "Add a local project in the Antigravity desktop app",
        "找不到可执行的 Antigravity CLI 包装器": "Antigravity CLI wrapper is missing or not executable",
        "请选择受保护的 Antigravity CLI 包装器": "Select the protected Antigravity CLI wrapper",
        "Antigravity CLI 启动目标必须是可执行包装脚本": "Antigravity CLI requires an executable wrapper script",
        "Antigravity CLI 的 ACP 握手失败": "Antigravity CLI ACP handshake failed",
        "当前 Antigravity CLI 的 ACP 版本不受支持": "This Antigravity CLI ACP version is unsupported",
        "Antigravity CLI 尚未登录，请在本机通过包装器登录": "Sign in to Antigravity CLI locally through its wrapper",
        "Antigravity CLI 的 ACP 连接已退出": "The Antigravity CLI ACP connection closed",
        "该 Antigravity 会话不存在或项目已变更": "The Antigravity session is missing or its project changed",
        "Antigravity CLI 当前不支持该操作": "This action is unavailable in Antigravity CLI",
        "图片或项目文件无法作为 Antigravity 附件读取": "Could not read the Antigravity image or project attachment",
        "Antigravity 原生发送回执待确认": "Waiting for the native Antigravity send receipt"
      },
      "patterns": []
    },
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
