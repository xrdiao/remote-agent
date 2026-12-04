import { timing } from '../../task-timing.mjs';
export function desktopSignals(app, _context, notify, flags = {}) {
  // The renderer supplies transitions. Poll only tracked task receipts to
  // settle an early terminal, a cold transcript or a missed renderer signal.
  const timer = setInterval(() => notify({ app, changed: true, ...flags }), timing('desktop_signal_poll')).unref();
  return () => clearInterval(timer);
}
