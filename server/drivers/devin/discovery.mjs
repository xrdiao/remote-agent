import { readDesktopWindows } from '../shared/window-discovery.mjs';

export function discoverDevinWindows(editor, report) {
  return readDesktopWindows(editor, report);
}
