// Read-only snapshots of the existing UI state. Sources signal their own updates.
// The bridge never reads transport objects or starts requests.
const sources = {
  overview: () => ({
    navigation: ovS,
    computers: Array.from(ovSt, ([id, entry]) => ({
      id, status: entry.dataStatus, error: entry.dataError, data: entry.data,
      offset: entry.offset, seen: entry.seen, folded: entry.folded,
    })),
  }),
  chat: () => ({ data: lastChat, stale: Boolean(chatStale) }),
  raCore: () => RaCoreUI.readSnapshot(),
  fusion: () => Array.from(fusionWorkspaces, ([computer, workspace]) => ({
    computer, runs: workspace.runs || [], apps: workspace.apps || [],
  })),
};

const readers = new globalThis.EventTarget();
const pending = new Set(Object.keys(sources));
const serialized = new Map();
let snapshot = Object.freeze({});
let subscribers = 0;
let scheduled = false;

function freezeSnapshot(value) {
  if (!value || typeof value !== 'object') return value;
  Object.values(value).forEach(freezeSnapshot);
  return Object.freeze(value);
}

function getSnapshot() {
  let changed;
  for (const key of pending) {
    const next = JSON.stringify(sources[key]());
    if (serialized.get(key) === next) continue;
    serialized.set(key, next);
    changed ||= { ...snapshot };
    changed[key] = freezeSnapshot(JSON.parse(next));
  }
  pending.clear();
  if (changed) snapshot = Object.freeze(changed);
  return snapshot;
}

function scheduleUpdate(...keys) {
  keys.forEach(key => pending.add(key));
  if (!subscribers || scheduled) return;
  scheduled = true;
  const previous = snapshot;
  queueMicrotask(() => {
    scheduled = false;
    if (subscribers && previous !== getSnapshot()) readers.dispatchEvent(new Event('change'));
  });
}

document.addEventListener('ra-ui:overview', () => scheduleUpdate('overview', 'raCore'));
document.addEventListener('ra-ui:chat', () => scheduleUpdate('chat'));
document.addEventListener('ra-ui:fusion', () => scheduleUpdate('fusion', 'chat'));

function subscribe(listener) {
  getSnapshot();
  const receive = () => listener(getSnapshot());
  readers.addEventListener('change', receive);
  subscribers++;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    readers.removeEventListener('change', receive);
    subscribers--;
  };
}

export { getSnapshot, subscribe };
