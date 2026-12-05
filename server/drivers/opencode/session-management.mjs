import { localFilePath } from '../../../lib/platform.mjs';
import { invalidateSelection } from '../../../lib/auth.mjs';
import { publishSessionChange, removeLibrarySession } from '../../../lib/session-library.mjs';
import { openCodeSessionMissing } from './client.mjs';
import { sessionRoute } from './native-operations.mjs';

export async function manageOpenCodeSession(openCode, id, action, name, { signal, unprojectedDirectory, lenientJson = false } = {}) {
  const session = openCode.sessions.get(id);
  if (!session && !unprojectedDirectory) throw new Error('OpenCode 会话已不存在，请刷新列表');
  const directory = unprojectedDirectory || session.directory;
  const route = sessionRoute(id);
  if (action === 'actions') return { actions: ['rename', 'archive', 'delete'] };
  if (action === 'rename') {
    const updated = await openCode.client.request(route, { directory, method: 'PATCH', body: { title: name }, signal });
    updated.directory = localFilePath(updated.directory);
    openCode.sessions.set(id, updated);
    publishSessionChange('opencode', id, { action: 'rename', title: updated.title });
  } else if (action === 'archive') {
    await openCode.client.request(route, { directory, method: 'PATCH', body: { time: { archived: Date.now() } }, signal });
    openCode.forgetSession(id);
    publishSessionChange('opencode', id, { action: 'archive' });
  } else if (action === 'delete' || action === 'remove') {
    const target = { app: 'opencode', threadId: id, project: { root: directory, host: '' } };
    let deleted;
    try {
      deleted = await openCode.client.request(route, { directory, method: 'DELETE', signal, lenientJson });
    } catch (error) {
      if (!unprojectedDirectory && openCodeSessionMissing(error)) invalidateSelection(target);
      throw error;
    }
    if (unprojectedDirectory) return deleted;
    if (deleted !== true) throw new Error('OpenCode 尚未确认删除会话，请核对原生状态');
    invalidateSelection(target);
    openCode.forgetSession(id);
    removeLibrarySession('opencode', id, 'delete');
  } else throw new Error('不支持的 OpenCode 会话操作');
  openCode.changed();
  return { ok: true };
}
