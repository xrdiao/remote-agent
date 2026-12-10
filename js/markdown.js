/* Codex replies whose native Markdown block is not mounted still carry the full source. */
const codexMarkdown = window.markdownit({ html: false, breaks: true });
const markdownFile = RemoteAgentRules.isLocalFileReference;
const markdownLinkValid = codexMarkdown.validateLink.bind(codexMarkdown);
codexMarkdown.validateLink = href => href.startsWith('file://') || markdownLinkValid(href);
const markdownLinkOpen = codexMarkdown.renderer.rules.link_open || ((tokens, n, options, env, self) => self.renderToken(tokens, n, options));
codexMarkdown.renderer.rules.link_open = (tokens, n, options, env, self) => {
  const href = tokens[n].attrGet('href') || '';
  (env.fileLinks ||= []).push(markdownFile(href));
  return env.fileLinks.at(-1) ? `<code data-file="${esc(href)}">` : markdownLinkOpen(tokens, n, options, env, self);
};
codexMarkdown.renderer.rules.link_close = (tokens, n, options, env, self) => env.fileLinks.pop() ? '</code>' : self.renderToken(tokens, n, options);
const markdownCode = (tokens, n) => {
  const text = tokens[n].content.replace(/\n$/, '');
  return RemoteAgentRules.codeBlockHtml(esc(text), esc(text)) + '\n';
};
codexMarkdown.renderer.rules.fence = markdownCode;
codexMarkdown.renderer.rules.code_block = markdownCode;
const markdownImage = codexMarkdown.renderer.rules.image;
const chatImageId = ref => /^chat-image:([a-f0-9]{64}\.[a-z0-9.+-]+)$/i.exec(ref)?.[1] || '';
function replyImageRefs(item) {
  const files = item.imagePaths || {};
  return new Map(Object.entries(item.imageRefs || {}).filter(([, value]) => chatImageId(value))
    .map(([ref, source]) => [codexMarkdown.normalizeLink(ref), { file: Object.hasOwn(files, ref) ? files[ref] : ref, source }]));
}
const replyImageSource = (ref, refs) => refs?.get(codexMarkdown.normalizeLink(ref))?.source || ref;
function chatImageHtml(source, label, preview = true) {
  const id = chatImageId(source);
  const attr = id ? `data-chat-image="${esc(id)}"` : /^(https?:\/\/|data:image\/)/i.test(source) ? `src="${esc(source)}"` : '';
  if (!attr) return '';
  return `<img ${attr}${preview ? ' data-chat-image-preview role="button" tabindex="0"' : ''} alt="${esc(label || '生成的图片')}" style="max-width:100%;border-radius:8px">`;
}
function replyImageHtml(ref, alt, refs) {
  const image = chatImageHtml(replyImageSource(ref, refs), alt);
  const file = refs?.get(codexMarkdown.normalizeLink(ref))?.file || ref;
  return image + (markdownFile(file) ? `<code data-file="${esc(file)}">${esc(alt || file)}</code>` : '');
}
codexMarkdown.renderer.rules.image = (tokens, n, options, env, self) => {
  const href = tokens[n].attrGet('src') || '';
  const refs = env.imageRefs;
  if (markdownFile(href) || /^chat-image:/i.test(href) || refs?.has(codexMarkdown.normalizeLink(href)))
    return replyImageHtml(href, tokens[n].content, refs) || esc(tokens[n].content);
  return markdownImage(tokens, n, options, env, self);
};
function installMarkdownMath(markdown) {
  markdown.inline.ruler.before('escape', 'remote_math', (state, silent) => {
    if (!['$', '\\'].includes(state.src[state.pos])) return false;
    const pattern = new RegExp(TEX_RE.source, 'y');
    pattern.lastIndex = state.pos;
    const match = pattern.exec(state.src);
    if (!match) return false;
    if (!silent) {
      const token = state.push('remote_math', '', 0);
      token.content = (match[1] ?? match[2] ?? match[3] ?? match[4]).trim();
      token.block = match[1] != null || match[2] != null;
    }
    state.pos += match[0].length;
    return true;
  });
  markdown.renderer.rules.remote_math = (tokens, n) => {
    const token = tokens[n], tag = token.block ? 'div' : 'span';
    return `<${tag} class="math" data-tex="${esc(token.content)}">${esc(token.content)}</${tag}>`;
  };
}
installMarkdownMath(codexMarkdown);
function codexReplyHtml(item, imageRefs = replyImageRefs(item)) {
  return item.bodyFormat === 'html' && item.h ? item.h : codexMarkdown.render(item.t || '', { imageRefs });
}

// Separate document renderer: no chat-specific links or attachment behaviour.
const documentMarkdown = window.markdownit({ html: false, breaks: false });
installMarkdownMath(documentMarkdown);
documentMarkdown.core.ruler.after('inline', 'document_tasks', state => {
  for (let i = 2; i < state.tokens.length; i++) {
    const token = state.tokens[i];
    if (token.type !== 'inline' || state.tokens[i - 1].type !== 'paragraph_open'
        || state.tokens[i - 2].type !== 'list_item_open' || token.children?.[0]?.type !== 'text') continue;
    const first = token.children[0], match = /^\[([ xX])\]\s+/.exec(first.content);
    if (!match) continue;
    first.content = first.content.slice(match[0].length);
    const checkbox = new state.Token('document_checkbox', '', 0);
    checkbox.checked = match[1] !== ' ';
    token.children.unshift(checkbox);
    state.tokens[i - 2].attrJoin('class', 'documentTask');
  }
});
documentMarkdown.renderer.rules.document_checkbox = (tokens, n) =>
  '<input type="checkbox" disabled' + (tokens[n].checked ? ' checked' : '') + '> ';
const documentLinkOpen = documentMarkdown.renderer.rules.link_open || markdownLinkOpen;
documentMarkdown.renderer.rules.link_open = (tokens, n, options, env, self) => {
  const token = tokens[n], href = token.attrGet('href') || '';
  if (/^https?:\/\//i.test(href)) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
  } else {
    token.attrSet('data-document-link', href);
    token.attrSet('href', '#');
  }
  return documentLinkOpen(tokens, n, options, env, self);
};
documentMarkdown.renderer.rules.image = (tokens, n) => {
  const token = tokens[n], src = token.attrGet('src') || '';
  const alt = token.content || '';
  // No relative URL may accidentally resolve against the PWA origin.
  if (/^https?:\/\//i.test(src)) return '<img referrerpolicy="no-referrer" loading="lazy" src="' + esc(src) + '" alt="' + esc(alt) + '">';
  return '<img data-document-image="' + esc(src) + '" alt="' + esc(alt) + '">';
};
