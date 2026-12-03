import { editorWorkbenches } from '../../window-targets.mjs';

export async function readDesktopWindows({ app, url }, report, altKind) {
  const targets = await editorWorkbenches(url);
  const windows = targets.map(target => ({
    id: app + ':' + target.id, title: target.title, ws: target.webSocketDebuggerUrl, port: url, app,
    kind: altKind?.(target.title) || (/\[SSH: /.test(target.title) ? 'ssh' : 'local'),
  }));
  report?.push({ app, windows: windows.length, address: url });
  return windows;
}
