  const selCardId = () => doc.querySelector('[data-sidebar-item-key] [data-active="true"]')?.closest('[data-sidebar-item-key]')?.getAttribute('data-sidebar-item-key')?.slice(4) || '';
  const codexNativeModule = async kind => {
    const nativeDocument = doc, realm = nativeDocument.defaultView;
    const current = () => {
      if (!realm || nativeDocument.defaultView !== realm || realm.document !== nativeDocument)
        throw new Error('Codex 原生文档已切换，请重新读取');
      if (realm !== window) throw new Error('Codex 原生模块必须在已绑定的原生 frame 中读取');
    };
    current();
    const documents = window.__remoteAgentNativeModuleDocuments ||= new WeakMap();
    let entry = documents.get(nativeDocument);
    if (!entry || entry.realm !== realm || entry.draftDocumentVersion !== 1) documents.set(nativeDocument, entry = { realm, draftDocumentVersion: 1, modules: new Map() });
    const modules = entry.modules;
    const remember = (key, load) => {
      if (!modules.has(key)) {
        const pending = Promise.resolve().then(load);
        modules.set(key, pending);
        pending.catch(() => { if (modules.get(key) === pending) modules.delete(key); });
      }
      return modules.get(key);
    };
    const bounded = async (load, milliseconds, message, controller) => {
      let timer;
      try {
        return await Promise.race([Promise.resolve().then(load), new Promise((_, reject) => {
          timer = setTimeout(() => { reject(new Error(message)); controller?.abort(); }, milliseconds);
        })]);
      } finally { clearTimeout(timer); }
    };
    const bindingsFor = (role, source) => {
      const names = new Map(source.match(/\bexport\s*\{([^}]+)\}/)[1].split(',').map(entry => {
        const [local, exported = local] = entry.trim().split(/\s+as\s+/);
        return [local, exported];
      }));
      if (role === 'scope') return { scope: names.get(source.match(/function ([\w$]+)\([^)]*\)\{[^}]*\.retainedScopeEntries\.get\([^}]*new Map\([^}]*\.chain\)/)[1]) };
      if (role === 'questions') return { groups: names.get(source.match(/function [\w$]+\(([\w$]+),[\w$]+,[\w$]+\)\{\1\.set\(([\w$]+),[\w$]+\([\w$]+\),[\w$]+=>\{[^{}]*new Map/)[2]) };
      if (role === 'composer') {
        const state = source.match(/([\w$]+)=[\w$]+\([\w$]+,\(\{get:([\w$]+)\}\)=>\(\{\.\.\.\2\([\w$]+\),prompt:\2\(([\w$]+)\)\}\)\)/);
        const edit = source.match(/function ([\w$]+)\([^)]*\)\{let [\w$]+=[\w$]+\.get\([\w$]+\)\?\?\{prompt:(?:``|""|''),pullRequestChecks:\[\]\}/);
        const documentRoles = {"retainedDocument": ["function ([\\w$]+)\\(([\\w$]+)\\)\\{let ([\\w$]+)=\\2\\.get\\([\\w$]+\\)\\?\\.prompt;if\\(\\3==null\\|\\|typeof \\3==\\x60string\\x60\\)return;let ([\\w$]+)=[\\w$]+\\(\\3\\);return \\4==null\\?void 0:\\{document:\\4,plainTextMode:\\3\\.plainTextMode\\}\\}", 1], "writeDocument": ["function ([\\w$]+)\\(([\\w$]+),([\\w$]+),([\\w$]+)\\)\\{let [\\w$]+=\\{document:\\3\\.toJSON\\(\\),plainTextMode:\\4\\},[\\w$]+=[\\w$]+\\(\\3,\\4\\);", 1], "plainText": ["getPlainText\\(\\{preserveLinkMarkers:([\\w$]+)=!1\\}=\\{\\}\\)\\{return ([\\w$]+)\\(this\\.view\\.state\\.doc,\\{preserveLinkMarkers:\\1,preserveTextLinkMarks:!0\\}\\)\\.content\\}", 2]};
        const documentBindings = Object.fromEntries(Object.entries(documentRoles).map(([role, [pattern, group]]) => {
          const matches = [...source.matchAll(new RegExp(pattern, 'g'))];
          const binding = matches.length === 1 && names.get(matches[0][group]);
          if (!binding) throw new Error('Codex 原生文档接口未唯一确认：' + role);
          return [role, binding];
        }));
        return { state: names.get(state[1]), text: names.get(state[3]), editDraft: names.get(edit[1]), ...documentBindings };
      }
      const create = source.match(/function ([\w$]+)\([^)]*\)\{return new ([\w$]+)\(\{scope:[^}]*dynamicTools:/);
      const initializeClass = [...source.matchAll(/var ([\w$]+);function ([\w$]+)\(\)/g)].find(match => match[1] === create[2])[2];
      const initialize = [...source.matchAll(/function ([\w$]+)\(\)\{return\([\w$]+=[\w$]+\(\(\(\)=>\{([^{}]*)\}/g)]
        .find(match => names.has(match[1]) && [...match[2].matchAll(/([\w$]+)\(\)/g)].some(call => call[1] === initializeClass))[1];
      return { initialize: names.get(initialize), createInputs: names.get(create[1]) };
    };
    const graph = kind === 'questions' ? 'questionsGraph' : 'graph';
    const graphPromise = remember(graph, async () => {
      current();
      const deadline = Date.now() + 6000;
      const markers = kind === 'questions' ? { questions: /selectedQuestionKey:[\w$]+,questionIds:\[[\w$]+\.itemId\]/ }
        : { scope: '.retainedScopeEntries.get(', composer: 'discardRetainedDraft', creation: 'async readCreationInputs(' };
      const first = [...nativeDocument.scripts].find(script => script.src)?.src;
      if (!first) throw new Error('Codex 原生文档未提供脚本入口');
      const pending = [first], seen = new Set(pending), found = {};
      for (const url of pending) {
        current();
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('Codex 原生模块图读取超时');
        const controller = new realm.AbortController();
        const source = await bounded(async () => {
          const response = await realm.fetch(url, { signal: controller.signal });
          if (!response.ok) throw new Error('Codex 原生模块读取失败：HTTP ' + response.status);
          return response.text();
        }, Math.min(2000, remaining), 'Codex 原生模块读取超时', controller);
        current();
        if (Date.now() >= deadline) throw new Error('Codex 原生模块图读取超时');
        for (const [role, marker] of Object.entries(markers)) if (!found[role] && (typeof marker === 'string' ? source.includes(marker) : marker.test(source))) found[role] = { url, bindings: bindingsFor(role, source) };
        if (Object.keys(found).length === Object.keys(markers).length) return found;
        for (const match of source.matchAll(/\b(?:from\s*|import\s*\(\s*)["'`]([^"'`]+\.js)["'`]/g)) {
          const next = new URL(match[1], url).href;
          if (!seen.has(next)) { seen.add(next); pending.push(next); }
        }
      }
      throw new Error('Codex 原生输入模块未提供所需入口');
    });
    const result = await remember(kind, async () => {
      const { url, bindings } = (await graphPromise)[kind];
      current();
      const native = await bounded(() => import(url),
        2000, 'Codex 原生模块加载超时');
      current();
      if (kind === 'scope') return native[bindings.scope];
      if (kind === 'creation') { native[bindings.initialize](); return native[bindings.createInputs]; }
      return Object.fromEntries(Object.entries(bindings).map(([role, name]) => [role, native[name]]));
    });
    current();
    return result;
  };
  const codexComposerScope = async (id, required = true) => {
    const [composer, retainedScope] = await Promise.all([codexNativeModule('composer'), codexNativeModule('scope')]);
    const nodes = new Set(), pending = [...codexHistoryScopes()];
    while (pending.length) {
      const node = pending.pop();
      if (nodes.has(node)) continue;
      nodes.add(node);
      if (node.parent) pending.push(node.parent);
      for (const entries of node.retainedScopeEntries.values()) for (const entry of entries.values()) pending.push(entry.node);
    }
    const node = [...nodes].find(node => node.token.__scopeBrand === 'ComposerScope' && (node.value.conversationId || '') === (id || ''));
    if (!node) {
      if (required) throw new Error('所选 Codex 会话的原生输入状态尚未就绪');
      return null;
    }
    const parents = [];
    for (let parent = node; parent; parent = parent.parent) parents.push(parent);
    const chain = new Map(parents.map(parent => [parent.token.id, parent]));
    const scope = retainedScope({ chain }, node.token, node.key);
    return { scope, composer };
  };
  const codexConversationDraft = async (id, text, expected, format) => {
    const { scope, composer } = await codexComposerScope(id);
    // Editable text and the persisted native prompt are different representations.
    // Native submission receipts and expected comparisons use persisted text.
    const editor = () => {
      const controller = codexComposerProps(codexPromptEl(), id)?.find(props => props.composerController)?.composerController;
      const element = controller?.view?.dom;
      return controller && typeof controller.getPlainText === 'function' && element?.ownerDocument === doc
        && element.isConnected && doc.defaultView.document === doc && codexVisibleThread() === (id || '') ? controller : null;
    };
    const plain = format === 'plain' || format === 'snapshot', controller = editor();
    const readPlain = () => {
      if (controller) {
        if (editor() !== controller) throw new Error('Codex 原生草稿输入已切换，结果待核对');
        return controller.getPlainText();
      }
      const retained = composer.retainedDocument(scope);
      if (retained?.document && typeof retained.plainTextMode === 'boolean')
        return composer.plainText(retained.document, nativeValue({ preserveLinkMarkers: false, preserveTextLinkMarks: true })).content;
      if (scope.get(composer.text) === '') return '';
      throw new Error('所选 Codex 后台草稿没有可核验的原生纯文本文档');
    };
    if (text !== undefined && (expected === undefined || scope.get(composer.text) === expected)) {
      if (controller) {
        // Dispatch once. An unconfirmed edit must never trigger another writer.
        if (!setComposerDraft(text, id)) throw new Error('Codex 原生输入尚未确认草稿');
      } else if (plain) {
        const retained = composer.retainedDocument(scope);
        if (!retained?.document || typeof retained.plainTextMode !== 'boolean')
          throw new Error('所选 Codex 后台草稿缺少原生文档或文本模式，未写入');
        const schema = retained.document.type.schema;
        const paragraphs = text.split('\n').map(line => schema.nodes.paragraph.create(null, line ? schema.text(line) : null));
        const document = schema.nodes.doc.create(null, paragraphs);
        composer.writeDocument(scope, document, retained.plainTextMode);
        const after = composer.retainedDocument(scope);
        if (!after?.document?.eq(document) || after.plainTextMode !== retained.plainTextMode)
          throw new Error('Codex 后台原生草稿回执未确认');
      } else composer.editDraft(scope, draft => { draft.prompt = text; });
    }
    if (controller && editor() !== controller) throw new Error('Codex 原生草稿输入已切换，结果待核对');
    if (!plain) return scope.get(composer.text);
    const prompt = readPlain();
    return format === 'snapshot' ? { prompt, serializedPrompt: scope.get(composer.text),
      draftEditedAt: doc.defaultView.__remoteAgentDraftEdits?.get(id) || 0 } : prompt;
  };
  const pickComposer = eds => chooseComposer(doc, eds);
  const composerSlate = ed => codexFiberProps(ed, Infinity).flatMap(p => Object.values(p || {}))
    .find(v => v && typeof v === 'object' && typeof v.apply === 'function' && Array.isArray(v.children));
  const composerDraft = () => {
    if (document.getElementById('active-frame')) return codexPromptText() || '';
    const ed = composerTarget(doc);
    if (!ed) return '';
    if (ed.hasAttribute('data-slate-editor')) {
      const slate = composerSlate(ed);
      return slate.children.map((_, i) => slate.string([i])).join('\n').replace(/\n+$/g, '');
    }
    return (ed.innerText || '').replace(/\n+$/g, '');
  };
  const composerFocused = () => {
    const a = doc.activeElement;
    const ed = composerTarget(doc);
    return !!ed && ed.contains(a);
  };
  const queueEditing = () => document.getElementById('active-frame')
    ? codexQueueController()?.editingMessageId || ''
    : [...doc.querySelectorAll('[data-editing-queue-item-id]')].find(vis)?.dataset.editingQueueItemId || '';
  const queueText = (id, includeEditing = true) => {
    if (queueEditing() === id) return includeEditing ? document.getElementById('active-frame') ? codexPromptText() : composerDraft() : undefined;
    return (document.getElementById('active-frame') ? codexQueued(true) : queued(true)).find(item => item.id === id)?.t;
  };
  const cursorQueue = data => data?.capabilities.find(capability => typeof capability.saveEditedItemBackToQueue === 'function');
  const saveQueueEdit = id => {
    const data = cursorSessionServices()?.data.getComposerDataIfLoaded(activeThread());
    const queue = cursorQueue(data);
    const item = queue?.getQueueItems().find(item => item.id === id);
    if (!item || queueEditing() !== id) return false;
    const original = queue.toComposerQueueItem(item);
    queue.saveEditedItemBackToQueue({ query: data.text, extras: { ...original.extras, richText: data.richText } });
    return true;
  };
  // Write the composer via the editor's own API (no keyboard, no focus). Returns true only when it worked.
  const setComposerDraft = (text, expectedThread) => {
    text = String(text ?? '');
    if (expectedThread !== undefined || remoteContext?.app === 'codex' || document.getElementById('active-frame')) {
      // Codex keeps its current EditorView on the native composer controller.
      const ed = codexPromptEl();
      const controller = codexComposerProps(ed, expectedThread)?.find(p => p.composerController)?.composerController;
      const view = controller?.view;
      if (!view) return false;
      const schema = view.state.schema;
      const paragraphs = text.split('\n').map(line => schema.nodes.paragraph.create(null, line ? schema.text(line) : null));
      view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, paragraphs));
      return controller.getPlainText() === text;
    }
    const ed = composerTarget(doc);
    if (!ed) return false;
    // Cursor tiptap keeps the Editor on the DOM node.
    const cmd = ed.editor?.commands;
    if (cmd?.setContent) {
      const content = [{ type: 'paragraph', content: String(text).split('\n').flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]) }];
      cmd.setContent({ type: 'doc', content });
      return composerDraft() === text.replace(/\n+$/g, '');
    }
    const lexical = ed.__lexicalEditor;
    if (lexical) {
      lexical.update(() => {
        const root = lexical.getEditorState()._nodeMap.get('root');
        const Paragraph = lexical._nodes.get('paragraph').klass, Text = lexical._nodes.get('text').klass, LineBreak = lexical._nodes.get('linebreak').klass;
        const paragraph = new Paragraph();
        text.split('\n').forEach((line, i) => {
          if (i) paragraph.append(new LineBreak());
          if (line) paragraph.append(new Text(line));
        });
        root.clear(); root.append(paragraph);
      }, { discrete: true });
      return composerDraft() === text.replace(/\n+$/g, '');
    }
    // Devin Slate: find the editor object on the fiber.
    const slate = composerSlate(ed);
    if (slate) {
      let path = [], node = { children: slate.children }, last = { text: '' };
      while (node?.children?.length) { path.push(node.children.length - 1); node = node.children[node.children.length - 1]; }
      if (node && typeof node.text === 'string') last = node;
      const range = { anchor: { path: [0, 0], offset: 0 }, focus: { path, offset: last.text.length } };
      if (typeof slate.select === 'function') slate.select(range);
      else slate.apply({ type: 'set_selection', properties: null, newProperties: range });
      if (typeof slate.deleteFragment === 'function') slate.deleteFragment();
      else slate.delete({ at: range });
      text.split('\n').forEach((line, i) => {
        if (i) slate.insertBreak();
        if (line) slate.insertText(line);
      });
      return composerDraft() === text.replace(/\n+$/g, '');
    }
    return false;
  };
  // Typeahead queries restore the native document and selection, including existing reference chips.
  const composerQuery = (text, caret, restore = false) => {
    if (restore) {
      const undo = doc.__remoteMentionRestore;
      delete doc.__remoteMentionRestore;
      if (undo) undo();
      return true;
    }
    const codex = !!document.getElementById('active-frame');
    const ed = codex ? codexPromptEl() : pickComposer([...doc.querySelectorAll('[data-slate-editor="true"][contenteditable="true"]')].filter(vis));
    if (!ed) throw new Error('没找到搜索使用的输入框');
    if (codex) {
      const view = codexFiberProps(ed, Infinity).find(p => p.composerController).composerController.view;
      const before = view.state;
      doc.__remoteMentionRestore = () => {
        const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, before.doc.content);
        view.dispatch(tr.setSelection(before.selection.constructor.fromJSON(tr.doc, before.selection.toJSON())));
      };
      setComposerDraft(text);
      ed.focus();
      const selection = view.state.selection.constructor.near(view.state.doc.resolve(caret + 1));
      view.dispatch(view.state.tr.setSelection(selection));
    } else {
      const slate = composerSlate(ed);
      const children = structuredClone(slate.children), selection = structuredClone(slate.selection);
      doc.__remoteMentionRestore = () => {
        children.forEach((node, n) => slate.apply({ type: 'insert_node', path: [n], node }));
        for (let n = slate.children.length - 1; n >= children.length; n--) slate.apply({ type: 'remove_node', path: [n], node: slate.children[n] });
        slate.apply({ type: 'set_selection', properties: slate.selection, newProperties: selection });
      };
      setComposerDraft(text);
      ed.focus();
      const lines = text.slice(0, caret).split('\n');
      const point = { path: [lines.length - 1, 0], offset: lines.at(-1).length };
      slate.apply({ type: 'set_selection', properties: slate.selection, newProperties: { anchor: point, focus: point } });
    }
    return true;
  };
  const readDevinUsage = async (refresh = false) => {
    const { api, UserStatus } = devinAccountServices() || {};
    const auth = api?.auth;
    if (typeof UserStatus?.fromBinary !== 'function' || !auth) return { missing: true, quota: [], limits: [] };
    let confirmed = false, refreshError;
    if (refresh) {
      const stop = auth.onDidChangeUserStatus(() => { confirmed = true; });
      try {
        await api.executeCommand('devin.updatePlanInfo');
        if (!confirmed) refreshError = '原生账户未确认额度刷新';
      } catch (error) {
        refreshError = String(error.message || error);
      } finally {
        stop();
      }
    }
    // React can still hold the previous account value after the native refresh resolves.
    const binary = auth.getUserStatusBinaryBase64();
    const status = binary && UserStatus.fromBinary(Uint8Array.from(atob(binary), c => c.charCodeAt(0))).planStatus;
    if (!status) return { missing: true, quota: [], limits: [] };
    const info = status.planInfo || {};
    return {
      missing: false, quota: [], plan: info.planName,
      ...(refresh && confirmed && !refreshError ? { updated: Date.now() } : { cached: true, ...(refreshError ? { refreshError } : {}) }),
      limits: [['每日额度', status.dailyQuotaRemainingPercent, status.dailyQuotaResetAtUnix, info.hideDailyQuota],
        ['每周额度', status.weeklyQuotaRemainingPercent, status.weeklyQuotaResetAtUnix, info.hideWeeklyQuota]]
        .filter(([, , , hidden]) => !hidden)
        .map(([label, pct, reset]) => ({
          label, kind: 'limit', basis: 'remaining', pct: Number.isFinite(pct) ? pct : null,
          reset: Number(reset) ? new Date(Number(reset) * 1000).toLocaleString('zh-CN') : '',
        })),
      extra: status.overageBalanceMicros == null ? '' : new Intl.NumberFormat('en-US', {
        style: 'currency', currency: 'USD',
      }).format(Number(status.overageBalanceMicros) / 1000000),
    };
  };
  const codexRootProps = () => {
    const roots = [...doc.querySelectorAll('[data-composer-body], [data-response-annotation-conversation], [data-request-input-dismiss]')];
    const el = roots.find(vis) || roots[0];
    return el ? codexFiberProps(el, Infinity) : [];
  };
  const codexQueryClient = () => codexRootProps().find(p => typeof p.value?.getQueryData === 'function')?.value || null;
  const openCodexThread = async id => {
    const router = codexRootProps().find(p => typeof p.value?.router?.navigate === 'function')?.value.router;
    if (!router) return false;
    await router.navigate(`/local/${id}`);
    return true;
  };
  const codexWorkspaceRoots = () => codexQueryClient()?.getQueryData(['vscode', 'workspace-root-options', '{"hostId":"local"}'])?.roots || [];
  const codexCurrentProject = () => {
    const meta = codexQueryClient()?.getQueryData(['recent-conversations-meta', 'updated_at', '[]', 'live'])?.find(t => t.conversationId === codexThread());
    return { root: meta?.cwd || codexWorkspaceRoots()[0] || '', host: meta?.hostId && meta.hostId !== 'local' ? meta.hostId : '' };
  };
  const refreshCodexUsage = async (refresh = true, waitForAccount = false) => {
    const host = remoteContext?.host || 'local';
    const requestForView = () => {
      const scopes = codexHistoryScopes();
      const manager = codexConversationManager(codexThread(), scopes, host);
      if (manager?.requestClient) return { client: manager.requestClient, manager,
        request: (method, params) => manager.requestClient.sendRequest(method, nativeValue(params)) };
      for (const scope of scopes) for (const bindings of scope.familyBindings.values()) {
        const connection = codexHistoryBinding(scope, bindings.get(host))?.get();
        const rpc = connection?.status === 'ready' && connection.client?.hostId === host && connection.client.rpc;
        if (typeof rpc?.sendRequest === 'function') return { client: rpc, request: (method, params) =>
          doc.defaultView.Reflect.apply(rpc.sendRequest, rpc, [method, nativeValue(params), nativeValue({ priority: 'critical' })]) };
      }
      return null;
    };
    let owner = requestForView();
    if (!owner && waitForAccount) {
      const deadline = Date.now() + 6000;
      while (!owner && !codexNeedsLogin() && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
        owner = requestForView();
      }
    }
    if (!owner) {
      if (codexNeedsLogin()) {
        const account = { account: null, requiresOpenaiAuth: true };
        return refresh === 'snapshot' ? { account } : account;
      }
      return null;
    }
    const { request, manager, client } = owner;
    if (refresh !== 'snapshot') return refresh ? request('account/rateLimits/read', {}) : request('account/read', { refreshToken: false });
    let changed = false;
    const subscription = manager?.subscribeAuthStatus?.(() => { changed = true; });
    try {
      const account = await request('account/read', { refreshToken: false });
      if (!account || changed || requestForView()?.client !== client) return null;
      if (account.account?.type !== 'chatgpt') return { account };
      let limits, failed = false;
      try { limits = await request('account/rateLimits/read', {}); }
      catch { failed = true; }
      if (requestForView()?.client !== client || doc.defaultView.document !== doc) return null;
      return { account, limits, changed: changed || !subscription && !limits?.accountId, failed };
    } finally {
      if (typeof subscription === 'function') subscription();
      else subscription?.unsubscribe();
    }
  };

  // Named controls in Cursor's UI; each entry lists fallbacks from newest to oldest Cursor layouts.
  // Devin's permission mode: a chip in the prompt toolbar (Code / Smart / Ask / Plan / Bypass Permissions). Its menu
  // only opens for real mouse events (a JS click does nothing), rows are role=menuitem with a description and a
  // second trailing svg on the current one.
  const DEVIN_MODES = ['Code', 'Smart', 'Ask', 'Plan', 'Bypass Permissions'];
  const devinModeChip = () => !devinSurface() ? null : [...document.querySelectorAll('button[aria-haspopup="menu"]')]
    .find(b => vis(b) && b.getBoundingClientRect().y > 120 && DEVIN_MODES.some(label => nativeLabel((b.innerText || '').trim(), label)));
  const devinModeRows = () => [...document.querySelectorAll('[role="menuitem"]')].filter(e => vis(e) && DEVIN_MODES.some(label => nativeLabel((e.innerText || '').trim().split('\n')[0], label)))
    .map(e => {
      const lines = (e.innerText || '').split('\n').map(x => x.trim()).filter(Boolean);
      return { el: e, label: lines[0], desc: lines[1] || '', checked: e.querySelectorAll(':scope > svg').length > 1 };
    });
