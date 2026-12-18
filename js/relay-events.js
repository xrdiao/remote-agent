/* Background link updates precede delivery into the foreground projection. */
function receiveRelayEvent(link, event, handshake) {
  const { computer, socket, expectedId } = handshake;
  const m = JSON.parse(event.data);
  link.lastRx = Date.now();
  stopComputerProbe(link);
  const wasReady = computerBindingReady(link);
  if (m.t === 'overviewChanged' && link.authed) {
    ovInvalidate(expectedId, { tasks: !!m.taskId });
    if (m.gateId && m.name === 'gate.requires_human') ovTaskToast(expectedId, { gateId: m.gateId }, '待回复');
    if (m.gateId && m.name === 'gate.resolved' && ovTaskSheet?.computer.id === expectedId && ovTaskSheet.target.gateId === m.gateId)
      void ovReadTaskSheet(ovTaskSheet);
    if (m.taskId && ['task.completed', 'task.failed', 'task.approval_required', 'task.question_required'].includes(m.name))
      ovTaskToast(expectedId, { taskId: m.taskId }, m.name === 'task.completed' ? '已完成' : m.name === 'task.failed' ? '执行失败' : '待处理');
    return;
  }
  if (m.t === 'status' && m.gate_id && link.authed && !document.body.classList.contains('conv'))
    return ovToast('<span class="ovRaw">' + esc(m.msg) + '</span>');
  if (m.t === 'commandResult') return receiveCommandResult(link, m);
  if (m.t === 'operation') return receiveDesktopOperation(link, m);
  if (m.t === 'auth' && !authenticateComputerSocket(link, m, handshake)) return;
  if (receiveFusion(m, link)) return;
  const navigation = link.receive && currentComputer()?.key === computer.key && selectedConversation.navigation;
  const thread = navigation?.id === link.navigationId && navigation?.target?.threadId;
  if (thread && ['attached', 'chat', 'projectReady'].includes(m.t) && m.chat?.thread && m.chat.thread !== thread) return;
  if (mode === 'terminal' && currentComputer()?.key === computer.key && ['terminals', 'termSnapshot'].includes(m.t)) link.finishFirstScreen();
  const currentNavigation = m.navigationId == null || m.navigationId === link.navigationId;
  if (currentNavigation && m.t === 'attached') {
    if (!link.receive && m.materializedFrom) materializeComposerDraft(expectedId, m.materializedFrom, m.sel);
    if (m.closed || m.ready === false && !link.preload) link.binding = null;
    else {
      link.binding = { ...(link.binding?.sel === m.sel ? link.binding : {}), ...m };
      if (m.chat) link.binding.cached = !!m.cached;
      if (usesServiceEntry(m.app) && winBinding?.target.computer === expectedId
          && winBinding.target.win === m.app && !winBinding.target.windowId) winBinding.target.windowId = m.windowId;
    }
  }
  if (currentNavigation && !link.receive && m.t === 'codexAccount' && m.sel && link.binding?.sel === m.sel)
    invalidateQuotaAccount(computer.id, m.sel, m.account);
  if (currentNavigation && !link.receive && m.t === 'usage' && m.sel && link.binding?.sel === m.sel)
    rememberQuota(quotaKey(computer.id, m.sel), m, link.socket);
  if (currentNavigation && m.t === 'chat' && link.binding?.sel === m.sel) link.binding = { ...link.binding, chat: m.chat, cached: !!m.cached };
  if (currentNavigation && m.t === 'attachFailed') link.binding = null;
  if (currentNavigation && m.t === 'thread' && link.binding?.sel !== m.sel) {
    link.binding = null; link.preload = null; link.finishFirstScreen();
  }
  if (currentNavigation && link.preload) {
    if (m.t === 'attached' && !m.closed) {
      const selection = { win: m.id, windowId: m.windowId || '', threadId: m.threadId || '' };
      link.preload.target = { ...link.preload.target, ...selection };
      updateComputerRecord({ key: computer.key }, selection);
    }
    if (['attachFailed', 'projectTrust'].includes(m.t) || m.t === 'attached' && m.closed) link.preload.outcome = m;
    else if (computerBindingReady(link)) link.preload.outcome = null;
  }
  if (currentNavigation && (computerBindingReady(link) || ['attachFailed', 'projectTrust'].includes(m.t) || m.t === 'attached' && m.closed)) link.finishFirstScreen();
  if (['windows', 'connAgents', 'agentCatalog', 'plans', 'sessionLibrary'].includes(m.t)) link.metadata.set(m.t, m);
  if (sheetKind === 'computer-actions' && ['windows', 'agentCatalog'].includes(m.t)) {
    const tab = $('sheet').querySelector('[data-computer-app][aria-pressed="true"]');
    if (tab?.dataset.computerId === expectedId) showComputerActions(expectedId, tab.dataset.computerApp);
  }
  if (!link.receive) {
    if (m.t === 'settingsResult') receiveSettingsResult(m, socket);
    else retireBackgroundSettingReply(socket, m);
  }
  if (link.receive) link.receive(m);
  else if (m.t === 'sent') confirmSent(m, true, link.expectedId);
  else if (m.t === 'sendFailed') receiveSendFailure(m, link.expectedId, false);
  else if (m.t === 'termSent' || m.t === 'termError' && m.action === 'termSend') receiveTerminalReceipt(m, link.expectedId);
  if (m.t === 'attached' || !wasReady && computerBindingReady(link) || link.metadata.has(m.t)) saveComputerResume(link);
  if (m.t === 'attached' || m.t === 'chat') deliverDeferredOperations(link);
  let statusChanged = false;
  if (link.authed && currentNavigation && !m.cached && m.chat && ['attached', 'chat'].includes(m.t)) {
    const { busy, waiting, waitingText, interactionUnavailable, nativeInteraction, run } = m.chat;
    const pending = nativeInteraction?.question || nativeInteraction?.approval;
    const state = JSON.stringify([m.sel, m.chat.thread, !!busy, waiting, waitingText, interactionUnavailable,
      pending?.turnId, pending?.requestId, run?.id, run?.status]);
    statusChanged = state !== link.overviewState;
    link.overviewState = state;
  }
  if (link.authed && (statusChanged || ['auth', 'agentCatalog', 'agents', 'sessionLibrary'].includes(m.t))) ovInvalidate(expectedId);
  if (statusChanged && link.receive && currentComputer()?.id === expectedId) ovMarkVisibleRun(expectedId);
  if (['auth', 'attached', 'attachFailed'].includes(m.t) || wasReady !== computerBindingReady(link)) ovRender();
  if (link.rejected) socket.close();
  if (currentNavigation && !wasReady && computerBindingReady(link)) recordComputerConnection(link, 'ready');
}

