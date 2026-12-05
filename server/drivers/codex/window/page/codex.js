  const codexButton = label => [...doc.querySelectorAll('button')].find(e => vis(e) && nativeLabel(e.getAttribute('aria-label'), label))
    || [...doc.querySelectorAll('button')].find(e => vis(e) && nativeLabel(e.getAttribute('aria-label'), label, true));
  const codexRecentState = () => {
    const button = codexButton('Recent chats');
    return button ? { button, menu: codexFiberProps(button, 30).find(p => p.triggerRef?.current?.contains(button) && typeof p.onOpenChange === 'function') } : null;
  };
  const codexRecentMenu = () => {
    const state = codexRecentState();
    const menu = state && doc.getElementById(state.menu.contentId);
    return menu && vis(menu) ? menu : null;
  };
  const codexPoint = el => {
    const c = center(el);
    const frame = document.getElementById('active-frame');
    if (!frame || el.ownerDocument === document) return c;
    const o = frame.getBoundingClientRect();
    return { x: c.x + o.x, y: c.y + o.y };
  };
  const codexRecentPoint = (open = null) => {
    const state = codexRecentState();
    if (!state) return null;
    const { button: b, menu } = state;
    const expanded = menu.open;
    // Recent chats uses its own popover state; archive toasts can cover its trigger.
    if (open !== null && open !== expanded) {
      menu.onOpenChange(open);
    }
    return { ...codexPoint(b), open: expanded };
  };
  const codexNewPoint = () => { const b = codexButton('New chat'); return b ? codexPoint(b) : null; };
  const codexNeedsLogin = () => [...doc.querySelectorAll('button')].some(b => vis(b) && /^(Sign in with ChatGPT|Use API Key|Use device code)$/.test(b.textContent.trim()));
  const codexAccountPoint = () => {
    const buttons = [...doc.querySelectorAll('button')].filter(e => {
      const r = e.getBoundingClientRect();
      if (r.width < 8 || r.height < 8 || r.y < 0 || r.y > 70) return false;
      if ((e.getAttribute('aria-label') || '') || (e.innerText || '').trim()) return false;
      return (e.getAttribute('aria-haspopup') || e.parentElement?.getAttribute('aria-haspopup')) === 'menu';
    });
    return buttons[0] ? codexPoint(buttons[0]) : null;
  };
  const codexMenuPoint = label => {
    const el = [...doc.querySelectorAll('button, [role=menuitem], a')].find(e => {
      const r = e.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.bottom < 0) return false;
      const text = ((e.getAttribute('aria-label') || e.innerText || '').replace(/\s+/g, ' ').trim());
      return nativeLabel(text, label, true);
    });
    return el ? codexPoint(el) : null;
  };
  const scrollCodexHistory = restore => {
    const first = [...doc.querySelectorAll('[data-turn-key]')].find(vis);
    let el = first;
    while (el && el !== doc.body) {
      if (/auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight) {
        if (typeof restore === 'number') { el.scrollTop = restore; return null; }
        const scrollTop = el.scrollTop;
        if (restore === false) return { ...codexPoint(el), scrollTop };
        if (restore === 'latest') {
          const rows = [...doc.querySelectorAll('[data-turn-key]')];
          if (rows.some(row => codexFiberProps(row, 16).some(p => p.entry?.isLatestTurn))) return null;
          el.scrollTop = getComputedStyle(el).flexDirection === 'column-reverse' ? 0 : el.scrollHeight;
          return { scrollTop, thread: codexThread() };
        }
        first.scrollIntoView({ block: 'start' });
        return { ...codexPoint(el), scrollTop };
      }
      el = el.parentElement;
    }
    return null;
  };
  const codexViewState = (waitSubmission = false) => waitSubmission
    ? Promise.all([...(window.__remoteAgentCodexSubmissions || [])]).then(() => codexViewState())
    : { thread: codexThread(), turns: [...doc.querySelectorAll('[data-turn-key]')].filter(vis).length };
  // In-page waits: resolve as soon as the condition holds instead of round-trip polling.
  const codexWaitThread = (id, ms = 1800, read = codexThread) => new Promise(resolve => {
    const t0 = Date.now();
    const tick = () => {
      if (read() === id) return resolve(true);
      if (Date.now() - t0 >= ms) return resolve(false);
      setTimeout(tick, 30);
    };
    tick();
  });
  const codexWaitTurns = (ms = 1200) => new Promise(resolve => {
    const t0 = Date.now();
    const tick = () => {
      if ([...doc.querySelectorAll('[data-turn-key]')].some(vis)) return resolve(true);
      if (Date.now() - t0 >= ms) return resolve(false);
      setTimeout(tick, 30);
    };
    tick();
  });
  const codexImagePreview = () => [...doc.querySelectorAll('img[class*="ZoomableImage"]')].some(vis);
  const codexFibers = (el, depth = Infinity) => {
    while (el && !Object.keys(el).some(k => k.startsWith('__reactFiber'))) el = el.parentElement;
    const key = el && Object.keys(el).find(k => k.startsWith('__reactFiber'));
    let fiber = key ? el[key] : null;
    const fibers = [];
    for (let i = 0; i < depth && fiber; i++) {
      fibers.push(fiber);
      fiber = fiber.return;
    }
    return fibers;
  };
  const codexFiberProps = (el, depth = 16) => codexFibers(el, depth).map(fiber => fiber.memoizedProps).filter(props => props && typeof props === 'object');
  const codexForkProps = (root, entry = null) => {
    const button = root?.querySelector('button[aria-label="More actions"]');
    const action = button && codexFiberProps(button, 30).find(p => typeof p.onFork === 'function' && typeof p.forkLabel === 'string');
    if (action) return !action.forkDisabled && !action.isForking ? action : null;
    entry ||= root && codexFiberProps(root, 40).find(p => p.entry)?.entry;
    const thread = codexThread();
    if (!entry?.turnId || entry.conversationId !== thread) return null;
    const provider = [...doc.querySelectorAll('[data-turn-key]')].flatMap(el => codexFiberProps(el, 40))
      .find(p => p.entry?.conversationId === thread && !p.entry.isReadOnly && typeof p.entry.onForkTurnMessage === 'function')?.entry;
    return provider ? { forkLabel: 'Fork chat from here', onFork: () => provider.onForkTurnMessage(entry.turnId) } : null;
  };
  const forkCodexTurn = async item => {
    const panel = findPanel();
    const entry = codexHistoryState().entries.find(entry => entry.turnKey === item);
    const props = codexForkProps(panel && itemByKey(panel, item), entry);
    if (!props) return false;
    await props.onFork();
    return true;
  };
  // Recent-chat rows carry the conversation id on the React node, not on a stable attribute.
  const codexChatRows = (readOnly = false) => {
    const menu = codexRecentMenu();
    const seen = new Set();
    const rows = [];
    const recent = codexQueryClient()?.getQueryData(['recent-conversations-meta', 'updated_at', '[]', 'live']) || [];
    if (readOnly) return recent.map(thread => ({ id: thread.conversationId, title: thread.title || '', titleNative: true, titleAt: codexQueryClient().getQueryState(['recent-conversations-meta', 'updated_at', '[]', 'live'])?.dataUpdatedAt || 0, workspace: thread.cwd || '', host: thread.hostId === 'local' ? '' : thread.hostId || '', lastUsed: thread.updatedAt || 0 }));
    if (!menu) return [];
    const usedAt = new Map(recent.map(thread => [thread.conversationId, thread.updatedAt]));
    const metadata = new Map(recent.map(thread => [thread.conversationId, thread]));
    for (const el of menu.querySelectorAll('[role=button]')) {
      let id = '', title = '', current = false, workspace = '', running = false;
      for (const p of codexFiberProps(el)) {
        if (p.conversationId) id = String(p.conversationId);
        else if (typeof p.href === 'string' && p.href.startsWith('/local/')) id = p.href.split('/').pop();
        if (typeof p.title === 'string' && p.title) title = p.title;
        if (p.isActive === true) current = true;
        if (typeof p.envTooltip === 'string') workspace = p.envTooltip;
        if (p.isRunning === true || p.running === true) running = true;
      }
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
      if (/in progress/i.test(text)) running = true;
      const meta = metadata.get(id);
      rows.push({ id, title: (title || text).split('\n')[0].slice(0, 80), titleNative: true, titleAt: Date.now(), current, workspace: meta?.cwd || workspace, host: meta?.hostId && meta.hostId !== 'local' ? meta.hostId : '', running, lastUsed: usedAt.get(id) || 0 });
    }
    return rows;
  };
  const codexChatPoint = id => {
    const menu = codexRecentMenu();
    if (!menu) return null;
    for (const el of menu.querySelectorAll('[role=button]')) {
      const hit = codexFiberProps(el).some(p => p.conversationId === id || (typeof p.href === 'string' && p.href.endsWith('/' + id)));
      if (hit) { el.scrollIntoView({ block: 'nearest' }); return codexPoint(el); }
    }
    return null;
  };
  // Each recent-chat row has its own Archive chat button. Delete chat is used only when that row actually shows it.
  const codexArchiveRow = id => {
    const menu = codexRecentMenu();
    return menu && [...menu.querySelectorAll('[role=button]')].find(el => codexFiberProps(el).some(p => p.conversationId === id || (typeof p.href === 'string' && p.href.endsWith('/' + id))));
  };
  const codexArchiveTarget = (id, requiredAction = '') => {
    const el = codexArchiveRow(id);
    if (!el) return null;
    const buttons = [...el.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0);
    const labels = buttons.map(b => b.getAttribute('aria-label') || '');
    const action = requiredAction || (labels.includes('Delete chat') ? 'Delete chat' : labels.includes('Archive chat') ? 'Archive chat' : '');
    const btn = buttons.find(b => (b.getAttribute('aria-label') || '') === action);
    if (!btn) return { action: '' };
    el.scrollIntoView({ block: 'nearest' });
    return { action, ...codexPoint(btn) };
  };
  const codexArchiveConfirm = id => {
    const dialog = [...doc.querySelectorAll('[role=dialog]')].find(e => vis(e) && e.getBoundingClientRect().height > 20);
    const scope = dialog || codexArchiveRow(id);
    if (!scope) return null;
    const buttons = [...scope.querySelectorAll('button')].filter(b => vis(b) && !b.disabled);
    const btn = buttons.find(b => dialog
      ? b.hasAttribute('data-archive-confirm-button') || /^(Archive chat|Delete chat|Archive|Delete|Stop and archive|Archive and remove)$/i.test((b.innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim())
      : /^Confirm$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
    if (!btn) return null;
    return { label: (btn.innerText || btn.getAttribute('aria-label') || '').trim(), ...codexPoint(btn) };
  };
  const codexArchiveDone = (id, action) => {
    if (codexChatRows(true).some(row => row.id === id)) return false;
    if (action === 'Delete chat') return true;
    for (const scope of codexHistoryScopes()) for (const bindings of scope.familyBindings.values()) for (const binding of bindings.values()) {
      const manager = typeof binding.value?.get === 'function' ? binding.value.get() : null;
      if (typeof manager?.isConversationArchiving === 'function' && manager.isConversationSuppressedAfterArchive(id)) return !manager.isConversationArchiving(id);
    }
    return false;
  };

  const codexPromptEl = () => composerTarget(doc);
  const codexComposerThread = props => props.find(p => typeof p.conversationId === 'string')?.conversationId;
  const codexComposerProps = (editor, expectedThread) => {
    if (!editor) return null;
    const props = codexFiberProps(editor, Infinity);
    const thread = codexComposerThread(props);
    if (expectedThread === undefined || thread === expectedThread) return props;
    // An empty new-chat composer may not have a conversation ID yet.
    if (expectedThread === '' && thread === undefined && composerInputs(doc).length === 1 && !codexAnnotationThread()) return props;
    return null;
  };
  const codexPromptText = expectedThread => {
    const editor = codexPromptEl();
    const controller = codexComposerProps(editor, expectedThread)?.find(props => props.composerController)?.composerController;
    return controller && typeof controller.getPlainText === 'function' ? controller.getPlainText() : null;
  };
  const codexPromptPayload = () => {
    const ed = codexPromptEl();
    const controller = ed && codexFiberProps(ed, Infinity).find(p => p.composerController)?.composerController;
    return controller ? controller.getText() : null;
  };
  const codexSelectPrompt = () => {
    const ed = codexPromptEl();
    if (!ed) return false;
    ed.focus();
    const sel = ed.ownerDocument.getSelection();
    const range = ed.ownerDocument.createRange();
    range.selectNodeContents(ed);
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  };
  const codexPromptPoint = () => {
    const ed = codexPromptEl();
    if (!ed || !vis(ed)) return null;
    const r = ed.getBoundingClientRect();
    return codexPoint(ed);
  };
  const codexClearDraftAttachments = expectedThread => {
    const props = codexComposerProps(codexPromptEl(), expectedThread)?.find(props => typeof props.clearDraftAttachments === 'function');
    if (!props) return false;
    props.clearDraftAttachments();
    return true;
  };
  const codexIdeButton = () => [...doc.querySelectorAll('button')].find(e => vis(e) && codexFiberProps(e, 8).some(p => 'ideContext' in p));
  const codexButtonPoint = (which, thread) => {
    if (which === 'permission') {
      if (codexVisibleThread() !== thread) return null;
      const button = permissionButton();
      if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true' || button.getAttribute('aria-busy') === 'true') return null;
      return { ...codexPoint(button), open: button.getAttribute('aria-expanded') === 'true' };
    }
    const buttons = [...doc.querySelectorAll('button')].filter(vis);
    const el = which === 'ide' ? codexIdeButton()
      : which === 'run' ? [...doc.querySelectorAll('[data-composer-navigation-target="run-location"]')].find(vis)
      : which === 'actions' ? buttons.find(b => nativeLabel(b.getAttribute('aria-label'), 'Chat actions'))
      : null;
    return el ? codexPoint(el) : null;
  };
  const codexAddFiles = paths => {
    for (const fiber of codexFibers(codexPromptEl())) {
      const actions = fiber.updateQueue?.memoCache?.data?.flat().find(v => typeof v?.addFileDescriptorsAsMentions === 'function');
      if (actions) {
        actions.addFileDescriptorsAsMentions(paths.map(path => ({ fsPath: path, path, label: path.split(/[\\/]/).pop() })));
        return true;
      }
    }
    throw new Error('当前 Codex 输入框没有可用的添加文件入口');
  };
  const codexMentionRows = () => {
    const root = doc.querySelector('[data-mention-list-scroll-area]');
    if (!root || root.getBoundingClientRect().height < 8) return [];
    const rows = [];
    for (const sec of doc.querySelectorAll('[data-mention-section-id]')) {
      const section = sec.getAttribute('data-mention-section-id') || '';
      for (const item of sec.querySelectorAll('[data-list-navigation-item]')) {
        const r = item.getBoundingClientRect();
        if (r.height < 8 || r.width < 8) continue;
        const lines = (item.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
        let key = '';
        for (const p of codexFiberProps(item, 8)) {
          if (typeof p.key === 'string' && p.key) { key = p.key; break; }
        }
        const label = (lines[0] || '').slice(0, 80);
        if (!label) continue;
        rows.push({
          section, key: key || `${section}:${label}:${lines.slice(1).join(' ')}`, label,
          sub: lines.slice(1).join(' ').slice(0, 160),
          ...codexPoint(item),
        });
      }
    }
    return rows;
  };
  const codexRunItems = () => [...doc.querySelectorAll('[role=menuitem]')].filter(vis).map(e => {
    const label = (e.innerText || '').replace(/\s+/g, ' ').trim();
    const r = e.getBoundingClientRect();
    return { label, ...codexPoint(e) };
  }).filter(x => x.label);
  const codexQueued = (full = false, state = null) => {
    const thread = state?.thread || codexThread();
    if (!thread) return [];
    // Newer Codex keeps the queue in the composer's own rows (props carry messageId / fullMessageText);
    // older builds kept it in the queued-follow-ups global state read below.
    const rows = [...doc.querySelectorAll('[aria-label^="Preview queued message"]')].filter(vis)
      .map(el => {
        const props = codexFiberProps(el, 96);
        return props.some(p => p.conversationId === thread)
          ? props.find(p => typeof p.messageId === 'string' && 'fullMessageText' in p) : null;
      }).filter(Boolean);
    const queuedData = new Map((state || codexHistoryState(null, false)).queued.map(item => [item.id, item]));
    const native = [...new Map(rows.map(p => [p.messageId, p])).values()].map(p => ({
      id: p.messageId, t: full ? String(p.fullMessageText || p.messageText || '') : String(p.fullMessageText || p.messageText || '').slice(0, 4000), src: 'codex',
      ...(queuedData.has(p.messageId) ? { messageId: `${thread}:user-message:${queuedData.get(p.messageId).clientUserMessageId}` } : {}),
    })).filter(m => m.t);
    for (const item of queuedData.values()) if (!native.some(row => row.id === item.id)) native.push({
      id: item.id, t: full ? item.text : item.text.slice(0, 4000), src: 'codex', messageId: `${thread}:user-message:${item.clientUserMessageId}`,
    });
    const value = codexQueryClient()?.getQueryData(['vscode', 'get-global-state', '{"key":"queued-follow-ups"}'])?.value;
    const raw = value && typeof value === 'object' ? value[thread] : null;
    if (!Array.isArray(raw)) return native;
    const stored = raw.map((m, n) => ({
      id: String(m?.id || `cq${n}`),
      t: full ? String(m?.text || m?.message || m?.content || '') : String(m?.text || m?.message || m?.content || '').slice(0, 4000),
      src: 'codex',
    })).filter(m => m.t);
    const merged = new Map(native.map(m => [m.id, m]));
    for (const item of stored) if (!merged.has(item.id)) merged.set(item.id, item);
    return [...merged.values()];
  };
  const codexQueueController = () => {
    let el = codexPromptEl();
    while (el && !Object.keys(el).some(k => k.startsWith('__reactFiber'))) el = el.parentElement;
    let fiber = el?.[Object.keys(el).find(k => k.startsWith('__reactFiber'))];
    for (; fiber; fiber = fiber.return) for (const values of fiber.updateQueue?.memoCache?.data || []) {
      const controller = values.find(value => value && typeof value.handleEditMessage === 'function' && value.messageListActions);
      if (controller) return controller;
    }
    return null;
  };
  const codexQueueAction = async (id, action, thread = '', text = '') => {
    if (thread && codexThread() !== thread) return false;
    if (action === 'update') {
      const threadId = thread || codexThread(), manager = codexNativeManager();
      if (!manager) {
        const before = codexQueued(true), target = before.find(row => row.id === id);
        const controller = codexQueueController();
        if (!target || typeof controller?.handleEditMessage !== 'function') throw new Error('排队消息已不存在');
        // Let the native editor retain the queued context, position and draft.
        await controller.handleEditMessage(id);
        if (codexQueueController()?.editingMessageId !== id) throw new Error('Codex 未进入该队列项的编辑状态');
        if (!setComposerDraft(text) || codexThread() !== threadId) throw new Error('Codex 队列编辑输入尚未就绪');
        if (!await submitCodexMessage('queue', false, '', threadId)) throw new Error('Codex 队列编辑尚未提交');
        const previous = new Set(before.map(row => row.id)), deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const matches = codexQueued(true).filter(row => (row.id === id || !previous.has(row.id)) && row.t === text);
          if (matches.length === 1) return { queued: true, queueId: matches[0].id };
          await new Promise(resolve => requestAnimationFrame(resolve));
        }
        throw new Error('Codex 尚未确认队列编辑结果，请核对原生队列');
      }
      const coordinator = manager.turnCoordinator;
      await coordinator.loadMessages(threadId);
      if (coordinator.readState()[threadId]?.some(row => row.id === id)) {
        coordinator.update(threadId, id, row => nativeValue({ ...row, text, context: { ...row.context, prompt: text },
          ...(row.editableMarkdown != null ? { editableMarkdown: text } : {}) }));
        await coordinator.pending.get(threadId)?.write;
        const stored = (await coordinator.options.storage.load())[threadId]?.find(row => row.id === id);
        if (!stored || stored.text !== text || stored.context.prompt !== text)
          throw new Error('Codex 尚未确认排队消息已保存，请核对队列后重试');
        return { queued: true, queueId: id };
      }
      let cursor, queued;
      do {
        const page = await manager.sendRequest('thread/queue/list', nativeValue({ threadId, cursor }));
        queued = page.data.find(row => row.id === id);
        cursor = page.nextCursor;
      } while (!queued && cursor);
      if (!queued) throw new Error('排队消息已不存在');
      const { queuedSubmission } = await manager.sendRequest('thread/queue/update', nativeValue({
        threadId, queuedSubmissionId: id, input: [{ type: 'text', text }, ...queued.input.filter(part => part.type !== 'text')],
      }));
      if (queuedSubmission.id !== id || queuedSubmission.input.filter(part => part.type === 'text').map(part => part.text).join('\n') !== text)
        throw new Error('Codex 队列保存回执与修改内容不一致');
      return { queued: true, queueId: id };
    }
    const controller = codexQueueController();
    if (action === 'edit' && controller?.editingMessageId === id) return true;
    if (!codexQueued().some(m => m.id === id)) return false;
    const name = { send: 'handleSendNowMessage', remove: 'handleDeleteMessage', edit: 'handleEditMessage' }[action];
    if (typeof controller?.[name] !== 'function') return false;
    await controller[name](id);
    return true;
  };
  // Read pending native cards, keeping their real controls rather than reproducing approval semantics.
  const codexAsyncRequestFiber = el => {
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber'));
    const fiber = key ? el[key] : null;
    let root = fiber;
    while (root?.return) root = root.return;
    const stack = root?.stateNode?.current ? [[root.stateNode.current, null, null]] : [];
    // A reused child can retain an old return pointer. Follow the mounted tree's child links instead.
    while (stack.length) {
      const [node, parentRequest, parentOwner] = stack.pop();
      const p = node.memoizedProps;
      const owner = p?.pendingRequest?.type === 'userInput' ? p : parentOwner;
      const request = (Array.isArray(p?.questions) || owner && Array.isArray(p?.questionAndOptions)) && typeof p.onDraftChange === 'function' && typeof p.onSubmit === 'function' ? node : parentRequest;
      if (node.stateNode === el) return request ? { fiber: request, owner } : null;
      if (node.sibling) stack.push([node.sibling, parentRequest, parentOwner]);
      if (node.child) stack.push([node.child, request, owner]);
    }
    return null;
  };
  const codexRequestThread = () => remoteContext?.threadId || codexThread();
  const codexNativeManager = () => codexConversationManager(codexRequestThread(), codexHistoryScopes(), remoteContext ? remoteContext.host || 'local' : null);
  const codexRequestHost = () => remoteContext?.host || codexChatRows(true).find(row => row.id === codexRequestThread())?.host || 'local';
  const codexThreadProjection = (thread, host, scopes = codexHistoryScopes()) => {
    const key = JSON.stringify({ hostId: host, threadId: thread });
    for (const scope of scopes) for (const bindings of scope.familyBindings.values()) {
      const value = codexHistoryBinding(scope, bindings.get(key))?.get();
      if (value?.summary && Array.isArray(value.requests) && value.turnsPagination) return value;
    }
    return null;
  };
  const codexAsyncQuestionState = (thread, host = 'local', scopes = codexHistoryScopes()) => {
    const sources = new Map();
    let group;
    for (const scope of scopes) for (const bindings of scope.familyBindings.values()) {
      const source = codexHistoryBinding(scope, bindings.get(JSON.stringify(host))), value = source?.get();
      if (value instanceof doc.defaultView.Map) sources.set(source.key, source);
      if (value?.get?.(thread)?.selectedQuestionKey) { group = value.get(thread); sources.set(source.key, source); }
    }
    const questions = new Map();
    for (const scope of scopes) for (const bindings of scope.familyBindings.values()) {
      for (const [encoded, binding] of bindings) {
        if (typeof encoded !== 'string' || !encoded.startsWith('{')) continue;
        const key = JSON.parse(encoded);
        if (key.threadId !== thread || key.hostId !== host) continue;
        const source = codexHistoryBinding(scope, binding), value = source?.get();
        if (!value?.question || value.question.id !== key.itemId) continue;
        sources.set(source.key, source);
        if (value.status === 'inProgress' && !value.isSkipped && (value.lastSubmission == null || value.draft.trim() !== value.lastSubmission))
          questions.set(key.itemId, { ...value, key, selected: key.itemId === group?.selectedQuestionKey?.itemId });
      }
    }
    return { sources, questions: [...questions.values()] };
  };
  const codexAsyncQuestionRows = () => {
    const thread = codexRequestThread();
    if (!thread) return [];
    const { questions } = codexAsyncQuestionState(thread, codexRequestHost());
    return questions.map(state => ({ id: 'async:' + state.question.id, text: state.question.title,
      buttons: [...state.question.options.map(option => ({ label: typeof option === 'string' ? option : option.label, disabled: state.isSubmitting })),
        { label: 'Skip', disabled: state.isSubmitting }, { label: 'Send', disabled: state.isSubmitting || !state.draft?.trim() }],
      fields: [{ label: '回答', value: state.draft || '', type: 'text', options: null }] }));
  };
  const codexOpenQuestion = async id => {
    const thread = codexRequestThread(), host = codexRequestHost();
    const currentOwner = () => codexNativeManager() || codexConnectedRpc(host);
    const owner = currentOwner();
    const find = questions => questions.find(state => 'async:' + state.question.id === id);
    if (!owner || !find(codexAsyncQuestionState(thread, host).questions))
      throw new Error('这条问题已不在所选会话的待回答列表中');
    if (codexVisibleThread() !== thread && (!await openCodexThread(thread) || !await codexWaitThread(thread, undefined, codexVisibleThread)))
      throw new Error('未能打开问题所属的会话');
    const [native, { scope }] = await Promise.all([codexNativeModule('questions'), codexComposerScope(thread)]);
    if (codexVisibleThread() !== thread || currentOwner() !== owner) throw new Error('会话已切换，请重新打开问题');
    const { questions } = codexAsyncQuestionState(thread, host), question = find(questions);
    if (!question) throw new Error('这条问题已不在所选会话的待回答列表中');
    scope.set(native.groups, host, current => {
      const groups = new doc.defaultView.Map(current);
      groups.set(thread, nativeValue({ selectedQuestionKey: question.key,
        questionIds: questions.filter(state => state.key.entityKey === question.key.entityKey).map(state => state.key.itemId) }));
      return groups;
    });
    const started = Date.now();
    do {
      const visible = codexVisibleThread(), current = currentOwner();
      if (visible && visible !== thread || current && current !== owner) throw new Error('会话已切换，请重新打开问题');
      if (codexRequests().find(row => row.id === id)?.buttons.some(button => button.action)) return;
      await new Promise(resolve => setTimeout(resolve, 16));
    } while (Date.now() - started < 1200);
    throw new Error('问题控件尚未就绪，请重试');
  };
  const codexNativeRequests = () => {
    const thread = codexRequestThread();
    const conversation = codexNativeManager()?.getConversation(thread) || (thread && codexThreadProjection(thread, codexRequestHost()));
    return (conversation?.requests || []).filter(request => request.params?.threadId === thread);
  };
  const codexNativeRequestId = request => (request.method === 'item/tool/requestUserInput' ? 'async:' : 'approval:')
    + JSON.stringify([codexRequestThread(), request.params.turnId, request.id]);
  const codexNativeApproval = (manager, request) => {
    if (!manager) return null;
    const p = request.params, thread = p.threadId, id = request.id;
    const reply = (method, value) => replyCodexWindow(manager, method, thread, id, value);
    const decisions = p.availableDecisions || ['accept', 'acceptForSession', 'decline', 'cancel'];
    switch (request.method) {
      case 'item/commandExecution/requestApproval':
        return { decisions, reply: decision => reply('replyWithCommandExecutionApprovalDecision', decision) };
      case 'item/fileChange/requestApproval':
        return { decisions, reply: decision => reply('replyWithFileChangeApprovalDecision', decision) };
      case 'item/permissions/requestApproval':
        if (typeof manager.replyWithPermissionsRequestApprovalResponse !== 'function') return null;
        return { decisions: ['accept', 'decline'], reply: decision => reply('replyWithPermissionsRequestApprovalResponse',
          { permissions: decision === 'accept' ? p.permissions : {}, scope: 'turn' }) };
      case 'mcpServer/elicitation/request':
        if (p.mode === 'url' || typeof manager.replyWithMcpServerElicitationResponse !== 'function') return null;
        return { decisions: ['accept', 'decline', 'cancel'], schema: p.requestedSchema,
          reply: (action, fields) => reply('replyWithMcpServerElicitationResponse',
            { action, content: action === 'accept' ? RemoteAgentRules.elicitationFields(p.requestedSchema, fields) : null }) };
      default: return null;
    }
  };
  const codexNativeRequestRows = () => codexNativeRequests().filter(request => request.method !== 'item/tool/call').map(request => {
    const p = request.params, id = codexNativeRequestId(request);
    if (request.method === 'item/tool/requestUserInput') {
      const questions = p.questions;
      const options = questions.length === 1 ? questions[0].options || [] : [];
      return { id, text: questions.map(q => q.question).join('\n'),
        buttons: [...options.map(option => ({ label: option.label })), { label: 'Skip' },
          { label: 'Send' }],
        fields: questions.map(q => ({ label: questions.length > 1 ? q.question : '回答', value: '', type: q.isSecret ? 'password' : 'text',
          options: !q.isOther && q.options?.length ? q.options.map(o => ({ value: o.label, label: o.label })) : null })) };
    }
    const approval = codexNativeApproval(codexNativeManager() || codexConnectedRpc(codexRequestHost()), request);
    const title = p.command || p.reason || p.grantReason || p.message || request.method;
    const text = [approval ? title : '请在电脑端处理 · ' + title, p.cwd, p.permissions && JSON.stringify(p.permissions)].filter(Boolean).join('\n');
    if (!approval) return { id, text, buttons: [], fields: [] };
    return { id, text,
      buttons: approval.decisions.map(decision => ({ label: typeof decision === 'string' ? decision : Object.keys(decision)[0] })),
      fields: approval.schema ? RemoteAgentRules.elicitationFields(approval.schema) : [], submitOnly: !!approval.schema };
  });
  const codexNativeRequestAction = async (id, n, fields) => {
    const request = codexNativeRequests().find(request => codexNativeRequestId(request) === id);
    if (!request) throw new Error('这条请求已不在所选会话的待处理列表中');
    const manager = codexNativeManager() || codexConnectedRpc(codexRequestHost()), thread = codexRequestThread(), p = request.params;
    if (!manager) throw new Error('Codex 原生会话连接尚未就绪');
    if (request.method === 'item/tool/requestUserInput') {
      const options = p.questions.length === 1 ? p.questions[0].options || [] : [], skip = n === options.length;
      const answers = Object.fromEntries(p.questions.map((question, index) => {
        const value = p.questions.length === 1 && n < options.length ? options[n].label : fields.find(field => field.n === index)?.value || '';
        if (!skip && !value.trim()) throw new Error('请完成所有问题后再发送');
        return [question.id, { answers: skip ? [] : [value] }];
      }));
      await replyCodexWindow(manager, 'replyWithUserInputResponse', thread, request.id, { answers });
    } else {
      const approval = codexNativeApproval(manager, request);
      if (!approval) throw new Error('这个原生请求需要在电脑端处理');
      const decision = approval.decisions[n];
      if (decision == null) throw new Error('请求选项已更新');
      await approval.reply(decision, fields);
    }
    return true;
  };
  const codexPermissionLabel = permissions => !permissions ? null
    : permissions.sandboxPolicy?.type === 'dangerFullAccess' ? 'Full access'
      : ['auto_review', 'guardian_subagent'].includes(permissions.approvalsReviewer) ? 'Approve for me' : 'Ask for approval';
  const codexConversationPermissions = conversation => conversation.latestThreadSettings?.sandboxPolicy
    ? conversation.latestThreadSettings : conversation.currentPermissions;
  const codexConversationChat = async (history, pageSize) => {
    const thread = remoteContext.threadId, scopes = codexHistoryScopes();
    const host = remoteContext.host || 'local', manager = codexConversationManager(thread, scopes, host);
    const client = manager || codexConnectedRpc(host, scopes);
    if (!client) return null;
    const conversation = await codexRpcCall(client, 'getConversation', thread);
    if (!conversation) return null;
    const state = codexHistoryState(conversation, false, scopes, thread), page = codexReadPage(state, Infinity, [], history, pageSize);
    if (page.missingTurn && !page.items.length && state.entries.length) return null;
    const latest = state.entries.at(-1)?.nativeTurn;
    const run = manager ? agentRun('codex', thread, scopes, manager) : latest?.turnId ? {
      id: latest.turnId, status: latest.error ? 'error' : ({ inProgress: 'running', complete: 'completed', completed: 'completed',
        failed: 'error', error: 'error', interrupted: 'stopped', aborted: 'stopped' })[latest.status] || 'unknown',
      startedAt: Number(latest.turnStartedAtMs) || 0,
      completedAt: Number.isFinite(latest.durationMs) ? (Number(latest.turnStartedAtMs) || 0) + latest.durationMs : 0,
    } : null;
    const settings = conversation.latestThreadSettings || {};
    mergeCodexCapacity(page.items, state, codexVisibleThread() === thread ? codexCapacityItem() : null);
    const model = settings.model || conversation.latestModel || '', effort = settings.effort ?? conversation.latestReasoningEffort;
    const permissions = codexConversationPermissions(conversation), visible = codexVisibleThread() === thread;
    const visiblePermission = visible ? permissionLabel() : null;
    const permission = codexPermissionLabel(permissions) || visiblePermission;
    const view = visible ? codexFacts(conversation)?.view : null;
    const changes = codexChanges(state);
    const hasLineCounts = changes.files.every(file => file.add !== '未获取');
    return { thread, title: conversation.title || '', rect: [0, 0, 0, 0], items: page.items, global: [],
      _nativeState: { thread, run, busy: run?.status === 'running', host: remoteContext.host, ...nativeWaiting('codex', thread, manager) },
      busy: run?.status === 'running', readonly: false, queued: codexQueued(false, state), subagents: [],
      changed: changes.count, changes: { count: changes.count,
        add: hasLineCounts ? changes.files.reduce((total, file) => total + Number(file.add), 0) : null,
        del: hasLineCounts ? changes.files.reduce((total, file) => total + Math.abs(Number(file.del)), 0) : null },
      questions: { codex: true, requests: codexRequestData() },
      model: (manager && agentModelName()) || model, effort, permission, mode: conversation.latestCollaborationMode?.mode || null,
      context: null, capacityPresent: page.items.some(item => item.capacity),
      performance: nativePerformance('codex', thread, run, model, conversation),
      _historyEarlier: page.earlier || !!page.missingTurn, historyBefore: page.before, _historyStart: state.entries[0]?.turnNumber,
      ...(run?.startedAt ? { generation: { start: run.startedAt, end: run.status === 'running' ? null : run.completedAt || null } } : {}),
      codex: { ...view, plan: conversation.latestCollaborationMode?.mode === 'plan',
        follow: codexQueryClient()?.getQueryData(['vscode', 'get-settings'])?.values?.followUpQueueMode || 'queue',
        actions: true },
    };
  };
  const codexRequests = () => {
    if (!(remoteContext?.threadId || activeThread())) return [];
    const native = codexNativeRequestRows();
    const rows = new Map([...native, ...codexAsyncQuestionRows(), ...codexQueueConfirmRequests()].map(row => [row.id, row]));
    const asyncSkips = new Set();
    const query = selector => [...new Set([doc, document])].flatMap(d => [...d.querySelectorAll(selector)]);
    for (const skip of query('[data-request-input-dismiss]')) {
      const { fiber, owner } = codexAsyncRequestFiber(skip) || {};
      let props = fiber?.memoizedProps;
      if (!props) continue;
      asyncSkips.add(skip);
      const protocolQuestion = Array.isArray(props.questionAndOptions);
      if (protocolQuestion) {
        const item = owner?.pendingRequest.item;
        if (owner?.conversationId !== codexRequestThread() || item?.requestId == null || item.completed) continue;
        if (codexNativeRequests().some(request => request.method === 'item/tool/requestUserInput' && request.id === item.requestId)) continue;
        const native = props, indexHook = fiber.memoizedState, answersHook = indexHook.next;
        const index = indexHook.memoizedState, answers = answersHook.memoizedState;
        props = {
          questionIndex: index, isSubmitting: native.isSkipping || native.submissionDisabled,
          questions: item.questions.map((question, i) => {
            const options = native.questionAndOptions[i].options;
            return { id: JSON.stringify([owner.conversationId, item.turnId, item.requestId, question.id]), question: question.question,
              options: options.map(option => option.value), draft: options.find(option => option.id === answers[i]?.selectedOptionId)?.value ?? answers[i]?.freeformText ?? '',
              type: question.isSecret ? 'password' : options.length && !question.isOther ? 'select' : 'text' };
          }),
          onDraftChange: value => {
            const option = native.questionAndOptions[index].options.find(option => option.value === value);
            const next = [...answers];
            next[index] = { selectedOptionId: option?.id ?? null, freeformText: option ? null : value || null };
            answersHook.queue.dispatch(next);
            native.onDraftChange({ answers: next, questionIndex: index });
          },
          onQuestionChange: questionIndex => { indexHook.queue.dispatch(questionIndex); native.onDraftChange({ answers, questionIndex }); },
          onSkip: native.onSkip,
          onSubmit: () => native.onSubmit(answers),
        };
      }
      const index = props.questionIndex;
      const question = props.questions[index];
      if (!question) continue;
      const id = 'async:' + question.id;
      if (!protocolQuestion && !rows.has(id)) continue;
      const buttons = question.options.map(option => ({ label: option, selected: question.draft === option, disabled: !!props.isSubmitting, action: () => props.onDraftChange(option) }));
      buttons.push({ el: skip, label: skip.innerText || 'Skip', disabled: !!props.isSubmitting, submit: true, action: () => skip.click() });
      const next = index < props.questions.length - 1;
      buttons.push({ label: next ? 'Next' : props.hasSubmitted ? 'Send update' : 'Send', disabled: !!props.isSubmitting || !question.draft.trim(),
        next, submit: !next, action: () => next ? props.onQuestionChange(index + 1) : props.onSubmit() });
      rows.set(id, { id, submissionKey: fiber.key, text: question.question, buttons, fields: [{ label: '回答', value: question.draft, type: question.type || 'text', options: question.type === 'select' ? question.options.map(value => ({ value, label: value })) : null, onChange: props.onDraftChange }] });
    }
    if (remoteContext || native.length) return [...rows.values()];
    for (const el of query('button, input, textarea, select, [role=radio], [role=checkbox]')) {
      if (!vis(el) || el.closest('[contenteditable=true]')) continue;
      const approvalCard = el.closest('[data-codex-approval-surface]');
      const props = codexFiberProps(el, 32).find(p => p.request?.item?.requestId != null || (p.item?.requestId != null && (p.onReply || p.onApprove || p.onSubmit))
        || (approvalCard && p.item?.type === 'exec' && p.item.approvalRequestId != null));
      const request = props?.request || (props?.item ? props : null);
      const item = request?.item;
      if (!item) continue;
      const approval = item.type === 'exec' && item.approvalRequestId != null;
      const id = approval ? 'approval:' + item.approvalRequestId : String(item.requestId);
      if (!rows.has(id)) rows.set(id, { id, text: approval ? ['终端命令执行审批', ...(item.cmd || []), item.approvalReason].filter(Boolean).join('\n') : item.title || item.reason || item.command || (item.questions || []).map(q => q.question || q.title || q.header).join('\n') || request.kind || 'Codex 请求', buttons: [], fields: [] });
      const row = rows.get(id);
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !/^(checkbox|radio|hidden)$/.test(el.type)) {
        row.fields.push({ el, label: el.getAttribute('aria-label') || el.placeholder || el.name || '回答', value: el.value || '', type: el.type, options: el.tagName === 'SELECT' ? [...el.options].map(o => ({ value: o.value, label: o.text })) : null });
      } else {
        const label = (el.getAttribute('aria-label') || el.innerText || '').trim();
        if (label && !row.buttons.some(b => b.el === el)) row.buttons.push({ el, label, selected: el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true' || el.getAttribute('data-state') === 'checked', disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true', ...codexPoint(el) });
      }
    }
    const questionCards = new Set(query('[role=dialog]').filter(vis));
    for (const field of query('textarea,input,[contenteditable=true]').filter(vis)) {
      for (let card = field.parentElement, depth = 0; card && depth < 7; card = card.parentElement, depth++) {
        const heading = [...card.querySelectorAll('h1,h2,h3,[role=heading],span,p,div')].find(e => e.children.length === 0 && /^(Question|提问|问题)$/.test(e.textContent.trim()));
        if (heading) { questionCards.add(card); break; }
      }
    }
    for (const dialog of questionCards) {
      if ([...rows.values()].some(r => r.dialog === dialog || [...r.buttons, ...r.fields].some(b => b.el && dialog.contains(b.el)))) continue;
      const title = dialog.getAttribute('aria-label') || dialog.querySelector('h1,h2,h3')?.innerText || 'Codex';
      const content = dialog.cloneNode(true);
      content.querySelectorAll('button,input,textarea,select,[contenteditable=true],[role=radio],[role=checkbox]').forEach(el => el.remove());
      const text = (content.textContent || title).trim();
      const id = 'dialog:' + title + ':' + text.slice(0, 160);
      rows.set(id, {
        id, text: text.slice(0, 6000),
        buttons: [...dialog.querySelectorAll('button, [role=radio], [role=checkbox]')].filter(vis).map(el => ({ el, label: el.getAttribute('aria-label') || el.innerText || el.title || '确认', selected: el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true' || el.getAttribute('data-state') === 'checked', disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true', ...codexPoint(el) })),
        fields: [...dialog.querySelectorAll('input:not([type=checkbox]):not([type=radio]), textarea, select, [contenteditable=true]')].filter(vis).map(el => ({ el, label: el.getAttribute('aria-label') || el.placeholder || el.name || '输入', value: el.value ?? el.innerText ?? '', type: el.type, options: el.tagName === 'SELECT' ? [...el.options].map(o => ({ value: o.value, label: o.text })) : null })),
      });
    }
    const questionAction = /^(Skip|Previous question|Next question|Submit|Send|Continue|跳过|上一题|下一题|提交|发送|继续)$/i;
    const questionHash = value => {
      let h = 2166136261;
      for (const ch of value) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
      return (h >>> 0).toString(16);
    };
    for (const skip of query('button').filter(el => vis(el) && (el.innerText || '').trim() === 'Skip')) {
      if (asyncSkips.has(skip)) continue;
      let card = skip.parentElement, options = [], fields = [];
      for (let depth = 0; card && depth < 12; depth++, card = card.parentElement) {
        options = [...card.querySelectorAll('button[role="radio"]')].filter(vis);
        fields = [...card.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=hidden]), textarea, select, [contenteditable=true]')].filter(vis);
        if (options.length || fields.length) break;
      }
      if (!card || (!options.length && !fields.length)) continue;
      const buttons = [...card.querySelectorAll('button, [role=button], [role=radio]')].filter(vis).flatMap(el => {
        const label = (el.getAttribute('aria-label') || el.innerText || el.title || '').replace(/\s+/g, ' ').trim();
        if (!el.matches('[role="radio"]') && !questionAction.test(label)) return [];
        return [{ el, label: label || '选项', selected: el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true' || el.getAttribute('data-state') === 'checked', disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true', ...codexPoint(el) }];
      });
      const clone = card.cloneNode(true);
      clone.querySelectorAll('button, [role=button], [role=radio], input, textarea, select, [contenteditable=true]').forEach(el => el.remove());
      const text = (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
      const fieldRows = fields.map(el => ({
        el,
        label: el.getAttribute('aria-label') || el.placeholder || el.name || '回答',
        value: el.value ?? el.innerText ?? '',
        type: el.tagName === 'SELECT' ? 'select' : el.type || 'text',
        options: el.tagName === 'SELECT' ? [...el.options].map(o => ({ value: o.value, label: o.text })) : null,
      }));
      const signature = [text, ...buttons.map(b => b.label), ...fieldRows.map(f => f.label)].join('\n');
      const id = 'question:' + questionHash(signature);
      if (!options.length && text === 'Codex 请求') continue;
      if (!rows.has(id)) rows.set(id, { id, text: text || buttons.filter(b => b.el.matches('[role="radio"]')).map(b => b.label).join(' / ') || 'Codex 请求', buttons, fields: fieldRows });
    }
    return [...rows.values()].filter(row => row.id.startsWith('async:') || row.id.startsWith('approval:') || row.text.trim() !== 'Codex 请求');
  };
  const codexRequestData = () => {
    if (remoteContext && remoteContext.app !== 'codex' || !codexThread() && !codexRootProps().length) return [];
    return codexRequests().map(r => ({ id: r.id, text: String(r.text).slice(0, 6000), submitOnly: r.submitOnly,
      buttons: r.buttons.map(({ label, disabled, selected }) => ({ label, disabled, selected })),
      fields: r.fields.map(({ label, value, type, options, multiple }) => ({ label, value, type, options, multiple })) }));
  };
  const codexRequestTarget = (id, n) => { const b = codexRequests().find(r => r.id === id)?.buttons[n]; return b?.el ? codexPoint(b.el) : null; };
  const codexRequestAction = async (id, n, fields = [], advance = false) => {
    if (id.startsWith('queue-confirm:')) {
      const button = codexQueueConfirmRequests().find(row => row.id === id)?.buttons[n];
      if (!button) throw new Error('这条队列确认已不在所选会话中');
      await button.action();
      return true;
    }
    {
      if (codexNativeRequests().some(request => codexNativeRequestId(request) === id)) return codexNativeRequestAction(id, n, fields);
      if (id.startsWith('async:') && !codexRequests().find(row => row.id === id)?.buttons.some(button => button.action)) await codexOpenQuestion(id);
    }
    for (const field of fields) {
      if (!await codexRequestField(id, field.n, field.value)) throw new Error('请求输入框已不存在');
    }
    if (fields.length) {
      for (let i = 0; i < 20; i++) {
        const request = codexRequests().find(r => r.id === id);
        if (request && fields.every(f => request.fields[f.n]?.value === f.value)) break;
        if (i === 19) throw new Error('回答尚未同步到电脑');
        await new Promise(resolve => setTimeout(resolve, 16));
      }
    }
    const before = codexRequests().find(r => r.id === id);
    const button = before?.buttons[n];
    if (id.startsWith('async:') && (!button || button.disabled)) throw new Error(before ? '问题控件尚未就绪，请等待电脑端更新' : '这条问题已不在电脑端的待回答列表中');
    if (!button?.action) return false;
    await button.action();
    if (advance && id.startsWith('async:') && n < before.buttons.length - 2) {
      for (let i = 0; i < 20; i++) {
        const request = codexRequests().find(r => r.id === id);
        if (request?.fields[0]?.value === button.label && !request.buttons.at(-1).disabled) return codexRequestAction(id, request.buttons.length - 1);
        await new Promise(resolve => setTimeout(resolve, 16));
      }
      throw new Error('选项尚未同步到电脑，请重试');
    }
    if (button.next) return 'advanced';
    if (button.submit) {
      // Codex changes this key (lastSubmission), or removes the card, only after the reply is accepted.
      for (let i = 0; i < 150; i++) {
        const request = codexRequests().find(r => r.id === id);
        if (!request || request.submissionKey !== before.submissionKey) return true;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('电脑端尚未确认收到回答，请检查 Codex 中的请求状态');
    }
    return true;
  };
  const codexRequestField = (id, n, value) => {
    const field = codexRequests().find(r => r.id === id)?.fields[n];
    if (id.startsWith('async:') && field && !field.el && !field.onChange
        && !codexNativeRequests().some(request => codexNativeRequestId(request) === id))
      return codexOpenQuestion(id).then(() => codexRequestField(id, n, value));
    if (field?.onChange) { field.onChange(value); return true; }
    const el = field?.el;
    if (!el) return false;
    const w = el.ownerDocument.defaultView;
    if (el.isContentEditable) {
      el.focus();
      el.ownerDocument.execCommand('selectAll', false);
      el.ownerDocument.execCommand('insertText', false, value);
      return true;
    }
    const proto = el.tagName === 'TEXTAREA' ? w.HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? w.HTMLSelectElement.prototype : w.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new w.Event('input', { bubbles: true }));
    el.dispatchEvent(new w.Event('change', { bubbles: true }));
    return true;
  };
  const codexImage = async src => {
    if (src.startsWith('codex-image:')) src = doc.defaultView.__remoteAgentChatImages.get(src);
    if (src.startsWith('data:image/')) {
      if (atob(src.slice(src.indexOf(',') + 1)).length > 8 * 1024 * 1024) throw new Error('图片超过预览限制');
      return src;
    }
    const r = await fetch(src);
    if (!r.ok) throw new Error('图片读取失败');
    const blob = await r.blob();
    if (!blob.type.startsWith('image/') || blob.size > 8 * 1024 * 1024) throw new Error('图片超过预览限制');
    return await new Promise((resolve, reject) => { const f = new FileReader(); f.onload = () => resolve(f.result); f.onerror = reject; f.readAsDataURL(blob); });
  };
  const codexSkills = () => {
    const queries = codexQueryClient()?.getQueryCache().getAll().filter(q => q.queryKey[0] === 'skills') || [];
    const skills = queries.flatMap(q => q.state.data?.data || []).flatMap(d => d.skills || []).filter(s => s.enabled);
    return [...new Map(skills.map(s => [s.path, { label: s.interface?.displayName || s.name, q: s.interface?.displayName || s.name, sub: `${s.name} · ${s.interface?.shortDescription || s.description || ''}`, section: 'skills', trigger: '/' }])).values()];
  };
  const codexChanges = (state = null) => {
    const files = new Map();
    const turns = [...doc.querySelectorAll('[data-turn-key]')];
    const entries = state ? state.entries : remoteContext?.app === 'codex'
      ? codexHistoryState(codexNativeManager()?.getConversation(remoteContext.threadId), false).entries
      : turns.length ? codexFiberProps(turns[0], 50).find(p => Array.isArray(p.entries))?.entries : null;
    let changed;
    if (entries) {
      const thread = codexThread(), scopes = state?.scopes || codexHistoryScopes();
      const patchTurns = doc.__remoteCodexPatchTurns ||= new WeakMap();
      const mounted = new Map(turns.map(el => [el.getAttribute('data-turn-key'), el]));
      for (const entry of [...entries].reverse()) {
        if (entry.conversationId !== thread) continue;
        const el = mounted.get(entry.turnKey);
        let turn = entry.turn || (el && codexTurnData(el)) || patchTurns.get(entry);
        if (!turn) {
          turn = codexStoredTurn(entry, scopes, true);
          if (turn?.status === 'complete' && !entry.isLatestTurn) patchTurns.set(entry, turn);
        }
        if (turn?.items?.some(item => item.type === 'patch')) { changed = turn; break; }
      }
    } else {
      const changedTurn = [...turns].reverse().find(el => codexTurnData(el)?.items?.some(item => item.type === 'patch'));
      changed = codexTurnData(changedTurn || doc.body);
    }
    for (const item of changed?.items || []) {
      if (item.type !== 'patch') continue;
      for (const [name, change] of Object.entries(item.changes || {})) {
        const result = codexFileDiff([{ ...change, path: name, change }]);
        const previous = files.get(name);
        const known = result.add != null && (!previous || previous.add !== '未获取');
        files.set(name, { name, add: known ? '+' + (result.add + Number(previous?.add || 0)) : '未获取',
          del: known ? '-' + (result.del + Math.abs(Number(previous?.del || 0))) : '',
          diff: [previous?.diff, result.diff.map(([kind, text]) => kind === '…' ? text : kind + text).join('\n')].filter(Boolean).join('\n') });
      }
    }
    const last = !remoteContext || codexVisibleThread() === remoteContext.threadId
      ? [...turns].reverse().find(el => buttonsIn(el, false).some(b => /^(Undo|Apply|Revert|View changes|View changed files|View file changes)$/.test(b.label))) : null;
    const actions = last ? buttonsIn(last, false).filter(b => /^(Undo|Apply|Revert|View changes|View changed files|View file changes)$/.test(b.label)).map(b => b.label) : [];
    return { files: [...files.values()], actions, count: files.size, turn: last?.getAttribute('data-turn-key') || '' };
  };
  const codexChangeTarget = label => {
    const turn = codexChanges().turn;
    const el = [...doc.querySelectorAll('[data-turn-key]')].find(el => el.getAttribute('data-turn-key') === turn);
    const b = el && buttonsIn(el, false).find(b => b.label === label);
    return b ? codexPoint(b.el) : null;
  };
  const codexFacts = (conversation = null) => {
    const add = [...doc.querySelectorAll('[data-composer-navigation-target="add-context"]')].find(vis);
    if (!add) return null;
    conversation ||= codexNativeManager()?.getConversation(codexThread())
      || codexThreadProjection(codexThread(), codexRequestHost());
    const mode = conversation?.latestCollaborationMode || conversation?.latestThreadSettings?.collaborationMode;
    const plan = mode?.mode === 'plan';
    let ideStatus = '', autoContext, hasDraftAttachments;
    let fiber = add?.[Object.keys(add).find(k => k.startsWith('__reactFiber'))];
    for (let i = 0; i < 40 && fiber; i++) {
      const props = fiber.memoizedProps || {};
      if (!ideStatus && typeof props.ideContextStatus === 'string') ideStatus = props.ideContextStatus;
      if (typeof props.isAutoContextOn === 'boolean') autoContext = props.isAutoContextOn;
      if (typeof props.hasDraftAttachments === 'boolean') hasDraftAttachments = props.hasDraftAttachments;
      fiber = fiber.return;
    }
    const ideBtn = codexIdeButton();
    const runBtn = [...doc.querySelectorAll('[data-composer-navigation-target="run-location"]')].find(vis);
    const ideOn = autoContext ?? (ideBtn ? nativeLabel(ideBtn.getAttribute('aria-label'), 'Turn off IDE context') : false);
    let file = null;
    if (ideOn) {
      const active = codexQueryClient()?.getQueryData(['ide-context', null])?.activeFile;
      const sel = active?.selection;
      const start = sel?.start?.line;
      const end = sel?.end?.line;
      const range = Number.isInteger(start) && (start !== end || sel.start.character !== sel.end.character) ? `${start + 1}-${(end ?? start) + 1}` : '';
      if (active?.label) file = { label: active.label, path: active.path || '', range };
    }
    const follow = codexQueryClient()?.getQueryData(['vscode', 'get-settings'])?.values?.followUpQueueMode || '';
    const run = runBtn ? (runBtn.innerText || '').replace(/\s+/g, ' ').trim() : '';
    return {
      queued: codexQueued(),
      hasDraftAttachments: hasDraftAttachments === true,
      view: {
        plan, follow, run, enter: codexQueryClient()?.getQueryData(['vscode', 'get-settings'])?.values?.composerEnterBehavior || 'enter',
        goal: conversation?.threadGoal?.status || '',
        actions: !!codexButtonPoint('actions'),
        ide: ideBtn || ideStatus ? { on: ideOn, file: ideOn ? file : null } : null,
      },
    };
  };
