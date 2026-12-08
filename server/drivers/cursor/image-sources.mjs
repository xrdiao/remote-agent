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