function receiveForegroundEvent(link, m, resumed = false) {
  if (['attached', 'thread', 'chat', 'projectReady', 'attachFailed', 'status'].includes(m.t)
      && m.navigationId != null && m.navigationId !== selectedConversation.serial) return;
  if (m.t === 'pong') return;
  if (m.t === 'auth') return receiveForegroundAuthorization(link, m);
  if (receiveTerminal(m)) return;
  else if (m.t === 'sent') {
    confirmSent(m, true, link.expectedId);
  }
  else if (m.t === 'queueDone') receiveQueueDone(m);
  else if (m.t === 'clickDone') {
    if (finishPermission(m)) return;
    if (m.sel !== viewSel) return;
    const button = [...document.querySelectorAll('#items button[data-item], #qnBar button[data-item]')]
      .find(b => b.dataset.item === String(m.item) && b.dataset.actionId === (m.actionId || ''));
    if (!m.unknown) button?.closest('.btns')?.querySelectorAll('button').forEach(b => { b.disabled = false; });
    if (m.clicked && servicePermissionItem(m.item)) status('已提交审批');
  }
  else if (m.t === 'codexRetryState') {
    if (m.sel === viewSel) status(m.error ? '自动重试结果未确认：' + m.error : `正在自动重试…（${m.count}/${m.limit}）`, !m.error);
  }
  else if (m.t === 'sendFailed') receiveSendFailure(m, link.expectedId);
  else if (m.t === 'questionDone') finishQuestion(m);
  else if (m.t === 'opencodeQuestionDone') finishOpenCodeQuestion(m);
  else if (m.t === 'latency') receiveLatency(m);
  else if (m.t === 'visual') renderVisualState(m);
  else if (m.t === 'visualWindows') { receiveVisualWindows(m); if (mode === 'screen') connContentReady(); }
  else if (m.t === 'imageDone') { finishImageUpload(m); }
  else if (m.t === 'imageEdit') { if (m.sel === viewSel) openImageEditor(m).catch(e => status('图片编辑失败：' + e.message, false)); }
  else if (m.t === 'attachments') { if (m.sel === viewSel) renderAttachments(m.list); }
  else if (m.t === 'chat') receiveChat(m);
  else if (m.t === 'draft') receiveDraft(m);
  else if (m.t === 'draftAck') receiveDraft(m);
  else if (m.t === 'historyPage') receiveHistoryPage(m);
  else if (m.t === 'historyDone') finishHistory(m);
  else if (m.t === 'thread') receiveThreadSelection(m);
  else if (m.t === 'frame') onFrame(m);
  else if (m.t === 'panel') { panel = m.rect; updateTermEmpty(); layoutStage(); }
  else if (m.t === 'connAgents') connAgentResults(m.agents, m.complete !== false);
  else if (m.t === 'compatibility') receiveCompatibility(m);
  else if (m.t === 'agentCatalog') agentCatalogResults(m.agents);
  else if (m.t === 'launchResult') connLaunchResults(m.results);
  else if (m.t === 'windows') { windows = m.list; currentWindow = m.current; if (m.plans) { appPlans = { ...appPlans, ...m.plans }; updateTitle(); } if (sheetKind === 'windows') showWindows(); paintRail(); }
  else if (m.t === 'plans') { if (m.plans) { appPlans = { ...appPlans, ...m.plans }; updateTitle(); if (sheetKind === 'windows') showWindows(); paintRail(); } }
  else if (m.t === 'attached') receiveAttached(m, resumed);
  else if (m.t === 'attachFailed') receiveAttachFailed(m);
  else if (m.t === 'sessionLibrary') receiveSessionLibrary(m);
  else if (m.t === 'sessionChanged') receiveSessionChange(m);
  else if (m.t === 'sessionActions') receiveAgentActions(m);
  else if (m.t === 'sessionBatchProgress') receiveSessionBatch(m);
  else if (m.t === 'projectWindows') showProjectWindows(m);
  else if (m.t === 'agents') receiveAgents(m);
  else if (m.t === 'codexArchived') {
    const conv = String(m.id || '').split(':').slice(2).join(':');
    if (conv) scKeys().then(keys => Promise.all((keys || []).map(async k => {
      const key = String(k).startsWith('m:') ? String(k).slice(2) : String(k);
      if (key.endsWith('|' + conv)) await scClear(key);
    }))).catch(() => {});
  }
  else if (m.t === 'projects') { finishPending(['正在读取项目…', '正在读取文件夹…', '正在新建对话…']); showProjects(m); }
  else if (m.t === 'projectTrust') {
    if (m.sel && m.sel !== viewSel) return;
    capabilityBlock = '请先确认项目是否可信';
    finishPending(['正在打开项目…', '正在新建对话…']);
    showProjectTrust(m);
  }
  else if (m.t === 'projectReady') receiveProjectReady(m);
  else if (m.t === 'docs') showDocs(m);
  else if (m.t === 'settings' || m.t === 'params') receiveSettingSheet(m);
  else if (m.t === 'codexAccount') {
    if (agentFlag(currentApp, 'menu', 'perAccountQuota') && m.sel === viewSel) applyCodexAccount(m);
  }
  else if (m.t === 'codexGoal') receiveCodexGoal(m);
  else if (m.t === 'usage') {
    if (!windowReady || !viewSel || m.sel !== viewSel) return;
    if (agentFlag(currentApp, 'menu', 'perAccountQuota') && m.account != null && m.account !== codexAccounts.get(quotaKey())) return;
    if (m.plan) { appPlans = { ...appPlans, [currentApp]: m.plan }; updateTitle(); }
    renderQuota(m, link.socket);
    if (!m.automatic) finishPending(['正在读取额度…', '正在读取上下文…']);
  }
  else if (m.t === 'fastState') {
    if (m.sel === viewSel && !selectedConversation.navigation) applyFastState(m);
  }
  else if (m.t === 'settingsResult') receiveSettingsResult(m, link.socket);
  else if (m.t === 'menuPicked') finishModelPick(m);
  else if (m.t === 'menu') receiveMenu(m);
  else if (m.t === 'changes') showChanges(m);
  else if (m.t === 'file') { if (m.requestId === fileRequestId && readingFile?.source.isCurrent()) showFile(m); }
  else if (m.t === 'fileMarks') {
    if (m.requestId === fileRequestId && viewing && viewing.path === m.path && String(viewing.host || '') === String(m.host || '')) {
      viewing.marks = m.marks || null;
      viewing.markSource = m.markSource;
      viewing.commit = m.commit;
      viewing.subject = m.subject;
      if (m.newFile) viewing.newFile = true;
      if (m.diff) viewing.diff = m.diff;
      if (editing || documentPreview && documentModeChosen) return;
      const body = $('vBody'), y = body.scrollTop;
      if (documentKind(viewing)) showDocumentSource(viewing);
      else renderFileCode(viewing);
      body.scrollTop = y;
    }
  }
  else if (m.t === 'thought') onThought(m);
  else if (m.t === 'revertConfirm') {
    if (link.socket !== ws || m.sel && m.sel !== viewSel ||
        m.navigationId != null && m.navigationId !== selectedConversation.serial) return;
    const owner = confirmationScope(), sel = viewSel, socket = link.socket;
    const current = () => owner === confirmationScope() && ws === socket;
    (async () => {
      const ok = await ask(m.title ? `${m.title}${m.body ? '\n' + m.body : ''}` : '确认回退？', '确认回退', true);
      if (!current()) return;
      if (!ok) return send({ t: 'revertCancel', sel });
      const apply = m.apply === null || m.apply === undefined ? undefined : await ask('同时撤销这些文件改动吗？\n取消 = 只回退对话，保留文件', '撤销文件', true);
      if (current()) send({ t: 'revertOk', sel, ...(apply === undefined ? {} : { apply }) });
    })();
  }
  else if (m.t === 'trunc') scTrunc(m.from);
  else if (m.t === 'workdirs') showWorkdirs(m);
  else if (m.t === 'mentions') onMentions(m);
  else if (m.t === 'codexSkills') showCodexSkills(m.rows || []);
  else if (m.t === 'unqueued') {
    if (m.sel && m.sel !== viewSel) return;
    const scope = messageScope();
    const original = submittedMessages.findLast(row => row.scope === scope && row.queueId === m.id);
    const recovered = original?.text || m.text;
    text.value = text.value.trim() ? `${text.value.replace(/\s+$/, '')}\n${recovered}` : recovered;
    if (agentFlag(currentApp, 'composer', 'resyncOnInput')) text.dispatchEvent(new Event('input', { bubbles: true }));
    else autosize();
    text.focus();
    status('已取出，放回输入框');
  }
  else if (m.t === 'saved') onSaved(m);
  else if (m.t === 'status') { if (!m.ok) pendingAgentOpen = ''; clearSwitchWatch(); status(m.msg, m.ok); }
}
