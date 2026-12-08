import { createProjectFolder } from '../../agent/project-paths.mjs';
import { ConversationRef } from '../../session/binding.mjs';
import { SourceRef, projectWritablePath } from '../../session/source-ref.mjs';
import { resolveLocal, writeTextFile } from '../../../lib/files.mjs';
import { uploadAttachments } from '../../../lib/uploads.mjs';

export function nativeProjectRoutes(attach, rootOf) {
  return {
    newProjectChat() { return attach(this, { project: { root: rootOf(this) }, newSession: true }); },
    openProject(message) { return attach(this, { project: { root: message.path }, newSession: message.newSession }); },
    newProject(message) {
      return attach(this, { project: { root: createProjectFolder(message.parent, message.name) }, newSession: true });
    },
  };
}

export function emitNativeAttachments(view, sel = view.selectionKey()) {
  view.emit({ t: 'attachments', sel, list: uploadAttachments(sel, view.deviceId) });
}

export async function resolveNativeProjectFile(binding, reference) {
  const source = new SourceRef('chat-file', { binding, root: binding.nativeProject });
  const file = await resolveLocal({ root: source.root, host: '' }, reference);
  return { ...file, path: await projectWritablePath(source, file.path) };
}

export async function saveNativeProjectFile(view, message, { binding = ConversationRef.capture(view), text = message.text, resolve, verifySelection }) {
  const { path } = await resolve(binding, message.path);
  if (verifySelection) binding.assertCurrent(view);
  const receipt = await writeTextFile(path, text, { expected: message.expected_sha256, requireVersion: true });
  view.emit({ t: 'saved', requestId: message.requestId, path: message.path, host: '', ok: true, ...receipt });
}
