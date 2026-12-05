import { readDesktopWindows } from '../shared/window-discovery.mjs';

export function discoverCursorWindows(editor, report) {
  return readDesktopWindows(editor, report, title => title === 'Cursor Agents' ? 'agents' : null);
}
