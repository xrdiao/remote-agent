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
codexMarkdown.inline.ruler.before('escape', 'remote_math', (state, silent) => {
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
codexMarkdown.renderer.rules.remote_math = (tokens, n) => {
  const token = tokens[n], tag = token.block ? 'div' : 'span';
  return `<${tag} class="math" data-tex="${esc(token.content)}">${esc(token.content)}</${tag}>`;
};
function codexReplyHtml(item, imageRefs = replyImageRefs(item)) {
  return item.bodyFormat === 'html' && item.h ? item.h : codexMarkdown.render(item.t || '', { imageRefs });
}
