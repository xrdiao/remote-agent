import path from 'node:path';

export function cursorImageAssetDir(root, home) {
  const project = root.replace(/[^a-z\d]+/gi, '-').replace(/^-|-$/g, '');
  return path.join(home, '.cursor', 'projects', project, 'assets');
}

export function cursorGeneratedImagePath(tool) {
  if (tool?.name !== 'generate_image' || tool.status !== 'completed') return '';
  let result = tool.result;
  if (typeof result === 'string') {
    try { result = JSON.parse(result); } catch { return ''; }
  }
  // Cursor deserializes the persisted result as a protobuf oneof in the composer.
  const outcome = result?.result;
  if (outcome && outcome.case !== 'success') return '';
  const file = (outcome ? outcome.value : result?.success)?.filePath;
  return typeof file === 'string' && /^(?:file:\/\/|[a-z]:[\\/]|[\\/])/i.test(file) ? file : '';
}

// Shared by the native page closure and the Codex app-server projection.
export function chatImageReaders() {
  const imageExtension = /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i;
  const localImage = source => {
    const file = source.split(/[?#]/, 1)[0];
    if (!/^[a-z][a-z\d+.-]*:/i.test(file) || /^(?:file:\/\/|[a-z]:[\\/])/i.test(file)) {
      try { return imageExtension.test(decodeURIComponent(file)); }
      catch { return imageExtension.test(file); }
    }
    return false;
  };
  const dataImage = (value, mime = '') => {
    const encoded = /^data:(image\/[\w.+-]+);base64,([a-z\d+/]+={0,2})$/i.exec(value);
    const data = encoded?.[2] || value;
    const declared = (encoded?.[1] || mime).toLowerCase().replace(/^image\/jpg$/, 'image/jpeg')
      .replace(/^image\/apng$/, 'image/png').replace(/^image\/vnd\.microsoft\.icon$/, 'image/x-icon');
    if (!encoded && !/^[a-z\d+/]+={0,2}$/i.test(data) || data.length % 4 === 1 || /=$/.test(data) && data.length % 4) return '';
    let head;
    try { head = atob(data.slice(0, 128)); } catch { return ''; }
    const inferred = head.startsWith('\x89PNG\r\n\x1a\n') ? 'image/png'
      : head.startsWith('\xff\xd8\xff') ? 'image/jpeg'
      : /^GIF8[79]a/.test(head) ? 'image/gif'
      : /^RIFF[\s\S]{4}WEBP/.test(head) ? 'image/webp'
      : /^BM/.test(head) ? 'image/bmp'
      : head.startsWith('\x00\x00\x01\x00') ? 'image/x-icon'
      : /^.{4}ftyp(?:avif|avis)/s.test(head) ? 'image/avif'
      : /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(head) ? 'image/svg+xml' : '';
    return inferred && (!declared || inferred === declared) ? `data:${inferred};base64,${data}` : '';
  };
  const imageSource = value => {
    if (typeof value !== 'string') return '';
    const src = value.trim();
    if (!src || /[\x00-\x1f\x7f]/.test(src)) return '';
    if (/^data:image\//i.test(src)) return dataImage(src);
    if (/^(?:https?:\/\/|blob:|codex-image:|codex-file:|chat-image:)/i.test(src) || localImage(src)) return src;
    return '';
  };
  const mergeImageSources = (...arrays) => [...new Set(arrays.flat().filter(value => typeof value === 'string' && value))];
  const isImageTool = name => /(?:^|[^a-z])(?:image[_-]?gen(?:eration)?|generat(?:e|ed)[_-]?image|view[_-]?image)(?:$|[^a-z])/i.test(name || '');

  const markdownImageSources = text => {
    if (typeof text !== 'string' || !text) return [];
    let fence = '';
    const lines = text.split(/\r?\n/).filter(line => {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = '';
        return false;
      }
      if (marker) { fence = marker[1]; return false; }
      return !/^(?: {4}|\t)/.test(line);
    });
    const images = [], definitions = new Map();
    const source = lines.join('\n').replace(/(`+)([^`\n]+)\1/g, (whole, ticks, code) => {
      const value = code.trim();
      if (localImage(value) && /^(?:file:\/\/|[a-z]:[\\/]|\.\.?[\\/]|[\\/])/i.test(value)) images.push(value);
      return ' '.repeat(whole.length);
    });
    const normalize = value => value.trim().replace(/\s+/g, ' ').toLowerCase();
    for (const match of source.matchAll(/^ {0,3}\[([^\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s<>]+))/gm))
      definitions.set(normalize(match[1]), match[2] || match[3]);
    for (const match of source.matchAll(/(?<!\\)(!)?\[(?:\\.|[^\]\\\n])*\]\([ \t]*(?:<([^>\n]+)>|((?:\\.|[^\s\\()]|\([^()\n]*\))+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^\n()]*\)))?[ \t]*\)/g)) {
      const value = (match[2] || match[3]).replace(/\\([()<>])/g, '$1');
      if (match[1] || localImage(value)) images.push(imageSource(value));
    }
    for (const match of source.matchAll(/(?<!\\)!\[([^\]\n]+)\](?:\[([^\]\n]*)\])?(?!\()/g))
      images.push(imageSource(definitions.get(normalize(match[2] || match[1]))));
    for (const match of source.matchAll(/<(file:\/\/[^>\n]+)>/gi)) if (localImage(match[1])) images.push(match[1]);
    return mergeImageSources(images);
  };

  const nativeImageSources = (value, imageResult = false) => {
    const images = [];
    const visit = (node, image, depth) => {
      if (!node || depth > 8) return;
      if (typeof node === 'string') {
        if (image || /^data:image\//i.test(node)) images.push(imageSource(node));
        return;
      }
      if (Array.isArray(node)) { node.forEach(part => visit(part, image, depth + 1)); return; }
      const type = String(node.type || '').replace(/[_-]/g, '').toLowerCase();
      const mime = typeof (node.mimeType ?? node.mime_type) === 'string' ? (node.mimeType ?? node.mime_type) : '';
      const typed = /^(?:image|inputimage|outputimage|localimage|imageview|generatedimage|imagegeneration|imageurl)$/.test(type) || /^image\//i.test(mime);
      if (image || typed) {
        const ref = [node.path, node.savedPath, node.saved_path, node.url, node.src].map(imageSource).find(Boolean);
        if (ref) images.push(ref);
        else if (typeof node.data === 'string' || typeof node.base64 === 'string')
          images.push(dataImage(typeof node.data === 'string' ? node.data : node.base64, /^image\//i.test(mime) ? mime : ''));
        if (node.src && typeof node.src === 'object') visit(node.src, true, depth + 1);
      }
      for (const key of ['image', 'images', 'image_url', 'imageUrl', 'generatedImage', 'generatedImages', 'outputImage', 'outputImages', 'partialImage'])
        visit(node[key], true, depth + 1);
      for (const key of ['content', 'contentItems', 'content_items', 'output', 'result', 'structuredContent', 'structured_content', 'resource'])
        visit(node[key], image, depth + 1);
    };
    visit(value, imageResult, 0);
    return mergeImageSources(images);
  };
  const generatedImageSources = item => {
    if (item.failure || item.status === 'failed') return [];
    if (['inProgress', 'in_progress'].includes(item.status)) {
      const preview = item.partialImage || item.result;
      const binary = typeof preview === 'string' ? dataImage(preview.trim()) : '';
      const images = binary ? [binary] : nativeImageSources(preview, true);
      if (images.length) return images;
    }
    const saved = imageSource(item.savedPath || item.saved_path || item.path);
    if (saved) return [saved];
    if (item.fileId && (!item.status || ['complete', 'completed'].includes(item.status))) return ['codex-file:' + item.fileId];
    const sources = nativeImageSources(item, true);
    if (sources.length) return sources;
    const result = item.result || item.partialImage;
    const encoded = typeof result === 'string' ? dataImage(result.trim()) : '';
    return encoded ? [encoded] : [];
  };
  return { imageSource, markdownImageSources, nativeImageSources, generatedImageSources, mergeImageSources, isImageTool };
}
