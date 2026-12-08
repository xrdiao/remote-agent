  const selCardId = () => doc.querySelector('[data-sidebar-item-key] [data-active="true"]')?.closest('[data-sidebar-item-key]')?.getAttribute('data-sidebar-item-key')?.slice(4) || '';
  const pickComposer = eds => chooseComposer(doc, eds);
  const composerSlate = ed => rendererFiberProps(ed, Infinity).flatMap(p => Object.values(p || {}))
    .find(v => v && typeof v === 'object' && typeof v.apply === 'function' && Array.isArray(v.children));
  const composerDraft = () => {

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
  const queueEditing = () => [...doc.querySelectorAll('[data-editing-queue-item-id]')].find(vis)?.dataset.editingQueueItemId || '';
  const queueText = (id, includeEditing = true) => {
    if (queueEditing() === id) return includeEditing ? composerDraft() : undefined;
    return (legacyQueueRows(true)).find(item => item.id === id)?.t;
  };
  const saveQueueEdit = id => {
    const data = editorSessionServices()?.data.getComposerDataIfLoaded(activeThread());
    const queue = cursorQueue(data);
    const item = queue?.getQueueItems().find(item => item.id === id);
    if (!item || queueEditing() !== id) return false;
    const original = queue.toComposerQueueItem(item);
    queue.saveEditedItemBackToQueue({ query: data.text, extras: { ...original.extras, richText: data.richText } });
    return true;
  };
  // Write the composer via the editor's own API (no keyboard, no focus). Returns true only when it worked.
  const setComposerDraft = text => {
    text = String(text ?? '');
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
    const ed = pickComposer([...doc.querySelectorAll('[data-slate-editor="true"][contenteditable="true"]')].filter(vis));
    if (!ed) throw new Error('没找到搜索使用的输入框');
    {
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
