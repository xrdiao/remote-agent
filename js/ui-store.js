// Read-only snapshots of the existing UI state. Sources signal their own updates.
// The bridge never reads transport objects or starts requests.
const bridge = globalThis.RaBridge;

const readers = new globalThis.EventTarget();
const pending = new Set(bridge.snapshotKeys);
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
    const next = bridge.serializeSnapshot(key);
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

// One frame for a burst of machine updates. Rendering reads the live rows,
// without serializing the full chat history for each transport event.
let framePending = false;
function scheduleOverview() {
  if (framePending) return;
  framePending = true;
  const paint = () => {
    framePending = false;
    bridge.renderOverview();
  };
  if (globalThis.requestAnimationFrame) globalThis.requestAnimationFrame(paint);
  else queueMicrotask(paint);
}

bridge.observeSnapshots(scheduleUpdate, scheduleOverview);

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
